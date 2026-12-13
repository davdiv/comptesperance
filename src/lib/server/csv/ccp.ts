import { parse } from 'csv-parse/sync';
import { m } from '#lib/paraglide/messages.js';
import { CCP_DATE_FORMATS, type CcpDateFormat, type ParsedTransaction } from '#lib/types.ts';
import { fingerprint } from './fingerprint';
import {
	decodeHtmlEntities,
	detectDecimalSeparator,
	parseAmountToCents,
	parseCcpDate,
	text
} from './values';
import type { ParsedStatement } from './types';

export interface CcpAccountMeta {
	account_label: string;
	account_number: string;
	statement_date: string | null;
	closing_balance_cents: number | null;
}

export interface CcpParseResult extends ParsedStatement {
	account: CcpAccountMeta | null;
	dateFormat?: CcpDateFormat;
}

export interface CcpParseOptions {
	dateFormat?: CcpDateFormat;
}

const ATTRIBUTE_KEYS = [
	'FRM',
	'BEN',
	'RNF',
	'EID',
	'REF',
	'REFDO',
	'MOTIF',
	'MMO',
	'BIC',
	'EXCH',
	'VERS',
	'UDN'
];

/**
 * Parses a CCP bank statement: semicolon-delimited, first line is an account
 * header, remaining lines are 6-field transactions.
 */
export function parseCcpReport(input: string, options: CcpParseOptions = {}): CcpParseResult {
	const records = parse(input, {
		delimiter: ';',
		quote: '"',
		bom: true,
		skip_empty_lines: true,
		relax_column_count: true
	}) as string[][];

	const errors: string[] = [];
	let account: CcpAccountMeta | null = null;
	const transactions: ParsedTransaction[] = [];
	const seen = new Map<string, number>();

	if (records.length === 0) {
		return { account, transactions, errors: ['File is empty.'] };
	}

	let dateFormat = options.dateFormat;
	if (dateFormat) {
		const dates = collectCcpDates(records);
		if (dates.allDates.length > 0 && !matchesCcpDateFormat(dates, dateFormat)) {
			return { account, transactions, errors: [m.import_ccp_date_format_invalid()] };
		}
	} else {
		const detected = detectCcpDateFormat(records);
		if (!detected.ok) {
			return {
				account,
				transactions,
				errors: [
					detected.reason === 'ambiguous'
						? m.import_ccp_date_format_ambiguous()
						: m.import_ccp_date_format_invalid()
				]
			};
		}
		dateFormat = detected.format;
	}

	const amounts = [
		records[0] && records[0].length >= 6 ? text(records[0][5]) : '',
		...records
			.slice(1)
			.filter((record) => record.length === 6)
			.map((record) => text(record[5]))
	];
	const decimalSeparator = detectDecimalSeparator(amounts);
	if (!decimalSeparator) {
		return { account, transactions, errors: [m.import_ccp_decimal_separator_mixed()] };
	}

	records.forEach((record, index) => {
		if (index === 0) {
			if (record.length < 6) {
				errors.push(`Account header (line 1): expected 6 fields, got ${record.length}.`);
				return;
			}
			const [label1, label2, number, date, , balance] = record;
			account = {
				account_label: decodeHtmlEntities(text(label1), 4) || decodeHtmlEntities(text(label2), 4),
				account_number: text(number),
				statement_date: parseCcpDate(text(date), dateFormat),
				closing_balance_cents: parseAmountToCents(text(balance), decimalSeparator)
			};
			return;
		}

		if (record.length !== 6) {
			errors.push(`Transaction (line ${index + 1}): expected 6 fields, got ${record.length}.`);
			return;
		}

		const raw = record.map((cell) => text(cell));
		const [bookingDate, operationLabel, , description, valueDate, amount] = raw;
		const booking = parseCcpDate(bookingDate, dateFormat);
		const value = parseCcpDate(valueDate, dateFormat);
		const amountCents = parseAmountToCents(amount, decimalSeparator);
		const date = booking ?? value;

		if (amountCents === null) {
			errors.push(`Transaction (line ${index + 1}): unparseable amount.`);
			return;
		}
		if (!date) {
			errors.push(`Transaction (line ${index + 1}): unparseable date.`);
			return;
		}

		const baseId = fingerprint([
			booking ?? '',
			operationLabel,
			raw[2],
			description,
			value ?? '',
			String(amountCents)
		]);
		const occurrence = (seen.get(baseId) ?? 0) + 1;
		seen.set(baseId, occurrence);
		const id = occurrence === 1 ? baseId : `${baseId}-${occurrence}`;

		transactions.push({
			id,
			raw,
			date,
			value_date: value ?? undefined,
			amount_cents: amountCents,
			label: operationLabel,
			description,
			record_type: 'bank',
			attributes: parseSlashAttributes(description),
			excluded: false
		});
	});

	return { account, transactions, errors, dateFormat };
}

function collectCcpDates(records: string[][]) {
	const headerDate = records[0] && records[0].length >= 6 ? text(records[0][3]) : '';
	const rows = records
		.slice(1)
		.filter((record) => record.length === 6)
		.map((record) => ({ booking: text(record[0]), value: text(record[4]) }));
	const allDates = [headerDate, ...rows.flatMap(({ booking, value }) => [booking, value])].filter(
		Boolean
	);
	return { headerDate, rows, allDates };
}

function matchesCcpDateFormat(
	{ headerDate, rows, allDates }: ReturnType<typeof collectCcpDates>,
	format: CcpDateFormat
): boolean {
	if (!allDates.every((raw) => parseCcpDate(raw, format) !== null)) return false;
	const statementDate = headerDate ? parseCcpDate(headerDate, format) : null;
	let previousBooking: string | null = null;
	for (const { booking } of rows) {
		if (!booking) continue;
		const parsed = parseCcpDate(booking, format);
		if (!parsed) return false;
		if (statementDate && parsed > statementDate) return false;
		if (previousBooking && parsed < previousBooking) return false;
		previousBooking = parsed;
	}
	return true;
}

function detectCcpDateFormat(
	records: string[][]
): { ok: true; format: CcpDateFormat } | { ok: false; reason: 'ambiguous' | 'invalid' } {
	const dates = collectCcpDates(records);
	if (dates.allDates.length === 0) return { ok: false, reason: 'invalid' };

	const matches = CCP_DATE_FORMATS.filter((format) => matchesCcpDateFormat(dates, format));

	if (matches.length === 1) return { ok: true, format: matches[0] };
	return { ok: false, reason: matches.length > 1 ? 'ambiguous' : 'invalid' };
}

/** Whether the contents look like a CCP statement. */
export function detectCcp(input: string): boolean {
	const line = (input.split(/\r?\n/, 1)[0] ?? '').trim();
	if (!line.includes(';')) return false;
	return !line.includes('Type de transaction') && !line.includes('Réf. transaction');
}

function parseSlashAttributes(description: string): Record<string, string> {
	const attributes: Record<string, string> = {};
	for (const key of ATTRIBUTE_KEYS) {
		const pattern = new RegExp(`/${key}\\s+([^/]*?)(?=\\s+/${ATTRIBUTE_KEYS.join('|')}\\s|$)`, 'g');
		for (const match of description.matchAll(pattern)) {
			const value = text(match[1]);
			if (value) attributes[key] = value;
		}
	}
	return attributes;
}
