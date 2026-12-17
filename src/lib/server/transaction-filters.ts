import {
	hasConditions,
	isConditionGroup,
	isConditionNot,
	normalizeConditionNode,
	normalizeImportText,
	validateConditionNode,
	type ConditionLeaf,
	type ConditionNode
} from '#lib/conditions.ts';
import { filterFields, NO_CATEGORY, type TransactionFilters } from '#lib/transaction-filters.ts';
import { PAGE_SIZE, paginate } from '#lib/pagination.ts';
import { parseDecimalToCents } from './money';

const ALLOCATION_EXISTS =
	'EXISTS (SELECT 1 FROM project_allocations pa JOIN projects p ON p.id=pa.project_id WHERE pa.account_id=t.account_id AND pa.transaction_id=t.id)';
const ALLOCATION_SUM =
	'(SELECT COALESCE(SUM(ABS(pa.amount_cents)),0) FROM project_allocations pa JOIN projects p ON p.id=pa.project_id WHERE pa.account_id=t.account_id AND pa.transaction_id=t.id)';

export function parseTransactionFilters(
	url: URL,
	fixed: Partial<TransactionFilters> = {},
	defaults: Partial<TransactionFilters> = {}
): TransactionFilters {
	const filters: TransactionFilters = { ...defaults };
	for (const field of filterFields) {
		const value = url.searchParams.get(field)?.trim();
		if (field === 'include_transfers') {
			if (value === '1' || value === '0') filters.include_transfers = value === '1';
		} else if (field === 'filter') {
			if (value) {
				try {
					const parsed = normalizeConditionNode(JSON.parse(value));
					if (hasConditions(parsed) && validateConditionNode(parsed, 'filter') === null) {
						filters.filter = parsed;
					}
				} catch {
					// ignore malformed filter JSON
				}
			}
		} else if (value) {
			filters[field] = value;
		}
	}
	for (const field of ['date_from', 'date_to'] as const) {
		const value = filters[field];
		if (
			value &&
			(!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
				Number.isNaN(new Date(value).getTime()) ||
				new Date(value).toISOString().slice(0, 10) !== value)
		)
			delete filters[field];
	}
	for (const field of ['amount_min', 'amount_max'] as const) {
		const value = filters[field];
		if (value && parseDecimalToCents(value) === null) delete filters[field];
	}
	if (!['allocated', 'unallocated', 'partial'].includes(filters.allocation_status ?? ''))
		delete filters.allocation_status;
	if (!['0', '1'].includes(filters.excluded ?? '')) delete filters.excluded;
	const integer = (key: string, fallback: number, max: number) => {
		const n = Number(url.searchParams.get(key) ?? fallback);
		return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
	};
	filters.limit = Math.max(1, integer('limit', defaults.limit ?? PAGE_SIZE, 1000));
	filters.offset = integer('offset', 0, Number.MAX_SAFE_INTEGER);
	return { ...filters, ...fixed };
}

function sqlTextColumn(field: ConditionLeaf['field']): string {
	switch (field) {
		case 'label':
			return "COALESCE(t.label, '')";
		case 'description':
			return "COALESCE(t.description, '')";
		case 'email':
			return "COALESCE(NULLIF(t.email, ''), json_extract(t.attributes_json, '$.customer_email'), '')";
		case 'payer_name':
			return "COALESCE(json_extract(t.attributes_json, '$.resource_name'), '')";
		case 'payer_description':
			return "COALESCE(json_extract(t.attributes_json, '$.customer_description'), '')";
		case 'notes':
			return "COALESCE(t.notes, '')";
		default:
			return "''";
	}
}

function compileLeafToSql(leaf: ConditionLeaf, params: (string | number)[]): string | null {
	const { field, operator, value } = leaf;

	if (
		field === 'label' ||
		field === 'description' ||
		field === 'email' ||
		field === 'payer_name' ||
		field === 'payer_description' ||
		field === 'notes'
	) {
		const col = sqlTextColumn(field);
		if (operator === 'is_empty') return `TRIM(${col}) = ''`;
		if (typeof value !== 'string') return '0';
		if (operator === 'contains') {
			params.push(normalizeImportText(value));
			return `INSTR(norm_text(${col}), ?) > 0`;
		}
		if (operator === 'equals') {
			params.push(normalizeImportText(value));
			return `norm_text(${col}) = ?`;
		}
		if (operator === 'matches') {
			params.push(value);
			return `regex_match(?, ${col}) = 1`;
		}
		return '0';
	}

	switch (field) {
		case 'account_id':
			if (typeof value !== 'string') return '0';
			params.push(value);
			return "COALESCE(t.account_id, '') = ?";
		case 'record_type':
			if (typeof value !== 'string') return '0';
			params.push(value);
			return "COALESCE(t.record_type, '') = ?";
		case 'format':
			if (typeof value !== 'string') return '0';
			params.push(value);
			return "(COALESCE(t.source, '') = 'csv' AND COALESCE(a.csv_format, '') = ?)";
		case 'third_party_id':
			if (operator === 'is_empty') return "COALESCE(t.third_party_id, '') = ''";
			if (typeof value !== 'string') return '0';
			params.push(value);
			return "COALESCE(t.third_party_id, '') = ?";
		case 'category_id':
			if (operator === 'is_empty') return "COALESCE(t.category_id, '') = ''";
			if (typeof value !== 'string') return '0';
			params.push(value);
			return "COALESCE(t.category_id, '') = ?";
		case 'payment_mode_id':
			if (operator === 'is_empty') return "COALESCE(t.payment_mode_id, '') = ''";
			if (typeof value !== 'string') return '0';
			params.push(value);
			return "COALESCE(t.payment_mode_id, '') = ?";
		case 'direction':
			return value === 'in' ? 't.amount_cents > 0' : 't.amount_cents < 0';
		case 'amount_cents': {
			if (typeof value !== 'number') return '0';
			params.push(value);
			const sqlOp = operator === 'gte' ? '>=' : operator === 'lte' ? '<=' : '=';
			return `t.amount_cents ${sqlOp} ?`;
		}
		case 'abs_amount_cents': {
			if (typeof value !== 'number') return '0';
			params.push(value);
			const sqlOp = operator === 'gte' ? '>=' : operator === 'lte' ? '<=' : '=';
			return `ABS(t.amount_cents) ${sqlOp} ?`;
		}
		case 'date': {
			if (typeof value !== 'string') return '0';
			params.push(value);
			if (operator === 'gte') return 'substr(t.date, 1, 10) >= ?';
			if (operator === 'lte') return 'substr(t.date, 1, 10) <= ?';
			return 'substr(t.date, 1, 10) = ?';
		}
		case 'project_id':
			if (typeof value !== 'string') return '0';
			params.push(value);
			return 'EXISTS (SELECT 1 FROM project_allocations pa WHERE pa.account_id=t.account_id AND pa.transaction_id=t.id AND pa.project_id=?)';
		case 'allocation_status':
			if (value === 'allocated')
				return `(${ALLOCATION_EXISTS} AND ${ALLOCATION_SUM} = ABS(t.amount_cents))`;
			if (value === 'unallocated') return `(NOT ${ALLOCATION_EXISTS})`;
			if (value === 'partial')
				return `(${ALLOCATION_EXISTS} AND ${ALLOCATION_SUM} > 0 AND ${ALLOCATION_SUM} < ABS(t.amount_cents))`;
			return '0';
		case 'excluded':
			params.push(value ? 1 : 0);
			return 't.excluded = ?';
	}
}

export function compileConditionToSql(
	node: ConditionNode,
	params: (string | number)[]
): string | null {
	if (isConditionGroup(node)) {
		const parts = node.children
			.map((child) => compileConditionToSql(child, params))
			.filter((part): part is string => Boolean(part));
		if (!parts.length) return null;
		const joiner = node.op === 'and' ? ' AND ' : ' OR ';
		return `(${parts.join(joiner)})`;
	}
	if (isConditionNot(node)) {
		const inner = compileConditionToSql(node.child, params);
		return inner ? `(NOT (${inner}))` : null;
	}
	return compileLeafToSql(node, params);
}

export function transactionWhere(filters: TransactionFilters) {
	const where: string[] = [];
	const params: (string | number)[] = [];
	if (filters.filter && hasConditions(filters.filter)) {
		const sql = compileConditionToSql(filters.filter, params);
		if (sql) where.push(sql);
	}
	if (filters.category_id === NO_CATEGORY) where.push("COALESCE(t.category_id, '') = ''");
	for (const key of [
		'account_id',
		'third_party_id',
		'category_id',
		'payment_mode_id',
		'record_type'
	] as const)
		if (filters[key] && !(key === 'category_id' && filters[key] === NO_CATEGORY)) {
			where.push('t.' + key + ' = ?');
			params.push(filters[key]!);
		}
	if (filters.excluded === '0' || filters.excluded === '1') {
		where.push('t.excluded = ?');
		params.push(Number(filters.excluded));
	}
	if (filters.date_from) {
		where.push('t.date >= ?');
		params.push(filters.date_from);
	}
	if (filters.date_to) {
		where.push("t.date < date(?, '+1 day')");
		params.push(filters.date_to);
	}
	const amountMin = parseDecimalToCents(filters.amount_min);
	if (amountMin !== null) {
		where.push('t.amount_cents >= ?');
		params.push(amountMin);
	}
	const amountMax = parseDecimalToCents(filters.amount_max);
	if (amountMax !== null) {
		where.push('t.amount_cents <= ?');
		params.push(amountMax);
	}
	if (filters.project_id) {
		where.push(
			'EXISTS (SELECT 1 FROM project_allocations pa WHERE pa.account_id=t.account_id AND pa.transaction_id=t.id AND pa.project_id=?)'
		);
		params.push(filters.project_id);
	}
	if (filters.allocation_status === 'allocated')
		where.push(ALLOCATION_EXISTS, ALLOCATION_SUM + ' = ABS(t.amount_cents)');
	if (filters.allocation_status === 'unallocated') where.push('NOT ' + ALLOCATION_EXISTS);
	if (filters.allocation_status === 'partial')
		where.push(
			ALLOCATION_EXISTS,
			ALLOCATION_SUM + ' > 0',
			ALLOCATION_SUM + ' < ABS(t.amount_cents)'
		);
	if (filters.search?.trim()) {
		where.push(
			"(t.label LIKE ? OR COALESCE(t.description,'') LIKE ? OR COALESCE(t.notes,'') LIKE ? OR COALESCE(c.name,'') LIKE ? OR COALESCE(pm.name,'') LIKE ? OR COALESCE(tp.name,'') LIKE ? OR COALESCE(t.email,'') LIKE ?)"
		);
		params.push(...Array(7).fill('%' + filters.search.trim() + '%'));
	}
	return { where, params };
}

export function visiblePage<T>(
	items: T[],
	filters: TransactionFilters,
	transfer: (item: T) => boolean
) {
	const visible = filters.include_transfers ? items : items.filter((item) => !transfer(item));
	return {
		rows: paginate(visible, { ...filters, limit: filters.limit ?? Math.max(1, visible.length) })
			.rows,
		hidden_transfer_count: items.length - visible.length
	};
}
