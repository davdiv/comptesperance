import { m } from '#lib/paraglide/messages.js';
import type { DateFormat, ParsedTransaction } from '#lib/types.ts';
import type { ParsedStatement } from './types';
import { hasHeaderColumns, parseHeaderedCsv, type CsvRow } from './table';
import {
	dateFormatError,
	detectDecimalSeparator,
	parseAmountToCents,
	parseDate,
	resolveDateFormat,
	utcToLocal
} from './values';

/** Columns of the Stripe Dashboard payments export (unified_payments.csv). */
const HEADER_NAMES = {
	id: 'id',
	created: 'Created date (UTC)',
	amount: 'Amount',
	amount_refunded: 'Amount Refunded',
	currency: 'Currency',
	captured: 'Captured',
	converted_amount: 'Converted Amount',
	converted_amount_refunded: 'Converted Amount Refunded',
	converted_currency: 'Converted Currency',
	decline_reason: 'Decline Reason',
	description: 'Description',
	fee: 'Fee',
	refunded_date: 'Refunded date (UTC)',
	statement_descriptor: 'Statement Descriptor',
	status: 'Status',
	seller_message: 'Seller Message',
	taxes_on_fee: 'Taxes On Fee',
	card_id: 'Card ID',
	customer_id: 'Customer ID',
	customer_description: 'Customer Description',
	customer_email: 'Customer Email',
	customer_name: 'Card Name',
	invoice_id: 'Invoice ID',
	transfer: 'Transfer',
	resource_name: 'resource_name (metadata)'
} as const satisfies Record<string, string>;

type Field = keyof typeof HEADER_NAMES;

const REQUIRED: Field[] = [
	'id',
	'created',
	'captured',
	'converted_amount',
	'converted_amount_refunded',
	'converted_currency',
	'fee',
	'refunded_date',
	'statement_descriptor',
	'status'
];
const OPTIONAL = (Object.keys(HEADER_NAMES) as Field[]).filter(
	(field) => !REQUIRED.includes(field)
);
const AMOUNT_FIELDS: Field[] = ['converted_amount', 'converted_amount_refunded', 'fee'];
const TEXT_ATTRIBUTES: Field[] = [
	'status',
	'statement_descriptor',
	'decline_reason',
	'seller_message',
	'currency',
	'card_id',
	'customer_id',
	'customer_description',
	'customer_email',
	'customer_name',
	'invoice_id',
	'transfer',
	'resource_name'
];

export interface StripeReport extends ParsedStatement {
	identifiers: string[];
	dateFormat?: DateFormat;
}

/** Whether the contents look like a Stripe payments export. */
export function detectStripe(input: string): boolean {
	return hasHeaderColumns(input, [
		HEADER_NAMES.created,
		HEADER_NAMES.converted_amount,
		HEADER_NAMES.statement_descriptor
	]);
}

/** Parses charges (newest first) into sales, Stripe fees and refunds keyed by the Stripe id. */
export function parseStripeReport(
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
			dates: rows.flatMap((row) => [row.get('created'), row.get('refunded_date')]),
			sorted: rows.map((row) => row.get('created')),
			descending: true
		},
		options.dateFormat
	);
	if (!dates.ok) return fail(dateFormatError(dates.reason));
	const separator = detectDecimalSeparator(
		rows.flatMap((row) => AMOUNT_FIELDS.map((field) => row.get(field)))
	);
	if (!separator) return fail(m.import_decimal_separator_mixed());
	const currency = rows
		.map((row) => row.get('converted_currency').toLowerCase())
		.find((value) => value && value !== 'eur');
	if (currency) return fail(m.import_stripe_currency({ currency: currency.toUpperCase() }));

	const date = (row: CsvRow<Field>, field: Field) => {
		const parsed = parseDate(row.get(field), dates.format);
		return parsed && utcToLocal(parsed);
	};
	const cents = (row: CsvRow<Field>, field: Field) => parseAmountToCents(row.get(field), separator);
	const errors: string[] = [];
	const transactions: ParsedTransaction[] = [];
	const descriptors = new Set<string>();

	for (const row of rows) {
		const { line, record: raw } = row;
		const id = row.get('id');
		const created = date(row, 'created');
		const amount = cents(row, 'converted_amount');
		if (!id) errors.push(`Transaction (line ${line}): missing id.`);
		else if (!created) errors.push(`Transaction (line ${line}): unparseable date.`);
		else if (amount === null) errors.push(`Transaction (line ${line}): unparseable amount.`);
		if (!id || !created || amount === null) continue;

		const descriptor = row.get('statement_descriptor');
		if (descriptor) descriptors.add(descriptor.toUpperCase());
		const captured = row.get('captured').toLowerCase() === 'true';
		const attributes: Record<string, string> = {};
		for (const field of TEXT_ATTRIBUTES) {
			const value = row.get(field);
			if (value) attributes[field] = value;
		}
		transactions.push(
			...stripeChargeTransactions({
				id,
				raw,
				created,
				amount,
				captured,
				fee: cents(row, 'fee') ?? 0,
				refunded: cents(row, 'converted_amount_refunded') ?? 0,
				refundedDate: date(row, 'refunded_date'),
				description: row.get('description') || undefined,
				attributes
			})
		);
	}

	return { transactions, errors, identifiers: [...descriptors], dateFormat: dates.format };
}

export interface StripeCharge {
	id: string;
	raw: string[];
	created: string;
	/** Amount in EUR cents. */
	amount: number;
	captured: boolean;
	fee: number;
	refunded: number;
	refundedDate?: string | null;
	description?: string;
	/** Text attributes, with the CSV column keys (status, customer_email, resource_name…). */
	attributes: Record<string, string>;
}

/** A charge as a sale, plus its Stripe fee and refund rows; failed or uncaptured charges have neither. */
export function stripeChargeTransactions(charge: StripeCharge): ParsedTransaction[] {
	const { id, raw, created, amount, captured } = charge;
	const fee = captured ? charge.fee : 0;
	const refunded = captured ? charge.refunded : 0;
	const child = (suffix: string, label: string, amount_cents: number, date = created) => ({
		id: `${id}:${suffix}`,
		raw,
		date,
		amount_cents,
		label,
		record_type: suffix,
		attributes: { parent_id: id },
		excluded: false
	});
	const transactions: ParsedTransaction[] = [
		{
			id,
			raw,
			date: created,
			amount_cents: amount,
			label: 'Paiement Stripe',
			description: charge.description,
			record_type: 'vente',
			status: charge.attributes.status,
			attributes: {
				total_amount_cents: String(amount),
				fee_cents: String(fee),
				refunded_cents: String(refunded),
				payout_cents: String(captured ? amount - fee - refunded : 0),
				...charge.attributes
			},
			excluded: !captured
		}
	];
	if (fee) transactions.push(child('fee', `Frais Stripe - ${id}`, -fee));
	if (refunded)
		transactions.push(
			child('refund', 'Remboursement Stripe', -refunded, charge.refundedDate ?? created)
		);
	return transactions;
}
