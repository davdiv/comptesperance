import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { m } from '#lib/paraglide/messages.js';
import { DATE_FORMATS, type DateFormat, type ParsedTransaction } from '#lib/types.ts';
import { detectCsvFormat, parseCsvStatement } from './index';

const ccpSample = readFileSync(new URL('./testdata/ccp-sample.csv', import.meta.url), 'utf8');
const sumupSample = readFileSync(new URL('./testdata/sumup-sample.csv', import.meta.url), 'utf8');
const stripePayouts = readFileSync(
	new URL('./testdata/stripe-payouts-sample.csv', import.meta.url),
	'utf8'
);
const stripeSample = readFileSync(new URL('./testdata/stripe-sample.csv', import.meta.url), 'utf8');
const helloassoSample = readFileSync(
	new URL('./testdata/helloasso-sample.csv', import.meta.url),
	'utf8'
);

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

function formatCcpDate(ddmmyyyy: string, format: DateFormat): string {
	const [d, mo, y] = ddmmyyyy.split('/');
	const separator = format.includes('-') ? '-' : '/';
	const values: Record<string, string> = { dd: d, mm: mo, yyyy: y, yy: y.slice(2) };
	return format
		.split(separator)
		.map((token) => values[token])
		.join(separator);
}

function convertCcpDates(csv: string, format: DateFormat): string {
	return csv.replace(/\b(\d{2}\/\d{2}\/\d{4})\b/g, (date) => formatCcpDate(date, format));
}

describe('CCP date format and decimal separator detection', () => {
	it('auto-detects every CCP date format and produces identical ISO dates', () => {
		const baseline = parseCsvStatement(ccpSample, 'ccp');
		for (const format of DATE_FORMATS) {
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
		expect(parseCsvStatement(ambiguous4, 'ccp').errors).toEqual([m.import_date_format_ambiguous()]);
		const ddmm = parseCsvStatement(ambiguous4, 'ccp', { dateFormat: 'dd/mm/yyyy' });
		const mmdd = parseCsvStatement(ambiguous4, 'ccp', { dateFormat: 'mm/dd/yyyy' });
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
		expect(parseCsvStatement(ambiguous2, 'ccp').errors).toEqual([m.import_date_format_ambiguous()]);
		expect(parseCsvStatement(ambiguous2, 'ccp', { dateFormat: 'yy/mm/dd' })).toMatchObject({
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
		expect(parseCsvStatement(mixed, 'ccp').errors).toEqual([m.import_decimal_separator_mixed()]);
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

		expect(parseCsvStatement(orderedByMonth, 'ccp', { dateFormat: 'mm/dd/yyyy' }).errors).toEqual([
			m.import_date_format_invalid()
		]);

		const bookingAfterStatement = [
			'"Compte";"Compte";****1234;01/03/2026;;100,00',
			'05/03/2026;VIREMENT;VIR;LATE;05/03/2026;100,00'
		].join('\n');
		expect(
			parseCsvStatement(bookingAfterStatement, 'ccp', { dateFormat: 'dd/mm/yyyy' }).errors
		).toEqual([m.import_date_format_invalid()]);

		const reversedRows = [
			'"Compte";"Compte";****1234;10/03/2026;;150,00',
			'08/03/2026;VIREMENT;VIR;LATER;08/03/2026;50,00',
			'02/03/2026;VIREMENT;VIR;EARLIER;02/03/2026;100,00'
		].join('\n');
		expect(parseCsvStatement(reversedRows, 'ccp', { dateFormat: 'dd/mm/yyyy' }).errors).toEqual([
			m.import_date_format_invalid()
		]);
	});
});

describe('Stripe payments export', () => {
	const parse = (content = stripeSample, timeZone = 'Europe/Paris') => {
		vi.stubEnv('TZ', timeZone);
		try {
			return parseCsvStatement(content, 'stripe');
		} finally {
			vi.unstubAllEnvs();
		}
	};

	it('detects the export and reads descriptors, local dates and comma amounts', () => {
		expect(detectCsvFormat(stripeSample)).toBe('stripe');
		const result = parse();
		expect(result).toMatchObject({ errors: [], identifiers: ['MYASSOCIATION'] });
		expect(result.dateFormat).toBe('dd/mm/yyyy');
		expect(
			result.transactions.map(({ id, date, amount_cents }) => [id, date, amount_cents])
		).toEqual([
			['someLongId', '2026-12-14T13:14:00', 10000],
			['someLongId:fee', '2026-12-14T13:14:00', -175],
			['someOtherId', '2026-12-13T11:32:00', 1000],
			['someOtherId:fee', '2026-12-13T11:32:00', -40],
			['someId3', '2026-12-11T15:43:00', 10000],
			['someId3:fee', '2026-12-11T15:43:00', -175],
			['someId1', '2026-11-21T15:25:00', 1000],
			['someId2', '2026-11-20T19:23:00', 40000],
			['someId2:fee', '2026-11-20T19:23:00', -1145],
			['someId2:refund', '2026-11-22T10:58:00', -40000]
		]);
	});

	it('labels sales with the customer email and keeps the Stripe details', () => {
		const sale = parse().transactions[0];
		expect(sale).toMatchObject({
			label: 'Paiement Stripe',
			record_type: 'vente',
			status: 'Paid',
			excluded: false,
			attributes: {
				total_amount_cents: '10000',
				fee_cents: '175',
				refunded_cents: '0',
				payout_cents: '9825',
				statement_descriptor: 'MYASSOCIATION',
				customer_email: 'someaddress@example.com'
			}
		});
		expect(sale.description).toBeUndefined();
		const described = parse(stripeSample.replace(',,someaddress@', ',Jane Doe,someaddress@'))
			.transactions[0];
		expect(described.description).toBeUndefined();
		expect(described.attributes?.customer_description).toBe('Jane Doe');
	});

	it('reads the full export with Stripe metadata columns', () => {
		const header =
			'id,Created date (UTC),Amount,Amount Refunded,Currency,Captured,Converted Amount,Converted Amount Refunded,Converted Currency,Decline Reason,Description,Fee,Is Link,Link Funding,Link Funding Source Group,Mode,PaymentIntent ID,Payment Source Type,Refunded date (UTC),Statement Descriptor,Status,Seller Message,Taxes On Fee,Interchange Costs,Merchant Service Charge,Card ID,Card Name,Card Address Line1,Card Address Line2,Card Address City,Card Address State,Card Address Country,Card Address Zip,Card AVS Line1 Status,Card AVS Zip Status,Card Brand,Card CVC Status,Card Exp Month,Card Exp Year,Card Fingerprint,Card Funding,Card Issue Country,Card Last4,Card Tokenization Method,Customer ID,Customer Description,Customer Email,Customer Phone,Shipping Name,Shipping Address Line1,Shipping Address Line2,Shipping Address City,Shipping Address State,Shipping Address Country,Shipping Address Postal Code,Disputed Amount,Dispute Date (UTC),Dispute Evidence Due (UTC),Dispute Reason,Dispute Status,Invoice ID,Invoice Number,Checkout Session ID,Checkout Custom Field 1 Key,Checkout Custom Field 1 Value,Checkout Custom Field 2 Key,Checkout Custom Field 2 Value,Checkout Custom Field 3 Key,Checkout Custom Field 3 Value,Checkout Line Item Summary,Checkout Promotional Consent,Checkout Terms of Service Consent,Client Reference ID,Payment Link ID,UTM Campaign,UTM Content,UTM Medium,UTM Source,UTM Term,Terminal Location ID,Terminal Reader ID,Application Fee,Application ID,Destination,Transfer,Transfer Group,resource_type (metadata),person_id (metadata),giver_id (metadata),resource_name (metadata),resource_id (metadata)';
		const columns = header.split(',');
		const values: Record<string, string> = {
			id: 'ch_full',
			'Created date (UTC)': '14/12/2026 12:14',
			Amount: '20',
			'Amount Refunded': '0',
			Currency: 'eur',
			Captured: 'TRUE',
			'Converted Amount': '20',
			'Converted Amount Refunded': '0',
			'Converted Currency': 'eur',
			Fee: '"0,55"',
			'Statement Descriptor': 'MYASSOCIATION',
			Status: 'Paid',
			'Customer Email': 'jane@example.com',
			'Card Name': 'JANE DOE',
			'resource_name (metadata)': 'Jane Doe'
		};
		const result = parse(`${header}\n${columns.map((column) => values[column] ?? '').join(',')}`);
		expect(result).toMatchObject({ errors: [], identifiers: ['MYASSOCIATION'] });
		expect(result.transactions.map(({ id, amount_cents }) => [id, amount_cents])).toEqual([
			['ch_full', 2000],
			['ch_full:fee', -55]
		]);
		expect(result.transactions[0].attributes).toMatchObject({
			customer_email: 'jane@example.com',
			customer_name: 'JANE DOE',
			resource_name: 'Jane Doe'
		});
	});

	it('excludes failed charges without fees and refunds fully refunded charges', () => {
		const transactions = parse().transactions;
		expect(transactions.find((item) => item.id === 'someId1')).toMatchObject({
			excluded: true,
			status: 'Failed',
			attributes: { decline_reason: 'expired_card', fee_cents: '0', payout_cents: '0' }
		});
		expect(transactions.some((item) => item.id.startsWith('someId1:'))).toBe(false);
		const sale = transactions.find((item) => item.id === 'someId2')!;
		const children = transactions.filter((item) => item.id.startsWith('someId2:'));
		expect(children.map((item) => [item.record_type, item.label])).toEqual([
			['fee', 'Frais Stripe - someId2'],
			['refund', 'Remboursement Stripe']
		]);
		expect(sale.amount_cents + children.reduce((sum, item) => sum + item.amount_cents, 0)).toBe(
			-1145
		);
		expect(sale.attributes?.payout_cents).toBe('-1145');
	});

	it('detects the decimal separator from converted amounts only', () => {
		const header = stripeSample.split('\n')[0];
		const row =
			'ch_1,14/12/2026 12:14,1.234,0,jpy,TRUE,3.65,0,eur,,,0.3,,MYASSOCIATION,Paid,,0,,,,a@b.com,,';
		const result = parse(`${header}\n${row}`);
		expect(result.errors).toEqual([]);
		expect(result.transactions.map((item) => item.amount_cents)).toEqual([365, -30]);
	});

	it('moves dates across midnight in the server time zone', () => {
		const late = stripeSample.replace('14/12/2026 12:14', '14/12/2026 23:30');
		expect(parse(late).transactions[0].date).toBe('2026-12-15T00:30:00');
		expect(parse(late, 'UTC').transactions[0].date).toBe('2026-12-14T23:30:00');
	});

	it('rejects non-EUR converted amounts and rows out of date order', () => {
		expect(parse(stripeSample.replace('100,0,eur,,,"1,75"', '100,0,usd,,,"1,75"')).errors).toEqual([
			m.import_stripe_currency({ currency: 'USD' })
		]);
		const [header, first, second, ...rest] = stripeSample.trim().split('\n');
		expect(parse([header, second, first, ...rest].join('\n')).errors).toEqual([
			m.import_date_format_invalid()
		]);
	});
});

describe('Stripe payouts export', () => {
	it('reads payouts as transfers out of the Stripe balance and excludes failed ones', () => {
		vi.stubEnv('TZ', 'Europe/Paris');
		try {
			expect(detectCsvFormat(stripePayouts)).toBe('stripe');
			const result = parseCsvStatement(stripePayouts, 'stripe');
			expect(result).toMatchObject({ errors: [], identifiers: [], dateFormat: 'yyyy-mm-dd' });
			expect(result.transactions).toMatchObject([
				{
					id: 'myId',
					date: '2026-12-09T01:25:00',
					value_date: '2026-12-09',
					amount_cents: -97475,
					label: 'Virement Stripe - STRIPE-MYOTHERID',
					record_type: 'virement',
					excluded: false,
					attributes: { payout_id: 'myId', trace_id: 'STRIPE-MYOTHERID', destination_last4: '1234' }
				},
				{ id: 'myFailedId', amount_cents: -5025, excluded: true, status: 'failed' }
			]);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe('Stripe API sync snapshot', () => {
	const snapshot = readFileSync(
		new URL('./testdata/stripe-snapshot-sample.json', import.meta.url),
		'utf8'
	);
	const parse = (content: string) => {
		vi.stubEnv('TZ', 'Europe/Paris');
		try {
			return parseCsvStatement(content, 'stripe');
		} finally {
			vi.unstubAllEnvs();
		}
	};
	const essentials = ({
		id,
		date,
		value_date,
		amount_cents,
		label,
		record_type,
		excluded,
		attributes
	}: ParsedTransaction) => ({
		id,
		date,
		value_date,
		amount_cents,
		label,
		record_type,
		excluded,
		email: attributes?.customer_email,
		trace_id: attributes?.trace_id,
		payout: attributes?.payout_cents
	});

	it('builds the same rows, with the same ids, as the payments and payouts exports', () => {
		expect(detectCsvFormat(snapshot)).toBe('stripe');
		const result = parse(snapshot);
		expect(result).toMatchObject({
			errors: [],
			identifiers: ['MYASSOCIATION'],
			statementDate: '2026-12-15T223000'
		});
		const exports = [...parse(stripeSample).transactions, ...parse(stripePayouts).transactions];
		expect(result.transactions.map(essentials)).toEqual(exports.map(essentials));
		expect(result.transactions.find(({ id }) => id === 'someId1')?.attributes).toMatchObject({
			status: 'failed',
			decline_reason: 'expired_card'
		});
	});

	it('reads customers, metadata and refunds of charges settled in EUR', () => {
		const data = JSON.parse(snapshot);
		const [charge] = data.charges;
		Object.assign(charge, {
			currency: 'usd',
			amount: 11000,
			amount_refunded: 5500,
			customer: { id: 'cus_1', email: 'jane@example.com', description: 'Jane D.' },
			metadata: { resource_name: 'Jane Doe' },
			description: 'Cotisation'
		});
		charge.refunds.data = [
			{
				id: 're_1',
				amount: 5500,
				created: charge.created + 3600,
				balance_transaction: { id: 'txn_re_1', amount: -5000, fee: 0, currency: 'eur' }
			},
			{
				id: 're_2',
				amount: 1100,
				created: charge.created + 7200,
				status: 'failed',
				balance_transaction: { id: 'txn_re_2', amount: -1000, fee: 0, currency: 'eur' }
			}
		];
		const rows = parse(JSON.stringify(data)).transactions.filter(({ id }) =>
			id.startsWith(`${charge.id}`)
		);
		expect(rows).toMatchObject([
			{
				id: 'someLongId',
				amount_cents: 10000,
				description: 'Cotisation',
				attributes: {
					customer_id: 'cus_1',
					customer_email: 'jane@example.com',
					customer_description: 'Jane D.',
					resource_name: 'Jane Doe',
					payout_cents: '4825'
				}
			},
			{ id: 'someLongId:fee', amount_cents: -175 },
			{ id: 'someLongId:refund', amount_cents: -5000, date: '2026-12-14T14:14:00' }
		]);
	});

	it('reads the customer name, then the billing name, next to the e-mail', () => {
		const data = JSON.parse(snapshot);
		const [first, second] = data.charges;
		first.customer = { id: 'cus_1', email: 'jane@example.com', name: 'Jane Doe' };
		first.billing_details = { email: 'card@example.com', name: 'J DOE' };
		second.customer = null;
		second.billing_details = { email: 'john@example.com', name: 'John Smith' };
		const names = Object.fromEntries(
			parse(JSON.stringify(data)).transactions.map(({ id, attributes }) => [
				id,
				attributes?.customer_name
			])
		);
		expect(names[first.id]).toBe('Jane Doe');
		expect(names[second.id]).toBe('John Smith');
	});

	it('keeps failed charges in another currency excluded instead of rejecting the snapshot', () => {
		const data = JSON.parse(snapshot);
		const failed = data.charges.find(({ id }: { id: string }) => id === 'someId1');
		Object.assign(failed, { currency: 'usd', balance_transaction: null });
		const result = parse(JSON.stringify(data));
		expect(result.errors).toEqual([]);
		expect(result.transactions.find(({ id }) => id === 'someId1')).toMatchObject({
			excluded: true
		});
	});

	it('rejects charges not settled in EUR', () => {
		const data = JSON.parse(snapshot);
		data.charges[0].balance_transaction.currency = 'usd';
		expect(parse(JSON.stringify(data)).errors).toEqual([
			m.import_stripe_currency({ currency: 'USD' })
		]);
	});
});

describe('HelloAsso payments export', () => {
	it('detects the export, extracts slugs and reads local dates, amounts and breakdowns', () => {
		expect(detectCsvFormat(helloassoSample)).toBe('helloasso');
		const result = parseCsvStatement(helloassoSample, 'helloasso');
		expect(result).toMatchObject({ errors: [], identifiers: ['xxx'] });
		expect(
			result.transactions.map(({ id, date, amount_cents, record_type, excluded }) => [
				id,
				date,
				amount_cents,
				record_type,
				excluded
			])
		).toEqual([
			['103728085', '2026-12-22T08:30:50', 2000, 'vente', false],
			['103721205', '2026-12-21T22:00:41', 2000, 'vente', false],
			['103700001', '2026-12-20T14:15:00', 3500, 'vente', false],
			['103700001:refund', '2026-12-20T14:15:00', -3500, 'refund', false],
			['103700002', '2026-12-19T11:00:00', 1000, 'vente', true],
			['103700003', '2026-12-18T09:30:00', 1500, 'vente', true]
		]);
	});

	it('maps campaign, payer identity and breakdown attributes without creating fee rows', () => {
		const { transactions } = parseCsvStatement(helloassoSample, 'helloasso');
		expect(transactions.filter((item) => item.record_type === 'fee')).toHaveLength(0);
		expect(transactions[0]).toMatchObject({
			label: 'Paiement HelloAsso',
			description: 'Special event "My event" - 01/01/2027 - PARIS',
			status: 'Payé',
			attributes: {
				total_amount_cents: '2000',
				fee_cents: '0',
				refunded_cents: '0',
				payout_cents: '2000',
				order_id: '201274581',
				paid_out: 'Non',
				customer_email: 'a@b.com',
				customer_name: 'Bernard Dupont',
				campaign_type: 'Billetterie',
				payment_type: 'Paiement unique',
				payment_method: 'Carte bancaire',
				tarif_cents: '0',
				options_cents: '1500',
				don_cents: '500'
			}
		});
		const refunded = transactions.find((item) => item.id === '103700001')!;
		expect(refunded.attributes).toMatchObject({
			total_amount_cents: '3500',
			fee_cents: '0',
			refunded_cents: '3500',
			payout_cents: '0',
			paid_out: 'Oui',
			payout_date: '2027-01-10',
			customer_name: 'Claire Martin',
			billing_name: 'Acme SAS',
			company: 'Acme SAS',
			siren: '123456789',
			promo_code: 'PROMO5',
			promo_cents: '500',
			comment: 'Remboursé sur demande'
		});
		const refused = transactions.find((item) => item.id === '103700002')!;
		expect(refused.attributes).toMatchObject({
			total_amount_cents: '1000',
			fee_cents: '0',
			refunded_cents: '0',
			payout_cents: '0'
		});
		const refundRow = transactions.find((item) => item.id === '103700001:refund')!;
		expect(refundRow).toMatchObject({
			label: 'Remboursement HelloAsso',
			record_type: 'refund',
			amount_cents: -3500,
			attributes: { parent_id: '103700001' }
		});
	});

	it('excludes Résilié, En attente, Hors-ligne and refunds Contesté rows', () => {
		const [header] = helloassoSample.split('\n');
		const row = (id: string, status: string) =>
			`1;${id};12,50;22/12/2026 10:00:00;${status};Non;;;;;;;;;Campagne;;;;;;;;;;;;;;;;`;
		const csv = [
			header,
			row('p1', 'Résilié'),
			row('p2', 'En attente'),
			row('p3', 'Hors-ligne'),
			row('p4', 'Contesté')
		].join('\n');
		const { transactions } = parseCsvStatement(csv, 'helloasso');
		expect(
			transactions.map(({ id, amount_cents, record_type, excluded }) => [
				id,
				amount_cents,
				record_type,
				excluded
			])
		).toEqual([
			['p1', 1250, 'vente', true],
			['p2', 1250, 'vente', true],
			['p3', 1250, 'vente', true],
			['p4', 1250, 'vente', false],
			['p4:refund', -1250, 'refund', false]
		]);
	});
});
