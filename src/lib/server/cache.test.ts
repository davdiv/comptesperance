import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commitAll, statusFingerprint } from './git';
import { importCsvFile } from './importer';
import { getDatabase } from './cache';
import {
	createAccount,
	addTransferMember,
	createThirdParty,
	linkAutomaticThirdParty,
	saveAutomaticThirdParty,
	addManualCheckpoint,
	createManualTransaction,
	createProject,
	setTransactionAllocations,
	upsertAnnotation,
	deleteProject,
	deleteManualTransaction,
	setStatementCheckpointIgnored,
	setReferenceCheckpoint,
	updateAccount,
	saveImportRule,
	deleteImportRule,
	reorderImportRules,
	resetAutomaticField,
	deleteThirdParty,
	saveTransaction,
	linkTransfer,
	unlinkTransfer,
	unlinkAutomaticTransfer
} from './repository';
import {
	getAccountWithTotals,
	getProjectDetails,
	getTransaction,
	listIssues,
	listProjectsWithTotals,
	listThirdPartiesWithCounts,
	listTransactions
} from './queries';
import { parseCsvStatement } from './csv';
import { mutateConfig } from './config';
import { listWarnings } from './warnings';
import { loadRuleContext, previewImportRule } from './rules-editor';
import { annotationFromTransaction, editedClassification } from './annotations';
import {
	listOverduePendingTransactions,
	listPendingReplacementCandidates
} from '#lib/server/queries.ts';
import { replacePendingTransaction } from '#lib/server/repository.ts';
import { readConfig } from './config';
import { SharedIdentifiersError } from './third-parties';

vi.mock('./git', () => ({
	commitAll: vi.fn().mockResolvedValue(true),
	git: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
	ensureGitRepo: vi.fn(),
	statusFingerprint: vi.fn()
}));
const ccp = await readFile(new URL('./csv/testdata/ccp-sample.csv', import.meta.url), 'utf8');
let root: string;

it('records name provenance and blocks deletion unless the name is explicitly overridden', async () => {
	const account = await createAccount({ name: 'Names', source: 'csv', csv_format: 'ccp' }, root);
	const party = await createThirdParty({ name: 'Named party', names: ['Duclos Marie'] }, root);
	const content = await readFile(new URL('./csv/testdata/ccp-sample.csv', import.meta.url), 'utf8');
	await writeFile(path.join(root, 'accounts', account.id, 'statements/sample.csv'), content);
	const transaction = parseCsvStatement(content, 'ccp').transactions[0];
	expect(await getTransaction(account.id, transaction.id)).toMatchObject({
		third_party_id: party.id,
		sources: { third_party_id: { source: 'name' } }
	});
	await expect(deleteThirdParty(party.id, root)).rejects.toThrow('config_in_use');
	await upsertAnnotation(account.id, transaction.id, { third_party_id: null }, root);
	vi.mocked(statusFingerprint).mockResolvedValue('explicit-no-name');
	expect(await getTransaction(account.id, transaction.id)).toMatchObject({
		third_party_id: null,
		sources: { third_party_id: { source: 'explicit' } }
	});
	await deleteThirdParty(party.id, root);
});

it('makes one commit for each rules CRUD or reorder mutation and preserves update order', async () => {
	const initialIds = (await readConfig(root)).rules.map((rule) => rule.id);
	vi.mocked(commitAll).mockClear();
	const first = await saveImportRule(
		{
			name: 'First',
			conditions: { field: 'label', operator: 'contains', value: 'first' },
			set: { excluded: true }
		},
		root
	);
	expect(commitAll).toHaveBeenCalledTimes(1);
	const second = await saveImportRule(
		{
			name: 'Second',
			conditions: { field: 'label', operator: 'contains', value: 'second' },
			set: { excluded: false }
		},
		root
	);
	expect(commitAll).toHaveBeenCalledTimes(2);
	await saveImportRule({ ...first, name: 'Updated' }, root);
	expect(commitAll).toHaveBeenCalledTimes(3);
	expect((await readConfig(root)).rules.map((rule) => rule.id)).toEqual([
		...initialIds,
		first.id,
		second.id
	]);
	await reorderImportRules([...initialIds, second.id, first.id], root);
	expect(commitAll).toHaveBeenCalledTimes(4);
	await deleteImportRule(first.id, root);
	expect(commitAll).toHaveBeenCalledTimes(5);
	await deleteImportRule(second.id, root);
	expect(commitAll).toHaveBeenCalledTimes(6);
	expect((await readConfig(root)).rules.map((rule) => rule.id)).toEqual(initialIds);
});

it('persists ordered rules, resolves retroactively, resets keys, preserves automatic fields on unrelated edits, and blocks referenced entity deletion', async () => {
	const account = await createAccount({ name: 'Rules', source: 'csv', csv_format: 'sumup' }, root);
	const project = await createProject({ name: 'Project' }, root);
	const party = await createThirdParty({ name: 'Rule party' }, root);
	const content = await readFile(
		new URL('./csv/testdata/sumup-sample.csv', import.meta.url),
		'utf8'
	);
	await writeFile(path.join(root, 'accounts', account.id, 'statements/sample.csv'), content);
	const transaction = parseCsvStatement(content, 'sumup').transactions.find(
		(item) => item.record_type === 'vente' && !item.excluded
	)!;
	const input = {
		name: 'Sales',
		conditions: { field: 'record_type' as const, operator: 'eq' as const, value: 'vente' },
		set: {
			third_party_id: party.id,
			category_id: 'ventes',
			payment_mode_id: 'especes',
			project_id: project.id,
			excluded: false
		}
	};
	const first = await saveImportRule(input, root);
	const second = await saveImportRule(
		{ ...input, name: 'Second', set: { category_id: 'dons' } },
		root
	);
	let resolved = (await getTransaction(account.id, transaction.id))!;
	expect(resolved).toMatchObject({
		category_id: 'ventes',
		third_party_id: party.id,
		allocations: [{ project_id: project.id, amount_cents: transaction.amount_cents }],
		sources: {
			category_id: { source: 'rule', rule_id: first.id },
			allocations: { source: 'rule', rule_id: first.id }
		}
	});
	const matchingVentes = parseCsvStatement(content, 'sumup').transactions.filter(
		(item) => item.record_type === 'vente'
	);
	expect((await getProjectDetails(project.id))?.total_cents).toBe(
		matchingVentes.reduce((sum, item) => sum + item.amount_cents, 0)
	);
	await setTransactionAllocations(
		{ account_id: account.id, transaction_id: transaction.id },
		[],
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('explicit-empty-allocations');
	expect(await getTransaction(account.id, transaction.id)).toMatchObject({
		allocations: [],
		sources: { allocations: { source: 'explicit' } }
	});
	await resetAutomaticField(account.id, transaction.id, 'allocations', root);
	vi.mocked(statusFingerprint).mockResolvedValue('reset-allocations');
	expect(await getTransaction(account.id, transaction.id)).toMatchObject({
		allocations: [{ project_id: project.id, amount_cents: transaction.amount_cents }],
		sources: { allocations: { source: 'rule', rule_id: first.id } }
	});
	await upsertAnnotation(account.id, transaction.id, { notes: 'Note' }, root);
	await saveTransaction(
		account.id,
		transaction.id,
		{},
		[{ name: 'proof.pdf', data: new Uint8Array([1, 2]) }],
		root
	);
	await setTransactionAllocations(
		{ account_id: account.id, transaction_id: transaction.id },
		[{ project_id: project.id, amount_cents: transaction.amount_cents }],
		root
	);
	const otherAccount = await createAccount({ name: 'Other', source: 'manual' }, root);
	const other = await createManualTransaction(
		otherAccount.id,
		{ date: transaction.date, label: 'Transfer', amount_cents: -transaction.amount_cents },
		root
	);
	await linkTransfer(
		{ account_id: account.id, transaction_id: transaction.id },
		{ account_id: otherAccount.id, transaction_id: other.id },
		root
	);
	await unlinkTransfer({ account_id: account.id, transaction_id: transaction.id }, root);
	let annotation = JSON.parse(
		await readFile(path.join(root, 'accounts', account.id, 'annotations.json'), 'utf8')
	)[transaction.id];
	for (const field of ['third_party_id', 'category_id', 'payment_mode_id', 'excluded'])
		expect(annotation).not.toHaveProperty(field);
	await upsertAnnotation(
		account.id,
		transaction.id,
		{ third_party_id: null, category_id: '', payment_mode_id: '', excluded: true },
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('explicit-rules');
	expect(await getTransaction(account.id, transaction.id)).toMatchObject({
		category_id: '',
		third_party_id: null,
		excluded: true,
		sources: { category_id: { source: 'explicit' } }
	});
	for (const field of ['third_party_id', 'category_id', 'payment_mode_id', 'excluded'])
		await resetAutomaticField(account.id, transaction.id, field, root);
	const otherRuleIds = (await readConfig(root)).rules
		.map((rule) => rule.id)
		.filter((id) => id !== first.id && id !== second.id);
	await reorderImportRules([second.id, first.id, ...otherRuleIds], root);
	vi.mocked(statusFingerprint).mockResolvedValue('reordered');
	resolved = (await getTransaction(account.id, transaction.id))!;
	expect(resolved.category_id).toBe('dons');
	expect(resolved.sources.third_party_id.source).toBe('rule');
	annotation = JSON.parse(
		await readFile(path.join(root, 'accounts', account.id, 'annotations.json'), 'utf8')
	)[transaction.id];
	expect(annotation.notes).toBe('Note');
	expect(annotation.evidence).toHaveLength(1);
	await upsertAnnotation(account.id, transaction.id, { notes: '' }, root);
	expect(
		JSON.parse(await readFile(path.join(root, 'accounts', account.id, 'annotations.json'), 'utf8'))[
			transaction.id
		]
	).not.toHaveProperty('notes');
	await expect(deleteProject(project.id, root)).rejects.toThrow('config_in_use');
	await expect(deleteThirdParty(party.id, root)).rejects.toThrow('config_in_use');
	await expect(mutateConfig('categories', { id: 'ventes', remove: true }, root)).rejects.toThrow(
		'config_in_use'
	);
	await expect(mutateConfig('paymentModes', { id: 'especes', remove: true }, root)).rejects.toThrow(
		'config_in_use'
	);
	await saveImportRule({ ...second, enabled: false }, root);
	await deleteImportRule(first.id, root);
	vi.mocked(statusFingerprint).mockResolvedValue('deleted-rules');
	expect((await getTransaction(account.id, transaction.id))!.payment_mode_id).toBe('carte');
	expect((await readConfig(root)).rules.map((rule) => rule.id)).toEqual([
		second.id,
		...otherRuleIds
	]);
	const commits = vi.mocked(commitAll).mock.calls.length;
	for (const invalid of [
		{ ...input, conditions: { op: 'and' as const, children: [] } },
		{ ...input, conditions: { field: 'label' as const, operator: 'matches' as const, value: '[' } },
		{
			...input,
			conditions: { field: 'abs_amount_cents' as const, operator: 'gte' as const, value: -1 }
		},
		{ ...input, set: { project_id: 'missing' } },
		{
			...input,
			conditions: { field: 'account_id' as const, operator: 'eq' as const, value: 'missing' }
		},
		{ ...input, conditions: { field: 'direction' as const, operator: 'eq' as const, value: '' } },
		{ ...input, conditions: { field: 'format' as const, operator: 'eq' as const, value: '' } }
	])
		await expect(saveImportRule(invalid, root)).rejects.toThrow('config_invalid');
	await expect(reorderImportRules([second.id, second.id], root)).rejects.toThrow('config_invalid');
	await expect(deleteImportRule('missing', root)).rejects.toThrow('config_invalid');
	await expect(resetAutomaticField(account.id, transaction.id, 'notes', root)).rejects.toThrow(
		'Invalid field'
	);
	expect(commitAll).toHaveBeenCalledTimes(commits);
});
beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'comptesperance-cache-'));
	vi.stubEnv('DATA_REPO_PATH', root);
	vi.stubEnv('CACHE_DB_PATH', path.join(root, 'cache.sqlite'));
	vi.mocked(statusFingerprint).mockResolvedValue('initial');
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

it('counts pending transactions, suggests bank matches and warns only through that account’s latest bank day', async () => {
	const bank = await createAccount({ name: 'Checking', source: 'csv', csv_format: 'ccp' }, root);
	const empty = await createAccount(
		{ name: 'No statement', source: 'csv', csv_format: 'ccp' },
		root
	);
	const cash = await createAccount({ name: 'Cash', source: 'manual' }, root);
	const create = (accountId: string, date: string, label: string, amount_cents = 5790) =>
		createManualTransaction(accountId, { date, label, amount_cents }, root);
	const pending = await create(bank.id, '2026-09-28', 'Pending deposit');
	const newer = await create(bank.id, '2026-10-04', 'Upcoming expense', -1000);
	await create(empty.id, '2026-09-25', 'No statement yet');
	const ordinary = await create(cash.id, '2026-09-27', 'Manual cash entry');
	expect(await getAccountWithTotals(bank.id)).toMatchObject({
		incoming_cents: 5790,
		outgoing_cents: -1000,
		current_balance_cents: 4790
	});
	expect(await listOverduePendingTransactions()).toEqual([]);
	const entry = (await getTransaction(bank.id, pending.id))!;
	expect(entry).toMatchObject({ is_pending: true, source: 'manual' });
	expect(await getTransaction(cash.id, ordinary.id)).toMatchObject({ is_pending: false });
	expect(await listPendingReplacementCandidates(entry)).toEqual([]);
	const sample = await readFile(new URL('./csv/testdata/ccp-sample.csv', import.meta.url), 'utf8');
	await importCsvFile(bank.id, sample, { root });
	vi.mocked(statusFingerprint).mockResolvedValue('imported');
	const candidates = await listPendingReplacementCandidates(entry);
	expect(candidates).toMatchObject([
		{ date: pending.date, amount_cents: 5790, distance: 0, description: expect.any(String) }
	]);
	expect(await listOverduePendingTransactions()).toMatchObject([
		{ id: pending.id, account_id: bank.id }
	]);
	await replacePendingTransaction(
		{ account_id: bank.id, transaction_id: pending.id },
		candidates[0].id,
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('replaced');
	expect(await getTransaction(bank.id, pending.id)).toBeNull();
	expect(await getTransaction(bank.id, newer.id)).toMatchObject({ is_pending: true });
	expect(await getTransaction(bank.id, candidates[0].id)).toMatchObject({
		is_pending: false,
		source: 'csv'
	});
	expect(await listOverduePendingTransactions()).toEqual([]);
});
it.each([
	{ bankOverride: undefined, pendingExcluded: false, expected: true },
	{ bankOverride: false, pendingExcluded: false, expected: false },
	{ bankOverride: false, pendingExcluded: true, expected: true }
])(
	'preserves bank exclusion unless the replacement explicitly excludes the pending entry (%j)',
	async ({ bankOverride, pendingExcluded, expected }) => {
		const account = await createAccount(
			{ name: 'SumUp', source: 'csv', csv_format: 'sumup' },
			root
		);
		const content = await readFile(
			new URL('./csv/testdata/sumup-sample.csv', import.meta.url),
			'utf8'
		);
		await importCsvFile(account.id, content, { root });
		const cancelled = parseCsvStatement(content, 'sumup').transactions.find(
			(transaction) => transaction.status === 'Annulé'
		)!;
		if (bankOverride !== undefined)
			await upsertAnnotation(account.id, cancelled.id, { excluded: bankOverride }, root);
		const pending = await createManualTransaction(
			account.id,
			{
				date: cancelled.date,
				amount_cents: cancelled.amount_cents,
				label: 'Temporary entry',
				excluded: pendingExcluded
			},
			root
		);
		await replacePendingTransaction(
			{ account_id: account.id, transaction_id: pending.id },
			cancelled.id,
			root
		);
		expect(await getTransaction(account.id, cancelled.id)).toMatchObject({ excluded: expected });
	}
);
it('commits each rebuild to a separate file before replacing the cache', async () => {
	const account = await createAccount({ name: 'Bank', source: 'csv', csv_format: 'ccp' }, root);
	await importCsvFile(account.id, ccp, { root });
	const cachePath = path.join(root, 'cache.sqlite');
	const count = (db: DatabaseSync) =>
		Number(db.prepare('SELECT COUNT(*) AS count FROM transactions').get()?.count);
	const first = await getDatabase();
	expect(count(first)).toBeGreaterThan(0);

	await rm(path.join(root, 'accounts', account.id, 'statements'), { recursive: true });
	vi.mocked(statusFingerprint).mockResolvedValue('after-delete');
	const second = await getDatabase();
	expect(first.isOpen).toBe(false);
	expect(count(second)).toBe(0);
	expect(existsSync(`${cachePath}.build`)).toBe(false);
	const reader = new DatabaseSync(cachePath, { readOnly: true });
	try {
		expect(count(reader)).toBe(0);
	} finally {
		reader.close();
	}
});
it('reallocates a CSV transaction despite orphan allocations, preserving unrelated annotations', async () => {
	const account = await createAccount({ name: 'SumUp', source: 'csv', csv_format: 'sumup' }, root);
	const project = await createProject({ name: 'Active project' }, root);
	const content = await readFile(
		new URL('./csv/testdata/sumup-sample.csv', import.meta.url),
		'utf8'
	);
	await writeFile(path.join(root, 'accounts', account.id, 'statements/sample.csv'), content);
	const sale = parseCsvStatement(content, 'sumup').transactions.find(
		(item) => item.record_type === 'vente' && !item.excluded
	)!;
	const orphan = { project_id: 'deleted', amount_cents: sale.amount_cents };
	await upsertAnnotation(
		account.id,
		sale.id,
		{ notes: 'Keep notes', payment_mode_id: '', allocations: [orphan] },
		root
	);
	for (const amount of [sale.amount_cents, 500, 0]) {
		const allocations = amount
			? [{ project_id: project.id, amount_cents: amount, note: 'Current' }]
			: [];
		await setTransactionAllocations(
			{ account_id: account.id, transaction_id: sale.id },
			[orphan, ...allocations],
			root
		);
		vi.mocked(statusFingerprint).mockResolvedValue('allocation-' + amount);
		const transaction = await getTransaction(account.id, sale.id);
		expect(transaction).toMatchObject({ allocations, notes: 'Keep notes', payment_mode_id: '' });
		const stored = JSON.parse(
			await readFile(path.join(root, 'accounts', account.id, 'annotations.json'), 'utf8')
		);
		expect(stored[sale.id].allocations ?? []).toEqual(allocations);
	}
});
it('merges parser exclusion defaults with annotation overrides, retaining EUR amounts', async () => {
	const account = await createAccount({ name: 'Sumup', source: 'csv', csv_format: 'sumup' }, root);
	const content = await readFile(
		new URL('./csv/testdata/sumup-sample.csv', import.meta.url),
		'utf8'
	);
	await mkdir(path.join(root, 'accounts', account.id, 'statements'), { recursive: true });
	await writeFile(path.join(root, 'accounts', account.id, 'statements/sample.CSV'), content);
	const cancelled = parseCsvStatement(content, 'sumup').transactions.find(
		(t) => t.status === 'Annulé'
	)!;
	const before = await getAccountWithTotals(account.id);
	expect((await getTransaction(account.id, cancelled.id))?.excluded).toBe(true);
	expect(before?.checkpoints).toEqual([]);
	const project = await createProject({ name: 'Project' }, root);
	await upsertAnnotation(
		account.id,
		cancelled.id,
		{
			excluded: false,
			category_id: 'ventes',
			payment_mode_id: 'carte',
			allocations: [{ project_id: project.id, amount_cents: 500 }]
		},
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('updated');
	expect(await getTransaction(account.id, cancelled.id)).toMatchObject({
		excluded: false,
		amount_cents: 1200,
		category_name: 'Ventes',
		payment_mode_name: 'Carte bancaire',
		allocations: [{ project_id: project.id, amount_cents: 500 }]
	});
	expect((await getAccountWithTotals(account.id))?.current_balance_cents).toBe(
		before!.current_balance_cents + 1200
	);
	expect((await getProjectDetails(project.id))?.total_cents).toBe(500);
	await expect(
		upsertAnnotation(
			account.id,
			cancelled.id,
			{ allocations: [{ project_id: project.id, amount_cents: 1201 }] },
			root
		)
	).rejects.toThrow('allocation_exceeded');
});
it('rebuilds transaction-owned allocations and config labels, filters references, and cleans project deletion', async () => {
	const account = await createAccount(
		{ name: 'Cash', source: 'manual', notes: 'Account notes' },
		root
	);
	const project = await createProject({ name: 'Project' }, root);
	const sale = await createManualTransaction(
		account.id,
		{
			date: '2026-10-03',
			amount_cents: 1000,
			label: 'Sale',
			category_id: 'ventes',
			payment_mode_id: 'especes'
		},
		root
	);
	await createManualTransaction(
		account.id,
		{ date: '2026-10-03', amount_cents: -200, label: 'Expense' },
		root
	);
	await createManualTransaction(
		account.id,
		{ date: '2026-10-03', amount_cents: 9000, label: 'Excluded', excluded: true },
		root
	);
	await setTransactionAllocations(
		{ account_id: account.id, transaction_id: sale.id },
		[{ project_id: project.id, amount_cents: 700 }],
		root
	);
	expect(await getAccountWithTotals(account.id)).toMatchObject({
		notes: 'Account notes',
		current_balance_cents: 800
	});
	expect(
		(
			await listTransactions({ category_id: 'ventes', payment_mode_id: 'especes' })
		).transactions.map((t) => t.id)
	).toEqual([sale.id]);
	expect((await listTransactions({ payment_mode_id: 'missing' })).total).toBe(0);
	expect((await getProjectDetails(project.id))?.total_cents).toBe(
		(await listProjectsWithTotals())[0].total_cents
	);
	await mutateConfig(
		'categories',
		{ id: 'ventes', name: 'Sales renamed', kind: 'income', archived: true },
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('renamed');
	expect((await getTransaction(account.id, sale.id))?.category_name).toBe('Sales renamed');
	expect(
		JSON.parse(
			String(
				(await getDatabase()).prepare("SELECT value FROM meta WHERE key = 'config'").get()!.value
			)
		).categories.find((c: { id: string }) => c.id === 'ventes').archived
	).toBe(true);
	await deleteProject(project.id, root);
	vi.mocked(statusFingerprint).mockResolvedValue('deleted-project');
	expect((await getTransaction(account.id, sale.id))?.allocations).toEqual([]);
	expect(await listProjectsWithTotals()).toEqual([]);
	await deleteManualTransaction(account.id, sale.id, root);
	vi.mocked(statusFingerprint).mockResolvedValue('deleted-transaction');
	expect(await getTransaction(account.id, sale.id)).toBeNull();
}, 15_000);

it('derives every CCP header checkpoint, deduplicates transactions, and does not store statement checkpoints in JSON', async () => {
	const account = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	const dir = path.join(root, 'accounts', account.id);
	await writeFile(path.join(dir, 'statements/a.csv'), ccp);
	await writeFile(path.join(dir, 'statements/b.csv'), ccp);
	await addManualCheckpoint(account.id, { date: '2026-10-02', balance_cents: 274800 }, root);
	const totals = await getAccountWithTotals(account.id);
	expect(totals).toMatchObject({
		current_balance_cents: 274853,
		transaction_count: 4,
		mismatch_count: 1,
		anchor: {
			date: '2026-10-02',
			balance_cents: 274853,
			source: 'statement',
			statement_file: 'a.csv'
		}
	});
	expect(totals?.checkpoints.filter((c) => c.source === 'statement')).toHaveLength(2);
	expect(totals?.checkpoints.find((c) => c.source === 'manual')?.difference_cents).toBe(-53);
	const stored = JSON.parse(await readFile(path.join(dir, 'account.json'), 'utf8'));
	expect(stored.checkpoints).toHaveLength(1);
	expect(stored.checkpoints[0]).not.toHaveProperty('source');
	expect(stored.checkpoints[0]).not.toHaveProperty('statement_file');
});
it('persists ignore decisions across re-imports and account edits, and restores statements with one commit each', async () => {
	const account = await createAccount(
		{ name: 'Ignored CCP', source: 'csv', csv_format: 'ccp' },
		root
	);
	await importCsvFile(account.id, ccp, { root });
	await addManualCheckpoint(account.id, { date: '2026-10-02', balance_cents: 274800 }, root);
	const before = await getAccountWithTotals(account.id);
	expect(before?.mismatch_count).toBe(1);
	const statement = before!.checkpoints.find((c) => c.source === 'statement')!;
	let commits = vi.mocked(commitAll).mock.calls.length;
	await setStatementCheckpointIgnored(account.id, statement.id, true, root);
	expect(commitAll).toHaveBeenCalledTimes(commits + 1);
	vi.mocked(statusFingerprint).mockResolvedValue('ignored');
	expect(await getAccountWithTotals(account.id)).toMatchObject({
		current_balance_cents: 274800,
		mismatch_count: 0,
		anchor: { source: 'manual' }
	});
	await updateAccount(account.id, { notes: 'Keep ignore decision' }, root);
	commits = vi.mocked(commitAll).mock.calls.length;
	await expect(importCsvFile(account.id, ccp, { root })).resolves.toMatchObject({
		duplicate: true
	});
	await expect(importCsvFile(account.id, ccp, { root })).resolves.toMatchObject({
		duplicate: true
	});
	expect(commitAll).toHaveBeenCalledTimes(commits);
	vi.mocked(statusFingerprint).mockResolvedValue('re-imported');
	const reimported = await getAccountWithTotals(account.id);
	expect(reimported).toMatchObject({
		current_balance_cents: 274800,
		mismatch_count: 0,
		transaction_count: 4
	});
	expect(reimported!.checkpoints.filter((c) => c.source === 'statement')).toHaveLength(1);
	expect(
		reimported!.checkpoints
			.filter((c) => c.source === 'statement')
			.every((c) => c.ignored && !c.is_anchor)
	).toBe(true);
	const stored = JSON.parse(
		await readFile(path.join(root, 'accounts', account.id, 'account.json'), 'utf8')
	);
	expect(stored.ignored_statement_checkpoints).toHaveLength(1);
	expect(stored.checkpoints).toHaveLength(1);
	commits = vi.mocked(commitAll).mock.calls.length;
	await setStatementCheckpointIgnored(account.id, statement.id, false, root);
	expect(commitAll).toHaveBeenCalledTimes(commits + 1);
	vi.mocked(statusFingerprint).mockResolvedValue('restored');
	const restored = await getAccountWithTotals(account.id);
	expect(restored).toMatchObject({
		current_balance_cents: 274853,
		mismatch_count: 1,
		anchor: { source: 'statement' }
	});
	expect(restored!.checkpoints.every((c) => !c.ignored)).toBe(true);
});

it.each(['manual', 'statement'] as const)(
	'keeps the existing %s reference when a CCP statement is imported',
	async (source) => {
		const account = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
		if (source === 'manual') {
			const manual = await addManualCheckpoint(
				account.id,
				{ date: '2026-10-02', balance_cents: 100 },
				root
			);
			await setReferenceCheckpoint(account.id, manual.id, root);
		} else {
			await importCsvFile(account.id, ccp.replace('02/10/2026', '01/10/2026'), { root });
		}
		const before = await getAccountWithTotals(account.id);
		expect(before?.anchor).toMatchObject({ source });
		expect(before?.reference_checkpoint).toBe(before?.anchor?.id);
		const imported = await importCsvFile(
			account.id,
			ccp.replace('2 748,53', '2 800,00').replaceAll('\n', '\r\n'),
			{ root }
		);
		const newId = `statement:${path.basename(imported.path!)}`;
		vi.mocked(statusFingerprint).mockResolvedValue('new-statement');
		const after = await getAccountWithTotals(account.id);
		expect(after?.anchor).toEqual(before?.anchor);
		expect(after?.transaction_count).toBe(4);
		expect(after?.checkpoints).toContainEqual(
			expect.objectContaining({ id: newId, ignored: false })
		);
		expect(await listWarnings()).toContainEqual(
			expect.objectContaining({ id: `checkpoint:${account.id}:${newId}` })
		);

		await setReferenceCheckpoint(account.id, newId, root);
		vi.mocked(statusFingerprint).mockResolvedValue('selected-new-statement');
		expect((await getAccountWithTotals(account.id))?.anchor?.id).toBe(newId);
	}
);

it.each(['manual', 'statement'] as const)(
	'pins the existing %s fallback before importing an older CCP statement',
	async (source) => {
		const account = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
		const directory = path.join(root, 'accounts', account.id, 'statements');
		await writeFile(path.join(directory, 'ignored.csv'), ccp.replace('02/10/2026', '30/09/2026'));
		await setStatementCheckpointIgnored(account.id, 'statement:ignored.csv', true, root);
		if (source === 'manual') {
			await addManualCheckpoint(account.id, { date: '2026-10-02', balance_cents: 100 }, root);
		} else {
			await writeFile(path.join(directory, 'existing.csv'), ccp);
		}
		const before = await getAccountWithTotals(account.id);
		expect(before?.anchor).toMatchObject({ source, date: '2026-10-02' });
		expect(before?.reference_checkpoint).toBeUndefined();

		const imported = await importCsvFile(account.id, ccp.replace('02/10/2026', '01/10/2026'), {
			root
		});
		vi.mocked(statusFingerprint).mockResolvedValue('older-statement-imported');
		const after = await getAccountWithTotals(account.id);
		expect(after?.reference_checkpoint).toBe(before?.anchor?.id);
		expect(after?.anchor).toEqual(before?.anchor);
		expect(after?.checkpoints).toContainEqual(
			expect.objectContaining({
				id: `statement:${path.basename(imported.path!)}`,
				ignored: false,
				is_anchor: false
			})
		);
	}
);

it('pins the pre-import anchor when the saved manual reference no longer exists', async () => {
	const account = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	const fallback = await addManualCheckpoint(
		account.id,
		{ date: '2026-10-03', balance_cents: 100 },
		root
	);
	const accountPath = path.join(root, 'accounts', account.id, 'account.json');
	const stored = JSON.parse(await readFile(accountPath, 'utf8'));
	await writeFile(accountPath, JSON.stringify({ ...stored, reference_checkpoint: 'deleted-id' }));
	const before = await getAccountWithTotals(account.id);
	expect(before?.anchor?.id).toBe(fallback.id);

	await importCsvFile(account.id, ccp, { root });
	vi.mocked(statusFingerprint).mockResolvedValue('older-statement-imported');
	expect(await getAccountWithTotals(account.id)).toMatchObject({
		reference_checkpoint: fallback.id,
		anchor: { id: fallback.id },
		current_balance_cents: before?.current_balance_cents
	});
});

it('preserves an ignored reference through import and uses it again when restored', async () => {
	const account = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	const first = await importCsvFile(account.id, ccp, { root });
	const reference = `statement:${path.basename(first.path!)}`;
	await setStatementCheckpointIgnored(account.id, reference, true, root);
	await expect(setReferenceCheckpoint(account.id, reference, root)).rejects.toThrow(
		'Checkpoint not found'
	);
	expect((await getAccountWithTotals(account.id))?.anchor).toBeNull();
	const next = await importCsvFile(account.id, ccp.replace('02/10/2026', '03/10/2026'), {
		root
	});
	vi.mocked(statusFingerprint).mockResolvedValue('new-reference');
	expect(await getAccountWithTotals(account.id)).toMatchObject({
		reference_checkpoint: reference,
		anchor: { id: `statement:${path.basename(next.path!)}` }
	});
	await setStatementCheckpointIgnored(account.id, reference, false, root);
	vi.mocked(statusFingerprint).mockResolvedValue('restored-reference');
	expect((await getAccountWithTotals(account.id))?.anchor?.id).toBe(reference);
});

it('rejects invalid statement checkpoint mutations without committing', async () => {
	const account = await createAccount(
		{ name: 'SumUp validation', source: 'csv', csv_format: 'sumup' },
		root
	);
	const sumup = await readFile(new URL('./csv/testdata/sumup-sample.csv', import.meta.url), 'utf8');
	const imported = await importCsvFile(account.id, sumup, { root });
	const commits = vi.mocked(commitAll).mock.calls.length;
	for (const id of [
		'',
		'manual',
		'statement:missing.csv',
		'statement:../../../config/app.json',
		`statement:${path.basename(imported.path!)}`
	]) {
		await expect(setStatementCheckpointIgnored(account.id, id, true, root)).rejects.toThrow();
	}
	await expect(
		setStatementCheckpointIgnored('missing-account', 'statement:file.csv', true, root)
	).rejects.toThrow();
	expect(commitAll).toHaveBeenCalledTimes(commits);
});

it('loads manual checkpoints for manual and CSV accounts even without transactions', async () => {
	for (const source of ['manual', 'csv'] as const) {
		const account = await createAccount(
			{
				name: source,
				source,
				...(source === 'csv' ? { csv_format: 'ccp' } : {}),
				initial_checkpoint: { date: '2026-10-01', balance_cents: 20000 }
			},
			root
		);
		vi.mocked(statusFingerprint).mockResolvedValue(source);
		expect(await getAccountWithTotals(account.id)).toMatchObject({
			current_balance_cents: 20000,
			anchor: { source: 'manual', date: '2026-10-01' }
		});
	}
});

it('guesses active CSV payment modes, but annotations including explicit empty values win', async () => {
	const account = await createAccount({ name: 'Guess', source: 'csv', csv_format: 'ccp' }, root);
	const content = await readFile(new URL('./csv/testdata/ccp-sample.csv', import.meta.url), 'utf8');
	await writeFile(path.join(root, 'accounts', account.id, 'statements/a.csv'), content);
	const transaction = parseCsvStatement(content, 'ccp').transactions[0];
	expect((await getTransaction(account.id, transaction.id))?.payment_mode_id).toBe('virement');
	await upsertAnnotation(account.id, transaction.id, { payment_mode_id: 'carte' }, root);
	vi.mocked(statusFingerprint).mockResolvedValue('override');
	expect((await getTransaction(account.id, transaction.id))?.payment_mode_id).toBe('carte');
	await upsertAnnotation(account.id, transaction.id, { payment_mode_id: '' }, root);
	vi.mocked(statusFingerprint).mockResolvedValue('empty-override');
	expect((await getTransaction(account.id, transaction.id))?.payment_mode_id).toBe('');
	for (const annotation of [{ evidence: [] }, { notes: 'Updated', payment_mode_id: undefined }]) {
		await upsertAnnotation(account.id, transaction.id, annotation, root);
		vi.mocked(statusFingerprint).mockResolvedValue(JSON.stringify(annotation));
		expect((await getTransaction(account.id, transaction.id))?.payment_mode_id).toBe('');
		const stored = JSON.parse(
			await readFile(path.join(root, 'accounts', account.id, 'annotations.json'), 'utf8')
		);
		expect(stored[transaction.id].payment_mode_id).toBe('');
	}
	await mutateConfig('paymentModes', { id: 'virement', name: 'Virement', archived: true }, root);
	vi.mocked(statusFingerprint).mockResolvedValue('archived');
	const unannotated = parseCsvStatement(content, 'ccp').transactions.find(
		(t) => t.id !== transaction.id && t.label.includes('VIREMENT')
	)!;
	expect((await getTransaction(account.id, unannotated.id))?.payment_mode_id).toBe('');
});

it('deduplicates SumUp sales and derived fees across statement sets and supports fee annotations', async () => {
	const account = await createAccount(
		{ name: 'SumUp gross', source: 'csv', csv_format: 'sumup' },
		root
	);
	const content = await readFile(
		new URL('./csv/testdata/sumup-sample.csv', import.meta.url),
		'utf8'
	);
	const [header, ...rows] = content.trim().split('\n');
	const statements = path.join(root, 'accounts', account.id, 'statements');
	await writeFile(
		path.join(statements, 'sales.csv'),
		[header, ...rows.filter((row) => row.includes(',Vente,'))].join('\n')
	);
	await writeFile(
		path.join(statements, 'payouts.csv'),
		[header, ...rows.filter((row) => row.includes(',Virement,'))].join('\n')
	);
	await writeFile(path.join(statements, 'duplicate.csv'), content);
	const result = await listTransactions({ account_id: account.id });
	expect(result.total).toBe(4);
	expect((await getAccountWithTotals(account.id))?.current_balance_cents).toBe(0);
	const fee = result.transactions.find((item) => item.record_type === 'fee')!;
	expect(fee).toMatchObject({ amount_cents: -44, category_id: 'frais-bancaires' });
	const sale = result.transactions.find((item) => item.record_type === 'vente' && !item.excluded)!;
	expect(sale.description).toContain('PID9000007');
	expect(sale.attributes?.payout_transaction_id).toBeDefined();
	await upsertAnnotation(
		account.id,
		fee.id,
		{ excluded: true, category_id: 'achats', notes: 'Fee override' },
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('fee-override');
	expect(await getTransaction(account.id, fee.id)).toMatchObject({
		excluded: true,
		category_id: 'achats',
		notes: 'Fee override'
	});
	expect((await getAccountWithTotals(account.id))?.current_balance_cents).toBe(44);
});

it('keeps the Stripe charge from the newest overlapping export', async () => {
	const account = await createAccount(
		{ name: 'Stripe', source: 'csv', csv_format: 'stripe' },
		root
	);
	const header = (
		await readFile(new URL('./csv/testdata/stripe-sample.csv', import.meta.url), 'utf8')
	).split('\n')[0];
	const charge = (refunded: string, date: string, status: string) =>
		`someId2,20/11/2026 18:23,400,${refunded},eur,TRUE,400,${refunded},eur,,,"11,45",${date},MYASSOCIATION,${status},Payment complete.,0,otherId2,,,c@d.com,,`;
	const statements = path.join(root, 'accounts', account.id, 'statements');
	await writeFile(
		path.join(statements, '2026-11-22-a.csv'),
		[header, charge('400', '22/11/2026 09:58', 'Refunded')].join('\n')
	);
	await writeFile(
		path.join(statements, '2026-11-21-b.csv'),
		[header, charge('100', '21/11/2026 09:58', 'Partially refunded')].join('\n')
	);
	const { transactions } = await listTransactions({ account_id: account.id });
	expect(transactions.find((item) => item.id === 'someId2:refund')).toMatchObject({
		amount_cents: -40000,
		source_files: ['2026-11-21-b.csv', '2026-11-22-a.csv']
	});
	expect((await getAccountWithTotals(account.id))?.current_balance_cents).toBe(-1145);
});

it('links customer e-mails to third parties unless a manual choice overrides it', async () => {
	const account = await createAccount(
		{ name: 'Stripe', source: 'csv', csv_format: 'stripe' },
		root
	);
	await writeFile(
		path.join(root, 'accounts', account.id, 'statements', 'payments.csv'),
		await readFile(new URL('./csv/testdata/stripe-sample.csv', import.meta.url), 'utf8')
	);
	const party = await createThirdParty({ name: 'C D', emails: [' C@d.com '] }, root);
	expect(party.emails).toEqual(['c@d.com']);
	await expect(createThirdParty({ name: 'Other', emails: ['c@D.com'] }, root)).rejects.toThrow(
		SharedIdentifiersError
	);
	const linked = {
		third_party_id: party.id,
		sources: { third_party_id: { source: 'email' } },
		email: 'c@d.com'
	};
	expect(await getTransaction(account.id, 'someId2')).toMatchObject(linked);
	expect(await getTransaction(account.id, 'someId2:refund')).toMatchObject(linked);
	expect(await getTransaction(account.id, 'someId2:fee')).toMatchObject({
		third_party_id: null,
		email: null
	});
	const automatic = (email: string) => ({
		id: `email:${email}`,
		name: email,
		emails: [email],
		automatic: true,
		transaction_count: 1
	});
	expect(await listThirdPartiesWithCounts()).toEqual([
		expect.objectContaining({
			id: party.id,
			emails: ['c@d.com'],
			automatic: false,
			transaction_count: 2
		}),
		expect.objectContaining(automatic('someaddress@example.com')),
		expect.objectContaining(automatic('someotheraddress@example.com')),
		expect.objectContaining(automatic('thirdaddress@example.com'))
	]);
	expect(await getTransaction(account.id, 'someId1')).toMatchObject({
		excluded: true,
		third_party_id: null,
		email: 'a@b.com'
	});
	expect(await getTransaction(account.id, 'someOtherId')).toMatchObject({
		third_party_id: 'email:someotheraddress@example.com',
		sources: { third_party_id: { source: 'email' } }
	});

	await upsertAnnotation(account.id, 'someId2', { third_party_id: null }, root);
	await upsertAnnotation(account.id, 'someLongId', { third_party_id: party.id }, root);
	vi.mocked(statusFingerprint).mockResolvedValue('manual-party');
	expect(await getTransaction(account.id, 'someId2')).toMatchObject({
		third_party_id: null,
		sources: { third_party_id: { source: 'explicit' } }
	});
	expect(await getTransaction(account.id, 'someLongId')).toMatchObject({
		third_party_id: party.id,
		sources: { third_party_id: { source: 'explicit' } }
	});
	await upsertAnnotation(
		account.id,
		'someOtherId',
		{ third_party_id: 'email:thirdaddress@example.com' },
		root
	);
	const third = await createThirdParty(
		{ name: 'Third', emails: ['thirdaddress@example.com'] },
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('claimed-automatic');
	expect(await getTransaction(account.id, 'someOtherId')).toMatchObject({
		third_party_id: third.id,
		sources: { third_party_id: { source: 'explicit' } }
	});
	expect(
		(await listThirdPartiesWithCounts()).map((item) => [item.id, item.transaction_count])
	).toEqual([
		[party.id, 2],
		[third.id, 2]
	]);
});

it('names automatic third parties from the Stripe resource_name metadata', async () => {
	const account = await createAccount(
		{ name: 'Stripe names', source: 'csv', csv_format: 'stripe' },
		root
	);
	const [header, row] = (
		await readFile(new URL('./csv/testdata/stripe-sample.csv', import.meta.url), 'utf8')
	).split('\n');
	await writeFile(
		path.join(root, 'accounts', account.id, 'statements', 'payments.csv'),
		`${header},resource_name (metadata)\n${row.replace(',,,someaddress@', ',,Customer,someaddress@')},Jane Doe\n${row.replace('someLongId', 'otherCharge').replace(',,,someaddress@', ',,Zoe,someaddress@')},\n`
	);
	expect(await listThirdPartiesWithCounts()).toEqual([
		expect.objectContaining({
			id: 'email:someaddress@example.com',
			name: 'Jane Doe',
			automatic: true,
			transaction_count: 2
		})
	]);
	expect((await listTransactions({ search: 'someaddress@' })).total).toBe(2);
});

it('computes automatic third parties from CCP /FRM senders and /BEN beneficiaries', async () => {
	const account = await createAccount({ name: 'Senders', source: 'csv', csv_format: 'ccp' }, root);
	const [header] = ccp.split('\n');
	await writeFile(
		path.join(root, 'accounts', account.id, 'statements', 'senders.csv'),
		[
			header,
			'13/09/2026;VIREMENT RECU;VIR SEPA RECU;VIR SEPA RECU /FRM Benoit  Martin /MOTIF COTISATION;13/09/2026;30,00',
			'14/09/2026;VIREMENT RECU;VIR SEPA RECU;VIR SEPA RECU /FRM BENOIT MARTIN /MOTIF DON;14/09/2026;20,00',
			'14/09/2026;VIREMENT EMIS;VIR SEPA EMIS;VIR SEPA EMIS /BEN BENOIT MARTIN /MOTIF ACHAT;14/09/2026;-10,00',
			'15/09/2026;VIREMENT EMIS;VIR SEPA EMIS;VIR SEPA EMIS /MOTIF ACHAT;15/09/2026;-5,00'
		].join('\n') + '\n'
	);
	expect(await listThirdPartiesWithCounts()).toEqual([
		expect.objectContaining({
			id: 'name:BENOIT MARTIN',
			name: 'BENOIT MARTIN',
			names: ['BENOIT MARTIN'],
			automatic: true,
			transaction_count: 3
		})
	]);
	const { transactions } = await listTransactions({ account_id: account.id });
	const debit = transactions.find((item) => item.amount_cents === -500)!;
	expect(debit.third_party_id).toBeNull();
	const credit = transactions.find((item) => item.amount_cents === 3000)!;
	expect(credit.sources.third_party_id).toEqual({ source: 'name' });

	await upsertAnnotation(account.id, credit.id, { third_party_id: 'name:BENOIT MARTIN' }, root);
	const saved = await createThirdParty({ name: 'Benoît', names: ['Benoît Martin'] }, root);
	vi.mocked(statusFingerprint).mockResolvedValue('claimed-sender');
	expect(await getTransaction(account.id, credit.id)).toMatchObject({
		third_party_id: saved.id,
		sources: { third_party_id: { source: 'explicit' } }
	});
	expect(
		(await listThirdPartiesWithCounts()).map((item) => [item.id, item.transaction_count])
	).toEqual([[saved.id, 3]]);
});

it('saves or links automatic third parties with every name of their transactions', async () => {
	const account = await createAccount({ name: 'Linking', source: 'csv', csv_format: 'ccp' }, root);
	const [header] = ccp.split('\n');
	await writeFile(
		path.join(root, 'accounts', account.id, 'statements', 'linking.csv'),
		[
			header,
			'13/09/2026;VIREMENT RECU;VIR SEPA RECU;VIR SEPA RECU /FRM Benoît Martin /MOTIF COTISATION;13/09/2026;30,00',
			'14/09/2026;VIREMENT EMIS;VIR SEPA EMIS;VIR SEPA EMIS /BEN B MARTIN /MOTIF ACHAT;14/09/2026;-10,00'
		].join('\n') + '\n'
	);
	const saved = await saveAutomaticThirdParty('name:BENOIT MARTIN', { name: 'Benoît' }, root);
	expect(saved).toMatchObject({ name: 'Benoît', names: ['Benoît Martin'] });
	await expect(createThirdParty({ name: 'Copy', names: ['BENOIT  MARTIN'] }, root)).rejects.toThrow(
		SharedIdentifiersError
	);
	vi.mocked(statusFingerprint).mockResolvedValue('automatic-saved');
	expect(
		(await listThirdPartiesWithCounts()).map((item) => [item.id, item.transaction_count])
	).toEqual(
		expect.arrayContaining([
			[saved.id, 1],
			['name:B MARTIN', 1]
		])
	);
	expect(await linkAutomaticThirdParty('name:B MARTIN', saved.id, root)).toMatchObject({
		names: ['Benoît Martin', 'B MARTIN']
	});
	vi.mocked(statusFingerprint).mockResolvedValue('automatic-linked');
	expect(
		(await listThirdPartiesWithCounts()).map((item) => [item.id, item.transaction_count])
	).toEqual([[saved.id, 2]]);

	const copy = await createThirdParty(
		{ name: 'Copy', names: ['b martin'], allowShared: true },
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('automatic-shared');
	const debit = (await listTransactions({ account_id: account.id })).transactions.find(
		(item) => item.amount_cents === -1000
	);
	expect(debit).toMatchObject({
		third_party_id: null,
		sources: {
			third_party_id: {
				source: 'ambiguous',
				party_ids: expect.arrayContaining([saved.id, copy.id])
			}
		}
	});
});

it('keeps CSV classification defaults dynamic across unrelated annotation saves and preserves explicit clears', async () => {
	const account = await createAccount(
		{ name: 'Dynamic defaults', source: 'csv', csv_format: 'sumup' },
		root
	);
	const content = await readFile(
		new URL('./csv/testdata/sumup-sample.csv', import.meta.url),
		'utf8'
	);
	await writeFile(path.join(root, 'accounts', account.id, 'statements/sample.csv'), content);
	const { transactions } = await listTransactions({ account_id: account.id });
	const sale = transactions.find((item) => item.record_type === 'vente' && !item.excluded)!;
	const fee = transactions.find((item) => item.record_type === 'fee')!;
	expect(sale).toMatchObject({
		payment_mode_id: 'carte',
		sources: { payment_mode_id: { source: 'rule', rule_id: 'default-sale-card' } }
	});
	expect(fee).toMatchObject({
		category_id: 'frais-bancaires',
		sources: { category_id: { source: 'rule', rule_id: 'default-fee' } }
	});
	for (const transaction of [sale, fee]) {
		const form = new FormData();
		form.set('category_id', transaction.category_id);
		form.set('payment_mode_id', transaction.payment_mode_id);
		await upsertAnnotation(
			account.id,
			transaction.id,
			annotationFromTransaction(transaction, {
				...editedClassification(transaction, form),
				notes: 'Updated note',
				evidence: []
			}),
			root
		);
	}
	const stored = JSON.parse(
		await readFile(path.join(root, 'accounts', account.id, 'annotations.json'), 'utf8')
	);
	for (const annotation of Object.values(stored)) {
		expect(annotation).not.toHaveProperty('payment_mode_id');
		expect(annotation).not.toHaveProperty('category_id');
	}
	await mutateConfig('paymentModes', { id: 'carte', name: 'Carte bancaire', archived: true }, root);
	await mutateConfig(
		'categories',
		{ id: 'frais-bancaires', name: 'Frais bancaires', kind: 'expense', archived: true },
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('archived-defaults');
	expect((await getTransaction(account.id, sale.id))?.payment_mode_id).toBe('');
	expect((await getTransaction(account.id, fee.id))?.category_id).toBe('');
	await upsertAnnotation(account.id, fee.id, { category_id: '', payment_mode_id: '' }, root);
	await mutateConfig(
		'categories',
		{ id: 'frais-bancaires', name: 'Frais bancaires', kind: 'expense' },
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('explicit-empty-category');
	expect(await getTransaction(account.id, fee.id)).toMatchObject({
		category_id: '',
		payment_mode_id: '',
		sources: { category_id: { source: 'explicit' }, payment_mode_id: { source: 'explicit' } }
	});
});

it('reports issues for orphaned annotations and ignored statement checkpoints, not matching ones', async () => {
	const account = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	const dir = path.join(root, 'accounts', account.id);
	await writeFile(path.join(dir, 'statements/a.csv'), ccp);
	const parsed = parseCsvStatement(ccp, 'ccp');
	const matchedTx = parsed.transactions[0];
	await upsertAnnotation(account.id, matchedTx.id, { notes: 'Valid annotation' }, root);
	await setStatementCheckpointIgnored(account.id, 'statement:a.csv', true, root);

	expect(await listIssues(account.id)).toEqual([]);

	const annotationsPath = path.join(dir, 'annotations.json');
	const annotations = JSON.parse(await readFile(annotationsPath, 'utf8'));
	annotations['missing-tx-id'] = { notes: 'Orphaned annotation' };
	await writeFile(annotationsPath, JSON.stringify(annotations));

	const accountPath = path.join(dir, 'account.json');
	const stored = JSON.parse(await readFile(accountPath, 'utf8'));
	stored.ignored_statement_checkpoints = [
		...stored.ignored_statement_checkpoints,
		'orphan-checkpoint-key'
	];
	await writeFile(accountPath, JSON.stringify(stored));

	vi.mocked(statusFingerprint).mockResolvedValue('with-orphans');
	const issues = await listIssues(account.id);
	expect(issues).toHaveLength(2);
	expect(issues).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				account_id: account.id,
				source_file: 'annotations.json',
				message: 'Annotation references unknown transaction missing-tx-id.'
			}),
			expect.objectContaining({
				account_id: account.id,
				source_file: 'account.json',
				message: 'Ignored statement checkpoint orphan-checkpoint-key does not match any statement.'
			})
		])
	);
	expect(await listWarnings()).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: 'import',
				href: `/accounts/${account.id}#account-issues`,
				detail: 'annotations.json · Annotation references unknown transaction missing-tx-id.'
			}),
			expect.objectContaining({
				kind: 'import',
				href: `/accounts/${account.id}#account-issues`,
				detail:
					'account.json · Ignored statement checkpoint orphan-checkpoint-key does not match any statement.'
			})
		])
	);
});

it('mirrors allocations in saved two-member transfer groups only', async () => {
	const bank = await createAccount({ name: 'Bank', source: 'csv', csv_format: 'ccp' }, root);
	await writeFile(path.join(root, 'accounts', bank.id, 'statements', 'bank.csv'), ccp);
	const debit = parseCsvStatement(ccp, 'ccp').transactions[0];
	const cash = await createAccount({ name: 'Cash', source: 'manual' }, root);
	const project = await createProject({ name: 'Mirror' }, root);
	const manual = await createManualTransaction(
		cash.id,
		{ date: debit.date, label: 'Transfer', amount_cents: -debit.amount_cents },
		root
	);
	await setTransactionAllocations(
		{ account_id: cash.id, transaction_id: manual.id },
		[{ project_id: project.id, amount_cents: -debit.amount_cents }],
		root
	);
	const id = await linkTransfer(
		{ account_id: bank.id, transaction_id: debit.id },
		{ account_id: cash.id, transaction_id: manual.id },
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('saved-pair');
	expect(await getTransaction(bank.id, debit.id)).toMatchObject({
		transfer_id: id,
		third_party_id: null,
		allocations: [{ project_id: project.id, amount_cents: debit.amount_cents }],
		sources: { allocations: { source: 'transfer' } }
	});
	const third = await createManualTransaction(
		cash.id,
		{ date: debit.date, label: 'Third', amount_cents: 0 },
		root
	);
	await addTransferMember(id, { account_id: cash.id, transaction_id: third.id }, root);
	vi.mocked(statusFingerprint).mockResolvedValue('saved-triple');
	expect(await getTransaction(bank.id, debit.id)).toMatchObject({
		allocations: [],
		sources: { allocations: { source: 'none' } }
	});
});

it('links Stripe payouts to the bank credit quoting their trace id and mirrors allocations', async () => {
	const stripe = await createAccount({ name: 'Stripe', source: 'csv', csv_format: 'stripe' }, root);
	const bank = await createAccount({ name: 'Bank', source: 'csv', csv_format: 'ccp' }, root);
	const project = await createProject({ name: 'Concert' }, root);
	await saveImportRule(
		{
			name: 'Payouts',
			conditions: { field: 'label', operator: 'contains', value: 'Virement Stripe' },
			set: { project_id: project.id }
		},
		root
	);
	await saveImportRule(
		{
			name: 'No party',
			conditions: { field: 'third_party_id', operator: 'is_empty' },
			set: { category_id: 'dons' }
		},
		root
	);
	await writeFile(
		path.join(root, 'accounts', stripe.id, 'statements', 'payouts.csv'),
		await readFile(new URL('./csv/testdata/stripe-payouts-sample.csv', import.meta.url), 'utf8')
	);
	const credit = (eid: string) =>
		`09/12/2026;VIREMENT SEPA RECU;VIR SEPA RECU;VIR SEPA RECU /FRM STRIPE /EID ${eid} /RNF STRIPE;09/12/2026;974,75`;
	const bankCsv = [
		ccp.trimEnd().replace('02/10/2026', '15/12/2026'),
		credit('STRIPE-MYOTHERID'),
		credit('STRIPE-UNRELATED')
	].join('\n');
	await writeFile(path.join(root, 'accounts', bank.id, 'statements', 'bank.csv'), bankCsv);
	const creditId = async (eid: string) =>
		parseCsvStatement(bankCsv, 'ccp').transactions.find((item) =>
			item.description?.includes(eid + ' ')
		)!.id;
	const tracedId = await creditId('STRIPE-MYOTHERID');
	expect(await getTransaction(stripe.id, 'myId')).toMatchObject({
		transfer_id: 'auto:myId',
		allocations: [{ project_id: project.id, amount_cents: -97475 }],
		sources: { allocations: { source: 'rule' } }
	});
	expect(await getTransaction(bank.id, tracedId)).toMatchObject({
		transfer_id: 'auto:myId',
		third_party_id: null,
		category_id: 'dons',
		allocations: [{ project_id: project.id, amount_cents: 97475 }],
		sources: { allocations: { source: 'transfer' } }
	});
	expect(await getTransaction(bank.id, await creditId('STRIPE-UNRELATED'))).toMatchObject({
		transfer_id: null,
		third_party_id: expect.stringMatching(/^name:/),
		category_id: ''
	});
	expect(await getTransaction(stripe.id, 'myFailedId')).toMatchObject({ transfer_id: null });
	const context = await loadRuleContext(root);
	const draft = {
		name: 'Bank rows without party',
		conditions: {
			op: 'and' as const,
			children: [
				{ field: 'third_party_id' as const, operator: 'is_empty' as const },
				{ field: 'account_id' as const, operator: 'eq' as const, value: bank.id }
			]
		},
		set: { project_id: project.id }
	};
	expect(previewImportRule(draft, context).rows).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: tracedId,
				changes: [
					expect.objectContaining({ field: 'project_id', before: project.id, after: project.id })
				]
			})
		])
	);
	expect(
		(await listWarnings()).filter(
			(item) => item.kind.startsWith('transfer') && item.kind !== 'transfer_category'
		)
	).toEqual([]);
	expect(
		existsSync(path.join(root, 'accounts', bank.id, 'annotations.json')) &&
			(await readFile(path.join(root, 'accounts', bank.id, 'annotations.json'), 'utf8'))
	).not.toContain('auto:');

	const exclusion = await saveImportRule(
		{
			name: 'Exclude bank rows without party',
			conditions: {
				op: 'and',
				children: [
					{ field: 'third_party_id', operator: 'is_empty' },
					{ field: 'account_id', operator: 'eq', value: bank.id }
				]
			},
			set: { excluded: true }
		},
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('automatic-transfer-excluded');
	expect(await getTransaction(stripe.id, 'myId')).toMatchObject({ transfer_id: null });
	expect(await getTransaction(bank.id, tracedId)).toMatchObject({
		transfer_id: null,
		excluded: false,
		third_party_id: expect.stringMatching(/^name:/)
	});
	await deleteImportRule(exclusion.id, root);
	vi.mocked(statusFingerprint).mockResolvedValue('automatic-transfer-relinked');

	await unlinkAutomaticTransfer({ account_id: bank.id, transaction_id: tracedId }, root);
	vi.mocked(statusFingerprint).mockResolvedValue('automatic-transfer-unlinked');
	expect(await getTransaction(stripe.id, 'myId')).toMatchObject({ transfer_id: null });
	expect(await getTransaction(bank.id, tracedId)).toMatchObject({
		transfer_id: null,
		allocations: []
	});
	await linkTransfer(
		{ account_id: stripe.id, transaction_id: 'myId' },
		{ account_id: bank.id, transaction_id: tracedId },
		root
	);
	vi.mocked(statusFingerprint).mockResolvedValue('automatic-transfer-saved');
	expect((await getTransaction(bank.id, tracedId))?.transfer_id).toMatch(/^tr_/);
	await unlinkTransfer({ account_id: stripe.id, transaction_id: 'myId' }, root);
	await upsertAnnotation(bank.id, tracedId, { no_auto_transfer: false }, root);
	vi.mocked(statusFingerprint).mockResolvedValue('saved-transfer-unlinked');
	expect(await getTransaction(stripe.id, 'myId')).toMatchObject({ transfer_id: null });
	expect(await getTransaction(bank.id, tracedId)).toMatchObject({ transfer_id: null });
});
