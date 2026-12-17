import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseCsvStatement } from '#lib/server/csv/index.ts';
import { commitAll } from './git';
import {
	deleteManualTransaction,
	replacePendingTransaction,
	createAccount,
	addManualCheckpoint,
	deleteManualCheckpoint,
	setReferenceCheckpoint,
	readStoredAccountById,
	createProject,
	deleteProject,
	readProject,
	updateProject,
	readThirdParty,
	updateThirdParty,
	deleteThirdParty,
	createThirdParty,
	setTransactionAllocations,
	updateManualTransaction,
	validateAllocations,
	createTransferGroup,
	createTransferGroups,
	addTransferMember,
	unlinkTransfer,
	createManualTransaction,
	saveTransaction,
	deleteDocument,
	listDocuments,
	saveDocuments
} from '#lib/server/repository.ts';

vi.mock('./git', () => ({ commitAll: vi.fn().mockResolvedValue(true) }));
let root: string;
beforeEach(async () => {
	vi.clearAllMocks();
	root = await mkdtemp(path.join(tmpdir(), 'comptesperance-delete-'));
	await mkdir(path.join(root, 'projects'));
	for (const id of ['cash', 'bank']) {
		await mkdir(path.join(root, 'accounts', id), { recursive: true });
		await writeFile(
			path.join(root, 'accounts', id, 'account.json'),
			JSON.stringify({
				account: {
					id,
					name: id,
					...(id === 'cash' ? { source: 'manual' } : { source: 'csv', csv_format: 'ccp' })
				},
				transactions:
					id === 'cash'
						? [
								{
									id: 'sale',
									date: '2026-10-03',
									amount_cents: 1000,
									allocations: [{ project_id: 'project', amount_cents: 100 }],
									transfer_id: 'transfer'
								},
								{ id: 'keep', amount_cents: 500, allocations: [] }
							]
						: []
			})
		);
	}
	await writeFile(
		path.join(root, 'accounts', 'bank', 'annotations.json'),
		JSON.stringify({
			other: {
				transfer_id: 'transfer',
				notes: 'Keep notes'
			}
		})
	);
	await writeFile(
		path.join(root, 'projects', 'project.json'),
		JSON.stringify({
			id: 'project',
			name: 'Project'
		})
	);
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
async function evidenceOf(ref: { account_id: string; transaction_id: string }) {
	const file = await readStoredAccountById(ref.account_id, root);
	return (
		(
			file?.transactions?.find((item) => item.id === ref.transaction_id) ??
			file?.annotations?.[ref.transaction_id]
		)?.evidence ?? []
	);
}
async function uploadEvidence(
	ref: { account_id: string; transaction_id: string },
	files: { name: string; data: Uint8Array }[],
	repo: string
) {
	const before = await evidenceOf(ref);
	await saveTransaction(ref.account_id, ref.transaction_id, {}, files, repo);
	return (await evidenceOf(ref)).filter((item) => !before.includes(item));
}

it('deletes the transaction, its allocations and transfer membership in one commit', async () => {
	await deleteManualTransaction('cash', 'sale', root);
	const account = JSON.parse(
		await readFile(path.join(root, 'accounts', 'cash', 'account.json'), 'utf8')
	);
	const project = JSON.parse(await readFile(path.join(root, 'projects', 'project.json'), 'utf8'));
	const annotations = JSON.parse(
		await readFile(path.join(root, 'accounts', 'bank', 'annotations.json'), 'utf8')
	);
	expect(account.transactions).toEqual([{ id: 'keep', amount_cents: 500, allocations: [] }]);
	expect(project).not.toHaveProperty('allocations');
	expect(annotations.other).toMatchObject({
		transfer_id: null,
		notes: 'Keep notes'
	});
	expect(commitAll).toHaveBeenCalledExactlyOnceWith(
		root,
		'data: delete transaction sale from cash'
	);
});

it('rejects a missing transaction without committing', async () => {
	await expect(deleteManualTransaction('cash', 'missing', root)).rejects.toThrow(
		'Transaction not found'
	);
	expect(commitAll).not.toHaveBeenCalled();
});

it('replaces a pending transaction in one commit, carrying its metadata and transfer membership', async () => {
	const content = await readFile(new URL('./csv/testdata/ccp-sample.csv', import.meta.url), 'utf8');
	const bank = parseCsvStatement(content, 'ccp').transactions[0];
	const dir = path.join(root, 'accounts/bank');
	await mkdir(path.join(dir, 'statements'));
	await writeFile(path.join(dir, 'statements/sample.csv'), content);
	const pending = await createManualTransaction(
		'bank',
		{
			date: bank.date,
			amount_cents: bank.amount_cents,
			label: 'Temporary label',
			notes: 'Pending notes',
			category_id: 'pending-category',
			third_party_id: 'pending-party',
			excluded: false
		},
		root
	);
	const ref = { account_id: 'bank', transaction_id: pending.id };
	const [evidence] = await uploadEvidence(
		ref,
		[{ name: 'receipt.pdf', data: new Uint8Array([1]) }],
		root
	);
	const allocations = [{ project_id: 'project', amount_cents: bank.amount_cents }];
	await setTransactionAllocations(ref, allocations, root);
	const cash = await createManualTransaction(
		'cash',
		{
			date: bank.date,
			label: 'Other leg',
			amount_cents: -bank.amount_cents
		},
		root
	);
	const transfer = await createTransferGroup(
		[ref, { account_id: 'cash', transaction_id: cash.id }],
		root
	);
	const annotationsPath = path.join(dir, 'annotations.json');
	const existing = {
		notes: 'Bank notes',
		category_id: 'bank-category',
		payment_mode_id: 'bank-mode',
		third_party_id: 'bank-party',
		excluded: true,
		evidence: ['documents/old.pdf']
	};
	const bankAnnotations = { other: { notes: 'Unrelated' }, [bank.id]: existing };
	await writeFile(
		annotationsPath,
		JSON.stringify({
			...bankAnnotations,
			[bank.id]: { ...existing, transfer_id: 'conflicting-group' }
		})
	);
	vi.mocked(commitAll).mockClear();
	await expect(replacePendingTransaction(ref, bank.id, root)).rejects.toThrow(
		'Invalid pending replacement'
	);
	await expect(replacePendingTransaction(ref, 'missing', root)).rejects.toThrow(
		'Transaction not found'
	);
	await expect(replacePendingTransaction(ref, pending.id, root)).rejects.toThrow(
		'Invalid pending replacement'
	);
	expect(commitAll).not.toHaveBeenCalled();
	expect((await readStoredAccountById('bank', root))?.transactions).toHaveLength(1);
	await writeFile(annotationsPath, JSON.stringify(bankAnnotations));
	await replacePendingTransaction(ref, bank.id, root);
	await expect(replacePendingTransaction(ref, bank.id, root)).rejects.toThrow(
		'Invalid pending replacement'
	);
	const stored = await readStoredAccountById('bank', root);
	expect(stored?.transactions).toEqual([]);
	expect(stored?.annotations).toEqual({
		other: { notes: 'Unrelated' },
		[bank.id]: {
			notes: 'Pending notes',
			category_id: 'pending-category',
			third_party_id: 'pending-party',
			payment_mode_id: 'bank-mode',
			allocations,
			evidence: [evidence],
			excluded: true,
			transfer_id: transfer
		}
	});
	expect(
		(await readStoredAccountById('cash', root))?.transactions?.find((item) => item.id === cash.id)
			?.transfer_id
	).toBe(transfer);
	expect(commitAll).toHaveBeenCalledExactlyOnceWith(
		root,
		`data: replace pending transaction ${pending.id} in bank`
	);
});

it('deletes an unlinked transaction with no allocations', async () => {
	await deleteManualTransaction('cash', 'keep', root);
	expect(commitAll).toHaveBeenCalledTimes(1);
});
it('uploads several files, appends evidence and commits once', async () => {
	const ref = { account_id: 'cash', transaction_id: 'sale' };
	const paths = await uploadEvidence(
		ref,
		[
			{ name: 'first.pdf', data: new Uint8Array([1, 2]) },
			{ name: 'second.png', data: new Uint8Array([3, 4]) }
		],
		root
	);
	expect(paths).toHaveLength(2);
	const account = JSON.parse(await readFile(path.join(root, 'accounts/cash/account.json'), 'utf8'));
	expect(account.transactions[0].evidence).toEqual(paths);
	expect(await readFile(path.join(root, paths[0]))).toEqual(Buffer.from([1, 2]));
	expect(commitAll).toHaveBeenCalledTimes(1);
});

it('rejects empty, invalid and oversized batches without saving files', async () => {
	const ref = { account_id: 'cash', transaction_id: 'sale' };
	await expect(
		uploadEvidence(
			ref,
			[
				{ name: 'ok.pdf', data: new Uint8Array() },
				{ name: 'bad.exe', data: new Uint8Array() }
			],
			root
		)
	).rejects.toThrow('Unsupported file type');
	await expect(
		uploadEvidence(ref, [{ name: 'big.pdf', data: new Uint8Array(26 * 1024 * 1024) }], root)
	).rejects.toThrow('File is too large');
	expect(await listDocuments(root)).toEqual([]);
	expect(commitAll).not.toHaveBeenCalled();
});

it('links existing documents without duplicates and preserves other fields', async () => {
	const [document] = await uploadEvidence(
		{ account_id: 'cash', transaction_id: 'sale' },
		[{ name: 'shared.pdf', data: new Uint8Array([1]) }],
		root
	);
	const ref = { account_id: 'cash', transaction_id: 'keep' };
	await saveTransaction('cash', 'keep', { evidence: [document, document] }, [], root);
	await saveTransaction('cash', 'keep', { evidence: [document] }, [], root);
	expect(await evidenceOf(ref)).toEqual([document]);
	expect(await evidenceOf({ account_id: 'cash', transaction_id: 'sale' })).toEqual([document]);
	expect(await readFile(path.join(root, document))).toEqual(Buffer.from([1]));
	await expect(
		saveTransaction('cash', 'keep', { evidence: ['documents/missing.pdf'] }, [], root)
	).rejects.toThrow('Document not found');
});

it('creates a transaction with allocations and evidence in one commit', async () => {
	const [document] = await uploadEvidence(
		{ account_id: 'cash', transaction_id: 'keep' },
		[{ name: 'existing.pdf', data: new Uint8Array([1]) }],
		root
	);
	vi.clearAllMocks();
	const id = await saveTransaction(
		'cash',
		null,
		{
			date: '2026-10-05',
			amount_cents: -1500,
			label: 'Purchase',
			third_party_id: 'supplier',
			allocations: [
				{ project_id: 'project', amount_cents: -1000, note: 'Part' },
				{ project_id: 'deleted', amount_cents: -500 }
			],
			evidence: [document]
		},
		[{ name: 'receipt.pdf', data: new Uint8Array([2]) }],
		root
	);
	const created = (await readStoredAccountById('cash', root))?.transactions?.find(
		(item) => item.id === id
	);
	expect(created).toMatchObject({
		label: 'Purchase',
		third_party_id: 'supplier',
		allocations: [{ project_id: 'project', amount_cents: -1000, note: 'Part' }]
	});
	expect(created?.evidence).toHaveLength(2);
	expect(created?.evidence?.[0]).toBe(document);
	expect(commitAll).toHaveBeenCalledExactlyOnceWith(root, 'data: add transaction to cash');
	await expect(
		saveTransaction(
			'cash',
			null,
			{
				date: '2026-10-05',
				amount_cents: 100,
				label: 'Bad',
				allocations: [{ project_id: 'project', amount_cents: 200 }]
			},
			[{ name: 'receipt.pdf', data: new Uint8Array([3]) }],
			root
		)
	).rejects.toThrow('allocation_exceeded');
	expect(await listDocuments(root)).toHaveLength(2);
});

it('deleting a shared document unlinks manual and CSV references in one commit', async () => {
	const [document] = await uploadEvidence(
		{ account_id: 'cash', transaction_id: 'sale' },
		[{ name: 'shared.pdf', data: new Uint8Array([1]) }],
		root
	);
	await writeFile(
		path.join(root, 'accounts', 'bank', 'annotations.json'),
		JSON.stringify({
			other: { transfer_id: 'transfer', notes: 'Keep notes', evidence: [document] }
		})
	);
	vi.clearAllMocks();
	await deleteDocument(document, root);
	const account = JSON.parse(await readFile(path.join(root, 'accounts/cash/account.json'), 'utf8'));
	const annotations = JSON.parse(
		await readFile(path.join(root, 'accounts/bank/annotations.json'), 'utf8')
	);
	expect(account.transactions[0].evidence).toEqual([]);
	expect(annotations.other.evidence).toEqual([]);
	expect(annotations.other.notes).toBe('Keep notes');
	expect(await listDocuments(root)).toEqual([]);
	expect(commitAll).toHaveBeenCalledTimes(1);
});
it('saves library uploads together in one commit', async () => {
	const paths = await saveDocuments(
		[
			{ name: 'one.pdf', data: new Uint8Array([1]) },
			{ name: 'two.pdf', data: new Uint8Array([2]) }
		],
		root
	);
	expect(paths).toHaveLength(2);
	expect(await listDocuments(root)).toHaveLength(2);
	expect(commitAll).toHaveBeenCalledTimes(1);
	await expect(saveDocuments([], root)).rejects.toThrow('Select at least one file');
});

it('validates groups before writes, adds members, removes members and dissolves small groups in one commit each', async () => {
	const bank = await createAccount({ name: 'Group bank', source: 'manual' }, root);
	const third = await createAccount({ name: 'Third', source: 'manual' }, root);
	const incoming = await createManualTransaction(
		bank.id,
		{ date: '2026-10-03', label: 'Incoming', amount_cents: -300 },
		root
	);
	const extra = await createManualTransaction(
		third.id,
		{ date: '2026-10-03', label: 'Extra', amount_cents: -200 },
		root
	);
	const a = { account_id: 'cash', transaction_id: 'keep' },
		b = { account_id: bank.id, transaction_id: incoming.id },
		c = { account_id: third.id, transaction_id: extra.id };
	vi.clearAllMocks();
	await expect(createTransferGroup([a, a], root)).rejects.toThrow('transfer_invalid');
	await expect(
		createTransferGroups(
			[
				[a, b],
				[b, c]
			],
			root
		)
	).rejects.toThrow('transfer_invalid');
	await expect(createTransferGroup([a, { ...b, transaction_id: 'missing' }], root)).rejects.toThrow(
		'transfer_invalid'
	);
	expect(commitAll).not.toHaveBeenCalled();
	const id = await createTransferGroup([a, b], root);
	expect(commitAll).toHaveBeenCalledTimes(1);
	await expect(createTransferGroup([a, c], root)).rejects.toThrow('transfer_invalid');
	await addTransferMember(id, c, root);
	expect(commitAll).toHaveBeenCalledTimes(2);
	await unlinkTransfer(a, root);
	expect(commitAll).toHaveBeenCalledTimes(3);
	expect((await readStoredAccountById(bank.id, root))?.transactions?.[0].transfer_id).toBe(id);
	await deleteManualTransaction(bank.id, incoming.id, root);
	expect(commitAll).toHaveBeenCalledTimes(4);
	expect((await readStoredAccountById(third.id, root))?.transactions?.[0].transfer_id).toBeNull();
});
it('stores allocations on a manual transaction and leaves project metadata alone', async () => {
	await setTransactionAllocations(
		{ account_id: 'cash', transaction_id: 'sale' },
		[{ project_id: 'project', amount_cents: 400, note: 'Part' }],
		root
	);
	const file = JSON.parse(await readFile(path.join(root, 'accounts/cash/account.json'), 'utf8'));
	expect(file.transactions[0].allocations).toEqual([
		{ project_id: 'project', amount_cents: 400, note: 'Part' }
	]);
	const project = JSON.parse(await readFile(path.join(root, 'projects/project.json'), 'utf8'));
	expect(project).not.toHaveProperty('allocations');
	expect(commitAll).toHaveBeenCalledTimes(1);
});
it('rejects oversubscribed, opposite-sign, duplicate and fractional allocations without committing', async () => {
	for (const allocations of [
		[{ project_id: 'project', amount_cents: 1001 }],
		[{ project_id: 'project', amount_cents: -1 }],
		[{ project_id: 'project', amount_cents: 1.5 }],
		[
			{ project_id: 'project', amount_cents: 500 },
			{ project_id: 'project', amount_cents: 1 }
		]
	])
		await expect(
			setTransactionAllocations({ account_id: 'cash', transaction_id: 'sale' }, allocations, root)
		).rejects.toThrow();
	await expect(updateManualTransaction('cash', 'sale', { amount_cents: 50 }, root)).rejects.toThrow(
		'allocation_exceeded'
	);
	expect(commitAll).not.toHaveBeenCalled();
});
it('drops missing-project allocations before validating allocation changes on manual transactions', async () => {
	for (const active of [1000, 600, 0]) {
		await setTransactionAllocations(
			{ account_id: 'cash', transaction_id: 'sale' },
			[
				{ project_id: 'deleted', amount_cents: 1000 },
				{ project_id: 'also-deleted', amount_cents: 1000 },
				...(active ? [{ project_id: 'project', amount_cents: active, note: 'Keep note' }] : [])
			],
			root
		);
		const file = await readStoredAccountById('cash', root);
		expect(file?.transactions?.find((item) => item.id === 'sale')?.allocations).toEqual(
			active ? [{ project_id: 'project', amount_cents: active, note: 'Keep note' }] : []
		);
	}
	expect(commitAll).toHaveBeenCalledTimes(3);
});
it('deletes a project and removes manual and CSV allocations in one commit while keeping other fields', async () => {
	const annotationsPath = path.join(root, 'accounts/bank/annotations.json');
	const annotations = JSON.parse(await readFile(annotationsPath, 'utf8'));
	annotations.other.allocations = [
		{ project_id: 'project', amount_cents: 100 },
		{ project_id: 'another', amount_cents: 200 }
	];
	await writeFile(annotationsPath, JSON.stringify(annotations));
	await deleteProject('project', root);
	const account = JSON.parse(await readFile(path.join(root, 'accounts/cash/account.json'), 'utf8'));
	expect(account.transactions[0].allocations).toEqual([]);
	const updated = JSON.parse(await readFile(annotationsPath, 'utf8'));
	expect(updated.other.allocations).toEqual([{ project_id: 'another', amount_cents: 200 }]);
	expect(updated.other.notes).toBe('Keep notes');
	await expect(readFile(path.join(root, 'projects/project.json'))).rejects.toThrow();
	expect(commitAll).toHaveBeenCalledTimes(1);
});

it('validates the absolute total across projects, negative amounts and empty allocations', () => {
	expect(() =>
		validateAllocations(-1000, [
			{ project_id: 'first', amount_cents: -400 },
			{ project_id: 'second', amount_cents: -600 }
		])
	).not.toThrow();
	expect(() => validateAllocations(0, [])).not.toThrow();
	expect(() =>
		validateAllocations(1000, [
			{ project_id: 'first', amount_cents: 600 },
			{ project_id: 'second', amount_cents: 500 }
		])
	).toThrow('allocation_exceeded');
});

it.each(['cash', 'bank'])(
	'adds and deletes manual checkpoints on %s with one commit each and preserves account data',
	async (accountId) => {
		const before = await readStoredAccountById(accountId, root);
		const added = await addManualCheckpoint(
			accountId,
			{ date: '2026-10-02', balance_cents: 0, note: ' Count ' },
			root
		);
		expect(added).toMatchObject({ date: '2026-10-02', balance_cents: 0, note: 'Count' });
		expect(added.id).toBeTruthy();
		expect(commitAll).toHaveBeenCalledTimes(1);
		const file = await readStoredAccountById(accountId, root);
		expect(file?.checkpoints).toEqual([added]);
		expect(file?.transactions).toEqual(before?.transactions);
		expect(file?.annotations).toEqual(before?.annotations);
		await deleteManualCheckpoint(accountId, added.id, root);
		expect((await readStoredAccountById(accountId, root))?.checkpoints).toEqual([]);
		expect(commitAll).toHaveBeenCalledTimes(2);
	}
);
it('clears the saved reference only when its manual checkpoint is deleted', async () => {
	const reference = await addManualCheckpoint(
		'cash',
		{ date: '2026-10-02', balance_cents: 0 },
		root
	);
	const other = await addManualCheckpoint('cash', { date: '2026-10-03', balance_cents: 100 }, root);
	await setReferenceCheckpoint('cash', reference.id, root);

	await deleteManualCheckpoint('cash', other.id, root);
	expect((await readStoredAccountById('cash', root))?.reference_checkpoint).toBe(reference.id);

	await deleteManualCheckpoint('cash', reference.id, root);
	expect((await readStoredAccountById('cash', root))?.reference_checkpoint).toBeUndefined();
});
it('rejects invalid checkpoint dates, amounts and missing ids without committing', async () => {
	for (const [date, balance_cents] of [
		['2026-02-30', 100],
		['2026-1-01', 100],
		['', 100],
		['2026-10-02', 1.5]
	] as const) {
		await expect(addManualCheckpoint('cash', { date, balance_cents }, root)).rejects.toThrow(
			'checkpoint_invalid'
		);
	}
	await expect(deleteManualCheckpoint('cash', 'statement:file.csv', root)).rejects.toThrow(
		'Checkpoint not found'
	);
	expect(commitAll).not.toHaveBeenCalled();
});
it('creates an account and initial manual checkpoint in the same commit', async () => {
	const account = await createAccount(
		{
			name: 'New cash',
			source: 'manual',
			initial_checkpoint: { date: '2026-10-02', balance_cents: -100 }
		},
		root
	);
	expect((await readStoredAccountById(account.id, root))?.checkpoints?.[0]).toMatchObject({
		date: '2026-10-02',
		balance_cents: -100
	});
	expect(commitAll).toHaveBeenCalledTimes(1);
	await expect(
		createAccount(
			{
				name: 'Invalid',
				source: 'csv',
				csv_format: 'ccp',
				initial_checkpoint: { date: 'invalid', balance_cents: 0 }
			},
			root
		)
	).rejects.toThrow('checkpoint_invalid');
	expect(commitAll).toHaveBeenCalledTimes(1);
});

it('rejects project and third-party ids that escape their directory', async () => {
	await mkdir(path.join(root, 'config'), { recursive: true });
	await mkdir(path.join(root, 'third-parties'), { recursive: true });
	const target = path.join(root, 'config', 'app.json');
	const original = JSON.stringify({ name: 'config', aliases: [] });
	await writeFile(target, original);
	for (const id of ['../config/app', '..\\config\\app', 'Bad.Id', '']) {
		expect(await readThirdParty(id, root)).toBeNull();
		expect(await readProject(id, root)).toBeNull();
		await expect(updateThirdParty(id, { name: 'pwned' }, root)).rejects.toThrow();
		await expect(updateProject(id, { name: 'pwned' }, root)).rejects.toThrow();
		await expect(deleteThirdParty(id, root)).rejects.toThrow();
		await expect(deleteProject(id, root)).rejects.toThrow();
	}
	expect(await readFile(target, 'utf8')).toBe(original);
	expect(commitAll).not.toHaveBeenCalled();
	const party = await createThirdParty({ name: 'Boulangerie Été' }, root);
	expect(party.id).toBe('boulangerie-ete');
	expect(await readThirdParty(party.id, root)).toMatchObject({ name: 'Boulangerie Été' });
	const longName = `${'a'.repeat(59)} suffix`;
	const longParty = await createThirdParty({ name: longName }, root);
	expect(longParty.id).toBe('a'.repeat(59));
});

it('stores positive category budgets, dropping zero entries and rejecting invalid ones', async () => {
	await mkdir(path.join(root, 'config'));
	await writeFile(
		path.join(root, 'config/categories.json'),
		JSON.stringify([
			{ id: 'grants', name: 'Grants', kind: 'income' },
			{ id: 'food', name: 'Food', kind: 'expense' }
		])
	);
	await updateProject('project', { budgets: { grants: 50000, food: 0 } }, root);
	expect((await readProject('project', root))?.budgets).toEqual({ grants: 50000 });
	for (const budgets of [{ missing: 100 }, { food: -100 }, { food: 1.5 }] as Record<
		string,
		number
	>[])
		await expect(updateProject('project', { budgets }, root)).rejects.toThrow('Invalid budget');
	expect((await readProject('project', root))?.budgets).toEqual({ grants: 50000 });
	await updateProject('project', { budgets: { grants: 0 } }, root);
	expect((await readProject('project', root))?.budgets).toBeUndefined();
});

it('omits created_at and updated_at from stored entity JSON', async () => {
	const account = await createAccount({ name: 'Savings', source: 'manual' }, root);
	const tx = await createManualTransaction(
		account.id,
		{ date: '2026-12-14', amount_cents: 1000, label: 'Deposit' },
		root
	);
	const project = await createProject({ name: 'Clean' }, root);
	const party = await createThirdParty({ name: 'Clean Party' }, root);
	for (const entity of [account, tx, project, party]) {
		expect(entity).not.toHaveProperty('created_at');
		expect(entity).not.toHaveProperty('updated_at');
	}
});
