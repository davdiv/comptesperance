import type { DateFormat, ParsedTransaction } from '#lib/types.ts';
import type { StripeReport } from './stripe';
import { hasHeaderColumns, parseHeaderedCsv } from './table';
import {
	dateFormatError,
	detectDecimalSeparator,
	parseAmountToCents,
	parseDate,
	resolveDateFormat,
	utcToLocal
} from './values';
import { m } from '#lib/paraglide/messages.js';

/** Columns of the Stripe Dashboard payouts export (payouts.csv). */
const HEADER_NAMES = {
	id: 'id',
	amount: 'Amount',
	created: 'Created (UTC)',
	currency: 'Currency',
	livemode: 'Livemode',
	arrival_date: 'Arrival Date (UTC)',
	source_type: 'Source Type',
	destination: 'Destination',
	status: 'Status',
	type: 'Type',
	method: 'Method',
	description: 'Description',
	balance_transaction: 'Balance Transaction',
	failure_balance_transaction: 'Failure Balance Transaction',
	failure_message: 'Failure Message',
	failure_code: 'Failure Code',
	statement_descriptor: 'Statement Descriptor',
	trace_id: 'Trace ID',
	trace_id_status: 'Trace ID Status',
	destination_name: 'Destination Name',
	destination_country: 'Destination Country',
	destination_last4: 'Destination Last 4'
} as const satisfies Record<string, string>;

type Field = keyof typeof HEADER_NAMES;

const REQUIRED: Field[] = ['id', 'amount', 'created', 'currency', 'arrival_date', 'status'];
const OPTIONAL = (Object.keys(HEADER_NAMES) as Field[]).filter(
	(field) => !REQUIRED.includes(field)
);
const TEXT_ATTRIBUTES: Field[] = [
	'status',
	'type',
	'method',
	'description',
	'balance_transaction',
	'failure_message',
	'failure_code',
	'statement_descriptor',
	'trace_id',
	'destination_name',
	'destination_country',
	'destination_last4'
];
const FAILED = new Set(['failed', 'canceled']);

/** Whether the contents look like a Stripe payouts export. */
export function detectStripePayouts(input: string): boolean {
	return hasHeaderColumns(input, [
		HEADER_NAMES.created,
		HEADER_NAMES.arrival_date,
		HEADER_NAMES.trace_id
	]);
}

/** Parses payouts (newest first) into negative transfers out of the Stripe balance. */
export function parseStripePayouts(
	input: string,
	options: { dateFormat?: DateFormat } = {}
): StripeReport {
	const fail = (error: string): StripeReport => ({
		transactions: [],
		errors: [error],
		identifiers: []
	});
	const table = parseHeaderedCsv(input, HEADER_NAMES, OPTIONAL);
	if ('error' in table) return fail(table.error);
	const { rows } = table;

	const dates = resolveDateFormat(
		{
			dates: rows.flatMap((row) => [row.get('created'), row.get('arrival_date')]),
			sorted: rows.map((row) => row.get('created')),
			descending: true
		},
		options.dateFormat
	);
	if (!dates.ok) return fail(dateFormatError(dates.reason));
	const separator = detectDecimalSeparator(rows.map((row) => row.get('amount')));
	if (!separator) return fail(m.import_decimal_separator_mixed());
	const currency = rows
		.map((row) => row.get('currency').toLowerCase())
		.find((value) => value && value !== 'eur');
	if (currency) return fail(m.import_stripe_currency({ currency: currency.toUpperCase() }));

	const errors: string[] = [];
	const transactions: ParsedTransaction[] = [];
	for (const row of rows) {
		const { line, record: raw } = row;
		const id = row.get('id');
		const parsed = parseDate(row.get('created'), dates.format);
		const created = parsed && utcToLocal(parsed);
		const amount = parseAmountToCents(row.get('amount'), separator);
		if (!id) errors.push(`Payout (line ${line}): missing id.`);
		else if (!created) errors.push(`Payout (line ${line}): unparseable date.`);
		else if (amount === null) errors.push(`Payout (line ${line}): unparseable amount.`);
		if (!id || !created || amount === null) continue;

		const attributes: Record<string, string> = {};
		for (const field of TEXT_ATTRIBUTES) {
			const value = row.get(field);
			if (value) attributes[field] = value;
		}
		transactions.push(
			stripePayoutTransaction({
				id,
				raw,
				created,
				arrivalDate: parseDate(row.get('arrival_date'), dates.format)?.slice(0, 10),
				amount,
				description: row.get('description') || undefined,
				attributes
			})
		);
	}
	return { transactions, errors, identifiers: [], dateFormat: dates.format };
}

export interface StripePayout {
	id: string;
	raw: string[];
	created: string;
	arrivalDate?: string;
	/** Amount in EUR cents. */
	amount: number;
	description?: string;
	/** Text attributes, with the CSV column keys (status, trace_id…). */
	attributes: Record<string, string>;
}

/** A payout as a negative transfer out of the Stripe balance; failed or canceled payouts are excluded. */
export function stripePayoutTransaction(payout: StripePayout): ParsedTransaction {
	const { id, raw, created, amount, attributes } = payout;
	return {
		id,
		raw,
		date: created,
		value_date: payout.arrivalDate,
		amount_cents: -amount,
		label: ['Virement Stripe', attributes.trace_id].filter(Boolean).join(' - '),
		description: payout.description,
		record_type: 'virement',
		status: attributes.status,
		attributes: { payout_id: id, ...attributes },
		excluded: FAILED.has(attributes.status?.toLowerCase() ?? '')
	};
}
