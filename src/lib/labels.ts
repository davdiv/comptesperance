import { m } from '#lib/paraglide/messages.js';
import type { AccountSource } from './types';
import type { BudgetLine } from './project-budget';

export function accountSourceLabel(source: AccountSource): string {
	return source === 'csv' ? m.account_source_csv() : m.account_source_manual();
}

export function checkpointSourceLabel(source: 'statement' | 'manual'): string {
	return source === 'statement' ? m.checkpoint_statement() : m.checkpoint_manual();
}

export function budgetLineLabel(line: BudgetLine): string {
	if (line.type === 'transfers') return m.common_transfers();
	if (line.type === 'uncategorized') return m.project_budget_uncategorized();
	return line.name ?? `${m.config_unknown()} (${line.category_id})`;
}
