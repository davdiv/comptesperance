import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mutateConfig, readConfig, saveAppName } from '#lib/server/config.ts';
import { parseCsvStatement } from '#lib/server/csv/index.ts';
import { git } from '#lib/server/git.ts';
import { importCsvFile } from '#lib/server/importer.ts';
import {
	PROJECT_CSV_COLUMNS,
	formatCentsEur,
	renderProjectCsv,
	syncProjectOutputs
} from '#lib/server/project-outputs.ts';
import {
	createAccount,
	createManualTransaction,
	createProject,
	createThirdParty,
	deleteProject,
	ensureDataRepo,
	setTransactionAllocations,
	updateManualTransaction,
	updateThirdParty,
	upsertAnnotation
} from '#lib/server/repository.ts';

const HEADER = PROJECT_CSV_COLUMNS.join(',');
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

async function readOutput(projectId: string): Promise<string> {
	return readFile(path.join(root, 'outputs', 'projects', `${projectId}.csv`), 'utf8');
}

async function listOutputs(): Promise<string[]> {
	try {
		return (await readdir(path.join(root, 'outputs', 'projects'))).sort();
	} catch {
		return [];
	}
}

it('formats cents to exact euro decimals and escapes CSV cells', () => {
	expect(formatCentsEur(0)).toBe('0.00');
	expect(formatCentsEur(-0)).toBe('0.00');
	expect(formatCentsEur(5)).toBe('0.05');
	expect(formatCentsEur(-5)).toBe('-0.05');
	expect(formatCentsEur(123456)).toBe('1234.56');
	expect(formatCentsEur(-9990)).toBe('-99.90');

	const csv = renderProjectCsv([
		{
			date: '2026-10-05',
			account_id: 'b-account',
			transaction_id: 'tx-2',
			allocated_cents: -2500,
			transaction_cents: -5000,
			label: 'Quote "A", comma',
			third_party: 'Vendor, Inc.',
			category: 'Achats',
			payment_mode: 'Carte bancaire',
			source: 'csv',
			note: 'Half split\nsecond line'
		},
		{
			date: '2026-10-05',
			account_id: 'a-account',
			transaction_id: 'tx-2',
			allocated_cents: 1000,
			transaction_cents: 1000,
			label: 'Simple',
			third_party: '',
			category: '',
			payment_mode: '',
			source: 'manual',
			note: ''
		},
		{
			date: '2026-10-05',
			account_id: 'a-account',
			transaction_id: 'tx-1',
			allocated_cents: 500,
			transaction_cents: 500,
			label: 'Earlier id',
			third_party: '',
			category: '',
			payment_mode: '',
			source: 'manual',
			note: ''
		}
	]);

	expect(csv).toBe(
		[
			HEADER,
			'2026-10-05,a-account,tx-1,5.00,5.00,Earlier id,,,,manual,',
			'2026-10-05,a-account,tx-2,10.00,10.00,Simple,,,,manual,',
			'2026-10-05,b-account,tx-2,-25.00,-50.00,"Quote ""A"", comma","Vendor, Inc.",Achats,Carte bancaire,csv,"Half split\nsecond line"'
		].join('\n') + '\n'
	);
});

it('creates header-only CSV for empty projects and deletes output files when projects are deleted', async () => {
	const alpha = await createProject({ name: 'Alpha' }, root);
	const beta = await createProject({ name: 'Beta' }, root);

	expect(await listOutputs()).toEqual(['alpha.csv', 'beta.csv']);
	expect(await readOutput(alpha.id)).toBe(`${HEADER}\n`);
	expect((await git(root, ['show', `HEAD:outputs/projects/${alpha.id}.csv`])).stdout).toBe(HEADER);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');

	await deleteProject(alpha.id, root);
	expect(await listOutputs()).toEqual(['beta.csv']);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');

	await deleteProject(beta.id, root);
	expect(await listOutputs()).toEqual([]);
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

	const initialA = (await readOutput(projectA.id)).trimEnd().split('\n');
	expect(initialA[0]).toBe(HEADER);
	expect(initialA).toHaveLength(3);
	expect(initialA.join('\n')).not.toContain(excludedTx.id);
	expect(initialA).toContain(
		`2026-10-01,${cash.id},${manualTx.id},-30.00,-40.00,Stage rental,Sound Co,Achats,Espèces,manual,Main stage`
	);
	expect(
		initialA.some(
			(line) => line.includes(`,${bank.id},${csvTx.id},`) && line.endsWith(',csv,Bank row')
		)
	).toBe(true);

	// Renaming a third party regenerates the project CSVs in the same commit
	await updateThirdParty(party.id, { name: 'Sound & Light' }, root);
	expect(await readOutput(projectA.id)).toContain(',Sound & Light,');
	expect((await git(root, ['show', `HEAD:outputs/projects/${projectA.id}.csv`])).stdout).toContain(
		',Sound & Light,'
	);

	// Renaming a category or payment mode via config.ts regenerates the project CSVs
	const config = await readConfig(root);
	const achats = config.categories.find((c) => c.id === 'achats')!;
	await mutateConfig('categories', { ...achats, name: 'Achats divers' }, root);
	const especes = config.paymentModes.find((m) => m.id === 'especes')!;
	await mutateConfig('paymentModes', { ...especes, name: 'Cash EUR' }, root);
	expect(await readOutput(projectA.id)).toContain(',Achats divers,Cash EUR,manual,Main stage');
	expect((await git(root, ['show', `HEAD:outputs/projects/${projectA.id}.csv`])).stdout).toContain(
		',Achats divers,Cash EUR,manual,Main stage'
	);

	// Saving app name also leaves outputs clean and committed
	await saveAppName('Updated App', root);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');

	// Marking a previously allocated transaction as excluded removes it from the CSV
	await updateManualTransaction(cash.id, manualTx.id, { excluded: true }, root);
	expect(await readOutput(projectA.id)).not.toContain(manualTx.id);
	expect(await readOutput(projectB.id)).toBe(`${HEADER}\n`);

	// Re-including and clearing allocations returns projectA to only the CSV transaction
	await updateManualTransaction(cash.id, manualTx.id, { excluded: false }, root);
	expect(await readOutput(projectA.id)).toContain(manualTx.id);
	await setTransactionAllocations({ account_id: cash.id, transaction_id: manualTx.id }, [], root);
	expect(await readOutput(projectA.id)).not.toContain(manualTx.id);
	expect((await git(root, ['status', '--porcelain'])).stdout).toBe('');
});

it('removes stale CSV files in outputs/projects when syncing', async () => {
	const project = await createProject({ name: 'Keep' }, root);
	const stalePath = path.join(root, 'outputs', 'projects', 'orphan.csv');
	await writeFile(stalePath, `${HEADER}\n`, 'utf8');

	await syncProjectOutputs(root);
	expect(await listOutputs()).toEqual([`${project.id}.csv`]);
});

it('reuses SumUp fee category, payment mode guessing, and exclusion rules on import', async () => {
	const project = await createProject({ name: 'Sales' }, root);
	const sumup = await createAccount({ name: 'SumUp', source: 'csv', csv_format: 'sumup' }, root);

	const parsed = parseCsvStatement(sumupSample, 'sumup');
	const feeTx = parsed.transactions.find((tx) => tx.record_type === 'fee')!;
	const cancelledTx = parsed.transactions.find((tx) => tx.excluded)!;

	// Pre-write annotations before import so importCsvFile itself populates outputs/projects/sales.csv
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

	const committed = (await git(root, ['show', `HEAD:outputs/projects/${project.id}.csv`])).stdout;
	expect(committed).toContain(feeTx.id);
	expect(committed).toContain(',Frais bancaires,');
	expect(committed).not.toContain(cancelledTx.id);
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
