import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { AccountSource, Category, PaymentMode } from '#lib/types.ts';
import {
	listProjectsInRoot,
	listStoredAccountsInRoot,
	listThirdPartiesInRoot,
	loadAccountData
} from '#lib/server/account-transactions.ts';
import { calculateBalance, summarizeProjectAllocations } from '#lib/server/balances.ts';
import { commitAll } from '#lib/server/git.ts';
import {
	readJsonFile,
	readTextFile,
	removeFile,
	safeJoin,
	writeTextFileAtomic
} from '#lib/server/store.ts';

export const PROJECT_CSV_COLUMNS = [
	'date',
	'account_id',
	'transaction_id',
	'allocated_eur',
	'transaction_eur',
	'label',
	'third_party',
	'category',
	'payment_mode',
	'source',
	'transfer_id',
	'note'
] as const;

export const ACCOUNT_CSV_COLUMNS = [
	'date',
	'transaction_id',
	'amount_eur',
	'label',
	'third_party',
	'category',
	'payment_mode',
	'source',
	'transfer_id',
	'notes'
] as const;

export interface ProjectCsvRow {
	date: string;
	account_id: string;
	transaction_id: string;
	allocated_cents: number;
	transaction_cents: number;
	label: string;
	third_party: string;
	category: string;
	payment_mode: string;
	source: AccountSource;
	transfer_id: string;
	note: string;
}

export interface AccountCsvRow {
	date: string;
	transaction_id: string;
	amount_cents: number;
	label: string;
	third_party: string;
	category: string;
	payment_mode: string;
	source: AccountSource;
	transfer_id: string;
	notes: string;
}

const repoWriteQueue = new Map<string, Promise<unknown>>();

export async function withRepoWriteLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
	const key = path.resolve(root);
	const pending = (repoWriteQueue.get(key)?.catch(() => undefined) ?? Promise.resolve()).then(fn);
	repoWriteQueue.set(key, pending);
	try {
		return await pending;
	} finally {
		if (repoWriteQueue.get(key) === pending) repoWriteQueue.delete(key);
	}
}

export async function syncProjectOutputs(root: string): Promise<void> {
	await withRepoWriteLock(root, () => regenerateOutputs(root));
}

export async function commitWithProjectOutputs(root: string, message: string): Promise<boolean> {
	return withRepoWriteLock(root, async () => {
		await regenerateOutputs(root);
		return commitAll(root, message);
	});
}

export function formatCentsEur(cents: number): string {
	const rounded = Math.round(cents);
	if (rounded === 0) return '0.00';
	const sign = rounded < 0 ? '-' : '';
	const abs = Math.abs(rounded);
	return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function renderProjectCsv(rows: ProjectCsvRow[]): string {
	const sorted = [...rows].sort(compareProjectCsvRows);
	const { total_cents } = summarizeProjectAllocations(
		sorted.map((row) => ({ amount_cents: row.allocated_cents, transfer: Boolean(row.transfer_id) }))
	);
	const balanceLine = [
		'',
		'',
		'',
		formatCentsEur(total_cents),
		'',
		'BALANCE',
		'',
		'',
		'',
		'',
		'',
		''
	]
		.map(csvCell)
		.join(',');
	const lines = [
		PROJECT_CSV_COLUMNS.join(','),
		balanceLine,
		...sorted.map((row) =>
			[
				row.date,
				row.account_id,
				row.transaction_id,
				formatCentsEur(row.allocated_cents),
				formatCentsEur(row.transaction_cents),
				row.label,
				row.third_party,
				row.category,
				row.payment_mode,
				row.source,
				row.transfer_id,
				row.note
			]
				.map(csvCell)
				.join(',')
		)
	];
	return `${lines.join('\n')}\n`;
}

export function renderAccountCsv(
	rows: AccountCsvRow[],
	balance: { current_balance_cents: number; current_balance_date: string | null }
): string {
	const sorted = [...rows].sort(compareAccountCsvRows);
	const balanceLine = [
		balance.current_balance_date ?? '',
		'',
		formatCentsEur(balance.current_balance_cents),
		'BALANCE',
		'',
		'',
		'',
		'',
		'',
		''
	]
		.map(csvCell)
		.join(',');
	const lines = [
		ACCOUNT_CSV_COLUMNS.join(','),
		balanceLine,
		...sorted.map((row) =>
			[
				row.date,
				row.transaction_id,
				formatCentsEur(row.amount_cents),
				row.label,
				row.third_party,
				row.category,
				row.payment_mode,
				row.source,
				row.transfer_id,
				row.notes
			]
				.map(csvCell)
				.join(',')
		)
	];
	return `${lines.join('\n')}\n`;
}

function compareProjectCsvRows(a: ProjectCsvRow, b: ProjectCsvRow): number {
	return (
		compareStrings(a.date, b.date) ||
		compareStrings(a.account_id, b.account_id) ||
		compareStrings(a.transaction_id, b.transaction_id)
	);
}

function compareAccountCsvRows(a: AccountCsvRow, b: AccountCsvRow): number {
	return compareStrings(a.date, b.date) || compareStrings(a.transaction_id, b.transaction_id);
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function csvCell(value: string): string {
	return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

async function listExistingCsvFiles(dir: string): Promise<string[]> {
	try {
		const entries = await readdir(dir, { withFileTypes: true });
		return entries
			.filter((entry) => entry.isFile() && entry.name.endsWith('.csv'))
			.map((entry) => entry.name);
	} catch {
		return [];
	}
}

async function writeCsvDirectory(
	dir: string,
	contentsByFile: Map<string, string>,
	existingFiles: string[]
): Promise<void> {
	for (const [fileName, nextContent] of contentsByFile) {
		const filePath = safeJoin(dir, fileName);
		const currentContent = await readTextFile(filePath).catch(() => null);
		if (currentContent !== nextContent) {
			await writeTextFileAtomic(filePath, nextContent);
		}
	}

	for (const file of existingFiles) {
		if (!contentsByFile.has(file)) {
			await removeFile(safeJoin(dir, file));
		}
	}
}

async function regenerateOutputs(root: string): Promise<void> {
	const projectOutputsDir = path.join(root, 'outputs', 'projects');
	const accountOutputsDir = path.join(root, 'outputs', 'accounts');
	const [projects, accounts, existingProjectFiles, existingAccountFiles] = await Promise.all([
		listProjectsInRoot(root),
		listStoredAccountsInRoot(root),
		listExistingCsvFiles(projectOutputsDir),
		listExistingCsvFiles(accountOutputsDir)
	]);

	if (projects.length === 0 && accounts.length === 0) {
		await Promise.all([
			...existingProjectFiles.map((file) => removeFile(safeJoin(projectOutputsDir, file))),
			...existingAccountFiles.map((file) => removeFile(safeJoin(accountOutputsDir, file)))
		]);
		return;
	}

	const [categories, paymentModes, thirdParties] = await Promise.all([
		readJsonFile<Category[]>(path.join(root, 'config/categories.json'), []),
		readJsonFile<PaymentMode[]>(path.join(root, 'config/payment-modes.json'), []),
		listThirdPartiesInRoot(root)
	]);

	const categoryNames = new Map(categories.map((category) => [category.id, category.name]));
	const paymentModeNames = new Map(paymentModes.map((mode) => [mode.id, mode.name]));
	const thirdPartyNames = new Map(thirdParties.map((party) => [party.id, party.name]));

	const rowsByProject = new Map<string, ProjectCsvRow[]>();
	for (const project of projects) {
		safeJoin(projectOutputsDir, `${project.id}.csv`);
		rowsByProject.set(project.id, []);
	}

	const accountCsvByFile = new Map<string, string>();
	for (const accountFile of accounts) {
		const accountFileName = `${accountFile.account.id}.csv`;
		safeJoin(accountOutputsDir, accountFileName);
		const { checkpoints, transactions } = await loadAccountData(accountFile, {
			categories,
			paymentModes
		});
		const balance = calculateBalance(checkpoints, transactions, accountFile.reference_checkpoint);
		const accountRows: AccountCsvRow[] = [];

		for (const transaction of transactions) {
			if (transaction.excluded) continue;
			const thirdParty = transaction.third_party_id
				? (thirdPartyNames.get(transaction.third_party_id) ?? transaction.third_party_id)
				: '';
			const category = transaction.category_id
				? (categoryNames.get(transaction.category_id) ?? transaction.category_id)
				: '';
			const paymentMode = transaction.payment_mode_id
				? (paymentModeNames.get(transaction.payment_mode_id) ?? transaction.payment_mode_id)
				: '';

			const transferId = transaction.transfer_id ?? '';

			accountRows.push({
				date: transaction.date,
				transaction_id: transaction.id,
				amount_cents: transaction.amount_cents,
				label: transaction.label,
				third_party: thirdParty,
				category,
				payment_mode: paymentMode,
				source: transaction.source,
				transfer_id: transferId,
				notes: transaction.notes
			});

			for (const allocation of transaction.allocations) {
				const rows = rowsByProject.get(allocation.project_id);
				if (!rows) continue;
				rows.push({
					date: transaction.date,
					account_id: transaction.account_id,
					transaction_id: transaction.id,
					allocated_cents: allocation.amount_cents,
					transaction_cents: transaction.amount_cents,
					label: transaction.label,
					third_party: thirdParty,
					category,
					payment_mode: paymentMode,
					source: transaction.source,
					transfer_id: transferId,
					note: allocation.note ?? ''
				});
			}
		}

		accountCsvByFile.set(accountFileName, renderAccountCsv(accountRows, balance));
	}

	const projectCsvByFile = new Map<string, string>();
	for (const [projectId, rows] of rowsByProject) {
		projectCsvByFile.set(`${projectId}.csv`, renderProjectCsv(rows));
	}

	await Promise.all([
		writeCsvDirectory(projectOutputsDir, projectCsvByFile, existingProjectFiles),
		writeCsvDirectory(accountOutputsDir, accountCsvByFile, existingAccountFiles)
	]);
}
