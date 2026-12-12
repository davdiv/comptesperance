import { createHash } from 'node:crypto';
import type { BalanceCheckpoint } from '#lib/types.ts';
import type { ParsedCsvStatement } from '#lib/server/csv/index.ts';

export const STATEMENT_CHECKPOINT_PREFIX = 'statement:';

export function statementCheckpointKey(content: string): string {
	return createHash('sha256').update(content).digest('hex');
}

export function getStatementCheckpoint(parsed: ParsedCsvStatement) {
	const account = parsed.account;
	if (parsed.format !== 'ccp' || !account?.statement_date || account.closing_balance_cents === null)
		return undefined;
	return { date: account.statement_date, balance_cents: account.closing_balance_cents };
}

export function toStatementBalanceCheckpoint(
	parsed: ParsedCsvStatement,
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
