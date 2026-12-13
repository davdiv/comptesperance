import { createHash } from 'node:crypto';
import path from 'node:path';
import type { BalanceCheckpoint, CcpDateFormat } from '#lib/types.ts';
import {
	detectCsvFormat,
	parseCsvStatement,
	type ParsedCsvStatement
} from '#lib/server/csv/index.ts';
import { listFilesRecursive } from '#lib/server/store.ts';

export const STATEMENT_CHECKPOINT_PREFIX = 'statement:';

export function statementCheckpointKey(content: string): string {
	return createHash('sha256').update(content).digest('hex');
}

export function listCsvStatements(accountDir: string): Promise<string[]> {
	return listFilesRecursive(path.join(accountDir, 'statements'), (name) =>
		name.toLowerCase().endsWith('.csv')
	);
}

export function parseCcpStatement(
	content: string,
	ccpDateFormat?: CcpDateFormat
): ParsedCsvStatement | undefined {
	if (detectCsvFormat(content) === 'ccp')
		return parseCsvStatement(content, 'ccp', { ccpDateFormat });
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
