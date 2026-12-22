import { m } from '#lib/paraglide/messages.js';
import type { AccountSource, CsvFormat } from './types';
import type { BudgetLine } from './project-budget';

export function accountSourceLabel(source: AccountSource): string {
	return source === 'csv' ? m.account_source_csv() : m.account_source_manual();
}

export const CSV_FORMAT_LABELS: Record<CsvFormat, string> = {
	ccp: 'CCP',
	sumup: 'SumUp',
	stripe: 'Stripe',
	helloasso: 'HelloAsso'
};

/** Formats whose statements let the user choose the date format. */
export const DATED_CSV_FORMATS: readonly CsvFormat[] = ['ccp', 'stripe'];

export function csvIdentifierLabel(format: CsvFormat): string {
	if (format === 'ccp') return m.account_ccp_number();
	if (format === 'sumup') return m.account_sumup_emails();
	if (format === 'helloasso') return m.account_helloasso_slugs();
	return m.account_stripe_descriptors();
}

export function checkpointSourceLabel(source: 'statement' | 'manual'): string {
	return source === 'statement' ? m.checkpoint_statement() : m.checkpoint_manual();
}

export function budgetLineLabel(line: BudgetLine): string {
	if (line.type === 'transfers') return m.common_transfers();
	if (line.type === 'uncategorized') return m.category_none();
	return line.name ?? `${m.config_unknown()} (${line.category_id})`;
}

type LabelledTransaction = { label?: string | null; description?: string | null };

/** Label shown for a transaction, falling back to its description. */
export function transactionLabel(tx: LabelledTransaction): string {
	return tx.label?.trim() || tx.description?.trim() || '—';
}

/** Description shown next to the label, since bank labels such as "VIREMENT" say little alone. */
export function transactionDetail(tx: LabelledTransaction): string | null {
	const description = tx.description?.trim();
	return description && description !== transactionLabel(tx) ? description : null;
}

/** Label and description on one line, for plain-text places such as select options. */
export function transactionText(tx: LabelledTransaction): string {
	return [transactionLabel(tx), transactionDetail(tx)].filter(Boolean).join(' · ');
}
