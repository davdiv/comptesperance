import { createHash } from 'node:crypto';
import path from 'node:path';
import type { BalanceCheckpoint, DateFormat, ParsedTransaction } from '#lib/types.ts';
import {
	detectCsvFormat,
	parseCsvStatement,
	type CsvFormat,
	type ParsedCsvStatement
} from '#lib/server/csv/index.ts';
import { listFilesRecursive, readTextFile, safeJoin } from '#lib/server/store.ts';

export const STATEMENT_CHECKPOINT_PREFIX = 'statement:';

export function statementCheckpointKey(content: string): string {
	return createHash('sha256').update(content).digest('hex');
}

/** Exports are stored as `.csv`, Stripe API sync snapshots as `.json`. */
export const STATEMENT_FILE = /\.(csv|json)$/i;

export function listCsvStatements(accountDir: string): Promise<string[]> {
	return listFilesRecursive(path.join(accountDir, 'statements'), (name) =>
		STATEMENT_FILE.test(name)
	);
}

export interface StatementTransaction {
	transaction: ParsedTransaction;
	sourceFiles: Set<string>;
	fileDate: string;
	format: CsvFormat;
}

export function statementFileDate(file: string): string {
	return /^\d{4}-\d{2}-\d{2}(T\d{6})?/.exec(path.basename(file))?.[0] ?? '';
}

/** The first version of an id wins, except Stripe/HelloAsso rows, where the latest-dated file wins. */
export function mergeStatementTransactions(
	byId: Map<string, StatementTransaction>,
	file: string,
	format: CsvFormat,
	transactions: ParsedTransaction[]
): void {
	const fileDate = statementFileDate(file);
	for (const transaction of transactions) {
		const existing = byId.get(transaction.id);
		if (!existing) {
			byId.set(transaction.id, { transaction, sourceFiles: new Set([file]), fileDate, format });
			continue;
		}
		existing.sourceFiles.add(file);
		if ((format === 'stripe' || format === 'helloasso') && fileDate > existing.fileDate) {
			existing.transaction = transaction;
			existing.fileDate = fileDate;
			existing.format = format;
		}
	}
}

export interface StatementRows {
	file: string;
	format: CsvFormat;
	transactions: ParsedTransaction[];
}

export async function readStatementRows(
	accountDir: string,
	dateFormats: Record<string, DateFormat> = {}
): Promise<StatementRows[]> {
	const statements: StatementRows[] = [];
	for (const file of await listCsvStatements(accountDir)) {
		try {
			const content = await readTextFile(safeJoin(accountDir, 'statements', file));
			const format = detectCsvFormat(content);
			if (!format) continue;
			const { transactions } = parseCsvStatement(content, format, {
				dateFormat: dateFormats[file]
			});
			statements.push({ file, format, transactions });
		} catch {
			// Unreadable statements are reported by the cache rebuild.
		}
	}
	return statements;
}

/** Merges statements in file name order, like the cache rebuild. */
export function mergeStatementRows(statements: StatementRows[]): Map<string, StatementTransaction> {
	const byId = new Map<string, StatementTransaction>();
	for (const { file, format, transactions } of [...statements].sort((a, b) =>
		a.file < b.file ? -1 : a.file > b.file ? 1 : 0
	))
		mergeStatementTransactions(byId, file, format, transactions);
	return byId;
}

export function parseCcpStatement(
	content: string,
	dateFormat?: DateFormat
): ParsedCsvStatement | undefined {
	if (detectCsvFormat(content) === 'ccp') return parseCsvStatement(content, 'ccp', { dateFormat });
}

export function getStatementCheckpoint(parsed?: ParsedCsvStatement) {
	if (parsed?.format !== 'ccp') return undefined;
	const account = parsed.account;
	if (!account?.statement_date || account.closing_balance_cents === null) return undefined;
	return { date: account.statement_date, balance_cents: account.closing_balance_cents };
}

export function toStatementBalanceCheckpoint(
	parsed: ParsedCsvStatement | undefined,
	name: string,
	content: string,
	ignoredKeys?: string[]
): BalanceCheckpoint | undefined {
	const checkpoint = getStatementCheckpoint(parsed);
	if (!checkpoint) return undefined;
	return {
		...checkpoint,
		id: STATEMENT_CHECKPOINT_PREFIX + name,
		source: 'statement',
		statement_file: name,
		ignored: ignoredKeys?.includes(statementCheckpointKey(content)) ?? false
	};
}
