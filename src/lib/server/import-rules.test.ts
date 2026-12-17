import { expect, it } from 'vitest';
import type { ConditionNode } from '#lib/conditions.ts';
import type { DataConfig, ImportRule, ParsedTransaction, ThirdParty, Project } from '#lib/types.ts';
import { DEFAULT_IMPORT_RULES } from './config';
import { matchesImportRule, resolveImport } from './import-rules';

const transaction: ParsedTransaction = {
	id: 't',
	raw: [],
	date: '2026-01-01',
	label: 'Virement École 42',
	description: 'Café contribution',
	record_type: 'virement',
	amount_cents: 1200,
	excluded: false
};
const rule = (
	conditions: ConditionNode = { field: 'label', operator: 'contains', value: 'ecole' },
	set: ImportRule['set'] = { category_id: 'income' }
): ImportRule => ({ id: 'r', name: 'School', conditions, set });
const parties = [
	{ id: 'z', name: 'Zed', names: ['Zed'] },
	{ id: 'a', name: 'Alpha', names: ['Alice Dupont'] }
] as ThirdParty[];
const projects = [{ id: 'p', name: 'Project' }] as Project[];
const config: DataConfig = {
	app: { name: 'Test' },
	rules: [],
	categories: [
		{ id: 'income', name: 'Income', kind: 'income' },
		{ id: 'archived', name: 'Archived', kind: 'income', archived: true }
	],
	paymentModes: [
		{ id: 'virement', name: 'Transfer' },
		{ id: 'cash', name: 'Cash' }
	]
};
it.each([
	[{ field: 'label', operator: 'contains', value: 'ÉCOLE' }, true],
	[{ field: 'label', operator: 'contains', value: 'CAFE' }, false],
	[{ field: 'description', operator: 'contains', value: 'CAFE' }, true],
	[{ field: 'label', operator: 'contains', value: 'absent' }, false],
	[{ field: 'label', operator: 'matches', value: 'école \\d+' }, true],
	[{ field: 'description', operator: 'matches', value: '^café' }, true],
	[{ field: 'label', operator: 'matches', value: 'nonexistent' }, false],
	[{ field: 'account_id', operator: 'eq', value: 'a' }, true],
	[{ field: 'account_id', operator: 'eq', value: 'b' }, false],
	[{ field: 'direction', operator: 'eq', value: 'in' }, true],
	[{ field: 'direction', operator: 'eq', value: 'out' }, false],
	[
		{
			op: 'and',
			children: [
				{ field: 'abs_amount_cents', operator: 'gte', value: 1200 },
				{ field: 'abs_amount_cents', operator: 'lte', value: 1200 }
			]
		},
		true
	],
	[{ field: 'abs_amount_cents', operator: 'gte', value: 1201 }, false],
	[{ field: 'abs_amount_cents', operator: 'lte', value: 1199 }, false],
	[{ field: 'amount_cents', operator: 'eq', value: 1200 }, true],
	[{ field: 'amount_cents', operator: 'lte', value: 0 }, false],
	[{ field: 'format', operator: 'eq', value: 'ccp' }, true],
	[{ field: 'format', operator: 'eq', value: 'sumup' }, false],
	[{ field: 'record_type', operator: 'eq', value: 'virement' }, true],
	[{ field: 'record_type', operator: 'eq', value: 'fee' }, false],
	[{ op: 'and', children: [] }, false],
	[
		{
			op: 'and',
			children: [
				{ field: 'label', operator: 'contains', value: 'ecole' },
				{ field: 'account_id', operator: 'eq', value: 'b' }
			]
		},
		false
	],
	[
		{
			op: 'or',
			children: [
				{ field: 'account_id', operator: 'eq', value: 'b' },
				{ op: 'not', child: { field: 'record_type', operator: 'eq', value: 'fee' } }
			]
		},
		true
	]
] as [ConditionNode, boolean][])('matches every present condition: %j', (conditions, result) => {
	expect(matchesImportRule(rule(conditions), transaction, 'a', 'ccp')).toBe(result);
});
it('matches absolute and signed amounts, excludes zero from directions and skips disabled rules', () => {
	expect(
		matchesImportRule(
			rule({
				op: 'and',
				children: [
					{ field: 'abs_amount_cents', operator: 'gte', value: 1200 },
					{ field: 'direction', operator: 'eq', value: 'out' }
				]
			}),
			{ ...transaction, amount_cents: -1200 },
			'a',
			'ccp'
		)
	).toBe(true);
	expect(
		matchesImportRule(
			rule({ field: 'amount_cents', operator: 'lte', value: -1000 }),
			{ ...transaction, amount_cents: -1200 },
			'a',
			'ccp'
		)
	).toBe(true);
	expect(
		matchesImportRule(
			rule({ field: 'direction', operator: 'eq', value: 'in' }),
			{ ...transaction, amount_cents: 0 },
			'a',
			'ccp'
		)
	).toBe(false);
	expect(matchesImportRule({ ...rule(), enabled: false }, transaction, 'a', 'ccp')).toBe(false);
});
it('resolves first wins per field, skipping disabled, archived and missing targets', () => {
	const rules = [
		{ ...rule(), enabled: false },
		rule(
			{ field: 'label', operator: 'contains', value: 'ecole' },
			{
				category_id: 'archived',
				third_party_id: 'missing',
				payment_mode_id: 'missing',
				project_id: 'missing'
			}
		),
		rule(),
		{
			...rule(
				{ field: 'description', operator: 'contains', value: 'cafe' },
				{
					category_id: 'archived',
					third_party_id: 'z',
					payment_mode_id: 'cash',
					excluded: true,
					project_id: 'p'
				}
			),
			id: 'later',
			name: 'Later'
		}
	];
	const result = resolveImport(
		transaction,
		{},
		'a',
		'ccp',
		{ ...config, rules },
		parties,
		projects
	);
	expect(result.values).toEqual({
		category_id: 'income',
		third_party_id: 'z',
		payment_mode_id: 'cash',
		excluded: true,
		allocations: []
	});
	expect(result.sources.category_id).toEqual({ source: 'rule', rule_id: 'r', rule_name: 'School' });
	expect(result.sources.third_party_id.rule_id).toBe('later');
	expect(result.sources.allocations).toEqual({ source: 'none' });
});
it('applies automatic project allocations unless excluded, transfer, zero-amount or explicit', () => {
	const projectRule = rule(
		{ field: 'label', operator: 'contains', value: 'ecole' },
		{ project_id: 'p', category_id: 'income' }
	);
	const applied = resolveImport(
		transaction,
		{},
		'a',
		'ccp',
		{ ...config, rules: [projectRule] },
		parties,
		projects
	);
	expect(applied.values.allocations).toEqual([{ project_id: 'p', amount_cents: 1200 }]);
	expect(applied.sources.allocations).toEqual({
		source: 'rule',
		rule_id: 'r',
		rule_name: 'School'
	});

	const transfer = resolveImport(
		transaction,
		{ transfer_id: 'tr-1' },
		'a',
		'ccp',
		{ ...config, rules: [projectRule] },
		parties,
		projects
	);
	expect(transfer.values.allocations).toEqual([{ project_id: 'p', amount_cents: 1200 }]);
	expect(transfer.sources.allocations).toMatchObject({ source: 'rule', rule_id: 'r' });

	const excluded = resolveImport(
		{ ...transaction, excluded: true },
		{},
		'a',
		'ccp',
		{ ...config, rules: [projectRule] },
		parties,
		projects
	);
	expect(excluded.values.allocations).toEqual([]);
	expect(excluded.sources.allocations).toEqual({ source: 'none' });
});
it('explicit empty values beat rules, including null, false and empty allocations', () => {
	const result = resolveImport(
		transaction,
		{
			category_id: '',
			payment_mode_id: '',
			third_party_id: null,
			excluded: false,
			allocations: []
		},
		'a',
		'ccp',
		{
			...config,
			rules: [
				rule(
					{ field: 'label', operator: 'contains', value: 'ecole' },
					{
						category_id: 'income',
						payment_mode_id: 'cash',
						third_party_id: 'z',
						excluded: true,
						project_id: 'p'
					}
				)
			]
		},
		parties,
		projects
	);
	expect(result.values).toEqual({
		category_id: '',
		payment_mode_id: '',
		third_party_id: null,
		excluded: false,
		allocations: []
	});
	expect(Object.values(result.sources).every((source) => source.source === 'explicit')).toBe(true);
});

it('does not allocate a project for zero-amount CSV transactions', () => {
	const result = resolveImport(
		{ ...transaction, amount_cents: 0 },
		{},
		'a',
		'ccp',
		{
			...config,
			rules: [
				rule(
					{ field: 'label', operator: 'contains', value: 'ecole' },
					{ project_id: 'p', category_id: 'income' }
				)
			]
		},
		parties,
		projects
	);
	expect(result.values.allocations).toEqual([]);
	expect(result.sources.allocations).toEqual({ source: 'none' });
	expect(result.values.category_id).toBe('income');
});
it('uses third-party precedence: explicit -> rule -> saved email -> saved name -> automatic email -> automatic name -> none', () => {
	const partyList = [
		...parties,
		{ id: 'e', name: 'Email Party', emails: ['alice@example.com'] }
	] as ThirdParty[];
	const stripeTx: ParsedTransaction = {
		...transaction,
		label: 'Paiement Stripe',
		description: '',
		attributes: { customer_email: 'alice@example.com', resource_name: 'Alice Dupont' }
	};
	const byEmail = resolveImport(
		stripeTx,
		{},
		'a',
		'stripe',
		config,
		partyList,
		projects,
		'alice@example.com'
	);
	expect(byEmail.values.third_party_id).toBe('e');
	expect(byEmail.sources.third_party_id).toEqual({ source: 'email' });

	const byRule = resolveImport(
		stripeTx,
		{},
		'a',
		'stripe',
		{
			...config,
			rules: [
				rule(
					{
						op: 'and',
						children: [
							{ field: 'payer_name', operator: 'contains', value: 'alice dupont' },
							{ field: 'format', operator: 'eq', value: 'stripe' }
						]
					},
					{ third_party_id: 'z', project_id: 'p' }
				)
			]
		},
		partyList,
		projects,
		'alice@example.com'
	);
	expect(byRule.values.third_party_id).toBe('z');
	expect(byRule.sources.third_party_id).toEqual({
		source: 'rule',
		rule_id: 'r',
		rule_name: 'School'
	});
	expect(byRule.values.allocations).toEqual([{ project_id: 'p', amount_cents: 1200 }]);

	const byName = resolveImport(
		stripeTx,
		{},
		'a',
		'stripe',
		config,
		partyList,
		projects,
		'unknown@example.com'
	);
	expect(byName.values.third_party_id).toBe('a');
	expect(byName.sources.third_party_id).toEqual({ source: 'name' });

	const byAutoEmail = resolveImport(
		stripeTx,
		{},
		'a',
		'stripe',
		config,
		[],
		projects,
		'unknown@example.com'
	);
	expect(byAutoEmail.values.third_party_id).toBe('email:unknown@example.com');
	expect(byAutoEmail.sources.third_party_id).toEqual({ source: 'email' });

	const byAutoName = resolveImport(
		{ ...stripeTx, attributes: { customer_name: 'Alice  Dupônt', resource_name: 'Other' } },
		{},
		'a',
		'stripe',
		config,
		[],
		projects
	);
	expect(byAutoName.values.third_party_id).toBe('name:ALICE DUPONT');
	expect(byAutoName.sources.third_party_id).toEqual({ source: 'name' });
	expect(
		resolveImport(
			{ ...stripeTx, attributes: { customer_name: 'Jean/Marie\\Dupont' } },
			{},
			'a',
			'stripe',
			config,
			[],
			projects
		).values.third_party_id
	).toBe('name:JEAN MARIE DUPONT');
	expect(
		resolveImport(
			{ ...stripeTx, attributes: { customer_name: 'Someone', resource_name: 'Alice Dupont' } },
			{},
			'a',
			'stripe',
			config,
			partyList,
			projects
		).values.third_party_id
	).toBe('a');
	expect(
		resolveImport(
			{ ...stripeTx, attributes: { customer_description: 'Alice Dupont' } },
			{},
			'a',
			'stripe',
			config,
			partyList,
			projects
		).values.third_party_id
	).toBeNull();

	const byDateAndParty = resolveImport(
		stripeTx,
		{},
		'a',
		'stripe',
		{
			...config,
			rules: [
				rule(
					{
						op: 'and',
						children: [
							{ field: 'third_party_id', operator: 'eq', value: 'e' },
							{ field: 'date', operator: 'gte', value: '2026-01-01' },
							{ field: 'date', operator: 'lte', value: '2026-01-31' }
						]
					},
					{ category_id: 'income' }
				)
			]
		},
		partyList,
		projects,
		'alice@example.com'
	);
	expect(byDateAndParty.values.category_id).toBe('income');
	expect(byDateAndParty.sources.category_id.source).toBe('rule');
});
it('gives no matched third party to transfer members and no automatic one to excluded rows', () => {
	const stripeTx: ParsedTransaction = {
		...transaction,
		attributes: { customer_name: 'Alice Dupont' }
	};
	const saved = [
		{ id: 'a', name: 'Alice', names: ['Alice Dupont'], emails: ['a@example.com'] }
	] as ThirdParty[];
	for (const annotation of [{ transfer_id: 'x' }, { excluded: true }]) {
		expect(
			resolveImport(stripeTx, annotation, 'a', 'stripe', config, [], projects, 'a@example.com')
				.values.third_party_id
		).toBeNull();
	}
	for (const email of [null, 'a@example.com']) {
		expect(
			resolveImport(stripeTx, { transfer_id: 'x' }, 'a', 'stripe', config, saved, projects, email)
				.sources.third_party_id
		).toEqual({ source: 'none' });
		expect(
			resolveImport(stripeTx, { excluded: true }, 'a', 'stripe', config, saved, projects, email)
				.values.third_party_id
		).toBe('a');
	}
	const partyRule = rule(
		{ field: 'format', operator: 'eq', value: 'stripe' },
		{ third_party_id: 'a' }
	);
	const withRule = { ...config, rules: [partyRule] };
	expect(
		resolveImport(stripeTx, { transfer_id: 'x' }, 'a', 'stripe', withRule, saved, projects).sources
			.third_party_id
	).toEqual({ source: 'none' });
	expect(
		resolveImport(stripeTx, {}, 'a', 'stripe', withRule, saved, projects).sources.third_party_id
	).toMatchObject({ source: 'rule' });
	expect(
		resolveImport(
			stripeTx,
			{ transfer_id: 'x', third_party_id: 'a' },
			'a',
			'stripe',
			config,
			saved,
			projects
		).values.third_party_id
	).toBe('a');
	const excludedByRule = resolveImport(
		stripeTx,
		{},
		'a',
		'stripe',
		{
			...config,
			rules: [
				rule(
					{ field: 'format', operator: 'eq', value: 'stripe' },
					{ excluded: true, project_id: 'p' }
				)
			]
		},
		[],
		projects
	);
	expect(excludedByRule.values).toMatchObject({
		third_party_id: null,
		excluded: true,
		allocations: []
	});
	const noParty = rule(
		{ field: 'third_party_id', operator: 'is_empty' },
		{ category_id: 'income' }
	);
	const excluded = resolveImport(
		stripeTx,
		{ excluded: true },
		'a',
		'stripe',
		{ ...config, rules: [noParty] },
		[],
		projects
	);
	expect(excluded.values).toMatchObject({ third_party_id: null, category_id: 'income' });
	expect(
		resolveImport(
			stripeTx,
			{},
			'a',
			'stripe',
			{
				...config,
				rules: [
					rule(
						{ op: 'not', child: { field: 'third_party_id', operator: 'is_empty' } },
						{ excluded: true }
					)
				]
			},
			[],
			projects
		).values
	).toMatchObject({ third_party_id: 'name:ALICE DUPONT', excluded: true });
});

it('falls back to an automatic /FRM or /BEN counterparty third party for unclaimed bank rows', () => {
	const credit: ParsedTransaction = {
		...transaction,
		label: 'VIR SEPA RECU',
		description: 'VIR SEPA RECU /FRM Jéan  Martin /MOTIF COTISATION',
		record_type: 'bank',
		attributes: { FRM: 'Jéan  Martin', MOTIF: 'COTISATION' }
	};
	const auto = resolveImport(credit, {}, 'a', 'ccp', config, [], projects);
	expect(auto.values.third_party_id).toBe('name:JEAN MARTIN');
	expect(
		resolveImport(
			{ ...credit, attributes: { BEN: 'JEAN MARTIN' } },
			{},
			'a',
			'ccp',
			config,
			[],
			projects
		).values.third_party_id
	).toBe('name:JEAN MARTIN');
	expect(auto.sources.third_party_id).toEqual({ source: 'name' });

	const saved = [{ id: 'j', name: 'Jean', names: ['jean martin'] }] as ThirdParty[];
	expect(
		resolveImport(
			credit,
			{},
			'a',
			'ccp',
			config,
			[{ id: 'm', name: 'Martin', names: ['MARTIN'] }],
			projects
		).values.third_party_id
	).toBe('name:JEAN MARTIN');
	const duplicated = [...saved, { id: 'k', name: 'Other Jean', names: ['Jean Martin'] }];
	expect(resolveImport(credit, {}, 'a', 'ccp', config, duplicated, projects)).toMatchObject({
		values: { third_party_id: null },
		sources: { third_party_id: { source: 'ambiguous', party_ids: ['j', 'k'] } }
	});
	expect(
		resolveImport(credit, { transfer_id: 't' }, 'a', 'ccp', config, duplicated, projects).sources
			.third_party_id
	).toEqual({ source: 'none' });
	expect(resolveImport(credit, {}, 'a', 'ccp', config, saved, projects).values).toMatchObject({
		third_party_id: 'j'
	});
	const explicit = resolveImport(
		credit,
		{ third_party_id: 'name:JEAN MARTIN' },
		'a',
		'ccp',
		config,
		saved,
		projects
	);
	expect(explicit.values.third_party_id).toBe('j');
	expect(
		resolveImport(credit, { transfer_id: 'x' }, 'a', 'ccp', config, [], projects).values
			.third_party_id
	).toBeNull();
	expect(
		resolveImport({ ...credit, record_type: 'fee' }, {}, 'a', 'ccp', config, [], projects).values
			.third_party_id
	).toBeNull();
});

it('ignores names in labels and descriptions and defaults to none when no rules match', () => {
	const result = resolveImport(
		{ ...transaction, label: 'Zed', description: 'Alice Dupont' },
		{},
		'a',
		'ccp',
		config,
		parties,
		projects
	);
	expect(result.values).toEqual({
		category_id: '',
		payment_mode_id: '',
		third_party_id: null,
		excluded: false,
		allocations: []
	});
	expect(result.sources).toEqual({
		category_id: { source: 'none' },
		payment_mode_id: { source: 'none' },
		third_party_id: { source: 'none' },
		excluded: { source: 'guess' },
		allocations: { source: 'none' }
	});
});

it('default seeded rules classify fees, sales, refunds, payouts and bank labels', () => {
	const fullConfig: DataConfig = {
		app: { name: 'Test' },
		rules: DEFAULT_IMPORT_RULES,
		categories: [{ id: 'frais-bancaires', name: 'Frais bancaires', kind: 'expense' }],
		paymentModes: [
			{ id: 'carte', name: 'Carte bancaire' },
			{ id: 'virement', name: 'Virement' },
			{ id: 'especes', name: 'Espèces' },
			{ id: 'cheque', name: 'Chèque' },
			{ id: 'prelevement', name: 'Prélèvement' }
		]
	};
	for (const [tx, expected] of [
		[
			{ record_type: 'fee', label: 'Frais SumUp' },
			{ category_id: 'frais-bancaires', payment_mode_id: 'prelevement' }
		],
		[
			{ record_type: 'vente', label: 'Paiement Stripe' },
			{ category_id: '', payment_mode_id: 'carte' }
		],
		[
			{ record_type: 'refund', label: 'Remboursement' },
			{ category_id: '', payment_mode_id: 'carte' }
		],
		[
			{ record_type: 'virement', label: 'Reversement' },
			{ category_id: '', payment_mode_id: 'virement' }
		],
		[{ record_type: 'bank', label: 'VIREMENT DE DUPONT' }, { payment_mode_id: 'virement' }],
		[{ record_type: 'bank', label: 'VIR SEPA' }, { payment_mode_id: 'virement' }],
		[{ record_type: 'bank', label: 'VERSEMENT ESPECES' }, { payment_mode_id: 'especes' }],
		[{ record_type: 'bank', label: 'CHÈQUE 123' }, { payment_mode_id: 'cheque' }],
		[{ record_type: 'bank', label: 'PRÉLÈVEMENT EDF' }, { payment_mode_id: 'prelevement' }],
		[{ record_type: 'bank', label: 'ACHAT CB BOULANGERIE' }, { payment_mode_id: 'carte' }],
		[{ record_type: 'bank', label: 'Other VIREMENT' }, { payment_mode_id: '' }]
	] as [Partial<ParsedTransaction>, Partial<Record<string, string>>][]) {
		const resolved = resolveImport(
			{ ...transaction, description: '', ...tx },
			{},
			'a',
			'ccp',
			fullConfig,
			[],
			[]
		);
		expect(resolved.values).toMatchObject(expected);
	}
});

it('uses a single e-mail owner first, then a single name owner, and assigns nothing when ambiguous', () => {
	const payment: ParsedTransaction = {
		...transaction,
		label: 'Paiement Stripe',
		description: '',
		attributes: { customer_name: 'Parent', resource_name: 'Child' }
	};
	const resolve = (partyList: ThirdParty[], email: string | null = 'p@example.com') =>
		resolveImport(payment, {}, 'a', 'stripe', config, partyList, projects, email);
	const parent = { id: 'parent', name: 'Parent', names: ['Parent'], emails: ['p@example.com'] };
	const child = { id: 'child', name: 'Child', names: ['Child'] };
	expect(resolve([parent, child])).toMatchObject({
		values: { third_party_id: 'parent' },
		sources: { third_party_id: { source: 'email' } }
	});
	expect(resolve([parent, child], null)).toMatchObject({
		values: { third_party_id: null },
		sources: { third_party_id: { source: 'ambiguous', party_ids: ['parent', 'child'] } }
	});
	const sharedEmail = { ...child, emails: ['p@example.com'] };
	expect(resolve([{ ...parent, names: [] }, sharedEmail])).toMatchObject({
		values: { third_party_id: 'child' },
		sources: { third_party_id: { source: 'name' } }
	});
	expect(
		resolve([
			{ ...parent, names: [] },
			{ ...sharedEmail, names: [] }
		])
	).toMatchObject({
		values: { third_party_id: null },
		sources: { third_party_id: { source: 'ambiguous', party_ids: ['parent', 'child'] } }
	});
	expect(
		resolveImport(payment, { excluded: true }, 'a', 'stripe', config, [parent, child], projects)
			.sources.third_party_id
	).toEqual({ source: 'none' });
});
