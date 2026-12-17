import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getDatabase } from '#lib/server/cache.ts';
import { mutateConfig, readConfig, saveAppName } from '#lib/server/config.ts';
import { parseCsvStatement } from '#lib/server/csv/index.ts';
import { git, statusFingerprint } from '#lib/server/git.ts';
import { importCsvFile } from '#lib/server/importer.ts';
import {
	ACCOUNT_CSV_COLUMNS,
	PROJECT_CSV_COLUMNS,
	formatCentsEur,
	renderAccountCsv,
	renderProjectCsv,
	syncOutputsOnStartup,
	syncProjectOutputs
} from '#lib/server/project-outputs.ts';
import {
	addManualCheckpoint,
	createAccount,
	createManualTransaction,
	createProject,
	createThirdParty,
	createTransferGroup,
	deleteProject,
	ensureDataRepo,
	setTransactionAllocations,
	unlinkTransfer,
	updateManualTransaction,
	updateThirdParty,
	upsertAnnotation
} from '#lib/server/repository.ts';

const PROJECT_HEADER = PROJECT_CSV_COLUMNS.join(',');
const ACCOUNT_HEADER = ACCOUNT_CSV_COLUMNS.join(',');
const EMPTY_PROJECT_BALANCE = ',,,0.00,,BALANCE,,,,,,,';
const ccpSample = await readFile(new URL('./csv/testdata/ccp-sample.csv', import.meta.url), 'utf8');
const sumupSample = await readFile(
	new URL('./csv/testdata/sumup-sample.csv', import.meta.url),
	'utf8'
);

let root: string;

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'comptesperance-project-outputs-'));
	await ensureDataRepo(root);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function readProjectOutput(projectId: string): Promise<string> {
	return readFile(path.join(root, 'outputs', 'projects', `${projectId}.csv`), 'utf8');
}

async function readAccountOutput(accountId: string): Promise<string> {
	return readFile(path.join(root, 'outputs', 'accounts', `${accountId}.csv`), 'utf8');
}

async function listOutputs(kind: 'projects' | 'accounts'): Promise<string[]> {
	try {
		return (await readdir(path.join(root, 'outputs', kind))).sort();
	} catch {
		return [];
	}
}

it('formats cents to exact euro decimals, renders top balance rows, and escapes CSV cells', () => {
	expect(formatCentsEur(0)).toBe('0.00');
	expect(formatCentsEur(-0)).toBe('0.00');
	expect(formatCentsEur(5)).toBe('0.05');
	expect(formatCentsEur(-5)).toBe('-0.05');
	expect(formatCentsEur(123456)).toBe('1234.56');
	expect(formatCentsEur(-9990)).toBe('-99.90');

	const projectCsv = renderProjectCsv([
		{
			date: '2026-10-05',
			account_id: 'b-account',
			transaction_id: 'tx-2',
			allocated_cents: -2500,
			transaction_cents: -5000,
			label: 'Quote "A", comma',
			description: 'Detail, "quoted"',
			third_party: 'Vendor, Inc.',
			category: 'Achats',
			payment_mode: 'Carte bancaire',
			source: 'csv',
			transfer_id: 'tr_1',
			note: 'Half split\nsecond line'
		},
		{
			date: '2026-10-05',
			account_id: 'a-account',
			transaction_id: 'tx-2',
			allocated_cents: 1000,
			transaction_cents: 1000,
			label: 'Simple',
			description: '',
			third_party: '',
			category: '',
			payment_mode: '',
			source: 'manual',
			transfer_id: '',
			note: ''
		},
		{
			date: '2026-10-05',
			account_id: 'a-account',
			transaction_id: 'tx-1',
			allocated_cents: 500,
			transaction_cents: 500,
			label: 'Earlier id',
			description: '',
			third_party: '',
			category: '',
			payment_mode: '',
			source: 'manual',
			transfer_id: '',
			note: ''
		}
	]);

	expect(projectCsv).toBe(
		[
			PROJECT_HEADER,
			',,,-10.00,,BALANCE,,,,,,,',
			'2026-10-05,a-account,tx-1,5.00,5.00,Earlier id,,,,,manual,,',
			'2026-10-05,a-account,tx-2,10.00,10.00,Simple,,,,,manual,,',
			'2026-10-05,b-account,tx-2,-25.00,-50.00,"Quote ""A"", comma","Detail, ""quoted""","Vendor, Inc.",Achats,Carte bancaire,csv,tr_1,"Half split\nsecond line"'
		].join('\n') + '\n'
	);

	const accountCsv = renderAccountCsv(
		[
			{
				date: '2026-10-05',
				transaction_id: 'tx-2',
				amount_cents: -2500,
				label: 'Stage, "main"',
				description: 'Sound system',
				third_party: 'Vendor',
				category: 'Achats',
				payment_mode: 'Espèces',
				source: 'manual',
				transfer_id: 'tr_1',
				notes: 'Receipt #1'
			},
			{
				date: '2026-10-04',
				transaction_id: 'tx-1',
				amount_cents: 1000,
				label: 'Ticket',
				description: '',
				third_party: '',
				category: '',
				payment_mode: '',
				source: 'manual',
				transfer_id: '',
				notes: ''
			}
		],
		{ current_balance_cents: 8500, current_balance_date: '2026-10-05' }
	);

	expect(accountCsv).toBe(
		[
			ACCOUNT_HEADER,
			'2026-10-05,,85.00,BALANCE,,,,,,,',
			'2026-10-04,tx-1,10.00,Ticket,,,,,manual,,',
			'2026-10-05,tx-2,-25.00,"Stage, ""main""",Sound system,Vendor,Achats,Espèces,manual,tr_1,Receipt #1'
		].join('\n') + '\n'
	);
});

it('creates header+balance CSV for empty projects and deletes output files when projects are deleted', async () => {
	const alpha = await createProject({ name: 'Alpha' }, root);
	const beta = await createProject({ name: 'Beta' }, root);

	expect(await listOutputs('projects')).toEqual(['alpha.csv', 'beta.csv']);
	expect(await readProjectOutput(alpha.id)).toBe(`${PROJECT_HEADER}\n${EMPTY_PROJECT_BALANCE}\n`);
	expect((await git(root, ['show', `HEAD:outputs/projects/${alpha.id}.csv`])).stdout).toBe(
		`${PROJECT_HEADER}\n${EMPTY_PROJECT_BALANCE}`
	);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');

	await deleteProject(alpha.id, root);
	expect(await listOutputs('projects')).toEqual(['beta.csv']);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');

	await deleteProject(beta.id, root);
	expect(await listOutputs('projects')).toEqual([]);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');
});

it('generates per-account CSVs with checkpoint-reconciled top balance rows and omits excluded transactions', async () => {
	const party = await createThirdParty({ name: 'Sound Co' }, root);
	const cash = await createAccount({ name: 'Cash', source: 'manual' }, root);

	expect(await listOutputs('accounts')).toEqual([`${cash.id}.csv`]);
	expect(await readAccountOutput(cash.id)).toBe(`${ACCOUNT_HEADER}\n,,0.00,BALANCE,,,,,,,\n`);

	await addManualCheckpoint(cash.id, { date: '2026-09-30', balance_cents: 10000 }, root);
	expect(await readAccountOutput(cash.id)).toBe(
		`${ACCOUNT_HEADER}\n2026-09-30,,100.00,BALANCE,,,,,,,\n`
	);

	const tx = await createManualTransaction(
		cash.id,
		{
			date: '2026-10-01',
			amount_cents: -4000,
			label: 'Stage rental',
			description: 'Weekend rig',
			third_party_id: party.id,
			category_id: 'achats',
			payment_mode_id: 'especes',
			notes: 'Paid in cash'
		},
		root
	);
	const excludedTx = await createManualTransaction(
		cash.id,
		{
			date: '2026-10-02',
			amount_cents: 5000,
			label: 'Ignored entry',
			excluded: true
		},
		root
	);

	const lines = (await readAccountOutput(cash.id)).trimEnd().split('\n');
	expect(lines).toEqual([
		ACCOUNT_HEADER,
		'2026-10-01,,60.00,BALANCE,,,,,,,',
		`2026-10-01,${tx.id},-40.00,Stage rental,Weekend rig,Sound Co,Achats,Espèces,manual,,Paid in cash`
	]);
	expect(lines.join('\n')).not.toContain(excludedTx.id);
	expect((await git(root, ['show', `HEAD:outputs/accounts/${cash.id}.csv`])).stdout).toBe(
		lines.join('\n')
	);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');
});

it('commits sorted manual and CSV allocations, omits excluded rows, and updates on config/third-party/import changes', async () => {
	const projectA = await createProject({ name: 'Festival' }, root);
	const projectB = await createProject({ name: 'Workshops' }, root);
	const party = await createThirdParty({ name: 'Sound Co' }, root);
	const cash = await createAccount({ name: 'Cash', source: 'manual' }, root);
	const bank = await createAccount({ name: 'Bank', source: 'csv', csv_format: 'ccp' }, root);

	const manualTx = await createManualTransaction(
		cash.id,
		{
			date: '2026-10-01',
			amount_cents: -4000,
			label: 'Stage rental',
			description: 'Main hall',
			third_party_id: party.id,
			category_id: 'achats',
			payment_mode_id: 'especes',
			allocations: [
				{ project_id: projectA.id, amount_cents: -3000, note: 'Main stage' },
				{ project_id: projectB.id, amount_cents: -1000, note: 'Side room' }
			]
		},
		root
	);

	const excludedTx = await createManualTransaction(
		cash.id,
		{
			date: '2026-10-02',
			amount_cents: 1500,
			label: 'Ignored entry',
			excluded: true,
			allocations: [{ project_id: projectA.id, amount_cents: 1500 }]
		},
		root
	);

	await importCsvFile(bank.id, ccpSample, { root });
	const parsed = parseCsvStatement(ccpSample, 'ccp');
	const csvTx = parsed.transactions[0];
	await upsertAnnotation(
		bank.id,
		csvTx.id,
		{
			third_party_id: party.id,
			category_id: 'dons',
			allocations: [{ project_id: projectA.id, amount_cents: csvTx.amount_cents, note: 'Bank row' }]
		},
		root
	);

	const initialA = (await readProjectOutput(projectA.id)).trimEnd().split('\n');
	expect(initialA[0]).toBe(PROJECT_HEADER);
	expect(initialA[1]).toBe(`,,,${formatCentsEur(-3000 + csvTx.amount_cents)},,BALANCE,,,,,,,`);
	expect(initialA).toHaveLength(4);
	expect(initialA.join('\n')).not.toContain(excludedTx.id);
	expect(initialA).toContain(
		`2026-10-01,${cash.id},${manualTx.id},-30.00,-40.00,Stage rental,Main hall,Sound Co,Achats,Espèces,manual,,Main stage`
	);
	expect(
		initialA.some(
			(line) => line.includes(`,${bank.id},${csvTx.id},`) && line.endsWith(',csv,,Bank row')
		)
	).toBe(true);

	const bankLines = (await readAccountOutput(bank.id)).trimEnd().split('\n');
	expect(bankLines[0]).toBe(ACCOUNT_HEADER);
	expect(bankLines[1]).toContain(',BALANCE,');
	expect(bankLines.some((line) => line.includes(`,${csvTx.id},`))).toBe(true);

	// Renaming a third party regenerates project and account CSVs in the same commit
	await updateThirdParty(party.id, { name: 'Sound & Light' }, root);
	expect(await readProjectOutput(projectA.id)).toContain(',Sound & Light,');
	expect(await readAccountOutput(cash.id)).toContain(',Sound & Light,');
	expect((await git(root, ['show', `HEAD:outputs/projects/${projectA.id}.csv`])).stdout).toContain(
		',Sound & Light,'
	);
	expect((await git(root, ['show', `HEAD:outputs/accounts/${cash.id}.csv`])).stdout).toContain(
		',Sound & Light,'
	);

	// Renaming a category or payment mode via config.ts regenerates both project and account CSVs
	const config = await readConfig(root);
	const achats = config.categories.find((c) => c.id === 'achats')!;
	await mutateConfig('categories', { ...achats, name: 'Achats divers' }, root);
	const especes = config.paymentModes.find((m) => m.id === 'especes')!;
	await mutateConfig('paymentModes', { ...especes, name: 'Cash EUR' }, root);
	expect(await readProjectOutput(projectA.id)).toContain(
		',Achats divers,Cash EUR,manual,,Main stage'
	);
	expect(await readAccountOutput(cash.id)).toContain(',Achats divers,Cash EUR,manual,,');
	expect((await git(root, ['show', `HEAD:outputs/projects/${projectA.id}.csv`])).stdout).toContain(
		',Achats divers,Cash EUR,manual,,Main stage'
	);

	// Saving app name also leaves outputs clean and committed
	await saveAppName('Updated App', root);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');

	// Marking a previously allocated transaction as excluded removes it from both CSVs and updates balances
	await updateManualTransaction(cash.id, manualTx.id, { excluded: true }, root);
	expect(await readProjectOutput(projectA.id)).not.toContain(manualTx.id);
	expect(await readProjectOutput(projectB.id)).toBe(
		`${PROJECT_HEADER}\n${EMPTY_PROJECT_BALANCE}\n`
	);
	expect(await readAccountOutput(cash.id)).toBe(`${ACCOUNT_HEADER}\n,,0.00,BALANCE,,,,,,,\n`);

	// Re-including and clearing allocations returns projectA to only the CSV transaction
	await updateManualTransaction(cash.id, manualTx.id, { excluded: false }, root);
	expect(await readProjectOutput(projectA.id)).toContain(manualTx.id);
	await setTransactionAllocations({ account_id: cash.id, transaction_id: manualTx.id }, [], root);
	expect(await readProjectOutput(projectA.id)).not.toContain(manualTx.id);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');
});

it('removes stale CSV files in outputs/projects and outputs/accounts when syncing', async () => {
	const project = await createProject({ name: 'Keep' }, root);
	const cash = await createAccount({ name: 'Cash', source: 'manual' }, root);
	await writeFile(
		path.join(root, 'outputs', 'projects', 'orphan.csv'),
		`${PROJECT_HEADER}\n`,
		'utf8'
	);
	await writeFile(
		path.join(root, 'outputs', 'accounts', 'orphan.csv'),
		`${ACCOUNT_HEADER}\n`,
		'utf8'
	);

	await syncProjectOutputs(root);
	expect(await listOutputs('projects')).toEqual([`${project.id}.csv`]);
	expect(await listOutputs('accounts')).toEqual([`${cash.id}.csv`]);
});

it('reuses SumUp fee category, payment mode guessing, and exclusion rules on import', async () => {
	const project = await createProject({ name: 'Sales' }, root);
	const sumup = await createAccount({ name: 'SumUp', source: 'csv', csv_format: 'sumup' }, root);

	const parsed = parseCsvStatement(sumupSample, 'sumup');
	const feeTx = parsed.transactions.find((tx) => tx.record_type === 'fee')!;
	const cancelledTx = parsed.transactions.find((tx) => tx.excluded)!;

	await writeFile(
		path.join(root, 'accounts', sumup.id, 'annotations.json'),
		JSON.stringify(
			{
				[feeTx.id]: {
					allocations: [{ project_id: project.id, amount_cents: feeTx.amount_cents, note: 'Fee' }]
				},
				[cancelledTx.id]: {
					allocations: [{ project_id: project.id, amount_cents: cancelledTx.amount_cents }]
				}
			},
			null,
			2
		) + '\n'
	);

	await importCsvFile(sumup.id, sumupSample, { root });

	const committedProject = (await git(root, ['show', `HEAD:outputs/projects/${project.id}.csv`]))
		.stdout;
	expect(committedProject).toContain(feeTx.id);
	expect(committedProject).toContain(',Frais bancaires,');
	expect(committedProject).not.toContain(cancelledTx.id);

	const committedAccount = (await git(root, ['show', `HEAD:outputs/accounts/${sumup.id}.csv`]))
		.stdout;
	expect(committedAccount).toContain(feeTx.id);
	expect(committedAccount).toContain(',Frais bancaires,');
	expect(committedAccount).not.toContain(cancelledTx.id);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');
});

it('keeps every commit snapshot consistent when an allocation races with another update', async () => {
	const project = await createProject({ name: 'Race' }, root);
	const cash = await createAccount({ name: 'Cash', source: 'manual' }, root);
	const tx = await createManualTransaction(
		cash.id,
		{ date: '2026-10-03', amount_cents: 1200, label: 'Ticket' },
		root
	);

	await Promise.all([
		saveAppName('Concurrent App', root),
		setTransactionAllocations(
			{ account_id: cash.id, transaction_id: tx.id },
			[{ project_id: project.id, amount_cents: 1200, note: 'Concurrent' }],
			root
		)
	]);

	const commits = (await git(root, ['rev-list', 'HEAD'])).stdout.split('\n');
	for (const sha of commits) {
		const accountShow = await git(root, ['show', `${sha}:accounts/${cash.id}/account.json`]).catch(
			() => null
		);
		const csvShow = await git(root, ['show', `${sha}:outputs/projects/${project.id}.csv`]).catch(
			() => null
		);
		if (!accountShow || !csvShow) continue;
		const accountFile = JSON.parse(accountShow.stdout) as {
			transactions?: { id: string; allocations?: { project_id: string }[] }[];
		};
		const allocated = accountFile.transactions?.some(
			(item) =>
				item.id === tx.id && item.allocations?.some((alloc) => alloc.project_id === project.id)
		);
		expect(csvShow.stdout.includes(tx.id)).toBe(Boolean(allocated));
	}
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');
});

it('includes internal transfer_id in both account and project CSVs and updates on link/unlink', async () => {
	const project = await createProject({ name: 'Transfers' }, root);
	const cash = await createAccount({ name: 'Cash', source: 'manual' }, root);
	const savings = await createAccount({ name: 'Savings', source: 'manual' }, root);

	const outTx = await createManualTransaction(
		cash.id,
		{
			date: '2026-10-10',
			amount_cents: -5000,
			label: 'Deposit to savings',
			allocations: [{ project_id: project.id, amount_cents: -5000 }]
		},
		root
	);
	const inTx = await createManualTransaction(
		savings.id,
		{
			date: '2026-10-10',
			amount_cents: 5000,
			label: 'Deposit from cash',
			allocations: [{ project_id: project.id, amount_cents: 5000 }]
		},
		root
	);

	const transferId = await createTransferGroup(
		[
			{ account_id: cash.id, transaction_id: outTx.id },
			{ account_id: savings.id, transaction_id: inTx.id }
		],
		root
	);

	expect(await readAccountOutput(cash.id)).toContain(`,manual,${transferId},`);
	expect(await readAccountOutput(savings.id)).toContain(`,manual,${transferId},`);
	const projectCsv = await readProjectOutput(project.id);
	expect(projectCsv).toContain(`,${cash.id},${outTx.id},-50.00,-50.00,`);
	expect(projectCsv).toContain(`,${savings.id},${inTx.id},50.00,50.00,`);
	expect(projectCsv.split(transferId).length - 1).toBe(2);
	expect(projectCsv).toContain(',,,0.00,,BALANCE,,,,,,,');

	await unlinkTransfer({ account_id: cash.id, transaction_id: outTx.id }, root);
	expect(await readAccountOutput(cash.id)).not.toContain(transferId);
	expect(await readAccountOutput(savings.id)).not.toContain(transferId);
	expect(await readProjectOutput(project.id)).not.toContain(transferId);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');
});

it('stamps the post-commit fingerprint and swaps the temp SQLite DB into CACHE_DB_PATH for the active repo', async () => {
	const cacheDir = await mkdtemp(path.join(tmpdir(), 'comptesperance-cache-swap-'));
	const cacheDbPath = path.join(cacheDir, 'cache.sqlite');
	const prevRepo = process.env.DATA_REPO_PATH;
	const prevCache = process.env.CACHE_DB_PATH;
	process.env.DATA_REPO_PATH = root;
	process.env.CACHE_DB_PATH = cacheDbPath;
	try {
		const project = await createProject({ name: 'Active' }, root);
		const cash = await createAccount({ name: 'Cash', source: 'manual' }, root);
		await createManualTransaction(
			cash.id,
			{
				date: '2026-10-12',
				amount_cents: 2500,
				label: 'Cached sale',
				allocations: [{ project_id: project.id, amount_cents: 2500 }]
			},
			root
		);

		const beforeInode = (await stat(cacheDbPath)).ino;
		const expectedFingerprint = await statusFingerprint(root);
		const db = await getDatabase();
		const afterInode = (await stat(cacheDbPath)).ino;
		expect(afterInode).toBe(beforeInode);

		const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'fingerprint'").get() as {
			value: string;
		};
		expect(metaRow.value).toBe(expectedFingerprint);

		const cacheFiles = await readdir(cacheDir);
		expect(cacheFiles).toEqual(['cache.sqlite']);
	} finally {
		if (prevRepo === undefined) delete process.env.DATA_REPO_PATH;
		else process.env.DATA_REPO_PATH = prevRepo;
		if (prevCache === undefined) delete process.env.CACHE_DB_PATH;
		else process.env.CACHE_DB_PATH = prevCache;
		await rm(cacheDir, { recursive: true, force: true });
	}
});

it('syncOutputsOnStartup backfills/updates drifted CSVs, skips dirty working trees, and is a no-op when clean', async () => {
	const project = await createProject({ name: 'Startup' }, root);
	const cash = await createAccount({ name: 'Cash', source: 'manual' }, root);
	await createManualTransaction(
		cash.id,
		{
			date: '2026-10-15',
			amount_cents: 1800,
			label: 'Entry',
			allocations: [{ project_id: project.id, amount_cents: 1800 }]
		},
		root
	);

	// Already up to date -> no-op
	const headBefore = (await git(root, ['rev-parse', 'HEAD'])).stdout;
	expect(await syncOutputsOnStartup(root)).toBe(false);
	expect((await git(root, ['rev-parse', 'HEAD'])).stdout).toBe(headBefore);

	// Simulate an existing repo with missing/stale committed CSVs
	await rm(path.join(root, 'outputs', 'projects', `${project.id}.csv`));
	await writeFile(path.join(root, 'outputs', 'accounts', `${cash.id}.csv`), 'stale\n', 'utf8');
	await git(root, ['add', '-A', '--', 'outputs']);
	await git(root, ['commit', '-m', 'test: stale outputs'], {
		GIT_AUTHOR_NAME: 'Test',
		GIT_AUTHOR_EMAIL: 'test@example.com',
		GIT_COMMITTER_NAME: 'Test',
		GIT_COMMITTER_EMAIL: 'test@example.com'
	});
	const headWithDrift = (await git(root, ['rev-parse', 'HEAD'])).stdout;

	// An uncommitted change outside outputs/ (e.g. interrupted import) must prevent startup sync
	const dirtyFile = path.join(root, 'accounts', cash.id, 'uncommitted.csv');
	await writeFile(dirtyFile, 'Date;Libellé;Montant\n16/10/2026;Uncommitted;99,00\n', 'utf8');
	expect(await syncOutputsOnStartup(root)).toBe(false);
	expect((await git(root, ['rev-parse', 'HEAD'])).stdout).toBe(headWithDrift);
	expect(await readAccountOutput(cash.id)).toBe('stale\n');

	// Once the working tree outside outputs/ is clean, startup sync repairs and commits only outputs/
	await rm(dirtyFile);
	expect(await syncOutputsOnStartup(root)).toBe(true);
	expect((await git(root, ['rev-parse', 'HEAD'])).stdout).not.toBe(headWithDrift);
	expect((await git(root, ['log', '-1', '--pretty=%s'])).stdout).toBe('data: sync CSV outputs');

	const committedFiles = (
		await git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'])
	).stdout
		.split('\n')
		.sort();
	expect(committedFiles).toEqual([
		`outputs/accounts/${cash.id}.csv`,
		`outputs/projects/${project.id}.csv`
	]);
	expect(await readProjectOutput(project.id)).toContain(',18.00,18.00,Entry,');
	expect(await readAccountOutput(cash.id)).toContain('2026-10-15,,18.00,BALANCE,');

	// Running again is a no-op
	expect(await syncOutputsOnStartup(root)).toBe(false);
});
