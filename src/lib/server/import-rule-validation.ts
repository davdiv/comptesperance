import { collectReferencedIds, hasConditions, validateConditionNode } from '#lib/conditions.ts';
import type { ImportRuleDraft, DataConfig, Account, ThirdParty, Project } from '#lib/types.ts';

export type { ImportRuleDraft } from '#lib/types.ts';
export interface RuleReferences {
	config: DataConfig;
	accounts: Account[];
	thirdParties: ThirdParty[];
	projects: Project[];
}
export class RuleValidationError extends Error {
	constructor(public reason: 'invalid' | 'conditions' | 'outputs' | 'pattern' | 'reference') {
		super('config_invalid');
	}
}

export function validateImportRule(input: ImportRuleDraft, refs: RuleReferences): void {
	const c = input.conditions;
	if (!input.name.trim()) throw new RuleValidationError('invalid');
	if (!c || !hasConditions(c)) throw new RuleValidationError('conditions');
	if (!input.set || !Object.keys(input.set).length) throw new RuleValidationError('outputs');

	const conditionError = validateConditionNode(c, 'rule');
	if (conditionError) throw new RuleValidationError(conditionError);

	for (const accountId of collectReferencedIds(c, 'account_id')) {
		if (!refs.accounts.some((account) => account.id === accountId)) {
			throw new RuleValidationError('reference');
		}
	}
	for (const partyId of collectReferencedIds(c, 'third_party_id')) {
		if (!refs.thirdParties.some((party) => party.id === partyId)) {
			throw new RuleValidationError('reference');
		}
	}

	const targets = {
		category_id: refs.config.categories,
		payment_mode_id: refs.config.paymentModes,
		third_party_id: refs.thirdParties,
		project_id: refs.projects
	};
	for (const [field, value] of Object.entries(input.set)) {
		if (field === 'excluded') {
			if (typeof value !== 'boolean') throw new RuleValidationError('invalid');
		} else if (
			!(field in targets) ||
			!targets[field as keyof typeof targets].some((entry) => entry.id === value)
		)
			throw new RuleValidationError('reference');
	}
	if (input.enabled !== undefined && typeof input.enabled !== 'boolean')
		throw new RuleValidationError('invalid');
}
