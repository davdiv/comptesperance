import type { DatabaseSync } from 'node:sqlite';
import { transactionWhere, visiblePage } from './transaction-filters';
import { pagination } from '#lib/pagination.ts';
import { pendingReplacementDistance } from '#lib/server/pending-transactions.ts';
import type { TransactionFilters } from '#lib/transaction-filters.ts';
export type { TransactionFilters } from '#lib/transaction-filters.ts';
import { summarizeTransferGroup } from './transfer-groups';
import { summarizeProjectBudget, type BudgetSummary } from '#lib/project-budget.ts';
import type {
	AccountSource,
	AccountTotals,
	CachedTransaction,
	Category,
	Project,
	BalanceCheckpoint,
	ClassificationField,
	FieldSource
} from '#lib/types.ts';
import { calculateBalance, summarizeProjectAllocations, type BalanceResult } from './balances';
import { getDatabase } from './cache';
import { listDocuments } from './repository';

export interface AccountWithTotals extends AccountTotals, BalanceResult {
	name: string;
	notes?: string;
	source: AccountSource;
	reference_checkpoint?: string;
}

export interface TransactionView extends CachedTransaction {
	is_pending: boolean;
	sources: Record<ClassificationField, FieldSource>;
	allocation_details: (CachedTransaction['allocations'][number] & {
		project_name: string | null;
	})[];
	third_party_name: string | null;
	category_name: string | null;
	payment_mode_name: string | null;
}

export interface ProjectAllocationView {
	project_id: string;
	account_id: string;
	account_name: string | null;
	transaction_id: string;
	amount_cents: number;
	note: string | null;
	transaction: TransactionView | null;
}

export interface ProjectDetails {
	project: Project & { budgets: Record<string, number> };
	total_cents: number;
	incoming_cents: number;
	outgoing_cents: number;
	transfer_cents: number;
	transaction_count: number;
	hidden_transfer_count: number;
	by_account: {
		account_id: string;
		account_name: string | null;
		amount_cents: number;
		incoming_cents: number;
		outgoing_cents: number;
		transfer_cents: number;
		count: number;
	}[];
	allocations: ProjectAllocationView[];
	budget: BudgetSummary;
}

export interface ThirdPartyWithCounts {
	id: string;
	name: string;
	names: string[];
	emails: string[];
	automatic: boolean;
	transaction_count: number;
	total_cents: number;
}

export interface IssueRow {
	id: number;
	account_id: string | null;
	source_file: string | null;
	message: string;
}

function parseJsonArray<T>(value: unknown): T[] {
	try {
		const parsed = JSON.parse(String(value ?? '[]')) as unknown;
		return Array.isArray(parsed) ? (parsed as T[]) : [];
	} catch {
		return [];
	}
}

function parseJsonObject<T>(value: unknown): T {
	try {
		const parsed = JSON.parse(String(value ?? '{}')) as unknown;
		return parsed && typeof parsed === 'object' ? (parsed as T) : ({} as T);
	} catch {
		return {} as T;
	}
}

function stringOrNull(value: unknown): string | null {
	return value === null || value === undefined || value === '' ? null : String(value);
}

function transactionFromRow(row: Record<string, unknown>): TransactionView {
	return {
		account_id: String(row.account_id),
		id: String(row.id),
		date: String(row.date),
		value_date: stringOrNull(row.value_date) ?? undefined,
		amount_cents: Number(row.amount_cents),
		label: String(row.label ?? ''),
		description: stringOrNull(row.description) ?? undefined,
		record_type: String(row.record_type),
		status: stringOrNull(row.status) ?? undefined,
		raw: parseJsonArray<string>(row.raw_json),
		attributes: parseJsonObject<Record<string, string>>(row.attributes_json),
		source: row.source as AccountSource,
		is_pending: row.source === 'manual' && row.account_source === 'csv',
		source_files: parseJsonArray<string>(row.source_files_json),
		third_party_id: stringOrNull(row.third_party_id),
		email: stringOrNull(row.email),
		notes: String(row.notes ?? ''),
		category_id: String(row.category_id ?? ''),
		sources: parseJsonObject(row.sources_json),
		payment_mode_id: String(row.payment_mode_id ?? ''),
		allocations: parseJsonArray(row.allocations_json),
		allocation_details: parseJsonArray(row.named_allocations_json),
		category_name: stringOrNull(row.category_name),
		payment_mode_name: stringOrNull(row.payment_mode_name),
		transfer_id: stringOrNull(row.transfer_id),
		evidence: parseJsonArray<string>(row.evidence_json),
		excluded: Number(row.excluded) === 1,
		third_party_name: stringOrNull(row.third_party_name)
	};
}

const TRANSACTION_SELECT = `
	SELECT t.*, a.source AS account_source, tp.name AS third_party_name, c.name AS category_name, pm.name AS payment_mode_name,
  (SELECT json_group_array(json_object('project_id', pa.project_id, 'amount_cents', pa.amount_cents, 'note', pa.note, 'project_name', p.name))
   FROM project_allocations pa LEFT JOIN projects p ON p.id = pa.project_id
   WHERE pa.account_id = t.account_id AND pa.transaction_id = t.id) AS named_allocations_json
	FROM transactions t
	LEFT JOIN accounts a ON a.id = t.account_id
	LEFT JOIN third_parties tp ON tp.id = t.third_party_id
	LEFT JOIN categories c ON c.id = t.category_id
	LEFT JOIN payment_modes pm ON pm.id = t.payment_mode_id
`;

const NON_TRANSFER_CONDITION = 't.transfer_id IS NULL';

export async function listAccountsWithTotals(
	filters: TransactionFilters = {},
	db?: DatabaseSync
): Promise<AccountWithTotals[]> {
	const database = db ?? (await getDatabase());
	const { where, params } = transactionWhere(filters);
	const rows = database
		.prepare(
			`SELECT
				a.id, a.name, a.notes, a.source, a.reference_checkpoint,
				COALESCE(SUM(CASE WHEN t.excluded = 0 AND t.amount_cents > 0 THEN t.amount_cents ELSE 0 END), 0) AS incoming_cents,
				COALESCE(SUM(CASE WHEN t.excluded = 0 AND t.amount_cents < 0 THEN t.amount_cents ELSE 0 END), 0) AS outgoing_cents,
				COUNT(t.id) AS transaction_count
			FROM accounts a
			LEFT JOIN transactions t ON t.account_id = a.id
 ${where.length ? `AND (t.account_id,t.id) IN (SELECT t.account_id,t.id FROM transactions t LEFT JOIN accounts a ON a.id=t.account_id LEFT JOIN third_parties tp ON tp.id=t.third_party_id LEFT JOIN categories c ON c.id=t.category_id LEFT JOIN payment_modes pm ON pm.id=t.payment_mode_id WHERE ${where.join(' AND ')})` : ''}
			GROUP BY a.id, a.name, a.notes, a.source
			ORDER BY a.name`
		)
		.all(...params) as Record<string, unknown>[];
	const checkpointQuery = database.prepare(
		'SELECT * FROM balance_checkpoints WHERE account_id = ?'
	);
	const transactionQuery = database.prepare(
		'SELECT date, amount_cents FROM transactions WHERE account_id = ? AND excluded = 0'
	);
	return rows.map((row) => {
		const checkpoints = checkpointQuery
			.all(String(row.id))
			.map((checkpoint): BalanceCheckpoint => ({
				id: String(checkpoint.id),
				date: String(checkpoint.date),
				balance_cents: Number(checkpoint.balance_cents),
				source: checkpoint.source as BalanceCheckpoint['source'],
				note: stringOrNull(checkpoint.note) ?? undefined,
				statement_file: stringOrNull(checkpoint.statement_file) ?? undefined,
				ignored: Boolean(checkpoint.ignored)
			}));
		const transactions = transactionQuery.all(String(row.id)).map((transaction) => ({
			date: String(transaction.date),
			amount_cents: Number(transaction.amount_cents)
		}));
		const incoming = Number(row.incoming_cents);
		const outgoing = Number(row.outgoing_cents);
		const reference = stringOrNull(row.reference_checkpoint) ?? undefined;
		return {
			account_id: String(row.id),
			name: String(row.name),
			notes: stringOrNull(row.notes) ?? undefined,
			source: row.source as AccountSource,
			reference_checkpoint: reference,
			incoming_cents: incoming,
			outgoing_cents: outgoing,
			transaction_count: Number(row.transaction_count),
			...calculateBalance(checkpoints, transactions, reference)
		};
	});
}

export async function getAccountWithTotals(accountId: string): Promise<AccountWithTotals | null> {
	const accounts = await listAccountsWithTotals();
	return accounts.find((account) => account.account_id === accountId) ?? null;
}

export async function listTransactions(
	filters: TransactionFilters = {},
	db?: DatabaseSync
): Promise<{
	transactions: TransactionView[];
	total: number;
	total_cents: number;
	hidden_transfer_count: number;
	incoming_cents: number;
	outgoing_cents: number;
}> {
	const database = db ?? (await getDatabase());
	const { where, params } = transactionWhere(filters);

	const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
	const summary = database
		.prepare(
			`SELECT COUNT(*) AS count,
			 COALESCE(SUM(CASE WHEN t.transfer_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS transfer_count,
			 COALESCE(SUM(CASE WHEN t.excluded = 0 THEN MAX(t.amount_cents,0) ELSE 0 END),0) AS incoming_cents,
 COALESCE(SUM(CASE WHEN t.excluded = 0 THEN MIN(t.amount_cents,0) ELSE 0 END),0) AS outgoing_cents,
 COALESCE(SUM(CASE WHEN t.excluded = 0 THEN t.amount_cents ELSE 0 END), 0) AS total_cents FROM transactions t
					 LEFT JOIN accounts a ON a.id = t.account_id
					 LEFT JOIN third_parties tp ON tp.id = t.third_party_id
					 LEFT JOIN categories c ON c.id = t.category_id
					 LEFT JOIN payment_modes pm ON pm.id = t.payment_mode_id ${whereSql}`
		)
		.get(...params) as {
		count: number;
		total_cents: number;
		transfer_count: number;
		incoming_cents: number;
		outgoing_cents: number;
	};
	const rowWhere = filters.include_transfers ? where : [...where, NON_TRANSFER_CONDITION];
	const rowWhereSql = rowWhere.length ? `WHERE ${rowWhere.join(' AND ')}` : '';
	const { limit, offset } = pagination(
		Number(summary.count) - (filters.include_transfers ? 0 : Number(summary.transfer_count)),
		filters
	);
	const rows = database
		.prepare(
			`${TRANSACTION_SELECT} ${rowWhereSql} ORDER BY t.date DESC, t.account_id, t.id LIMIT ? OFFSET ?`
		)
		.all(...params, limit, offset) as Record<string, unknown>[];
	return {
		transactions: rows.map(transactionFromRow),
		total: Number(summary.count),
		total_cents: Number(summary.total_cents),
		incoming_cents: Number(summary.incoming_cents),
		outgoing_cents: Number(summary.outgoing_cents),
		hidden_transfer_count: filters.include_transfers ? 0 : Number(summary.transfer_count)
	};
}

export async function getTransaction(
	accountId: string,
	transactionId: string
): Promise<TransactionView | null> {
	const db = await getDatabase();
	const row = db
		.prepare(`${TRANSACTION_SELECT} WHERE t.account_id = ? AND t.id = ?`)
		.get(accountId, transactionId) as Record<string, unknown> | undefined;
	return row ? transactionFromRow(row) : null;
}

export async function listTransactionCandidates(
	accountId?: string,
	limit = 500
): Promise<TransactionView[]> {
	const result = await listTransactions({
		account_id: accountId,
		include_transfers: true,
		limit: Math.min(Math.max(limit, 1), 1000),
		offset: 0
	});
	return result.transactions;
}

export async function listPendingReplacementCandidates(pending: TransactionView) {
	if (!pending.is_pending) return [];
	const db = await getDatabase();
	const rows = db
		.prepare(
			`SELECT id, date, label, description, amount_cents, transfer_id FROM transactions
			 WHERE account_id = ? AND source = 'csv' AND amount_cents = ? ORDER BY date DESC, id`
		)
		.all(pending.account_id, pending.amount_cents);
	return rows
		.flatMap((row) => {
			const bank = {
				id: String(row.id),
				date: String(row.date),
				label: String(row.label),
				description: stringOrNull(row.description),
				amount_cents: Number(row.amount_cents),
				transfer_id: stringOrNull(row.transfer_id)
			};
			const distance = pendingReplacementDistance(pending, bank);
			return distance === null ? [] : [{ ...bank, distance }];
		})
		.sort((a, b) => a.distance - b.distance);
}

export async function listAmbiguousThirdPartyTransactions() {
	const db = await getDatabase();
	const rows = db
		.prepare(
			`SELECT t.account_id, a.name AS account_name, t.id, t.label, t.description, t.date,
				json_extract(t.sources_json, '$.third_party_id.party_ids') AS party_ids
			FROM transactions t
			JOIN accounts a ON a.id = t.account_id
			WHERE json_extract(t.sources_json, '$.third_party_id.source') = 'ambiguous'
			ORDER BY t.date, t.account_id, t.id`
		)
		.all();
	return rows.map((row) => ({
		account_id: String(row.account_id),
		account_name: String(row.account_name),
		id: String(row.id),
		label: String(row.label),
		description: stringOrNull(row.description),
		date: String(row.date),
		party_ids: JSON.parse(String(row.party_ids ?? '[]')) as string[]
	}));
}

export async function listOverduePendingTransactions() {
	const db = await getDatabase();
	const rows = db
		.prepare(
			`WITH latest_bank_dates AS (
				SELECT account_id, MAX(substr(date, 1, 10)) AS date
				FROM transactions WHERE source = 'csv' GROUP BY account_id
			)
			SELECT t.account_id, a.name AS account_name, t.id, t.label, t.description, t.date
			FROM transactions t
			JOIN accounts a ON a.id = t.account_id
			JOIN latest_bank_dates bank ON bank.account_id = t.account_id
			WHERE a.source = 'csv' AND t.source = 'manual' AND substr(t.date, 1, 10) <= bank.date
			ORDER BY t.date, t.account_id, t.id`
		)
		.all();
	return rows.map((row) => ({
		account_id: String(row.account_id),
		account_name: String(row.account_name),
		id: String(row.id),
		label: String(row.label),
		description: stringOrNull(row.description),
		date: String(row.date)
	}));
}

export async function listProjectsWithTotals(
	filters: TransactionFilters = {},
	db?: DatabaseSync
): Promise<(Project & { total_cents: number; allocation_count: number })[]> {
	const database = db ?? (await getDatabase());
	const { where, params } = transactionWhere(filters);
	const projects = database
		.prepare(
			`SELECT p.*, COALESCE(SUM(pa.amount_cents), 0) AS total_cents, COUNT(pa.transaction_id) AS allocation_count
			FROM projects p
			LEFT JOIN project_allocations pa ON pa.project_id = p.id
				AND EXISTS (SELECT 1 FROM transactions t LEFT JOIN accounts a ON a.id=t.account_id LEFT JOIN third_parties tp ON tp.id=t.third_party_id LEFT JOIN categories c ON c.id=t.category_id LEFT JOIN payment_modes pm ON pm.id=t.payment_mode_id
 WHERE t.account_id=pa.account_id AND t.id=pa.transaction_id ${where.length ? ' AND ' + where.join(' AND ') : ''} )
			GROUP BY p.id
			ORDER BY p.name`
		)
		.all(...params) as Record<string, unknown>[];
	return projects.map((row) => ({
		id: String(row.id),
		name: String(row.name),
		description: stringOrNull(row.description) ?? undefined,
		total_cents: Number(row.total_cents),
		allocation_count: Number(row.allocation_count)
	}));
}

async function matchingTransactions(filters: TransactionFilters, db?: DatabaseSync) {
	const database = db ?? (await getDatabase());
	const { where, params } = transactionWhere(filters);
	return (
		database
			.prepare(
				TRANSACTION_SELECT +
					(where.length ? ' WHERE ' + where.join(' AND ') : '') +
					' ORDER BY t.date DESC,t.account_id,t.id'
			)
			.all(...params) as Record<string, unknown>[]
	).map(transactionFromRow);
}
export async function getProjectDetails(
	projectId: string,
	options: boolean | TransactionFilters = false,
	db?: DatabaseSync
): Promise<ProjectDetails | null> {
	const database = db ?? (await getDatabase());
	const row = database.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
	if (!row) return null;
	const { budgets_json, ...fields } = row;
	const project = {
		...fields,
		budgets: parseJsonObject<Record<string, number>>(budgets_json)
	} as unknown as ProjectDetails['project'];
	const filters = typeof options === 'boolean' ? { include_transfers: options } : options;
	const transactions = await matchingTransactions({ ...filters, project_id: projectId }, database);
	const budgetAllocations = (items: TransactionView[]) =>
		items.map((transaction) => ({
			amount_cents: transaction.allocation_details.find((a) => a.project_id === projectId)!
				.amount_cents,
			category_id: transaction.category_id,
			transfer: !!transaction.transfer_id
		}));
	const categories = (
		database.prepare('SELECT id, name, kind, archived FROM categories ORDER BY rowid').all() as {
			id: string;
			name: string;
			kind: Category['kind'];
			archived: number;
		}[]
	).map((category) => ({ ...category, archived: !!category.archived }));
	const names = new Map(
		(database.prepare('SELECT id,name FROM accounts').all() as { id: string; name: string }[]).map(
			(a) => [a.id, a.name]
		)
	);
	const allocations: ProjectAllocationView[] = transactions.map((transaction) => {
		const allocation = transaction.allocation_details.find((a) => a.project_id === projectId)!;
		return {
			...allocation,
			account_id: transaction.account_id,
			account_name: names.get(transaction.account_id) ?? null,
			transaction_id: transaction.id,
			note: allocation.note ?? null,
			transaction
		};
	});
	const byAccount = new Map<string, ProjectDetails['by_account'][number]>();
	for (const allocation of allocations) {
		const account = byAccount.get(allocation.account_id) ?? {
			account_id: allocation.account_id,
			account_name: allocation.account_name,
			amount_cents: 0,
			incoming_cents: 0,
			outgoing_cents: 0,
			transfer_cents: 0,
			count: 0
		};
		account.amount_cents += allocation.amount_cents;
		if (allocation.transaction?.transfer_id) account.transfer_cents += allocation.amount_cents;
		else {
			account.incoming_cents += Math.max(allocation.amount_cents, 0);
			account.outgoing_cents += Math.min(allocation.amount_cents, 0);
		}
		account.count++;
		byAccount.set(allocation.account_id, account);
	}
	const page = visiblePage(allocations, filters, (a) => !!a.transaction?.transfer_id);
	const totals = summarizeProjectAllocations(
		allocations.map((allocation) => ({
			amount_cents: allocation.amount_cents,
			transfer: Boolean(allocation.transaction?.transfer_id)
		}))
	);
	return {
		project,
		...totals,
		transaction_count: allocations.length,
		hidden_transfer_count: page.hidden_transfer_count,
		by_account: [...byAccount.values()]
			.filter((a) => a.incoming_cents !== 0 || a.outgoing_cents !== 0 || a.transfer_cents !== 0)
			.sort((a, b) =>
				(a.account_name ?? a.account_id).localeCompare(b.account_name ?? b.account_id)
			),
		allocations: page.rows,
		budget: summarizeProjectBudget(
			categories,
			project.budgets,
			budgetAllocations(transactions),
			budgetAllocations(await matchingTransactions({ project_id: projectId }, database))
		)
	};
}

export async function listThirdPartiesWithCounts(
	filters: TransactionFilters = {}
): Promise<ThirdPartyWithCounts[]> {
	const db = await getDatabase();
	const { where, params } = transactionWhere(filters);
	const hasTransactionFilter = where.length > 0;
	const txWhere =
		hasTransactionFilter && !filters.include_transfers ? [...where, NON_TRANSFER_CONDITION] : where;
	const join = hasTransactionFilter
		? `INNER JOIN (
				SELECT t.third_party_id, t.id, t.excluded, t.amount_cents
				FROM transactions t
				LEFT JOIN accounts a ON a.id = t.account_id
				LEFT JOIN third_parties tp ON tp.id = t.third_party_id
				LEFT JOIN categories c ON c.id = t.category_id
				LEFT JOIN payment_modes pm ON pm.id = t.payment_mode_id
				WHERE ${txWhere.join(' AND ')}
			) t ON t.third_party_id = tp.id`
		: filters.include_transfers === false
			? `LEFT JOIN transactions t ON t.third_party_id = tp.id AND ${NON_TRANSFER_CONDITION}`
			: 'LEFT JOIN transactions t ON t.third_party_id = tp.id';
	const rows = db
		.prepare(
			`SELECT tp.id, tp.name, tp.names_json, tp.emails_json, tp.automatic,
				COUNT(t.id) AS transaction_count,
				COALESCE(SUM(CASE WHEN t.excluded = 0 THEN t.amount_cents ELSE 0 END), 0) AS total_cents
			FROM third_parties tp
			${join}
			GROUP BY tp.id
			ORDER BY tp.name`
		)
		.all(...params) as Record<string, unknown>[];
	return rows.map((row) => ({
		id: String(row.id),
		name: String(row.name),
		names: parseJsonArray<string>(row.names_json),
		emails: parseJsonArray<string>(row.emails_json),
		automatic: Number(row.automatic) === 1,
		transaction_count: Number(row.transaction_count),
		total_cents: -Number(row.total_cents) || 0
	}));
}

export async function getThirdParty(id: string): Promise<ThirdPartyWithCounts | null> {
	return (await listThirdPartiesWithCounts()).find((party) => party.id === id) ?? null;
}

export async function getUnallocatedDetails(options: boolean | TransactionFilters = false) {
	const db = await getDatabase();
	const filters = typeof options === 'boolean' ? { include_transfers: options } : options;
	const projectIds = new Set(
		(db.prepare('SELECT id FROM projects').all() as { id: string }[]).map((p) => p.id)
	);
	const transactions = (
		await matchingTransactions({
			...filters,
			excluded: '0',
			project_id: undefined,
			allocation_status: undefined
		})
	)
		.map((transaction) => ({
			...transaction,
			unallocated_cents:
				transaction.amount_cents -
				transaction.allocation_details
					.filter((a) => projectIds.has(a.project_id))
					.reduce((sum, a) => sum + a.amount_cents, 0)
		}))
		.filter((t) => t.unallocated_cents !== 0);
	const names = new Map(
		(db.prepare('SELECT id,name FROM accounts').all() as { id: string; name: string }[]).map(
			(a) => [a.id, a.name]
		)
	);
	const byAccount = new Map<
		string,
		{
			account_id: string;
			account_name: string;
			amount_cents: number;
			incoming_cents: number;
			outgoing_cents: number;
			transfer_cents: number;
			count: number;
		}
	>();
	for (const transaction of transactions) {
		const account = byAccount.get(transaction.account_id) ?? {
			account_id: transaction.account_id,
			account_name: names.get(transaction.account_id) ?? transaction.account_id,
			amount_cents: 0,
			incoming_cents: 0,
			outgoing_cents: 0,
			transfer_cents: 0,
			count: 0
		};
		account.amount_cents += transaction.unallocated_cents;
		if (transaction.transfer_id) account.transfer_cents += transaction.unallocated_cents;
		else {
			account.incoming_cents += Math.max(transaction.unallocated_cents, 0);
			account.outgoing_cents += Math.min(transaction.unallocated_cents, 0);
		}
		account.count++;
		byAccount.set(account.account_id, account);
	}
	const page = visiblePage(transactions, filters, (t) => !!t.transfer_id);
	return {
		incoming_cents: transactions.reduce(
			(sum, t) => sum + (t.transfer_id ? 0 : Math.max(t.unallocated_cents, 0)),
			0
		),
		outgoing_cents: transactions.reduce(
			(sum, t) => sum + (t.transfer_id ? 0 : Math.min(t.unallocated_cents, 0)),
			0
		),
		transfer_cents: transactions.reduce(
			(sum, t) => sum + (t.transfer_id ? t.unallocated_cents : 0),
			0
		),
		total_cents: transactions.reduce((sum, t) => sum + t.unallocated_cents, 0),
		transaction_count: transactions.length,
		hidden_transfer_count: page.hidden_transfer_count,
		by_account: [...byAccount.values()]
			.filter((a) => a.incoming_cents !== 0 || a.outgoing_cents !== 0 || a.transfer_cents !== 0)
			.sort((a, b) => a.account_name.localeCompare(b.account_name)),
		transactions: page.rows.map((t) => ({
			...t,
			account_name: names.get(t.account_id) ?? t.account_id
		}))
	};
}

export async function listThirdPartyTransactions(
	thirdPartyId: string,
	includeTransfers = false
): Promise<TransactionView[]> {
	const result = await listTransactions({
		third_party_id: thirdPartyId,
		include_transfers: includeTransfers,
		limit: 1000
	});
	return result.transactions;
}

export async function listIssues(accountId?: string): Promise<IssueRow[]> {
	const db = await getDatabase();
	const rows = accountId
		? (db
				.prepare('SELECT * FROM issues WHERE account_id = ? ORDER BY id DESC')
				.all(accountId) as Record<string, unknown>[])
		: (db.prepare('SELECT * FROM issues ORDER BY id DESC').all() as Record<string, unknown>[]);
	return rows.map((row) => ({
		id: Number(row.id),
		account_id: stringOrNull(row.account_id),
		source_file: stringOrNull(row.source_file),
		message: String(row.message)
	}));
}
export async function listDocumentsWithLinks() {
	const [documents, db] = await Promise.all([listDocuments(), getDatabase()]);
	const rows = db
		.prepare(
			`SELECT t.account_id, t.id, t.label, t.description, t.date, t.amount_cents, a.name AS account_name, e.value AS document_path
 FROM transactions t
 JOIN accounts a ON a.id = t.account_id
 JOIN json_each(t.evidence_json) e
 ORDER BY t.date DESC, t.account_id, t.id`
		)
		.all() as Record<string, unknown>[];
	return documents.map((document) => ({
		...document,
		transactions: rows
			.filter((row) => row.document_path === document.path)
			.map((row) => ({
				account_id: String(row.account_id),
				id: String(row.id),
				label: String(row.label || row.id),
				description: stringOrNull(row.description),
				date: String(row.date),
				amount_cents: Number(row.amount_cents),
				account_name: String(row.account_name)
			}))
	}));
}

export async function listTransferPool(): Promise<TransactionView[]> {
	const db = await getDatabase();
	return (
		db
			.prepare(
				TRANSACTION_SELECT +
					' WHERE t.transfer_id IS NULL AND t.excluded = 0 ORDER BY t.date DESC, t.account_id, t.id'
			)
			.all() as Record<string, unknown>[]
	).map(transactionFromRow);
}

export async function listTransferGroups() {
	const db = await getDatabase();
	const rows = db
		.prepare(
			TRANSACTION_SELECT +
				" WHERE t.transfer_id IS NOT NULL AND t.transfer_id != '' ORDER BY t.date, t.account_id, t.id"
		)
		.all() as Record<string, unknown>[];
	const groups = new Map<string, TransactionView[]>();
	for (const row of rows) {
		const item = transactionFromRow(row);
		const members = groups.get(item.transfer_id!) ?? [];
		members.push(item);
		groups.set(item.transfer_id!, members);
	}
	return [...groups].map(([id, members]) => summarizeTransferGroup(id, members));
}

export async function listDistinctRecordTypes(): Promise<string[]> {
	const db = await getDatabase();
	const rows = db
		.prepare(
			"SELECT DISTINCT record_type FROM transactions WHERE COALESCE(record_type, '') != '' ORDER BY record_type"
		)
		.all() as { record_type: string }[];
	return rows.map((row) => row.record_type);
}
