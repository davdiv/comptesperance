import { CSV_FORMATS } from './types';

export const TEXT_CONDITION_FIELDS = [
	'label',
	'description',
	'email',
	'payer_name',
	'payer_description',
	'notes'
] as const;

export const RULE_CONDITION_FIELDS = [
	'label',
	'description',
	'email',
	'payer_name',
	'payer_description',
	'account_id',
	'format',
	'record_type',
	'third_party_id',
	'direction',
	'amount_cents',
	'abs_amount_cents',
	'date'
] as const;

export const FILTER_ONLY_CONDITION_FIELDS = [
	'notes',
	'category_id',
	'payment_mode_id',
	'project_id',
	'allocation_status',
	'excluded'
] as const;

export const CONDITION_FIELDS = [
	...RULE_CONDITION_FIELDS,
	...FILTER_ONLY_CONDITION_FIELDS
] as const;

export type TextConditionField = (typeof TEXT_CONDITION_FIELDS)[number];
export type RuleConditionField = (typeof RULE_CONDITION_FIELDS)[number];
export type FilterOnlyConditionField = (typeof FILTER_ONLY_CONDITION_FIELDS)[number];
export type ConditionField = (typeof CONDITION_FIELDS)[number];

export type ConditionOperator =
	'contains' | 'equals' | 'matches' | 'is_empty' | 'eq' | 'gte' | 'lte';

export interface ConditionLeaf {
	field: ConditionField;
	operator: ConditionOperator;
	value?: string | number | boolean;
}

export interface ConditionGroup {
	op: 'and' | 'or';
	children: ConditionNode[];
}

export interface ConditionNot {
	op: 'not';
	child: ConditionNode;
}

export type ConditionNode = ConditionGroup | ConditionNot | ConditionLeaf;

export interface LegacyRuleConditions {
	text?: string;
	pattern?: string;
	account_id?: string;
	third_party_id?: string;
	direction?: 'in' | 'out';
	min_cents?: number;
	max_cents?: number;
	from_date?: string;
	to_date?: string;
	format?: string;
	record_type?: string;
}

export interface ConditionTarget {
	label: string;
	description?: string | null;
	email?: string | null;
	attributes?: Record<string, string> | null;
	notes?: string | null;
	account_id: string;
	format?: string | null;
	record_type: string;
	third_party_id?: string | null;
	amount_cents: number;
	date: string;
	category_id?: string | null;
	payment_mode_id?: string | null;
	project_ids?: string[];
	allocation_status?: 'allocated' | 'unallocated' | 'partial';
	excluded?: boolean;
}

const RULE_TEXT_FIELDS: readonly TextConditionField[] = [
	'label',
	'description',
	'email',
	'payer_name',
	'payer_description'
];

const FIELD_OPERATORS: Record<ConditionField, readonly ConditionOperator[]> = {
	label: ['contains', 'equals', 'matches', 'is_empty'],
	description: ['contains', 'equals', 'matches', 'is_empty'],
	email: ['contains', 'equals', 'matches', 'is_empty'],
	payer_name: ['contains', 'equals', 'matches', 'is_empty'],
	payer_description: ['contains', 'equals', 'matches', 'is_empty'],
	notes: ['contains', 'equals', 'matches', 'is_empty'],
	account_id: ['eq'],
	format: ['eq'],
	record_type: ['eq'],
	third_party_id: ['eq', 'is_empty'],
	direction: ['eq'],
	amount_cents: ['eq', 'gte', 'lte'],
	abs_amount_cents: ['eq', 'gte', 'lte'],
	date: ['eq', 'gte', 'lte'],
	category_id: ['eq', 'is_empty'],
	payment_mode_id: ['eq', 'is_empty'],
	project_id: ['eq'],
	allocation_status: ['eq'],
	excluded: ['eq']
};

export function operatorsForField(field: ConditionField): readonly ConditionOperator[] {
	return FIELD_OPERATORS[field];
}

export function isConditionField(value: unknown): value is ConditionField {
	return typeof value === 'string' && (CONDITION_FIELDS as readonly string[]).includes(value);
}

export function isRuleConditionField(field: ConditionField): field is RuleConditionField {
	return (RULE_CONDITION_FIELDS as readonly string[]).includes(field);
}

export function isTextConditionField(field: ConditionField): field is TextConditionField {
	return (TEXT_CONDITION_FIELDS as readonly string[]).includes(field);
}

export function isConditionGroup(node: ConditionNode): node is ConditionGroup {
	return 'op' in node && (node.op === 'and' || node.op === 'or');
}

export function isConditionNot(node: ConditionNode): node is ConditionNot {
	return 'op' in node && node.op === 'not';
}

export function isConditionLeaf(node: ConditionNode): node is ConditionLeaf {
	return 'field' in node;
}

export function emptyConditionGroup(op: 'and' | 'or' = 'and'): ConditionGroup {
	return { op, children: [] };
}

export function defaultLeaf(field: ConditionField = 'label'): ConditionLeaf {
	const operator = operatorsForField(field)[0];
	if (field === 'excluded') return { field, operator, value: true };
	if (field === 'direction') return { field, operator, value: 'out' };
	if (field === 'format') return { field, operator, value: 'ccp' };
	if (field === 'allocation_status') return { field, operator, value: 'unallocated' };
	if (field === 'amount_cents' || field === 'abs_amount_cents') {
		return { field, operator: 'gte', value: 0 };
	}
	return { field, operator, value: '' };
}

export function normalizeImportText(value: string): string {
	return value
		.normalize('NFD')
		.replace(/\p{Mn}/gu, '')
		.trim()
		.toUpperCase();
}

export function importPattern(pattern: string): RegExp {
	return new RegExp(pattern.normalize('NFD').replace(/\p{Mn}/gu, ''), 'iu');
}

export function isValidIsoDate(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const parsed = new Date(value + 'T00:00:00.000Z');
	return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isModernConditionNode(raw: unknown): raw is ConditionNode {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
	const record = raw as Record<string, unknown>;
	return (
		record.op === 'and' ||
		record.op === 'or' ||
		record.op === 'not' ||
		typeof record.field === 'string'
	);
}

export function convertLegacyRuleConditions(raw: LegacyRuleConditions): ConditionNode {
	const children: ConditionNode[] = [];
	if (raw.text) {
		children.push({
			op: 'or',
			children: RULE_TEXT_FIELDS.map((field) => ({
				field,
				operator: 'contains',
				value: raw.text!
			}))
		});
	}
	if (raw.pattern) {
		children.push({
			op: 'or',
			children: RULE_TEXT_FIELDS.map((field) => ({
				field,
				operator: 'matches',
				value: raw.pattern!
			}))
		});
	}
	if (raw.account_id) children.push({ field: 'account_id', operator: 'eq', value: raw.account_id });
	if (raw.third_party_id)
		children.push({ field: 'third_party_id', operator: 'eq', value: raw.third_party_id });
	if (raw.direction) children.push({ field: 'direction', operator: 'eq', value: raw.direction });
	if (raw.min_cents !== undefined)
		children.push({ field: 'abs_amount_cents', operator: 'gte', value: raw.min_cents });
	if (raw.max_cents !== undefined)
		children.push({ field: 'abs_amount_cents', operator: 'lte', value: raw.max_cents });
	if (raw.from_date) children.push({ field: 'date', operator: 'gte', value: raw.from_date });
	if (raw.to_date) children.push({ field: 'date', operator: 'lte', value: raw.to_date });
	if (raw.format) children.push({ field: 'format', operator: 'eq', value: raw.format });
	if (raw.record_type)
		children.push({ field: 'record_type', operator: 'eq', value: raw.record_type });
	if (children.length === 1) return children[0];
	return { op: 'and', children };
}

export function normalizeConditionNode(raw: unknown): ConditionNode {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return emptyConditionGroup();
	}
	if (isModernConditionNode(raw)) {
		return raw;
	}
	return convertLegacyRuleConditions(raw as LegacyRuleConditions);
}

export function ensureRootGroup(node: ConditionNode | null | undefined): ConditionGroup {
	if (!node) return emptyConditionGroup();
	if (isConditionGroup(node)) return node;
	return { op: 'and', children: [node] };
}

export function hasConditions(node: ConditionNode | null | undefined): boolean {
	if (!node) return false;
	if (isConditionLeaf(node)) return true;
	if (isConditionNot(node)) return hasConditions(node.child);
	return node.children.some((child) => hasConditions(child));
}

export function referencesField(
	node: ConditionNode | null | undefined,
	field: ConditionField
): boolean {
	if (!node) return false;
	if (isConditionLeaf(node)) return node.field === field;
	if (isConditionNot(node)) return referencesField(node.child, field);
	return node.children.some((child) => referencesField(child, field));
}

export function collectConditionFields(
	node: ConditionNode | null | undefined,
	out = new Set<ConditionField>()
): Set<ConditionField> {
	if (!node) return out;
	if (isConditionLeaf(node)) {
		out.add(node.field);
		return out;
	}
	if (isConditionNot(node)) return collectConditionFields(node.child, out);
	for (const child of node.children) collectConditionFields(child, out);
	return out;
}

export function collectReferencedIds(
	node: ConditionNode | null | undefined,
	field: 'account_id' | 'third_party_id' | 'category_id' | 'payment_mode_id' | 'project_id',
	out = new Set<string>()
): Set<string> {
	if (!node) return out;
	if (isConditionLeaf(node)) {
		if (
			node.field === field &&
			node.operator === 'eq' &&
			typeof node.value === 'string' &&
			node.value
		) {
			out.add(node.value);
		}
		return out;
	}
	if (isConditionNot(node)) return collectReferencedIds(node.child, field, out);
	for (const child of node.children) collectReferencedIds(child, field, out);
	return out;
}

export function stripFilterOnlyConditions(node: ConditionNode | null | undefined): {
	condition: ConditionNode | null;
	omitted: ConditionField[];
} {
	const omittedSet = new Set<ConditionField>();
	function walk(current: ConditionNode | null | undefined): ConditionNode | null {
		if (!current) return null;
		if (isConditionLeaf(current)) {
			if (!isRuleConditionField(current.field)) {
				omittedSet.add(current.field);
				return null;
			}
			return current;
		}
		if (isConditionNot(current)) {
			const child = walk(current.child);
			return child ? { op: 'not', child } : null;
		}
		const children = current.children
			.map((child) => walk(child))
			.filter((child): child is ConditionNode => child !== null);
		if (!children.length) return null;
		if (children.length === 1) return children[0];
		return { op: current.op, children };
	}
	return { condition: walk(node), omitted: [...omittedSet] };
}

export function sanitizeFilterCondition(node: ConditionNode): ConditionNode | null {
	if (isConditionLeaf(node)) {
		return validateConditionNode(node, 'filter') === null ? node : null;
	}
	if (isConditionNot(node)) {
		const inner = sanitizeFilterCondition(node.child);
		return inner ? { op: 'not', child: inner } : null;
	}
	const children = node.children
		.map((child) => sanitizeFilterCondition(child))
		.filter((child): child is ConditionNode => child !== null);
	if (!children.length) return null;
	if (children.length === 1) return children[0];
	return { op: node.op, children };
}

export function negateAmountPerspective(node: ConditionNode): ConditionNode {
	if (isConditionGroup(node)) {
		return { op: node.op, children: node.children.map(negateAmountPerspective) };
	}
	if (isConditionNot(node)) {
		return { op: 'not', child: negateAmountPerspective(node.child) };
	}
	if (node.field === 'amount_cents' && typeof node.value === 'number') {
		const value = node.value === 0 ? 0 : -node.value;
		const operator =
			node.operator === 'gte' ? 'lte' : node.operator === 'lte' ? 'gte' : node.operator;
		return { field: 'amount_cents', operator, value };
	}
	if (node.field === 'direction' && (node.value === 'in' || node.value === 'out')) {
		return { field: 'direction', operator: 'eq', value: node.value === 'in' ? 'out' : 'in' };
	}
	return node;
}

export type ConditionValidationReason = 'conditions' | 'pattern' | 'invalid';

export function validateConditionNode(
	node: unknown,
	mode: 'rule' | 'filter'
): ConditionValidationReason | null {
	if (!node || typeof node !== 'object' || Array.isArray(node)) return 'invalid';
	const record = node as Record<string, unknown>;

	if (record.op === 'and' || record.op === 'or') {
		if (!Array.isArray(record.children)) return 'invalid';
		if (mode === 'rule' && record.children.length === 0) return 'conditions';
		for (const child of record.children) {
			const err = validateConditionNode(child, mode);
			if (err) return err;
		}
		return null;
	}

	if (record.op === 'not') {
		if (!record.child) return 'conditions';
		return validateConditionNode(record.child, mode);
	}

	if (!isConditionField(record.field)) return 'invalid';
	const field = record.field;
	if (mode === 'rule' && !isRuleConditionField(field)) return 'invalid';
	const allowedOps = operatorsForField(field);
	if (
		typeof record.operator !== 'string' ||
		!allowedOps.includes(record.operator as ConditionOperator)
	) {
		return 'invalid';
	}
	const operator = record.operator as ConditionOperator;
	const value = record.value;

	if (operator === 'is_empty') {
		if (value !== undefined && value !== '' && value !== null) return 'invalid';
		return null;
	}

	if (isTextConditionField(field)) {
		if (typeof value !== 'string' || !value.trim()) return 'invalid';
		if (operator === 'matches') {
			try {
				importPattern(value);
			} catch {
				return 'pattern';
			}
		}
		return null;
	}

	if (field === 'amount_cents') {
		if (typeof value !== 'number' || !Number.isSafeInteger(value)) return 'invalid';
		return null;
	}

	if (field === 'abs_amount_cents') {
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return 'invalid';
		return null;
	}

	if (field === 'date') {
		if (typeof value !== 'string' || !isValidIsoDate(value)) return 'invalid';
		return null;
	}

	if (field === 'direction') {
		if (value !== 'in' && value !== 'out') return 'invalid';
		return null;
	}

	if (field === 'format') {
		if (typeof value !== 'string' || !(CSV_FORMATS as readonly string[]).includes(value))
			return 'invalid';
		return null;
	}

	if (field === 'allocation_status') {
		if (value !== 'allocated' && value !== 'unallocated' && value !== 'partial') return 'invalid';
		return null;
	}

	if (field === 'excluded') {
		if (typeof value !== 'boolean') return 'invalid';
		return null;
	}

	// Reference / string equality fields (account_id, record_type, third_party_id, category_id, payment_mode_id, project_id)
	if (typeof value !== 'string' || !value.trim()) return 'invalid';
	return null;
}

function textValueForField(field: TextConditionField, target: ConditionTarget): string {
	switch (field) {
		case 'label':
			return target.label ?? '';
		case 'description':
			return target.description ?? '';
		case 'email':
			return target.email ?? target.attributes?.customer_email ?? '';
		case 'payer_name':
			return target.attributes?.resource_name ?? '';
		case 'payer_description':
			return target.attributes?.customer_description ?? '';
		case 'notes':
			return target.notes ?? '';
	}
}

export function evaluateCondition(node: ConditionNode, target: ConditionTarget): boolean {
	if (isConditionGroup(node)) {
		if (!node.children.length) return false;
		return node.op === 'and'
			? node.children.every((child) => evaluateCondition(child, target))
			: node.children.some((child) => evaluateCondition(child, target));
	}
	if (isConditionNot(node)) {
		return !evaluateCondition(node.child, target);
	}

	const { field, operator, value } = node;

	if (isTextConditionField(field)) {
		const raw = textValueForField(field, target);
		if (operator === 'is_empty') return raw.trim() === '';
		if (typeof value !== 'string') return false;
		const normalized = normalizeImportText(raw);
		if (operator === 'contains') return normalized.includes(normalizeImportText(value));
		if (operator === 'equals') return normalized === normalizeImportText(value);
		if (operator === 'matches') return importPattern(value).test(normalized);
		return false;
	}

	switch (field) {
		case 'account_id':
			return target.account_id === value;
		case 'format':
			return (target.format ?? '') === value;
		case 'record_type':
			return target.record_type === value;
		case 'third_party_id':
			return operator === 'is_empty'
				? !target.third_party_id
				: (target.third_party_id ?? '') === value;
		case 'direction':
			return value === 'in' ? target.amount_cents > 0 : target.amount_cents < 0;
		case 'amount_cents': {
			if (typeof value !== 'number') return false;
			if (operator === 'eq') return target.amount_cents === value;
			if (operator === 'gte') return target.amount_cents >= value;
			if (operator === 'lte') return target.amount_cents <= value;
			return false;
		}
		case 'abs_amount_cents': {
			if (typeof value !== 'number') return false;
			const abs = Math.abs(target.amount_cents);
			if (operator === 'eq') return abs === value;
			if (operator === 'gte') return abs >= value;
			if (operator === 'lte') return abs <= value;
			return false;
		}
		case 'date': {
			if (typeof value !== 'string') return false;
			const day = target.date.slice(0, 10);
			if (operator === 'eq') return day === value;
			if (operator === 'gte') return day >= value;
			if (operator === 'lte') return day <= value;
			return false;
		}
		case 'category_id':
			return operator === 'is_empty' ? !target.category_id : (target.category_id ?? '') === value;
		case 'payment_mode_id':
			return operator === 'is_empty'
				? !target.payment_mode_id
				: (target.payment_mode_id ?? '') === value;
		case 'project_id':
			return typeof value === 'string' && (target.project_ids ?? []).includes(value);
		case 'allocation_status':
			return target.allocation_status === value;
		case 'excluded':
			return Boolean(target.excluded) === value;
	}
}
