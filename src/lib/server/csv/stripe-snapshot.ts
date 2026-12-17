import { m } from '#lib/paraglide/messages.js';
import type { ParsedTransaction } from '#lib/types.ts';
import { stripeChargeTransactions, type StripeReport } from './stripe';
import { stripePayoutTransaction } from './stripe-payouts';
import { utcToLocal } from './values';

/**
 * Version tag of the JSON snapshots written by a Stripe API sync. Version 2 adds expanded payment
 * intents; syncs start over from scratch until the account has a snapshot of the current version.
 */
export const STRIPE_SNAPSHOT_VERSION = 2;
const READABLE_SNAPSHOT_VERSIONS: number[] = [1, STRIPE_SNAPSHOT_VERSION];

type Expandable<T> = string | T | null | undefined;

interface StripeBalanceTransaction {
	id: string;
	amount: number;
	fee: number;
	currency: string;
}

interface StripeRefund {
	id: string;
	amount: number;
	created: number;
	status?: string | null;
	balance_transaction?: Expandable<StripeBalanceTransaction>;
}

export interface StripeApiCharge {
	id: string;
	object?: 'charge';
	amount: number;
	amount_refunded: number;
	balance_transaction?: Expandable<StripeBalanceTransaction>;
	billing_details?: { email?: string | null } | null;
	calculated_statement_descriptor?: string | null;
	captured: boolean;
	created: number;
	currency: string;
	customer?: Expandable<{
		id: string;
		deleted?: boolean;
		email?: string | null;
		description?: string | null;
	}>;
	description?: string | null;
	failure_code?: string | null;
	invoice?: Expandable<{ id: string }>;
	metadata?: Record<string, string> | null;
	outcome?: { reason?: string | null; seller_message?: string | null } | null;
	payment_intent?: Expandable<{ id: string; metadata?: Record<string, string> | null }>;
	payment_method?: string | null;
	receipt_email?: string | null;
	refunds?: { data: StripeRefund[]; has_more?: boolean } | null;
	statement_descriptor?: string | null;
	status: string;
	transfer?: Expandable<{ id: string }>;
}

export interface StripeApiPayout {
	id: string;
	object?: 'payout';
	amount: number;
	arrival_date: number;
	balance_transaction?: Expandable<{ id: string }>;
	created: number;
	currency: string;
	description?: string | null;
	destination?: Expandable<{
		id: string;
		bank_name?: string | null;
		country?: string | null;
		last4?: string | null;
	}>;
	failure_code?: string | null;
	failure_message?: string | null;
	method?: string | null;
	statement_descriptor?: string | null;
	status: string;
	trace_id?: { status?: string | null; value?: string | null } | null;
	type?: string | null;
}

/** Raw API objects fetched by one Stripe sync, stored as a statement file. */
export interface StripeSnapshot {
	stripe_snapshot: number;
	/** Unix time of the sync. */
	fetched_at: number;
	/** Whether the key was a live one; test and live syncs each start from their own last sync. */
	livemode?: boolean;
	/** Unix time the sync fetched from, or null when it fetched everything. */
	since: number | null;
	charges: StripeApiCharge[];
	payouts: StripeApiPayout[];
}

export interface StripeSnapshotReport extends StripeReport {
	/** Local sync time, `yyyy-mm-ddThhmmss`, used to name and order the statement file. */
	statementDate?: string;
}

function readSnapshot(input: string): StripeSnapshot | null {
	if (!input.trimStart().startsWith('{')) return null;
	try {
		const value = JSON.parse(input) as Partial<StripeSnapshot>;
		return READABLE_SNAPSHOT_VERSIONS.includes(value?.stripe_snapshot as number)
			? (value as StripeSnapshot)
			: null;
	} catch {
		return null;
	}
}

/** Whether the contents are a Stripe API sync snapshot. */
export function detectStripeSnapshot(input: string): boolean {
	return readSnapshot(input) !== null;
}

const localTime = (unix: number) => utcToLocal(new Date(unix * 1000).toISOString().slice(0, 19));
const expandedId = (value: Expandable<{ id: string }>) =>
	typeof value === 'string' ? value : value?.id;
const expanded = <T extends object>(value: Expandable<T>): T | null =>
	value && typeof value === 'object' ? value : null;

function textAttributes(values: Record<string, string | null | undefined>) {
	const attributes: Record<string, string> = {};
	for (const [key, value] of Object.entries(values)) if (value) attributes[key] = value;
	return attributes;
}

function chargeRows(charge: StripeApiCharge): ParsedTransaction[] | string {
	const balance = expanded(charge.balance_transaction);
	const captured = charge.captured && charge.status !== 'failed';
	const currency = (balance?.currency ?? charge.currency).toLowerCase();
	if (captured && currency !== 'eur')
		return m.import_stripe_currency({ currency: currency.toUpperCase() });
	const refunds = (charge.refunds?.data ?? []).filter(
		({ status }) => status !== 'failed' && status !== 'canceled'
	);
	const refunded =
		charge.currency.toLowerCase() === 'eur'
			? charge.amount_refunded
			: refunds.reduce(
					(total, refund) => total - (expanded(refund.balance_transaction)?.amount ?? 0),
					0
				);
	const refundedAt = Math.max(0, ...refunds.map((refund) => refund.created));
	const customer = expanded(charge.customer);
	const known = customer && !customer.deleted ? customer : null;
	return stripeChargeTransactions({
		id: charge.id,
		raw: [JSON.stringify(charge)],
		created: localTime(charge.created),
		amount: balance?.amount ?? charge.amount,
		captured,
		fee: balance?.fee ?? 0,
		refunded,
		refundedDate: refundedAt ? localTime(refundedAt) : null,
		description: charge.description || undefined,
		attributes: textAttributes({
			status: charge.status,
			statement_descriptor: charge.statement_descriptor ?? charge.calculated_statement_descriptor,
			decline_reason:
				charge.failure_code ?? (charge.status === 'failed' ? charge.outcome?.reason : null),
			seller_message: charge.outcome?.seller_message,
			currency: charge.currency,
			card_id: charge.payment_method,
			customer_id: expandedId(charge.customer),
			customer_description: known?.description,
			customer_email: known?.email ?? charge.billing_details?.email ?? charge.receipt_email,
			invoice_id: expandedId(charge.invoice),
			transfer: expandedId(charge.transfer),
			// The payments export shows the payment intent's metadata, which the charge only copies at creation.
			resource_name:
				expanded(charge.payment_intent)?.metadata?.resource_name ?? charge.metadata?.resource_name
		})
	});
}

function payoutRow(payout: StripeApiPayout): ParsedTransaction | string {
	const currency = payout.currency.toLowerCase();
	if (currency !== 'eur') return m.import_stripe_currency({ currency: currency.toUpperCase() });
	const destination = expanded(payout.destination);
	return stripePayoutTransaction({
		id: payout.id,
		raw: [JSON.stringify(payout)],
		created: localTime(payout.created),
		arrivalDate: new Date(payout.arrival_date * 1000).toISOString().slice(0, 10),
		amount: payout.amount,
		description: payout.description || undefined,
		attributes: textAttributes({
			status: payout.status,
			type: payout.type,
			method: payout.method,
			description: payout.description,
			balance_transaction: expandedId(payout.balance_transaction),
			failure_message: payout.failure_message,
			failure_code: payout.failure_code,
			statement_descriptor: payout.statement_descriptor,
			trace_id: payout.trace_id?.value,
			destination_name: destination?.bank_name,
			destination_country: destination?.country,
			destination_last4: destination?.last4
		})
	});
}

/** Parses a sync snapshot into the same rows, with the same ids, as the payments and payouts exports. */
export function parseStripeSnapshot(input: string): StripeSnapshotReport {
	const snapshot = readSnapshot(input);
	if (!snapshot) return { transactions: [], errors: [m.import_unsupported()], identifiers: [] };
	const transactions: ParsedTransaction[] = [];
	const descriptors = new Set<string>();
	for (const charge of snapshot.charges) {
		const rows = chargeRows(charge);
		if (typeof rows === 'string') return { transactions: [], errors: [rows], identifiers: [] };
		transactions.push(...rows);
		const descriptor = rows[0].attributes?.statement_descriptor;
		if (descriptor) descriptors.add(descriptor.toUpperCase());
	}
	for (const payout of snapshot.payouts) {
		const row = payoutRow(payout);
		if (typeof row === 'string') return { transactions: [], errors: [row], identifiers: [] };
		transactions.push(row);
	}
	return {
		transactions,
		errors: [],
		identifiers: [...descriptors],
		statementDate: localTime(snapshot.fetched_at).replaceAll(':', '')
	};
}
