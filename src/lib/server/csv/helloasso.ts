import { m } from '#lib/paraglide/messages.js';
import type { ParsedTransaction } from '#lib/types.ts';
import type { ParsedStatement } from './types';
import { hasHeaderColumns, parseHeaderedCsv, type CsvRow } from './table';
import { detectDecimalSeparator, parseAmountToCents, parseDate } from './values';

/** Columns of the HelloAsso payments export (Suivi des paiements). */
const HEADER_NAMES = {
	order_id: 'Référence commande',
	id: 'Référence paiement',
	amount: 'Montant total',
	date: 'Date du paiement',
	status: 'Statut du paiement',
	paid_out: 'Versé',
	payout_date: 'Date du versement',
	payer_last_name: 'Nom payeur',
	payer_first_name: 'Prénom payeur',
	customer_email: 'Email payeur',
	birth_date: 'Date de naissance',
	company: 'Raison sociale',
	siren: 'SIREN',
	legal_form: 'Forme juridique',
	campaign: 'Campagne',
	campaign_type: 'Type de campagne',
	payment_type: 'Type',
	tarif_amount: 'Montant du tarif',
	options_amount: 'Montant des options',
	donation_amount: 'Don supplémentaire',
	promo_code: 'Code Promo',
	promo_amount: 'Montant du code promo',
	payment_method: 'Moyen de paiement',
	receipt_url: 'Attestation',
	fiscal_receipt_url: 'Reçu fiscal',
	receipt_number: 'Numéro de reçu',
	payer_address: 'Adresse payeur',
	payer_zip: 'Code Postal payeur',
	payer_city: 'Ville payeur',
	payer_country: 'Pays payeur',
	comment: 'Commentaire'
} as const satisfies Record<string, string>;

type Field = keyof typeof HEADER_NAMES;

const REQUIRED: Field[] = ['id', 'amount', 'date', 'status'];
const OPTIONAL = (Object.keys(HEADER_NAMES) as Field[]).filter(
	(field) => !REQUIRED.includes(field)
);
const AMOUNT_FIELDS: Field[] = [
	'amount',
	'tarif_amount',
	'options_amount',
	'donation_amount',
	'promo_amount'
];
const TEXT_ATTRIBUTES: Field[] = [
	'order_id',
	'status',
	'paid_out',
	'customer_email',
	'company',
	'siren',
	'legal_form',
	'campaign_type',
	'payment_type',
	'promo_code',
	'payment_method',
	'receipt_url',
	'fiscal_receipt_url',
	'receipt_number',
	'comment'
];
const BREAKDOWN_CENTS: [Field, string][] = [
	['tarif_amount', 'tarif_cents'],
	['options_amount', 'options_cents'],
	['donation_amount', 'don_cents'],
	['promo_amount', 'promo_cents']
];

const EXCLUDED_STATUSES = new Set(['refuse', 'resilie', 'en attente', 'hors ligne']);
const REFUNDED_STATUSES = new Set(['rembourse', 'conteste']);
const SLUG_URL_PATTERN = /\/associations\/([^/?#]+)\//i;

export interface HelloassoReport extends ParsedStatement {
	identifiers: string[];
}

function normalizeStatus(status: string): string {
	return status
		.normalize('NFD')
		.replace(/\p{Diacritic}/gu, '')
		.replace(/[-_\s]+/g, ' ')
		.trim()
		.toLowerCase();
}

/** Extracts the HelloAsso organization slug from an attestation or fiscal receipt URL. */
export function extractHelloassoSlug(url: string): string | null {
	const match = SLUG_URL_PATTERN.exec(url);
	return match ? match[1].toLowerCase() : null;
}

/** Whether the contents look like a HelloAsso payments export. */
export function detectHelloasso(input: string): boolean {
	return hasHeaderColumns(
		input,
		[HEADER_NAMES.id, HEADER_NAMES.amount, HEADER_NAMES.date, HEADER_NAMES.status],
		';'
	);
}

/** Parses HelloAsso payments into sales (and refund rows for refunded/contested payments) keyed by Référence paiement. */
export function parseHelloassoReport(input: string): HelloassoReport {
	const fail = (error: string): HelloassoReport => ({
		transactions: [],
		errors: [error],
		identifiers: []
	});
	const table = parseHeaderedCsv(input, HEADER_NAMES, OPTIONAL, ';');
	if ('error' in table) return fail(table.error);
	const { rows } = table;

	const separator = detectDecimalSeparator(
		rows.flatMap((row) => AMOUNT_FIELDS.map((field) => row.get(field)))
	);
	if (!separator) return fail(m.import_decimal_separator_mixed());

	const cents = (row: CsvRow<Field>, field: Field) => parseAmountToCents(row.get(field), separator);
	const errors: string[] = [];
	const transactions: ParsedTransaction[] = [];
	const slugs = new Set<string>();

	for (const row of rows) {
		const { line, record: raw } = row;
		const id = row.get('id');
		const date = parseDate(row.get('date'), 'dd/mm/yyyy');
		const amount = cents(row, 'amount');
		if (!id) errors.push(`Transaction (line ${line}): missing id.`);
		else if (!date) errors.push(`Transaction (line ${line}): unparseable date.`);
		else if (amount === null) errors.push(`Transaction (line ${line}): unparseable amount.`);
		if (!id || !date || amount === null) continue;

		const slug =
			extractHelloassoSlug(row.get('receipt_url')) ??
			extractHelloassoSlug(row.get('fiscal_receipt_url'));
		if (slug) slugs.add(slug);

		const status = row.get('status');
		const statusKey = normalizeStatus(status);
		const excluded = EXCLUDED_STATUSES.has(statusKey);
		const refunded = !excluded && REFUNDED_STATUSES.has(statusKey);
		const refundedCents = refunded ? amount : 0;

		const attributes: Record<string, string> = {
			total_amount_cents: String(amount),
			fee_cents: '0',
			refunded_cents: String(refundedCents),
			payout_cents: String(excluded ? 0 : amount - refundedCents)
		};
		for (const field of TEXT_ATTRIBUTES) {
			const value = row.get(field);
			if (value) attributes[field] = value;
		}
		const payoutDate = parseDate(row.get('payout_date'), 'dd/mm/yyyy');
		if (payoutDate) attributes.payout_date = payoutDate;

		const personName = [row.get('payer_first_name'), row.get('payer_last_name')]
			.filter(Boolean)
			.join(' ');
		const company = row.get('company');
		if (personName) attributes.customer_name = personName;
		else if (company) attributes.customer_name = company;
		if (company && personName) attributes.billing_name = company;

		for (const [field, key] of BREAKDOWN_CENTS) {
			const value = cents(row, field);
			if (value !== null) attributes[key] = String(value);
		}

		transactions.push({
			id,
			raw,
			date,
			amount_cents: amount,
			label: 'Paiement HelloAsso',
			description: row.get('campaign') || undefined,
			record_type: 'vente',
			status: status || undefined,
			attributes,
			excluded
		});
		if (refunded && amount !== 0) {
			transactions.push({
				id: `${id}:refund`,
				raw,
				date,
				amount_cents: -amount,
				label: 'Remboursement HelloAsso',
				record_type: 'refund',
				attributes: { parent_id: id },
				excluded: false
			});
		}
	}

	return { transactions, errors, identifiers: [...slugs] };
}
