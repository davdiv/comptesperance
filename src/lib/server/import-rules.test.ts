import { expect, it } from 'vitest';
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
	conditions: ImportRule['conditions'] = { text: 'ecole' },
	set: ImportRule['set'] = { category_id: 'income' }
): ImportRule => ({ id: 'r', name: 'School', conditions, set });
const parties = [
	{ id: 'z', name: 'Zed', aliases: ['ecole'] },
	{ id: 'a', name: 'Alpha', aliases: ['CAFE'] }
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
	[{ text: 'ÉCOLE' }, true],
	[{ text: 'CAFE' }, true],
	[{ text: 'absent' }, false],
	[{ pattern: 'école \\d+' }, true],
	[{ pattern: '^café' }, true],
	[{ pattern: 'nonexistent' }, false],
	[{ account_id: 'a' }, true],
	[{ account_id: 'b' }, false],
	[{ direction: 'in' }, true],
	[{ direction: 'out' }, false],
	[{ min_cents: 1200, max_cents: 1200 }, true],
	[{ min_cents: 1201 }, false],
	[{ max_cents: 1199 }, false],
	[{ format: 'ccp' }, true],
	[{ format: 'sumup' }, false],
	[{ record_type: 'virement' }, true],
	[{ record_type: 'fee' }, false],
	[{}, false],
	[{ text: 'ecole', account_id: 'b' }, false]
] as [ImportRule['conditions'], boolean][])(
	'matches every present condition: %j',
	(conditions, result) => {
		expect(matchesImportRule(rule(conditions), transaction, 'a', 'ccp')).toBe(result);
	}
);
it('matches absolute amounts, excludes zero from directions and skips disabled rules', () => {
	expect(
		matchesImportRule(
			rule({ min_cents: 1200, direction: 'out' }),
			{ ...transaction, amount_cents: -1200 },
			'a',
			'ccp'
		)
	).toBe(true);
	expect(
		matchesImportRule(rule({ direction: 'in' }), { ...transaction, amount_cents: 0 }, 'a', 'ccp')
	).toBe(false);
	expect(matchesImportRule({ ...rule(), enabled: false }, transaction, 'a', 'ccp')).toBe(false);
});
it('resolves first wins per field, skipping disabled, archived and missing targets', () => {
	const rules = [
		{ ...rule(), enabled: false },
		rule(
			{ text: 'ecole' },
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
				{ text: 'cafe' },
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
	const projectRule = rule({ text: 'ecole' }, { project_id: 'p', category_id: 'income' });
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
	expect(transfer.values.allocations).toEqual([]);
	expect(transfer.sources.allocations).toEqual({ source: 'none' });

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
					{ text: 'ecole' },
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
		{ ...config, rules: [rule({ text: 'ecole' }, { project_id: 'p', category_id: 'income' })] },
		parties,
		projects
	);
	expect(result.values.allocations).toEqual([]);
	expect(result.sources.allocations).toEqual({ source: 'none' });
	expect(result.values.category_id).toBe('income');
});
it('uses third-party precedence: explicit -> rule -> saved email -> alias -> automatic email -> none', () => {
	const withEmail = {
		...parties,
		2: { id: 'e', name: 'Email Party', emails: ['alice@example.com'] }
	};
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
	void withEmail;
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
				rule({ text: 'alice dupont', format: 'stripe' }, { third_party_id: 'z', project_id: 'p' })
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

	const byAutoEmail = resolveImport(
		stripeTx,
		{},
		'a',
		'stripe',
		config,
		parties,
		projects,
		'unknown@example.com'
	);
	expect(byAutoEmail.values.third_party_id).toBe('email:unknown@example.com');
	expect(byAutoEmail.sources.third_party_id).toEqual({ source: 'email' });

	const byDateAndParty = resolveImport(
		stripeTx,
		{},
		'a',
		'stripe',
		{
			...config,
			rules: [
				rule(
					{ third_party_id: 'e', from_date: '2026-01-01', to_date: '2026-01-31' },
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
it('uses name-ordered aliases then defaults to none when no rules match', () => {
	const result = resolveImport(transaction, {}, 'a', 'ccp', config, parties, projects);
	expect(result.values).toEqual({
		category_id: '',
		payment_mode_id: '',
		third_party_id: 'a',
		excluded: false,
		allocations: []
	});
	expect(result.sources).toEqual({
		category_id: { source: 'none' },
		payment_mode_id: { source: 'none' },
		third_party_id: { source: 'alias' },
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
