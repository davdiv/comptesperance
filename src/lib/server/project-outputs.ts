import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { AccountSource, Category, PaymentMode } from '#lib/types.ts';
import {
	listProjectsInRoot,
	listStoredAccountsInRoot,
	listThirdPartiesInRoot,
	loadAccountData
} from '#lib/server/account-transactions.ts';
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
	'note'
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
	note: string;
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
	await withRepoWriteLock(root, () => regenerateProjectOutputs(root));
}

export async function commitWithProjectOutputs(root: string, message: string): Promise<boolean> {
	return withRepoWriteLock(root, async () => {
		await regenerateProjectOutputs(root);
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
	const lines = [
		PROJECT_CSV_COLUMNS.join(','),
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
				row.note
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

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function csvCell(value: string): string {
	return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

async function listExistingCsvFiles(outputsDir: string): Promise<string[]> {
	try {
		const entries = await readdir(outputsDir, { withFileTypes: true });
		return entries
			.filter((entry) => entry.isFile() && entry.name.endsWith('.csv'))
			.map((entry) => entry.name);
	} catch {
		return [];
	}
}

async function regenerateProjectOutputs(root: string): Promise<void> {
	const outputsDir = path.join(root, 'outputs', 'projects');
	const [projects, existingCsvFiles] = await Promise.all([
		listProjectsInRoot(root),
		listExistingCsvFiles(outputsDir)
	]);

	if (projects.length === 0) {
		await Promise.all(existingCsvFiles.map((file) => removeFile(safeJoin(outputsDir, file))));
		return;
	}

	const [categories, paymentModes, thirdParties, accounts] = await Promise.all([
		readJsonFile<Category[]>(path.join(root, 'config/categories.json'), []),
		readJsonFile<PaymentMode[]>(path.join(root, 'config/payment-modes.json'), []),
		listThirdPartiesInRoot(root),
		listStoredAccountsInRoot(root)
	]);

	const categoryNames = new Map(categories.map((category) => [category.id, category.name]));
	const paymentModeNames = new Map(paymentModes.map((mode) => [mode.id, mode.name]));
	const thirdPartyNames = new Map(thirdParties.map((party) => [party.id, party.name]));

	const rowsByProject = new Map<string, ProjectCsvRow[]>();
	const expectedFiles = new Set<string>();
	for (const project of projects) {
		const fileName = `${project.id}.csv`;
		safeJoin(outputsDir, fileName);
		rowsByProject.set(project.id, []);
		expectedFiles.add(fileName);
	}

	for (const accountFile of accounts) {
		const { transactions } = await loadAccountData(accountFile, { categories, paymentModes });
		for (const transaction of transactions) {
			if (transaction.excluded) continue;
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
					third_party: transaction.third_party_id
						? (thirdPartyNames.get(transaction.third_party_id) ?? transaction.third_party_id)
						: '',
					category: transaction.category_id
						? (categoryNames.get(transaction.category_id) ?? transaction.category_id)
						: '',
					payment_mode: transaction.payment_mode_id
						? (paymentModeNames.get(transaction.payment_mode_id) ?? transaction.payment_mode_id)
						: '',
					source: transaction.source,
					note: allocation.note ?? ''
				});
			}
		}
	}

	for (const [projectId, rows] of rowsByProject) {
		const filePath = safeJoin(outputsDir, `${projectId}.csv`);
		const nextContent = renderProjectCsv(rows);
		const currentContent = await readTextFile(filePath).catch(() => null);
		if (currentContent !== nextContent) {
			await writeTextFileAtomic(filePath, nextContent);
		}
	}

	for (const file of existingCsvFiles) {
		if (!expectedFiles.has(file)) {
			await removeFile(safeJoin(outputsDir, file));
		}
	}
}
