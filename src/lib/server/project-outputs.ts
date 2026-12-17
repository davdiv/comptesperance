import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AccountSource } from '#lib/types.ts';
import { summarizeProjectAllocations } from '#lib/server/balances.ts';
import { discardTempDatabase, finalizeTempDatabase, openTempDatabase } from '#lib/server/cache.ts';
import { commitAll, commitPaths, hasUncommittedChangesOutside } from '#lib/server/git.ts';
import {
	getProjectDetails,
	listAccountsWithTotals,
	listProjectsWithTotals,
	listTransactions
} from '#lib/server/queries.ts';
import { readTextFile, removeFile, safeJoin, writeTextFileAtomic } from '#lib/server/store.ts';

export const PROJECT_CSV_COLUMNS = [
	'date',
	'account_id',
	'transaction_id',
	'allocated_eur',
	'transaction_eur',
	'label',
	'description',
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
	'description',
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
	description: string;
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
	description: string;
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
	await withRepoWriteLock(root, async () => {
		const handle = await openTempDatabase(root);
		try {
			await regenerateOutputsFromDb(root, handle.db);
		} finally {
			await discardTempDatabase(handle);
		}
	});
}

export async function commitWithProjectOutputs(root: string, message: string): Promise<boolean> {
	return withRepoWriteLock(root, async () => {
		const handle = await openTempDatabase(root);
		try {
			await regenerateOutputsFromDb(root, handle.db);
			const committed = await commitAll(root, message);
			await finalizeTempDatabase(handle, root);
			return committed;
		} catch (error) {
			await discardTempDatabase(handle);
			throw error;
		}
	});
}

export async function syncOutputsOnStartup(root: string): Promise<boolean> {
	return withRepoWriteLock(root, async () => {
		if (await hasUncommittedChangesOutside(root, ['outputs'])) {
			return false;
		}
		const handle = await openTempDatabase(root);
		try {
			await regenerateOutputsFromDb(root, handle.db);
			const committed = await commitPaths(root, ['outputs'], 'data: sync CSV outputs');
			await finalizeTempDatabase(handle, root);
			return committed;
		} catch (error) {
			await discardTempDatabase(handle);
			throw error;
		}
	});
}

export function formatCentsEur(cents: number): string {
	const rounded = Math.round(cents);
	if (rounded === 0) return '0.00';
	const sign = rounded < 0 ? '-' : '';
	const abs = Math.abs(rounded);
	return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function renderProjectCsv(rows: ProjectCsvRow[], totalCents?: number): string {
	const sorted = [...rows].sort(compareProjectCsvRows);
	const balanceCents =
		totalCents ??
		summarizeProjectAllocations(
			sorted.map((row) => ({
				amount_cents: row.allocated_cents,
				transfer: Boolean(row.transfer_id)
			}))
		).total_cents;
	const balanceLine = [
		'',
		'',
		'',
		formatCentsEur(balanceCents),
		'',
		'BALANCE',
		'',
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
				row.description,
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
				row.description,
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
	if (!/[",\r\n]/.test(value)) return value;
	return `"${value.replaceAll('"', '""')}"`;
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

async function writeCsvIfChanged(filePath: string, content: string): Promise<void> {
	const currentContent = await readTextFile(filePath).catch(() => null);
	if (currentContent === content) return;
	await writeTextFileAtomic(filePath, content);
}

async function regenerateOutputsFromDb(root: string, db: DatabaseSync): Promise<void> {
	const projectOutputsDir = path.join(root, 'outputs', 'projects');
	const accountOutputsDir = path.join(root, 'outputs', 'accounts');
	const [accounts, projects, existingProjectFiles, existingAccountFiles] = await Promise.all([
		listAccountsWithTotals({}, db),
		listProjectsWithTotals({ excluded: '0' }, db),
		listExistingCsvFiles(projectOutputsDir),
		listExistingCsvFiles(accountOutputsDir)
	]);

	const expectedAccountFiles = new Set<string>();
	for (const account of accounts) {
		const fileName = `${account.account_id}.csv`;
		expectedAccountFiles.add(fileName);
		const { transactions } = await listTransactions(
			{
				account_id: account.account_id,
				excluded: '0',
				include_transfers: true,
				limit: Number.MAX_SAFE_INTEGER,
				offset: 0
			},
			db
		);
		const rows: AccountCsvRow[] = transactions.map((transaction) => ({
			date: transaction.date,
			transaction_id: transaction.id,
			amount_cents: transaction.amount_cents,
			label: transaction.label,
			description: transaction.description ?? '',
			third_party: transaction.third_party_name ?? transaction.third_party_id ?? '',
			category: transaction.category_name ?? transaction.category_id,
			payment_mode: transaction.payment_mode_name ?? transaction.payment_mode_id,
			source: transaction.source,
			transfer_id: transaction.transfer_id ?? '',
			notes: transaction.notes
		}));
		const content = renderAccountCsv(rows, {
			current_balance_cents: account.current_balance_cents,
			current_balance_date: account.current_balance_date
		});
		await writeCsvIfChanged(safeJoin(accountOutputsDir, fileName), content);
	}

	const expectedProjectFiles = new Set<string>();
	for (const project of projects) {
		const fileName = `${project.id}.csv`;
		expectedProjectFiles.add(fileName);
		const details = await getProjectDetails(
			project.id,
			{ excluded: '0', include_transfers: true },
			db
		);
		const rows: ProjectCsvRow[] = (details?.allocations ?? []).flatMap((allocation) => {
			const transaction = allocation.transaction;
			if (!transaction) return [];
			return [
				{
					date: transaction.date,
					account_id: allocation.account_id,
					transaction_id: allocation.transaction_id,
					allocated_cents: allocation.amount_cents,
					transaction_cents: transaction.amount_cents,
					label: transaction.label,
					description: transaction.description ?? '',
					third_party: transaction.third_party_name ?? transaction.third_party_id ?? '',
					category: transaction.category_name ?? transaction.category_id,
					payment_mode: transaction.payment_mode_name ?? transaction.payment_mode_id,
					source: transaction.source,
					transfer_id: transaction.transfer_id ?? '',
					note: allocation.note ?? ''
				}
			];
		});
		const content = renderProjectCsv(rows, details?.total_cents ?? 0);
		await writeCsvIfChanged(safeJoin(projectOutputsDir, fileName), content);
	}

	for (const fileName of existingProjectFiles) {
		if (!expectedProjectFiles.has(fileName)) {
			await removeFile(safeJoin(projectOutputsDir, fileName));
		}
	}

	for (const fileName of existingAccountFiles) {
		if (!expectedAccountFiles.has(fileName)) {
			await removeFile(safeJoin(accountOutputsDir, fileName));
		}
	}
}
