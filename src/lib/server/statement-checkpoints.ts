import { createHash } from 'node:crypto';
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
