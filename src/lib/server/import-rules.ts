import type {
	ClassificationField,
	DataConfig,
	FieldSource,
	ImportRule,
	ParsedTransaction,
	Project,
	ProjectAllocation,
	ThirdParty,
	TransactionAnnotation
} from '#lib/types.ts';
import { guessPaymentMode } from './payment-modes';
import { automaticThirdPartyEmail, automaticThirdPartyId } from './third-parties';
import { defaultCategory } from './transaction-defaults';

export const classificationFields: ClassificationField[] = [
	'third_party_id',
	'category_id',
	'payment_mode_id',
	'excluded',
	'allocations'
];

export const KNOWN_RECORD_TYPES = ['bank', 'vente', 'fee', 'refund', 'virement'] as const;

export function explicitSources(): Record<ClassificationField, FieldSource> {
	return Object.fromEntries(
		classificationFields.map((field) => [field, { source: 'explicit' as const }])
	) as Record<ClassificationField, FieldSource>;
}

export function importPattern(pattern: string): RegExp {
	return new RegExp(pattern.normalize('NFD').replace(/\p{Diacritic}/gu, ''), 'iu');
}

export function normalizeImportText(value: string): string {
	return value
		.normalize('NFD')
		.replace(/\p{Diacritic}/gu, '')
		.trim()
		.toUpperCase();
}

export function transactionMatchTexts(
	transaction: ParsedTransaction,
	email?: string | null
): string[] {
	const raw = [
		transaction.label,
		transaction.description,
		email,
		transaction.attributes?.customer_email,
		transaction.attributes?.resource_name,
		transaction.attributes?.customer_description
	];
	return [...new Set(raw.filter((item): item is string => Boolean(item)).map(normalizeImportText))];
}

export interface MatchRuleContext {
	email?: string | null;
	thirdPartyId?: string | null;
}

export function matchesImportRule(
	rule: ImportRule,
	transaction: ParsedTransaction,
	accountId: string,
	format: string,
	context: MatchRuleContext = {}
): boolean {
	if (rule.enabled === false || !Object.keys(rule.conditions).length) return false;
	const c = rule.conditions;
	const texts = transactionMatchTexts(transaction, context.email);
	return (
		(!c.text || texts.some((text) => text.includes(normalizeImportText(c.text!)))) &&
		(!c.pattern || texts.some((text) => importPattern(c.pattern!).test(text))) &&
		(!c.account_id || c.account_id === accountId) &&
		(!c.third_party_id || c.third_party_id === context.thirdPartyId) &&
		(!c.format || c.format === format) &&
		(!c.record_type || c.record_type === transaction.record_type) &&
		(!c.direction ||
			(c.direction === 'in' ? transaction.amount_cents > 0 : transaction.amount_cents < 0)) &&
		(c.min_cents === undefined || Math.abs(transaction.amount_cents) >= c.min_cents) &&
		(c.max_cents === undefined || Math.abs(transaction.amount_cents) <= c.max_cents) &&
		(!c.from_date || transaction.date >= c.from_date) &&
		(!c.to_date || transaction.date <= c.to_date)
	);
}

export interface ResolvedImportValues {
	third_party_id: string | null;
	category_id: string;
	payment_mode_id: string;
	excluded: boolean;
	allocations: ProjectAllocation[];
}

export function resolveImport(
	transaction: ParsedTransaction,
	annotation: TransactionAnnotation,
	accountId: string,
	format: string,
	config: DataConfig,
	parties: ThirdParty[],
	projects: Project[],
	email: string | null = null
): {
	values: ResolvedImportValues;
	sources: Record<ClassificationField, FieldSource>;
} {
	const emailParties = new Map(
		parties.flatMap((party) =>
			(party.emails ?? []).map((addr) => [addr.trim().toLowerCase(), party.id])
		)
	);
	const resolveParty = (id: string | null | undefined): string | null => {
		const addr = id ? automaticThirdPartyEmail(id) : null;
		return addr ? (emailParties.get(addr) ?? id!) : (id ?? null);
	};
	const valid = (field: string, value: unknown): boolean => {
		if (field === 'excluded') return typeof value === 'boolean';
		const entries =
			field === 'category_id'
				? config.categories
				: field === 'payment_mode_id'
					? config.paymentModes
					: field === 'project_id'
						? projects
						: parties;
		return entries.some((entry) => entry.id === value && !('archived' in entry && entry.archived));
	};

	const sources = {} as Record<ClassificationField, FieldSource>;
	const values: ResolvedImportValues = {
		third_party_id: null,
		category_id: defaultCategory(transaction, config.categories),
		payment_mode_id: guessPaymentMode(transaction, config.paymentModes),
		excluded: transaction.excluded,
		allocations: []
	};

	// Pass 1: resolve third_party_id (explicit -> rule -> saved email -> saved alias -> automatic email -> none)
	const texts = transactionMatchTexts(transaction, email);
	if (Object.hasOwn(annotation, 'third_party_id')) {
		values.third_party_id = resolveParty(annotation.third_party_id);
		sources.third_party_id = { source: 'explicit' };
	} else {
		const partyRule = config.rules.find(
			(rule) =>
				!rule.conditions.third_party_id &&
				matchesImportRule(rule, transaction, accountId, format, { email }) &&
				valid('third_party_id', rule.set.third_party_id)
		);
		if (partyRule) {
			values.third_party_id = partyRule.set.third_party_id!;
			sources.third_party_id = {
				source: 'rule',
				rule_id: partyRule.id,
				rule_name: partyRule.name
			};
		} else if (email && emailParties.has(email)) {
			values.third_party_id = emailParties.get(email)!;
			sources.third_party_id = { source: 'email' };
		} else {
			const aliasParty = [...parties]
				.sort((a, b) => a.name.localeCompare(b.name))
				.find((party) =>
					party.aliases.some((alias) => {
						const needle = normalizeImportText(alias);
						return needle && texts.some((text) => text.includes(needle));
					})
				);
			if (aliasParty) {
				values.third_party_id = aliasParty.id;
				sources.third_party_id = { source: 'alias' };
			} else if (email) {
				values.third_party_id = automaticThirdPartyId(email);
				sources.third_party_id = { source: 'email' };
			} else {
				values.third_party_id = null;
				sources.third_party_id = { source: 'none' };
			}
		}
	}

	// Pass 2: resolve category_id, payment_mode_id, excluded, allocations (with resolved third_party_id)
	const matching = config.rules.filter((rule) =>
		matchesImportRule(rule, transaction, accountId, format, {
			email,
			thirdPartyId: values.third_party_id
		})
	);

	for (const field of ['category_id', 'payment_mode_id', 'excluded'] as const) {
		const rule = matching.find((item) => valid(field, item.set[field]));
		let value: string | boolean = values[field];
		let source: FieldSource = { source: field === 'excluded' || value ? 'guess' : 'none' };
		if (rule) {
			value = rule.set[field]!;
			source = { source: 'rule', rule_id: rule.id, rule_name: rule.name };
		}
		if (Object.hasOwn(annotation, field)) {
			value = annotation[field]!;
			source = { source: 'explicit' };
		}
		Object.assign(values, { [field]: value });
		sources[field] = source;
	}

	if (Object.hasOwn(annotation, 'allocations')) {
		values.allocations = annotation.allocations ?? [];
		sources.allocations = { source: 'explicit' };
	} else if (!values.excluded && !annotation.transfer_id && transaction.amount_cents !== 0) {
		const projectRule = matching.find((item) => valid('project_id', item.set.project_id));
		if (projectRule) {
			values.allocations = [
				{ project_id: projectRule.set.project_id!, amount_cents: transaction.amount_cents }
			];
			sources.allocations = {
				source: 'rule',
				rule_id: projectRule.id,
				rule_name: projectRule.name
			};
		} else {
			values.allocations = [];
			sources.allocations = { source: 'none' };
		}
	} else {
		values.allocations = [];
		sources.allocations = { source: 'none' };
	}

	return { values, sources };
}
