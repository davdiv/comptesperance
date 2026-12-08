import { expect, it } from 'vitest';
import { budgetUsage, summarizeProjectBudget } from '#lib/project-budget.ts';
import type { Category } from '#lib/types.ts';

const categories: Category[] = [
	{ id: 'grants', name: 'Grants', kind: 'income' },
	{ id: 'sales', name: 'Sales', kind: 'income' },
	{ id: 'food', name: 'Food', kind: 'expense' },
	{ id: 'rent', name: 'Rent', kind: 'expense' },
	{ id: 'old', name: 'Old', kind: 'expense', archived: true }
];
const all = [
	{ amount_cents: 30000, category_id: 'grants', transfer: false },
	{ amount_cents: -4000, category_id: 'food', transfer: false },
	{ amount_cents: -2500, category_id: 'food', transfer: false },
	{ amount_cents: 700, category_id: '', transfer: false },
	{ amount_cents: -100, category_id: 'deleted', transfer: false },
	{ amount_cents: 5000, category_id: '', transfer: true }
];

it('keeps budgeted or non-zero lines, signs expense budgets and reconciles every line to the total', () => {
	const summary = summarizeProjectBudget(
		categories,
		{ grants: 50000, food: 6000, rent: 0, old: 1000 },
		all,
		all
	);
	expect(summary.filtered).toBe(false);
	expect(
		summary.sections.map((section) => [
			section.kind,
			section.budget_cents,
			section.amount_cents,
			section.lines.map((line) => [
				line.type,
				line.category_id,
				line.budget_cents,
				line.amount_cents
			])
		])
	).toEqual([
		['income', 50000, 30000, [['category', 'grants', 50000, 30000]]],
		[
			'expense',
			-7000,
			-6500,
			[
				['category', 'food', -6000, -6500],
				['category', 'old', -1000, 0]
			]
		],
		[
			null,
			null,
			5600,
			[
				['unknown', 'deleted', null, -100],
				['uncategorized', null, null, 700],
				['transfers', null, null, 5000]
			]
		]
	]);
	expect(summary).toMatchObject({ budget_cents: 43000, amount_cents: 29100, total_cents: 29100 });
	expect(summary.amount_cents).toBe(all.reduce((sum, item) => sum + item.amount_cents, 0));
});

it('keeps filtered and whole-project amounts separately', () => {
	const summary = summarizeProjectBudget(categories, { sales: 1000 }, all.slice(0, 2), all);
	expect(summary.filtered).toBe(true);
	expect(summary.sections[0].lines).toEqual([
		expect.objectContaining({ category_id: 'grants', amount_cents: 30000, total_cents: 30000 }),
		expect.objectContaining({ category_id: 'sales', amount_cents: 0, total_cents: 0 })
	]);
	expect(summary.sections[1].lines).toEqual([
		expect.objectContaining({ category_id: 'food', amount_cents: -4000, total_cents: -6500 })
	]);
	expect(summary).toMatchObject({ amount_cents: 26000, total_cents: 29100 });
});

it('returns no sections without budgets or amounts', () => {
	expect(summarizeProjectBudget(categories, {}, [], [])).toEqual({
		sections: [],
		filtered: false,
		budget_cents: null,
		amount_cents: 0,
		total_cents: 0
	});
});

it('computes usage against the signed budget', () => {
	expect(budgetUsage(-6000, -6500)).toBeCloseTo(1.0833);
	expect(budgetUsage(50000, 30000)).toBe(0.6);
	expect(budgetUsage(50000, -100)).toBe(0);
	expect(budgetUsage(null, 100)).toBeNull();
});
