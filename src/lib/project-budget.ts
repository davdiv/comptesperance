import type { Category } from '#lib/types.ts';

export interface BudgetAllocation {
	amount_cents: number;
	category_id: string;
	transfer: boolean;
}

export type BudgetLineType = 'category' | 'unknown' | 'uncategorized' | 'transfers';

export interface BudgetAmounts {
	budget_cents: number | null;
	amount_cents: number;
	total_cents: number;
}

export interface BudgetLine extends BudgetAmounts {
	type: BudgetLineType;
	category_id: string | null;
	name: string | null;
}

export interface BudgetSection extends BudgetAmounts {
	kind: Category['kind'] | null;
	lines: BudgetLine[];
}

export interface BudgetSummary extends BudgetAmounts {
	filtered: boolean;
	sections: BudgetSection[];
}

function totals(items: BudgetAmounts[]): BudgetAmounts {
	const budgets = items.flatMap((item) => (item.budget_cents === null ? [] : [item.budget_cents]));
	return {
		budget_cents: budgets.length ? budgets.reduce((sum, value) => sum + value, 0) : null,
		amount_cents: items.reduce((sum, item) => sum + item.amount_cents, 0),
		total_cents: items.reduce((sum, item) => sum + item.total_cents, 0)
	};
}

export function budgetUsage(budget: number | null, amount: number): number | null {
	return budget ? Math.max(amount / budget, 0) : null;
}

export function summarizeProjectBudget(
	categories: Category[],
	budgets: Record<string, number>,
	filtered: BudgetAllocation[],
	all: BudgetAllocation[]
): BudgetSummary {
	const lines = new Map<string, BudgetLine>();
	const line = (key: string, type: BudgetLineType, fields: Partial<BudgetLine> = {}) => {
		let item = lines.get(key);
		if (!item)
			lines.set(
				key,
				(item = {
					type,
					category_id: null,
					name: null,
					budget_cents: null,
					amount_cents: 0,
					total_cents: 0,
					...fields
				})
			);
		return item;
	};
	const kinds = new Map(categories.map((category) => [category.id, category.kind]));
	for (const category of categories)
		line(category.id, 'category', {
			category_id: category.id,
			name: category.name,
			budget_cents: budgets[category.id]
				? budgets[category.id] * (category.kind === 'expense' ? -1 : 1)
				: null
		});
	const target = (allocation: BudgetAllocation) =>
		allocation.transfer
			? line('transfers', 'transfers')
			: allocation.category_id
				? line(allocation.category_id, 'unknown', { category_id: allocation.category_id })
				: line('', 'uncategorized');
	for (const allocation of filtered) target(allocation).amount_cents += allocation.amount_cents;
	for (const allocation of all) target(allocation).total_cents += allocation.amount_cents;
	const visible = [...lines.values()].filter(
		(item) => item.budget_cents !== null || item.amount_cents !== 0 || item.total_cents !== 0
	);
	const others: BudgetLineType[] = ['unknown', 'uncategorized', 'transfers'];
	const sections = [
		...(['income', 'expense'] as const).map((kind) => ({
			kind,
			lines: visible.filter(
				(item) => item.type === 'category' && kinds.get(item.category_id!) === kind
			)
		})),
		{
			kind: null,
			lines: visible
				.filter((item) => item.type !== 'category')
				.sort((a, b) => others.indexOf(a.type) - others.indexOf(b.type))
		}
	]
		.filter((section) => section.lines.length)
		.map((section) => ({ ...section, ...totals(section.lines) }));
	return {
		sections,
		filtered: visible.some((item) => item.amount_cents !== item.total_cents),
		...totals(sections)
	};
}
