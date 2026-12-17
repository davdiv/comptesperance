import { error, fail, redirect } from '@sveltejs/kit';
import {
	emptyConditionGroup,
	isConditionGroup,
	isConditionNot,
	normalizeConditionNode,
	stripFilterOnlyConditions,
	type ConditionField,
	type ConditionNode
} from '#lib/conditions.ts';
import { requireWrite } from '#lib/server/auth.ts';
import { readConfig } from '#lib/server/config.ts';
import { saveImportRule, deleteImportRule, reorderImportRules } from '#lib/server/repository.ts';
import { automaticThirdPartyEmail } from '#lib/server/third-parties.ts';
import {
	loadRuleContext,
	previewImportRule,
	ruleDraftFromForm,
	ruleErrorMessage,
	ruleMatchCount
} from '#lib/server/rules-editor.ts';
import type { ImportRuleDraft } from '#lib/server/import-rule-validation.ts';
import type { Actions, PageServerLoad } from './$types';

function rewriteAutomaticThirdParties(node: ConditionNode): ConditionNode {
	if (isConditionGroup(node)) {
		return { op: node.op, children: node.children.map(rewriteAutomaticThirdParties) };
	}
	if (isConditionNot(node)) {
		return { op: 'not', child: rewriteAutomaticThirdParties(node.child) };
	}
	if (node.field === 'third_party_id' && node.operator === 'eq' && typeof node.value === 'string') {
		const email = automaticThirdPartyEmail(node.value);
		if (email) {
			return { field: 'email', operator: 'equals', value: email };
		}
	}
	return node;
}

export const load: PageServerLoad = async ({ url, locals }) => {
	const context = await loadRuleContext();
	let editor: ImportRuleDraft | null = null;
	let omittedFilterFields: ConditionField[] = [];
	if (locals.user.canWrite && url.searchParams.has('edit')) {
		editor = context.config.rules.find((rule) => rule.id === url.searchParams.get('edit')) ?? null;
		if (!editor) error(404, 'Not found');
	} else if (locals.user.canWrite && url.searchParams.has('new')) {
		editor = { name: '', enabled: true, conditions: emptyConditionGroup(), set: {} };
		if (url.searchParams.has('from_filter')) {
			const raw = url.searchParams.get('from_filter') ?? '';
			try {
				const parsed = normalizeConditionNode(JSON.parse(raw));
				const stripped = stripFilterOnlyConditions(parsed);
				editor.conditions = stripped.condition
					? rewriteAutomaticThirdParties(stripped.condition)
					: emptyConditionGroup();
				omittedFilterFields = stripped.omitted;
			} catch {
				// ignore malformed from_filter
			}
		} else if (url.searchParams.has('from_transaction')) {
			const item = context.items.find(
				({ account, transaction }) =>
					account.id === url.searchParams.get('from_account') &&
					transaction.id === url.searchParams.get('from_transaction')
			);
			if (!item) error(404, 'Not found');
			const current = item.resolved;
			editor.name = item.transaction.label;
			const children: ConditionNode[] = [
				{ field: 'label', operator: 'contains', value: item.transaction.label }
			];
			if (item.transaction.description?.trim()) {
				children.push({
					field: 'description',
					operator: 'contains',
					value: item.transaction.description.trim()
				});
			}
			children.push({ field: 'account_id', operator: 'eq', value: item.account.id });
			if (item.transaction.amount_cents) {
				children.push({
					field: 'direction',
					operator: 'eq',
					value: item.transaction.amount_cents > 0 ? 'in' : 'out'
				});
			}
			editor.conditions = { op: 'and', children };
			for (const field of ['third_party_id', 'category_id', 'payment_mode_id'] as const) {
				const value = current.values[field];
				if (
					value &&
					(field !== 'third_party_id' || context.thirdParties.some((party) => party.id === value))
				) {
					editor.set[field] = value;
				}
			}
			if (
				current.values.allocations.length === 1 &&
				current.values.allocations[0].amount_cents === item.transaction.amount_cents
			) {
				editor.set.project_id = current.values.allocations[0].project_id;
			}
		}
	}
	return {
		rules: context.config.rules.map((rule) => ({
			...rule,
			matchCount: ruleMatchCount(rule, context)
		})),
		options: {
			accounts: context.accounts,
			thirdParties: context.thirdParties,
			projects: context.projects,
			categories: context.config.categories,
			paymentModes: context.config.paymentModes,
			recordTypes: context.recordTypes
		},
		editor,
		omittedFilterFields
	};
};

export const actions: Actions = {
	save: async ({ request, locals }) => {
		requireWrite(locals.user);
		let draft: ImportRuleDraft | undefined;
		let id: string;
		try {
			draft = ruleDraftFromForm(await request.formData());
			id = (await saveImportRule(draft)).id;
		} catch (e) {
			return fail(400, { error: ruleErrorMessage(e), draft });
		}
		redirect(303, '/settings/rules#' + encodeURIComponent(id));
	},
	preview: async ({ request, locals }) => {
		requireWrite(locals.user);
		let draft: ImportRuleDraft | undefined;
		try {
			draft = ruleDraftFromForm(await request.formData());
			return { draft, preview: previewImportRule(draft, await loadRuleContext()) };
		} catch (e) {
			return fail(400, { error: ruleErrorMessage(e), draft });
		}
	},
	toggle: async ({ request, locals }) => {
		requireWrite(locals.user);
		const id = String((await request.formData()).get('id'));
		const rule = (await readConfig()).rules.find((item) => item.id === id);
		if (!rule) return fail(400, { error: ruleErrorMessage(null) });
		try {
			await saveImportRule({ ...rule, enabled: rule.enabled === false });
		} catch (e) {
			return fail(400, { error: ruleErrorMessage(e) });
		}
		redirect(303, '/settings/rules#' + encodeURIComponent(id));
	},
	delete: async ({ request, locals }) => {
		requireWrite(locals.user);
		try {
			await deleteImportRule(String((await request.formData()).get('id')));
		} catch (e) {
			return fail(400, { error: ruleErrorMessage(e) });
		}
		redirect(303, '/settings/rules');
	},
	move: async ({ request, locals }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		const id = String(form.get('id'));
		const direction = String(form.get('direction'));
		const ids = (await readConfig()).rules.map((rule) => rule.id);
		const index = ids.indexOf(id);
		const target = index + (direction === 'up' ? -1 : 1);
		if (!['up', 'down'].includes(direction) || index < 0 || target < 0 || target >= ids.length)
			return fail(400, { error: ruleErrorMessage(null) });
		[ids[index], ids[target]] = [ids[target], ids[index]];
		try {
			await reorderImportRules(ids);
		} catch (e) {
			return fail(400, { error: ruleErrorMessage(e) });
		}
		redirect(303, '/settings/rules#' + encodeURIComponent(id));
	}
};
