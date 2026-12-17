import {
	isConditionGroup,
	isConditionNot,
	type ConditionField,
	type ConditionLeaf,
	type ConditionNode,
	type ConditionOperator
} from '#lib/conditions.ts';
import type {
	Account,
	Category,
	PaymentMode,
	ThirdParty,
	Project,
	ImportRule
} from '#lib/types.ts';
import { m } from '#lib/paraglide/messages.js';
import { formatDate, formatMoney } from '#lib/format.ts';

export interface RuleOptions {
	accounts: Pick<Account, 'id' | 'name' | 'source'>[];
	categories: Category[];
	paymentModes: PaymentMode[];
	thirdParties: ThirdParty[];
	projects: Project[];
	recordTypes?: string[];
}

export interface RulePreview {
	count: number;
	changedCount: number;
	overriddenCount: number;
	rows: {
		id: string;
		account_id: string;
		account_name: string;
		date: string;
		label: string;
		amount_cents: number;
		changes: {
			field: string;
			before: string | boolean | null;
			after: string | boolean | null;
			explicit: boolean;
		}[];
	}[];
}

export function ruleFieldLabel(field: string): string {
	switch (field) {
		case 'third_party_id':
			return m.common_third_party();
		case 'category_id':
			return m.common_category();
		case 'payment_mode_id':
			return m.payment_mode();
		case 'excluded':
			return m.transaction_excluded();
		case 'project_id':
		case 'allocations':
			return m.common_project();
		default:
			return field;
	}
}

export function conditionFieldLabel(field: ConditionField): string {
	switch (field) {
		case 'label':
			return m.condition_field_label();
		case 'description':
			return m.condition_field_description();
		case 'email':
			return m.condition_field_email();
		case 'payer_name':
			return m.condition_field_payer_name();
		case 'payer_description':
			return m.condition_field_payer_description();
		case 'notes':
			return m.condition_field_notes();
		case 'account_id':
			return m.project_allocation_account();
		case 'format':
			return m.account_csv_format();
		case 'record_type':
			return m.rules_record_type();
		case 'third_party_id':
			return m.common_third_party();
		case 'direction':
			return m.rules_direction();
		case 'amount_cents':
			return m.condition_field_amount();
		case 'abs_amount_cents':
			return m.condition_field_abs_amount();
		case 'date':
			return m.common_date();
		case 'category_id':
			return m.common_category();
		case 'payment_mode_id':
			return m.payment_mode();
		case 'project_id':
			return m.common_project();
		case 'allocation_status':
			return m.allocation_status();
		case 'excluded':
			return m.transaction_excluded();
	}
}

export function conditionOperatorLabel(operator: ConditionOperator): string {
	switch (operator) {
		case 'contains':
			return m.condition_operator_contains();
		case 'equals':
			return m.condition_operator_equals();
		case 'matches':
			return m.condition_operator_matches();
		case 'is_empty':
			return m.condition_operator_is_empty();
		case 'eq':
			return m.condition_operator_eq();
		case 'gte':
			return m.condition_operator_gte();
		case 'lte':
			return m.condition_operator_lte();
	}
}

export function ruleValue(
	field: string,
	value: string | boolean | null,
	options: RuleOptions
): string {
	if (typeof value === 'boolean') return value ? m.rules_yes() : m.rules_no();
	if (!value) return '—';
	const entries =
		field === 'category_id'
			? options.categories
			: field === 'payment_mode_id'
				? options.paymentModes
				: field === 'project_id' || field === 'allocations'
					? options.projects
					: options.thirdParties;
	if ((field === 'project_id' || field === 'allocations') && value.includes(',')) {
		return value
			.split(',')
			.map((id) => entries.find((entry) => entry.id === id)?.name ?? id)
			.join(', ');
	}
	return (
		entries.find((entry) => entry.id === value)?.name ?? m.config_unknown() + ' (' + value + ')'
	);
}

function formatLeafValue(leaf: ConditionLeaf, options: RuleOptions): string {
	if (leaf.operator === 'is_empty') return '';
	const { field, value } = leaf;
	if (field === 'account_id') {
		const id = String(value ?? '');
		return options.accounts.find((a) => a.id === id)?.name ?? id;
	}
	if (field === 'third_party_id') return ruleValue('third_party_id', String(value ?? ''), options);
	if (field === 'category_id') return ruleValue('category_id', String(value ?? ''), options);
	if (field === 'payment_mode_id')
		return ruleValue('payment_mode_id', String(value ?? ''), options);
	if (field === 'project_id') return ruleValue('project_id', String(value ?? ''), options);
	if (field === 'direction') return value === 'in' ? m.account_incoming() : m.account_outgoing();
	if (field === 'format') return String(value ?? '').toUpperCase();
	if (field === 'amount_cents' || field === 'abs_amount_cents') {
		return typeof value === 'number' ? formatMoney(value) : String(value ?? '');
	}
	if (field === 'date') return typeof value === 'string' ? formatDate(value) : '';
	if (field === 'excluded') return value ? m.rules_yes() : m.rules_no();
	if (field === 'allocation_status') {
		if (value === 'allocated') return m.allocation_allocated();
		if (value === 'unallocated') return m.allocation_unallocated();
		if (value === 'partial') return m.allocation_partial();
	}
	if (leaf.operator === 'matches') return `/${String(value ?? '')}/`;
	return `“${String(value ?? '')}”`;
}

export function formatConditionSummary(
	node: ConditionNode,
	options: RuleOptions,
	parentOp?: 'and' | 'or' | 'not'
): string {
	if (isConditionGroup(node)) {
		if (!node.children.length) return '';
		const joiner =
			node.op === 'and' ? ` ${m.condition_and_short()} ` : ` ${m.condition_or_short()} `;
		const inner = node.children
			.map((child) => formatConditionSummary(child, options, node.op))
			.filter(Boolean)
			.join(joiner);
		return parentOp && parentOp !== node.op && node.children.length > 1 ? `(${inner})` : inner;
	}
	if (isConditionNot(node)) {
		const inner = formatConditionSummary(node.child, options, 'not');
		if (!inner) return '';
		return `${m.condition_not_short()} (${inner})`;
	}
	const fieldLabel = conditionFieldLabel(node.field);
	const opLabel = conditionOperatorLabel(node.operator);
	const valLabel = formatLeafValue(node, options);
	return valLabel ? `${fieldLabel} ${opLabel} ${valLabel}` : `${fieldLabel} ${opLabel}`;
}

export function ruleConditionsSummary(
	rule: Pick<ImportRule, 'conditions'>,
	options: RuleOptions
): string {
	return formatConditionSummary(rule.conditions, options);
}

export function ruleSetSummary(rule: Pick<ImportRule, 'set'>, options: RuleOptions): string {
	return Object.entries(rule.set)
		.map(([field, value]) => ruleFieldLabel(field) + ': ' + ruleValue(field, value, options))
		.join(' · ');
}
