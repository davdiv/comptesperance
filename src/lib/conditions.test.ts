import { describe, expect, it } from 'vitest';
import {
	collectReferencedIds,
	convertLegacyRuleConditions,
	evaluateCondition,
	negateAmountPerspective,
	normalizeConditionNode,
	referencesField,
	stripFilterOnlyConditions,
	validateConditionNode,
	type ConditionNode,
	type ConditionTarget
} from './conditions';

const target: ConditionTarget = {
	label: 'Virement École 42',
	description: 'Facture café #9',
	email: 'Alice.Dupont@Example.com',
	attributes: {
		resource_name: 'Alice Élodie',
		customer_description: 'Cotisation annuelle'
	},
	notes: 'Vérifié par trésorier',
	account_id: 'bank-1',
	format: 'stripe',
	record_type: 'vente',
	third_party_id: 'tp-alice',
	amount_cents: -2500,
	date: '2026-03-15',
	category_id: 'cat-1',
	payment_mode_id: 'card',
	project_ids: ['proj-1'],
	allocation_status: 'allocated',
	excluded: false
};

describe('evaluateCondition', () => {
	it('matches specific text fields without leaking across fields, ignoring case and accents', () => {
		expect(
			evaluateCondition({ field: 'label', operator: 'contains', value: 'ecole' }, target)
		).toBe(true);
		expect(evaluateCondition({ field: 'label', operator: 'contains', value: 'cafe' }, target)).toBe(
			false
		);
		expect(
			evaluateCondition({ field: 'description', operator: 'contains', value: 'cafe' }, target)
		).toBe(true);
		expect(
			evaluateCondition(
				{ field: 'email', operator: 'equals', value: 'alice.dupont@example.com' },
				target
			)
		).toBe(true);
		expect(
			evaluateCondition({ field: 'payer_name', operator: 'contains', value: 'elodie' }, target)
		).toBe(true);
		expect(
			evaluateCondition({ field: 'payer_name', operator: 'contains', value: 'cotisation' }, target)
		).toBe(false);
		expect(
			evaluateCondition(
				{ field: 'payer_description', operator: 'matches', value: '^cotisation\\b' },
				target
			)
		).toBe(true);
		expect(
			evaluateCondition({ field: 'notes', operator: 'contains', value: 'tresorier' }, target)
		).toBe(true);
		expect(evaluateCondition({ field: 'notes', operator: 'is_empty' }, target)).toBe(false);
		expect(
			evaluateCondition({ field: 'notes', operator: 'is_empty' }, { ...target, notes: '   ' })
		).toBe(true);
	});

	it('evaluates nested AND, OR, NOT at arbitrary depth', () => {
		const tree: ConditionNode = {
			op: 'and',
			children: [
				{
					op: 'or',
					children: [
						{ field: 'account_id', operator: 'eq', value: 'other' },
						{
							op: 'and',
							children: [
								{ field: 'format', operator: 'eq', value: 'stripe' },
								{
									op: 'not',
									child: {
										op: 'or',
										children: [
											{ field: 'record_type', operator: 'eq', value: 'fee' },
											{ field: 'excluded', operator: 'eq', value: true }
										]
									}
								}
							]
						}
					]
				},
				{ field: 'date', operator: 'gte', value: '2026-03-01' }
			]
		};
		expect(evaluateCondition(tree, target)).toBe(true);
		expect(evaluateCondition(tree, { ...target, excluded: true })).toBe(false);
		expect(evaluateCondition(tree, { ...target, record_type: 'fee' })).toBe(false);
	});

	it('supports both signed amount_cents and unsigned abs_amount_cents', () => {
		expect(
			evaluateCondition({ field: 'amount_cents', operator: 'lte', value: -2000 }, target)
		).toBe(true);
		expect(evaluateCondition({ field: 'amount_cents', operator: 'gte', value: 0 }, target)).toBe(
			false
		);
		expect(
			evaluateCondition({ field: 'abs_amount_cents', operator: 'eq', value: 2500 }, target)
		).toBe(true);
		expect(
			evaluateCondition({ field: 'abs_amount_cents', operator: 'gte', value: 2000 }, target)
		).toBe(true);
		expect(evaluateCondition({ field: 'direction', operator: 'eq', value: 'out' }, target)).toBe(
			true
		);
	});

	it('evaluates filter-only fields (category, payment mode, project, allocation status, excluded)', () => {
		expect(
			evaluateCondition({ field: 'category_id', operator: 'eq', value: 'cat-1' }, target)
		).toBe(true);
		expect(evaluateCondition({ field: 'category_id', operator: 'is_empty' }, target)).toBe(false);
		expect(
			evaluateCondition({ field: 'project_id', operator: 'eq', value: 'proj-1' }, target)
		).toBe(true);
		expect(
			evaluateCondition({ field: 'allocation_status', operator: 'eq', value: 'allocated' }, target)
		).toBe(true);
		expect(evaluateCondition({ field: 'excluded', operator: 'eq', value: false }, target)).toBe(
			true
		);
	});

	it('compares calendar day prefix for ISO-timestamped dates (e.g. Stripe)', () => {
		const timestamped = { ...target, date: '2026-03-15T14:30:00Z' };
		expect(
			evaluateCondition({ field: 'date', operator: 'eq', value: '2026-03-15' }, timestamped)
		).toBe(true);
		expect(
			evaluateCondition({ field: 'date', operator: 'lte', value: '2026-03-15' }, timestamped)
		).toBe(true);
		expect(
			evaluateCondition({ field: 'date', operator: 'gte', value: '2026-03-15' }, timestamped)
		).toBe(true);
		expect(
			evaluateCondition({ field: 'date', operator: 'lte', value: '2026-03-14' }, timestamped)
		).toBe(false);
	});
});

describe('stripFilterOnlyConditions', () => {
	it('removes filter-only leaves across nested AND/OR/NOT and lists omitted fields', () => {
		const tree: ConditionNode = {
			op: 'and',
			children: [
				{ field: 'label', operator: 'contains', value: 'EDF' },
				{ field: 'category_id', operator: 'is_empty' },
				{ op: 'not', child: { field: 'excluded', operator: 'eq', value: true } },
				{
					op: 'or',
					children: [
						{ field: 'notes', operator: 'contains', value: 'x' },
						{ field: 'account_id', operator: 'eq', value: 'bank-1' }
					]
				}
			]
		};
		expect(stripFilterOnlyConditions(tree)).toEqual({
			condition: {
				op: 'and',
				children: [
					{ field: 'label', operator: 'contains', value: 'EDF' },
					{ field: 'account_id', operator: 'eq', value: 'bank-1' }
				]
			},
			omitted: ['category_id', 'excluded', 'notes']
		});
	});
});

describe('negateAmountPerspective', () => {
	it('inverts signed amount_cents bounds and direction while leaving abs_amount_cents intact', () => {
		const tree: ConditionNode = {
			op: 'and',
			children: [
				{ field: 'amount_cents', operator: 'gte', value: 1000 },
				{ field: 'amount_cents', operator: 'lte', value: 5000 },
				{ field: 'abs_amount_cents', operator: 'gte', value: 1000 },
				{ field: 'direction', operator: 'eq', value: 'in' }
			]
		};
		expect(negateAmountPerspective(tree)).toEqual({
			op: 'and',
			children: [
				{ field: 'amount_cents', operator: 'lte', value: -1000 },
				{ field: 'amount_cents', operator: 'gte', value: -5000 },
				{ field: 'abs_amount_cents', operator: 'gte', value: 1000 },
				{ field: 'direction', operator: 'eq', value: 'out' }
			]
		});
	});
});

describe('legacy conversion, validation, and reference inspection', () => {
	it('converts legacy flat rule conditions and preserves ConditionNode as-is', () => {
		const legacy = convertLegacyRuleConditions({
			text: 'ecole',
			from_date: '2026-01-01',
			to_date: '2026-12-31',
			min_cents: 100,
			third_party_id: 'tp-1'
		});
		expect(referencesField(legacy, 'third_party_id')).toBe(true);
		expect(collectReferencedIds(legacy, 'third_party_id')).toEqual(new Set(['tp-1']));
		expect(normalizeConditionNode(legacy)).toEqual(legacy);
	});

	it('validates rule vs filter modes, invalid regexes, negative abs amounts, and dates', () => {
		expect(validateConditionNode({ field: 'category_id', operator: 'is_empty' }, 'rule')).toBe(
			'invalid'
		);
		expect(
			validateConditionNode({ field: 'category_id', operator: 'is_empty' }, 'filter')
		).toBeNull();
		expect(validateConditionNode({ field: 'label', operator: 'matches', value: '[' }, 'rule')).toBe(
			'pattern'
		);
		expect(
			validateConditionNode({ field: 'abs_amount_cents', operator: 'gte', value: -1 }, 'rule')
		).toBe('invalid');
		expect(
			validateConditionNode({ field: 'amount_cents', operator: 'gte', value: -100 }, 'rule')
		).toBeNull();
		expect(validateConditionNode({ op: 'and', children: [] }, 'rule')).toBe('conditions');
	});
});
