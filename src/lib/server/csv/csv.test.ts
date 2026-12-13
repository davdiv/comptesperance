import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { m } from '#lib/paraglide/messages.js';
import { CCP_DATE_FORMATS, type CcpDateFormat } from '#lib/types.ts';
import { detectCsvFormat, parseCsvStatement } from './index';

const ccpSample = readFileSync(new URL('./testdata/ccp-sample.csv', import.meta.url), 'utf8');
const sumupSample = readFileSync(new URL('./testdata/sumup-sample.csv', import.meta.url), 'utf8');

it('separates gross SumUp sales, fees and dated net payouts with stable ids', () => {
	const transactions = parseCsvStatement(sumupSample, 'sumup').transactions;
	const sale = transactions.find((item) => item.status === 'Accepté')!;
	const fee = transactions.find((item) => item.id === sale.id + ':fee')!;
	const payout = transactions.find((item) => item.record_type === 'virement')!;
	expect([sale.amount_cents, fee.amount_cents, payout.amount_cents]).toEqual([2300, -44, -2256]);
	expect(sale.amount_cents + fee.amount_cents + payout.amount_cents).toBe(0);
	expect(payout.date).toBe('2026-09-28');
	expect(sale.description).toContain('1 x Montant personnalisé');
	expect(sale.description).toContain('PID9000007');
	expect(payout.description).toContain('PID9000007');
	expect(transactions.filter((item) => item.record_type === 'fee')).toHaveLength(1);
	expect(parseCsvStatement(sumupSample, 'sumup').transactions.map((item) => item.id)).toEqual(
		transactions.map((item) => item.id)
	);
});

describe('csv parsing', () => {
	it('detects and parses the CCP sample', () => {
		expect(detectCsvFormat(ccpSample)).toBe('ccp');
		const result = parseCsvStatement(ccpSample, 'ccp');
		expect(result.errors).toEqual([]);
		expect(result.transactions.length).toBeGreaterThan(0);
		expect(new Set(result.transactions.map((transaction) => transaction.id)).size).toBe(
			result.transactions.length
		);
		for (const transaction of result.transactions) {
			expect(Number.isInteger(transaction.amount_cents)).toBe(true);
		}
	});

	it('detects and parses the SumUp sample', () => {
		expect(detectCsvFormat(sumupSample)).toBe('sumup');
		const result = parseCsvStatement(sumupSample, 'sumup');
		expect(result.errors).toEqual([]);
		expect(result.transactions.length).toBeGreaterThan(0);
		expect(new Set(result.transactions.map((transaction) => transaction.id)).size).toBe(
			result.transactions.length
		);
		for (const transaction of result.transactions) {
			expect(Number.isInteger(transaction.amount_cents)).toBe(true);
		}
	});
});

it('defaults cancelled SumUp transactions to excluded without discarding their amount', () => {
	const transactions = parseCsvStatement(sumupSample, 'sumup').transactions;
	const cancelled = transactions.find((t) => t.status === 'Annulé');
	expect(cancelled).toMatchObject({ excluded: true, amount_cents: 1200 });
	expect(transactions.find((t) => t.status === 'Accepté')?.excluded).toBe(false);
	expect(cancelled).not.toHaveProperty('counts_in_total');
	expect(cancelled).not.toHaveProperty('currency');
});

function formatCcpDate(ddmmyyyy: string, format: CcpDateFormat): string {
	const [dd, mm, yyyy] = ddmmyyyy.split('/');
	const yy = yyyy.slice(2);
	switch (format) {
		case 'dd/mm/yyyy':
			return `${dd}/${mm}/${yyyy}`;
		case 'mm/dd/yyyy':
			return `${mm}/${dd}/${yyyy}`;
		case 'yyyy/mm/dd':
			return `${yyyy}/${mm}/${dd}`;
		case 'dd/mm/yy':
			return `${dd}/${mm}/${yy}`;
		case 'mm/dd/yy':
			return `${mm}/${dd}/${yy}`;
		case 'yy/mm/dd':
			return `${yy}/${mm}/${dd}`;
	}
}

function convertCcpDates(csv: string, format: CcpDateFormat): string {
	return csv.replace(/\b(\d{2}\/\d{2}\/\d{4})\b/g, (date) => formatCcpDate(date, format));
}

describe('CCP date format and decimal separator detection', () => {
	it('auto-detects all six CCP date formats and produces identical ISO dates', () => {
		const baseline = parseCsvStatement(ccpSample, 'ccp');
		for (const format of CCP_DATE_FORMATS) {
			const converted = convertCcpDates(ccpSample, format);
			const parsed = parseCsvStatement(converted, 'ccp');
			expect(parsed.errors, format).toEqual([]);
			expect(parsed.account?.statement_date, format).toBe(baseline.account?.statement_date);
			expect(
				parsed.transactions.map((t) => [t.id, t.date, t.value_date]),
				format
			).toEqual(baseline.transactions.map((t) => [t.id, t.date, t.value_date]));
		}
	});

	it('rejects ambiguous CCP date formats unless explicitly specified', () => {
		const ambiguous4 = [
			'"Compte";"Compte";****1234;05/06/2026;;100,00',
			'03/04/2026;VIREMENT;VIR;TEST;03/04/2026;100,00'
		].join('\n');
		expect(parseCsvStatement(ambiguous4, 'ccp').errors).toEqual([
			m.import_ccp_date_format_ambiguous()
		]);
		const ddmm = parseCsvStatement(ambiguous4, 'ccp', { ccpDateFormat: 'dd/mm/yyyy' });
		const mmdd = parseCsvStatement(ambiguous4, 'ccp', { ccpDateFormat: 'mm/dd/yyyy' });
		expect(ddmm).toMatchObject({
			errors: [],
			account: { statement_date: '2026-06-05' },
			transactions: [{ date: '2026-04-03', value_date: '2026-04-03' }]
		});
		expect(mmdd).toMatchObject({
			errors: [],
			account: { statement_date: '2026-05-06' },
			transactions: [{ date: '2026-03-04', value_date: '2026-03-04' }]
		});
		expect(ddmm.transactions[0].id).not.toBe(mmdd.transactions[0].id);

		const ambiguous2 = [
			'"Compte";"Compte";****1234;05/06/26;;100,00',
			'03/04/26;VIREMENT;VIR;TEST;03/04/26;100,00'
		].join('\n');
		expect(parseCsvStatement(ambiguous2, 'ccp').errors).toEqual([
			m.import_ccp_date_format_ambiguous()
		]);
		expect(parseCsvStatement(ambiguous2, 'ccp', { ccpDateFormat: 'yy/mm/dd' })).toMatchObject({
			errors: [],
			account: { statement_date: '2005-06-26' },
			transactions: [{ date: '2003-04-26' }]
		});
	});

	it('auto-detects dot and comma decimal separators and rejects mixed separators', () => {
		const dotSample = ccpSample
			.replace('2 748,53', '2 748.53')
			.replace('-120,00', '-120.00')
			.replace('57,90', '57.90')
			.replace('120,00', '120.00')
			.replace('-1 850,00', '-1,850.00');
		const baseline = parseCsvStatement(ccpSample, 'ccp');
		const dotParsed = parseCsvStatement(dotSample, 'ccp');
		expect(dotParsed.errors).toEqual([]);
		expect(dotParsed.account?.closing_balance_cents).toBe(baseline.account?.closing_balance_cents);
		expect(dotParsed.transactions.map((t) => [t.id, t.amount_cents])).toEqual(
			baseline.transactions.map((t) => [t.id, t.amount_cents])
		);

		const mixed = [
			'"Compte";"Compte";****1234;28/09/2026;;100,00',
			'28/09/2026;VIREMENT;VIR;TEST;28/09/2026;50.25'
		].join('\n');
		expect(parseCsvStatement(mixed, 'ccp').errors).toEqual([
			m.import_ccp_decimal_separator_mixed()
		]);
	});

	it('uses oldest-to-newest row order for detection and enforces booking <= statement_date and row order on manual override', () => {
		const orderedByMonth = [
			'"Compte";"Compte";****1234;05/03/2026;;150,00',
			'05/02/2026;VIREMENT;VIR;FIRST;05/02/2026;100,00',
			'01/03/2026;VIREMENT;VIR;SECOND;01/03/2026;50,00'
		].join('\n');
		expect(parseCsvStatement(orderedByMonth, 'ccp')).toMatchObject({
			errors: [],
			dateFormat: 'dd/mm/yyyy',
			account: { statement_date: '2026-03-05' },
			transactions: [{ date: '2026-02-05' }, { date: '2026-03-01' }]
		});

		expect(
			parseCsvStatement(orderedByMonth, 'ccp', { ccpDateFormat: 'mm/dd/yyyy' }).errors
		).toEqual([m.import_ccp_date_format_invalid()]);

		const bookingAfterStatement = [
			'"Compte";"Compte";****1234;01/03/2026;;100,00',
			'05/03/2026;VIREMENT;VIR;LATE;05/03/2026;100,00'
		].join('\n');
		expect(
			parseCsvStatement(bookingAfterStatement, 'ccp', { ccpDateFormat: 'dd/mm/yyyy' }).errors
		).toEqual([m.import_ccp_date_format_invalid()]);

		const reversedRows = [
			'"Compte";"Compte";****1234;10/03/2026;;150,00',
			'08/03/2026;VIREMENT;VIR;LATER;08/03/2026;50,00',
			'02/03/2026;VIREMENT;VIR;EARLIER;02/03/2026;100,00'
		].join('\n');
		expect(parseCsvStatement(reversedRows, 'ccp', { ccpDateFormat: 'dd/mm/yyyy' }).errors).toEqual([
			m.import_ccp_date_format_invalid()
		]);
	});
});
