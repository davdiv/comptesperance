import { negateAmountPerspective } from '#lib/conditions.ts';
import { KNOWN_RECORD_TYPES } from './import-rules';
import { parseTransactionFilters } from './transaction-filters';
import { parseDecimalToCents } from './money';
import {
	listAccountsWithTotals,
	listDistinctRecordTypes,
	listThirdPartiesWithCounts,
	listProjectsWithTotals,
	listTransactions
} from './queries';
import type { TransactionFilters } from '#lib/transaction-filters.ts';
export async function transactionFilterState(
	url: URL,
	fixed: Partial<TransactionFilters> = {},
	defaults: Partial<TransactionFilters> = {}
) {
	const [accounts, thirdParties, projects, existingRecordTypes] = await Promise.all([
		listAccountsWithTotals(),
		listThirdPartiesWithCounts(),
		listProjectsWithTotals(),
		listDistinctRecordTypes()
	]);
	const filters = parseTransactionFilters(url, fixed, defaults);
	const recordTypes = [...new Set([...KNOWN_RECORD_TYPES, 'manual', ...existingRecordTypes])];
	return {
		filters,
		fixedFilters: fixed,
		filterUrl: url.pathname + url.search,
		filterOptions: {
			accounts,
			thirdParties,
			projects,
			recordTypes
		},
		includeTransfers: !!filters.include_transfers
	};
}
export function thirdPartyQueryFilters(filters: TransactionFilters): TransactionFilters {
	const negate = (value?: string) => {
		const cents = parseDecimalToCents(value);
		if (cents === null) return undefined;
		return cents === 0 ? '0' : (-cents / 100).toFixed(2);
	};
	return {
		...filters,
		...(filters.filter ? { filter: negateAmountPerspective(filters.filter) } : {}),
		amount_min: negate(filters.amount_max),
		amount_max: negate(filters.amount_min)
	};
}
export function thirdPartyPerspective(result: Awaited<ReturnType<typeof listTransactions>>) {
	const negate = (value: number) => (value === 0 ? 0 : -value);
	return {
		...result,
		total_cents: negate(result.total_cents),
		incoming_cents: negate(result.outgoing_cents),
		outgoing_cents: negate(result.incoming_cents),
		transactions: result.transactions.map((tx) => ({
			...tx,
			amount_cents: negate(tx.amount_cents),
			allocations: tx.allocations.map((a) => ({ ...a, amount_cents: negate(a.amount_cents) })),
			allocation_details: tx.allocation_details.map((a) => ({
				...a,
				amount_cents: negate(a.amount_cents)
			}))
		}))
	};
}
