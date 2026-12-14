import { m } from '#lib/paraglide/messages.js';
import type { AccountSource, CsvFormat } from './types';
import type { BudgetLine } from './project-budget';

export function accountSourceLabel(source: AccountSource): string {
	return source === 'csv' ? m.account_source_csv() : m.account_source_manual();
}

export const CSV_FORMAT_LABELS: Record<CsvFormat, string> = {
	ccp: 'CCP',
	sumup: 'SumUp',
	stripe: 'Stripe'
};

/** Formats whose statements let the user choose the date format. */
export const DATED_CSV_FORMATS: readonly CsvFormat[] = ['ccp', 'stripe'];

export function csvIdentifierLabel(format: CsvFormat): string {
	if (format === 'ccp') return m.account_ccp_number();
	return format === 'sumup' ? m.account_sumup_emails() : m.account_stripe_descriptors();
}

export function checkpointSourceLabel(source: 'statement' | 'manual'): string {
	return source === 'statement' ? m.checkpoint_statement() : m.checkpoint_manual();
}

export function budgetLineLabel(line: BudgetLine): string {
	if (line.type === 'transfers') return m.common_transfers();
	if (line.type === 'uncategorized') return m.category_none();
	return line.name ?? `${m.config_unknown()} (${line.category_id})`;
}
