import { emptyConditionGroup, type ConditionNode } from '#lib/conditions.ts';
import type { ImportRule, ProjectAllocation } from '#lib/types.ts';
import { m } from '#lib/paraglide/messages.js';
import { KNOWN_RECORD_TYPES, matchesImportRule, resolveImport } from './import-rules';
import {
	RuleValidationError,
	validateImportRule,
	type ImportRuleDraft
} from './import-rule-validation';
import { readConfig } from './config';
import { loadLedger, reclassifyLedger } from './ledger';
import { ensureDataRepo } from './repository';

export function ruleDraftFromForm(form: FormData): ImportRuleDraft {
	const rawConditions = String(form.get('conditions_json') ?? '').trim();
	let conditions: ConditionNode = emptyConditionGroup();
	if (rawConditions) {
		try {
			conditions = JSON.parse(rawConditions) as ConditionNode;
		} catch {
			throw new RuleValidationError('invalid');
		}
	}
	const set: Record<string, string | boolean> = {};
	for (const key of ['third_party_id', 'category_id', 'payment_mode_id', 'project_id']) {
		const value = String(form.get('set_' + key) ?? '').trim();
		if (value) set[key] = value;
	}
	const excluded = String(form.get('set_excluded') ?? '');
	if (excluded) {
		if (!['true', 'false'].includes(excluded)) throw new RuleValidationError('invalid');
		set.excluded = excluded === 'true';
	}
	return {
		id: String(form.get('id') ?? '') || undefined,
		name: String(form.get('name') ?? ''),
		enabled: form.get('enabled') === 'on',
		conditions,
		set
	};
}

export function ruleErrorMessage(error: unknown): string {
	if (error instanceof RuleValidationError) {
		if (error.reason === 'conditions') return m.rules_error_conditions();
		if (error.reason === 'outputs') return m.rules_error_outputs();
		if (error.reason === 'pattern') return m.rules_error_pattern();
		if (error.reason === 'reference') return m.rules_error_reference();
	}
	return m.rules_error_invalid();
}

export async function loadRuleContext(root?: string) {
	const repo = root ?? (await ensureDataRepo());
	const config = await readConfig(repo);
	const ledger = await loadLedger(repo, { config });
	const items = [...ledger.csvItems].sort(
		(a, b) =>
			b.transaction.date.localeCompare(a.transaction.date) ||
			a.account.id.localeCompare(b.account.id) ||
			a.transaction.id.localeCompare(b.transaction.id)
	);
	const recordTypes = [
		...new Set([
			...KNOWN_RECORD_TYPES,
			...items.map((item) => item.transaction.record_type).filter(Boolean)
		])
	].sort();
	return {
		config: ledger.config,
		accounts: ledger.accounts.map((file) => file.account),
		thirdParties: ledger.thirdParties,
		projects: ledger.projects,
		recordTypes,
		items,
		transactions: ledger.transactions,
		csvItems: ledger.csvItems
	};
}

export function ruleMatchCount(
	rule: ImportRule,
	context: Awaited<ReturnType<typeof loadRuleContext>>
) {
	return context.items.filter(({ transaction, account, format, email, resolved }) =>
		matchesImportRule({ ...rule, enabled: true }, transaction, account.id, format, {
			email,
			thirdPartyId: resolved.values.third_party_id
		})
	).length;
}

function primaryProjectId(allocations: ProjectAllocation[]): string | null {
	if (allocations.length === 1) return allocations[0].project_id;
	return allocations.length ? allocations.map((item) => item.project_id).join(',') : null;
}

export function previewImportRule(
	draft: ImportRuleDraft,
	context: Awaited<ReturnType<typeof loadRuleContext>>
) {
	validateImportRule(draft, context);
	if (draft.id && !context.config.rules.some((rule) => rule.id === draft.id))
		throw new RuleValidationError('reference');
	const rule: ImportRule = { ...draft, id: draft.id ?? '__preview__' };
	const rules = draft.id
		? context.config.rules.map((item) => (item.id === draft.id ? rule : item))
		: [...context.config.rules, rule];

	const draftConfig = { ...context.config, rules };
	const next = reclassifyLedger(context, (item, annotation) =>
		resolveImport(
			item.transaction,
			annotation,
			item.account.id,
			item.format,
			draftConfig,
			context.thirdParties,
			context.projects,
			item.email,
			item.names
		)
	);
	const key = (accountId: string, id: string) => JSON.stringify([accountId, id]);
	const before = new Map(context.transactions.map((tx) => [key(tx.account_id, tx.id), tx]));
	const after = new Map(next.transactions.map((tx) => [key(tx.account_id, tx.id), tx]));

	const evaluated = context.items
		.map(({ transaction, account, format, email }) => {
			const current = before.get(key(account.id, transaction.id))!;
			const updated = after.get(key(account.id, transaction.id))!;
			const matches = matchesImportRule(
				{ ...rule, enabled: true },
				transaction,
				account.id,
				format,
				{ email, thirdPartyId: updated.third_party_id }
			);
			if (!matches) return null;

			const changes: {
				field: string;
				before: string | boolean | null;
				after: string | boolean | null;
				explicit: boolean;
			}[] = [];

			for (const field of [
				'third_party_id',
				'category_id',
				'payment_mode_id',
				'excluded'
			] as const) {
				if (!Object.hasOwn(rule.set, field)) continue;
				changes.push({
					field,
					before: current[field],
					after: updated[field],
					explicit: current.sources[field].source === 'explicit'
				});
			}
			if (rule.set.project_id) {
				changes.push({
					field: 'project_id',
					before: primaryProjectId(current.allocations),
					after: primaryProjectId(updated.allocations),
					explicit: current.sources.allocations.source === 'explicit'
				});
			}
			const hasChange =
				changes.some((change) => change.before !== change.after) ||
				(!!rule.set.project_id &&
					JSON.stringify(current.allocations) !== JSON.stringify(updated.allocations));
			const overridden = !hasChange && changes.some((change) => change.explicit);
			return {
				id: transaction.id,
				account_id: account.id,
				account_name: account.name,
				date: transaction.date,
				label: transaction.label,
				description: transaction.description,
				amount_cents: transaction.amount_cents,
				changes,
				hasChange,
				overridden
			};
		})
		.filter((item): item is NonNullable<typeof item> => item !== null);

	const changedCount = evaluated.filter((row) => row.hasChange).length;
	const overriddenCount = evaluated.filter((row) => row.overridden).length;
	const ordered = [...evaluated].sort((a, b) => Number(b.hasChange) - Number(a.hasChange));

	return {
		count: evaluated.length,
		changedCount,
		overriddenCount,
		rows: ordered.slice(0, 8).map((item) => ({
			id: item.id,
			account_id: item.account_id,
			account_name: item.account_name,
			date: item.date,
			label: item.label,
			description: item.description,
			amount_cents: item.amount_cents,
			changes: item.changes
		}))
	};
}
