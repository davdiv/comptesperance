import {
	evaluateCondition,
	hasConditions,
	importPattern,
	normalizeImportText,
	referencesField
} from '#lib/conditions.ts';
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
import {
	automaticNamePartyId,
	automaticPartyNameKey,
	automaticThirdPartyEmail,
	automaticThirdPartyId,
	isAutomaticThirdParty,
	matchingParties,
	partyIndex,
	transactionNames
} from './third-parties';

export { importPattern, normalizeImportText };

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

/** Maps automatic third party ids to the saved third party claiming their e-mail or name. */
export function automaticPartyResolver(
	parties: ThirdParty[]
): (id: string | null | undefined) => string | null {
	const index = partyIndex(parties);
	return (id) => {
		if (!id) return null;
		const email = automaticThirdPartyEmail(id);
		const key = automaticPartyNameKey(id);
		const owners = email ? index.emails.get(email) : key ? index.names.get(key) : undefined;
		return owners?.length === 1 ? owners[0] : id;
	};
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
	if (rule.enabled === false || !hasConditions(rule.conditions)) return false;
	return evaluateCondition(rule.conditions, {
		label: transaction.label,
		description: transaction.description,
		email: context.email,
		attributes: transaction.attributes,
		account_id: accountId,
		format,
		record_type: transaction.record_type,
		third_party_id: context.thirdPartyId,
		amount_cents: transaction.amount_cents,
		date: transaction.date
	});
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
	email: string | null = null,
	names: string[] = transactionNames(transaction)
): {
	values: ResolvedImportValues;
	sources: Record<ClassificationField, FieldSource>;
} {
	const index = partyIndex(parties);
	const resolveParty = automaticPartyResolver(parties);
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
		category_id: '',
		payment_mode_id: '',
		excluded: transaction.excluded,
		allocations: []
	};

	// Pass 1: resolve third_party_id (explicit -> rule -> none for transfer members -> only saved owner of the e-mail -> only saved owner of the names -> ambiguous/none, or automatic email -> automatic name -> none)
	if (Object.hasOwn(annotation, 'third_party_id')) {
		values.third_party_id = resolveParty(annotation.third_party_id);
		sources.third_party_id = { source: 'explicit' };
	} else {
		const partyRule = config.rules.find(
			(rule) =>
				!referencesField(rule.conditions, 'third_party_id') &&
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
		} else if (annotation.transfer_id) {
			values.third_party_id = null;
			sources.third_party_id = { source: 'none' };
		} else {
			const matches = matchingParties(index, email, names);
			if (matches.ids.length === 1) {
				values.third_party_id = matches.ids[0];
				sources.third_party_id = { source: matches.source };
			} else if (matches.ids.length > 1) {
				values.third_party_id = null;
				sources.third_party_id = { source: 'ambiguous', party_ids: matches.ids };
			} else if (email) {
				values.third_party_id = automaticThirdPartyId(email);
				sources.third_party_id = { source: 'email' };
			} else if (names.length) {
				values.third_party_id = automaticNamePartyId(names[0]);
				sources.third_party_id = { source: 'name' };
			} else {
				values.third_party_id = null;
				sources.third_party_id = { source: 'none' };
			}
		}
	}

	// Pass 2: resolve category_id, payment_mode_id, excluded, allocations (with resolved third_party_id)
	const defaults = {
		category_id: values.category_id,
		payment_mode_id: values.payment_mode_id,
		excluded: values.excluded
	};
	const classify = () => {
		const matching = config.rules.filter((rule) =>
			matchesImportRule(rule, transaction, accountId, format, {
				email,
				thirdPartyId: values.third_party_id
			})
		);

		for (const field of ['category_id', 'payment_mode_id', 'excluded'] as const) {
			const rule = matching.find((item) => valid(field, item.set[field]));
			let value: string | boolean = defaults[field];
			let source: FieldSource = { source: field === 'excluded' ? 'guess' : 'none' };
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
		} else if (!values.excluded && transaction.amount_cents !== 0) {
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
	};
	classify();
	// Excluded rows get no automatic third party; rules are evaluated again without it.
	const automaticParty =
		isAutomaticThirdParty(values.third_party_id) &&
		['email', 'name'].includes(sources.third_party_id.source)
			? { id: values.third_party_id, source: sources.third_party_id }
			: null;
	if (values.excluded && automaticParty) {
		values.third_party_id = null;
		sources.third_party_id = { source: 'none' };
		classify();
		if (!values.excluded) {
			values.third_party_id = automaticParty.id;
			sources.third_party_id = automaticParty.source;
			classify();
		}
	}
	if (values.excluded && sources.third_party_id.source === 'ambiguous')
		sources.third_party_id = { source: 'none' };

	return { values, sources };
}
