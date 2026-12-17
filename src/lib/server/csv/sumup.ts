import type { ParsedStatement } from './types';
import type { ParsedTransaction } from '#lib/types.ts';
import { fingerprint } from './fingerprint';
import { hasHeaderColumns, parseHeaderedCsv } from './table';
import { parseAmountToCents, parseIsoDate } from './values';

/** Maps canonical English field names onto SumUp French CSV headers. */
const HEADER_NAMES = {
	email: 'Email',
	date: 'Date',
	transaction_ref: 'Réf. transaction',
	transaction_type: 'Type de transaction',
	status: 'Status',
	card_type: 'Type de carte',
	card_last4: '4 derniers chiffres',
	treat_as: 'Traiter en tant que',
	payment_method: 'Méthode de paiement',
	entry_mode: 'Mode de saisie',
	auth_code: "Code d'authentification",
	description: 'Description',
	total_amount_cents: 'Montant total',
	net_price_cents: 'Prix net',
	tax_cents: 'Montant des taxes',
	tip_cents: 'Montant du pourboire',
	fee_cents: 'Frais',
	payout_cents: 'Virement',
	payout_date: 'Date du virement',
	payout_id: 'ID du versement',
	reference: 'Référence'
} as const satisfies Record<string, string>;

type Field = keyof typeof HEADER_NAMES;

interface SumupReport extends ParsedStatement {
	identifiers: string[];
}

/** Parses sales, their fees and settlements keyed by SumUp transaction reference and type. */
export function parseSumupReport(input: string): SumupReport {
	const table = parseHeaderedCsv(input, HEADER_NAMES);
	if ('error' in table) return { transactions: [], errors: [table.error], identifiers: [] };

	const errors: string[] = [];
	const transactions: ParsedTransaction[] = [];
	const emails = new Set<string>();
	const seen = new Map<string, number>();

	for (const { line, raw: rawFields, get: value } of table.rows) {
		const email = value('email');
		if (email) emails.add(email.toLowerCase());
		const recordType = normalizeRecordType(value('transaction_type'));
		const date =
			(recordType === 'virement' ? parseIsoDate(value('payout_date')) : null) ??
			parseIsoDate(value('date'));
		if (!date) {
			errors.push(`Transaction (line ${line}): unparseable date.`);
			continue;
		}

		const status = value('status') || undefined;
		const amount = sumupAmountCents(value, recordType);
		const attributes = buildAttributes(value);
		const transactionRef = value('transaction_ref');
		const baseId = transactionRef ? `${transactionRef}:${recordType}` : fingerprint(rawFields);
		const occurrence = (seen.get(baseId) ?? 0) + 1;
		seen.set(baseId, occurrence);
		const id = occurrence === 1 ? baseId : `${baseId}-${occurrence}`;

		transactions.push({
			id,
			raw: rawFields,
			date,
			value_date: parseIsoDate(value('payout_date')) ?? undefined,
			amount_cents: amount,
			label: [value('transaction_type'), value('transaction_ref')].filter(Boolean).join(' · '),
			description:
				recordType === 'virement'
					? value('payout_id') || value('reference') || undefined
					: value('description') || value('reference') || undefined,
			record_type: recordType,
			status,
			attributes,
			excluded: status === 'Annulé'
		});
		const fee = parseAmountToCents(value('fee_cents'), '.') ?? 0;
		if (recordType === 'vente' && status === 'Accepté' && fee > 0) {
			transactions.push({
				id: `${id}:fee`,
				raw: rawFields,
				date,
				amount_cents: -fee,
				label: `Frais SumUp · ${value('transaction_ref')}`,
				record_type: 'fee',
				attributes: { transaction_ref: value('transaction_ref'), parent_id: id },
				excluded: false
			});
		}
	}

	enrichSumupSales(transactions);
	return { transactions, errors, identifiers: [...emails] };
}

export function enrichSumupSales(transactions: ParsedTransaction[]): void {
	const payouts = new Map(
		transactions
			.filter((item) => item.record_type === 'virement' && item.attributes?.transaction_ref)
			.map((item) => [item.attributes!.transaction_ref, item])
	);
	for (const sale of transactions.filter((item) => item.record_type === 'vente')) {
		const payout = payouts.get(sale.attributes?.transaction_ref ?? '');
		if (!payout) continue;
		sale.attributes = {
			...sale.attributes,
			payout_id: payout.attributes?.payout_id ?? '',
			payout_transaction_id: payout.id
		};
		sale.description =
			[sale.attributes.item_description, sale.attributes.payout_id].filter(Boolean).join(' · ') ||
			undefined;
	}
}

/** Whether the contents look like a SumUp report. */
export function detectSumup(input: string): boolean {
	return hasHeaderColumns(input, [HEADER_NAMES.transaction_type, HEADER_NAMES.transaction_ref]);
}

function normalizeRecordType(value: string): string {
	const normalized = value.trim().toLowerCase();
	if (normalized === 'vente') return 'vente';
	if (normalized === 'virement') return 'virement';
	return normalized || 'unknown';
}

function sumupAmountCents(value: (field: Field) => string, recordType: string): number {
	const payout = parseAmountToCents(value('payout_cents'), '.');
	if (recordType === 'virement') return payout === null ? 0 : -payout;
	const total = parseAmountToCents(value('total_amount_cents'), '.');
	return total ?? 0;
}

function buildAttributes(value: (field: Field) => string): Record<string, string> {
	const fields: Field[] = [
		'email',
		'transaction_ref',
		'transaction_type',
		'status',
		'card_type',
		'card_last4',
		'treat_as',
		'payment_method',
		'entry_mode',
		'payout_date',
		'payout_id',
		'reference'
	];
	const attributes: Record<string, string> = {};
	for (const field of ['total_amount_cents', 'fee_cents', 'payout_cents'] as const) {
		attributes[field] = String(parseAmountToCents(value(field), '.') ?? 0);
	}
	attributes.item_description = value('description');
	for (const field of fields) {
		const fieldValue = value(field);
		if (fieldValue) attributes[field] = fieldValue;
	}
	return attributes;
}
