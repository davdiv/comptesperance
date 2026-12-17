import {
	emptyConditionGroup,
	hasConditions,
	isConditionGroup,
	type ConditionNode
} from './conditions';

export const filterFields = [
	'filter',
	'search',
	'account_id',
	'third_party_id',
	'date_from',
	'date_to',
	'amount_min',
	'amount_max',
	'category_id',
	'payment_mode_id',
	'project_id',
	'allocation_status',
	'record_type',
	'excluded',
	'include_transfers'
] as const;
export const NO_CATEGORY = '__none__';
export type FilterField = (typeof filterFields)[number];
export interface TransactionFilters {
	filter?: ConditionNode;
	search?: string;
	account_id?: string;
	third_party_id?: string;
	date_from?: string;
	date_to?: string;
	amount_min?: string;
	amount_max?: string;
	category_id?: string;
	payment_mode_id?: string;
	project_id?: string;
	allocation_status?: string;
	record_type?: string;
	excluded?: string;
	include_transfers?: boolean;
	limit?: number;
	offset?: number;
}
export type FixedFilters = Partial<TransactionFilters>;

function parseDecimalToCentsClient(value: string | undefined): number | null {
	if (!value?.trim()) return null;
	const cleaned = value.trim().replace(/\s+/g, '').replace(',', '.');
	if (!/^-?\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
	const negative = cleaned.startsWith('-');
	const unsigned = negative ? cleaned.slice(1) : cleaned;
	const [whole, fraction = ''] = unsigned.split('.');
	const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
	return negative ? (cents === 0 ? 0 : -cents) : cents;
}

export function flatFiltersToNodes(
	filters: TransactionFilters,
	excludeFields: ReadonlySet<string> = new Set()
): ConditionNode[] {
	const nodes: ConditionNode[] = [];
	if (filters.search?.trim() && !excludeFields.has('search')) {
		const term = filters.search.trim();
		nodes.push({
			op: 'or',
			children: [
				{ field: 'label', operator: 'contains', value: term },
				{ field: 'description', operator: 'contains', value: term },
				{ field: 'notes', operator: 'contains', value: term },
				{ field: 'email', operator: 'contains', value: term }
			]
		});
	}
	if (filters.account_id && !excludeFields.has('account_id')) {
		nodes.push({ field: 'account_id', operator: 'eq', value: filters.account_id });
	}
	if (filters.third_party_id && !excludeFields.has('third_party_id')) {
		nodes.push({ field: 'third_party_id', operator: 'eq', value: filters.third_party_id });
	}
	if (filters.category_id && !excludeFields.has('category_id')) {
		if (filters.category_id === NO_CATEGORY) {
			nodes.push({ field: 'category_id', operator: 'is_empty' });
		} else {
			nodes.push({ field: 'category_id', operator: 'eq', value: filters.category_id });
		}
	}
	if (filters.payment_mode_id && !excludeFields.has('payment_mode_id')) {
		nodes.push({ field: 'payment_mode_id', operator: 'eq', value: filters.payment_mode_id });
	}
	if (filters.record_type && !excludeFields.has('record_type')) {
		nodes.push({ field: 'record_type', operator: 'eq', value: filters.record_type });
	}
	if (filters.project_id && !excludeFields.has('project_id')) {
		nodes.push({ field: 'project_id', operator: 'eq', value: filters.project_id });
	}
	if (filters.allocation_status && !excludeFields.has('allocation_status')) {
		nodes.push({ field: 'allocation_status', operator: 'eq', value: filters.allocation_status });
	}
	if ((filters.excluded === '0' || filters.excluded === '1') && !excludeFields.has('excluded')) {
		nodes.push({ field: 'excluded', operator: 'eq', value: filters.excluded === '1' });
	}
	if (filters.date_from && !excludeFields.has('date_from')) {
		nodes.push({ field: 'date', operator: 'gte', value: filters.date_from });
	}
	if (filters.date_to && !excludeFields.has('date_to')) {
		nodes.push({ field: 'date', operator: 'lte', value: filters.date_to });
	}
	const amountMin = parseDecimalToCentsClient(filters.amount_min);
	if (amountMin !== null && !excludeFields.has('amount_min')) {
		nodes.push({ field: 'amount_cents', operator: 'gte', value: amountMin });
	}
	const amountMax = parseDecimalToCentsClient(filters.amount_max);
	if (amountMax !== null && !excludeFields.has('amount_max')) {
		nodes.push({ field: 'amount_cents', operator: 'lte', value: amountMax });
	}
	return nodes;
}

export function filtersToCondition(
	filters: TransactionFilters,
	excludeFields: ReadonlySet<string> = new Set()
): ConditionNode {
	const flat = flatFiltersToNodes(filters, excludeFields);
	const tree = filters.filter && hasConditions(filters.filter) ? filters.filter : null;
	if (tree && !flat.length) return tree;
	if (!tree && flat.length) {
		return flat.length === 1 && isConditionGroup(flat[0]) ? flat[0] : { op: 'and', children: flat };
	}
	if (tree && flat.length) {
		if (isConditionGroup(tree) && tree.op === 'and') {
			return { op: 'and', children: [...tree.children, ...flat] };
		}
		return { op: 'and', children: [tree, ...flat] };
	}
	return emptyConditionGroup();
}

export function filterHref(
	current: string,
	changes: Record<string, string | number | undefined>,
	offsetKey = 'offset'
) {
	const url = new URL(current, 'http://localhost');
	url.searchParams.delete(offsetKey);
	for (const [key, value] of Object.entries(changes)) {
		if (value === undefined || value === '') url.searchParams.delete(key);
		else url.searchParams.set(key, String(value));
	}
	return url.pathname + url.search + url.hash;
}
const entityPaths = {
	account_id: '/accounts',
	third_party_id: '/third-parties',
	project_id: '/projects'
} as const;
export type EntityField = keyof typeof entityPaths;

/** Page of an account, third party or project, keeping the other entity filters fixed by the current page. */
export function entityHref(field: EntityField, id: string, fixed: FixedFilters = {}): string {
	const params = new URLSearchParams();
	for (const key of Object.keys(entityPaths) as EntityField[]) {
		const value = fixed[key];
		if (key !== field && value) params.set(key, value);
	}
	const query = params.toString();
	return `${entityPaths[field]}/${encodeURIComponent(id)}${query ? `?${query}` : ''}`;
}

export function resetFilterHref(current: string) {
	const changes = Object.fromEntries(
		[...filterFields, 'offset', 'limit'].map((key) => [key, undefined])
	);
	return filterHref(current, changes);
}
