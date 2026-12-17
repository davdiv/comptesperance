import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parseCsvStatement } from './csv';
import {
	automaticTransferPairs,
	rankTransferCandidates,
	suggestTransferGroups,
	suggestedTransferPairs,
	type TransferTransaction
} from './transfer-matcher';
const first: TransferTransaction = {
	id: 'first',
	account_id: 'cash',
	date: '2026-10-02',
	amount_cents: -1000,
	label: 'Outgoing PID9000007'
};
const candidate = (patch: Partial<TransferTransaction> = {}): TransferTransaction => ({
	id: 'other',
	account_id: 'bank',
	date: '2026-10-02',
	amount_cents: 1000,
	label: 'Incoming',
	...patch
});
it('rejects the real unequal-amount SumUp and CCP pair despite their shared reference', () => {
	const sample = (name: string) =>
		readFileSync(new URL('./csv/testdata/' + name + '-sample.csv', import.meta.url), 'utf8');
	const sumup = parseCsvStatement(sample('sumup'), 'sumup').transactions.find(
		(t) => t.record_type === 'virement' && t.label.includes('TZZZ90001')
	)!;
	const ccp = parseCsvStatement(sample('ccp'), 'ccp').transactions.find((t) =>
		t.description?.includes('PID9000007')
	)!;
	expect(sumup).toBeDefined();
	expect(ccp).toBeDefined();
	const a = { ...sumup, account_id: 'sumup' },
		b = { ...ccp, account_id: 'ccp' };
	const matches = rankTransferCandidates(a, [b]);
	expect(matches).toEqual([]);
	expect(rankTransferCandidates(b, [a])).toEqual([]);
	expect(suggestedTransferPairs([a, b])).toEqual([]);
	const balanced = { ...b, amount_cents: -a.amount_cents };
	expect(rankTransferCandidates(a, [balanced])[0]).toMatchObject({
		strong: true,
		reference: 'PID9000007'
	});
	expect(suggestedTransferPairs([a, balanced])).toHaveLength(1);
});
it('ranks reference matches first, then calendar-day proximity', () => {
	const matches = rankTransferCandidates(first, [
		candidate({ id: 'far', date: '2026-10-09' }),
		candidate({ id: 'near' }),
		candidate({ id: 'reference', date: '2026-10-05', label: 'PID9000007', amount_cents: 1000 })
	]);
	expect(matches.map((m) => m.transaction.id)).toEqual(['reference', 'near', 'far']);
	expect(matches[0].reference).toBe('PID9000007');
});
it('filters ineligible candidates and accepts the seven-day boundary', () => {
	const pool = [
		candidate({ id: 'same-account', account_id: 'cash' }),
		candidate({ id: 'linked', transfer_id: 'transfer' }),
		candidate({ id: 'excluded', excluded: true }),
		candidate({ id: 'same-sign', amount_cents: -1000 }),
		candidate({ id: 'zero', amount_cents: 0 }),
		candidate({ id: 'too-far', date: '2026-10-10', label: 'PID9000007' }),
		candidate({ id: 'invalid', date: 'invalid' }),
		candidate({ id: 'unequal', amount_cents: 1200 }),
		candidate({ id: 'boundary', date: '2026-09-25T23:59:59' })
	];
	expect(rankTransferCandidates(first, pool).map((m) => m.transaction.id)).toEqual(['boundary']);
	expect(rankTransferCandidates({ ...first, transfer_id: 'linked' }, pool)).toEqual([]);
	expect(rankTransferCandidates({ ...first, excluded: true }, pool)).toEqual([]);
	expect(rankTransferCandidates(first, [])).toEqual([]);
	expect(suggestedTransferPairs([first, candidate()])).toEqual([]);
});

it('suggests complete balanced payout groups, never unequal or already grouped settlements', () => {
	const payout = {
		...first,
		record_type: 'virement',
		attributes: { payout_id: 'SUMUP PID9000007 PAYOUT 280926' },
		amount_cents: -2256
	};
	const second = { ...payout, id: 'second', amount_cents: -3534 };
	const credit = {
		...candidate(),
		record_type: 'bank',
		description: 'RNF SUMUP PID9000007 PAYOUT 280926',
		amount_cents: 5790
	};
	expect(suggestTransferGroups([payout, credit])).toEqual([]);
	const result = suggestTransferGroups([payout, second, credit]);
	expect(result).toHaveLength(1);
	expect(result[0].reference).toBe('PID9000007');
	expect(result[0].members).toHaveLength(3);
	expect(result[0].members.reduce((sum, item) => sum + item.amount_cents, 0)).toBe(0);
	expect(suggestTransferGroups([{ ...payout, transfer_id: 'g' }, second, credit])).toEqual([]);
	expect(suggestTransferGroups([payout, { ...second, excluded: true }, credit])).toEqual([]);
	expect(suggestTransferGroups([payout, second, { ...credit, record_type: 'vente' }])).toEqual([]);
	expect(suggestTransferGroups([])).toEqual([]);
});
it('offers exact ordinary pairs and returns deterministic, disjoint suggestions for bulk linking', () => {
	const a = { ...first, label: 'Outgoing' };
	const pool = [a, candidate(), candidate({ id: 'alternative' })];
	const result = suggestTransferGroups(pool);
	expect(result).toHaveLength(1);
	expect(result[0].members.map((item) => item.id)).toEqual(['first', 'alternative']);
	expect(suggestTransferGroups(pool)).toEqual(result);
	expect(suggestTransferGroups([{ ...a, transfer_id: 'g' }, candidate()])).toEqual([]);
});

it('matches a Stripe payout with the CCP credit quoting its trace id', () => {
	const payouts = readFileSync(
		new URL('./csv/testdata/stripe-payouts-sample.csv', import.meta.url),
		'utf8'
	);
	const payout = { ...parseCsvStatement(payouts, 'stripe').transactions[0], account_id: 'stripe' };
	const credit = (id: string, description: string) =>
		candidate({
			id,
			date: '2026-12-09',
			amount_cents: 97475,
			label: 'VIR SEPA RECU',
			description,
			record_type: 'bank'
		});
	const traced = credit('traced', 'VIR SEPA RECU /FRM STRIPE /EID STRIPE-MYOTHERID /RNF STRIPE');
	const other = credit('another', 'VIR SEPA RECU /FRM STRIPE /EID STRIPE-MYOTHERID2');
	expect(rankTransferCandidates(payout, [other, traced])).toMatchObject([
		{ transaction: { id: 'traced' }, strong: true, reference: 'STRIPE-MYOTHERID' },
		{ transaction: { id: 'another' }, strong: false }
	]);
	expect(rankTransferCandidates(traced, [payout])[0]).toMatchObject({ strong: true });
	expect(suggestTransferGroups([payout, other, traced])[0]).toMatchObject({
		reference: 'STRIPE-MYOTHERID',
		members: [{ id: 'myId' }, { id: 'traced' }]
	});
});

it('pairs Stripe payouts only with a unique bank credit quoting their trace id', () => {
	const payout = (id: string, trace: string, extra: Partial<TransferTransaction> = {}) =>
		candidate({
			id,
			account_id: 'stripe',
			amount_cents: -1000,
			record_type: 'virement',
			attributes: { trace_id: trace },
			...extra
		});
	const credit = (id: string, trace: string, extra: Partial<TransferTransaction> = {}) =>
		candidate({
			id,
			account_id: 'bank',
			amount_cents: 1000,
			record_type: 'bank',
			description: `VIR SEPA RECU /EID ${trace}`,
			...extra
		});
	const pairIds = (payouts: TransferTransaction[], pool: TransferTransaction[]) =>
		automaticTransferPairs(payouts, pool).map(([a, b]) => [a.id, b.id]);
	const p = payout('po_1', 'STRIPE-AAA111');
	expect(pairIds([p], [p, credit('c1', 'STRIPE-AAA111')])).toEqual([['po_1', 'c1']]);
	expect(pairIds([p], [credit('c1', 'STRIPE-AAA1112')])).toEqual([]);
	expect(pairIds([p], [credit('c1', 'STRIPE-AAA111', { amount_cents: 999 })])).toEqual([]);
	expect(pairIds([p], [credit('c1', 'STRIPE-AAA111', { date: '2027-01-30' })])).toEqual([]);
	expect(pairIds([p], [credit('c1', 'STRIPE-AAA111', { record_type: 'manual' })])).toEqual([]);
	expect(pairIds([p], [credit('c1', 'STRIPE-AAA111', { transfer_id: 'tr_x' })])).toEqual([]);
	expect(pairIds([p], [credit('c1', 'STRIPE-AAA111', { excluded: true })])).toEqual([]);
	expect(pairIds([{ ...p, transfer_id: 'tr_x' }], [credit('c1', 'STRIPE-AAA111')])).toEqual([]);
	expect(pairIds([p], [credit('c1', 'STRIPE-AAA111'), credit('c2', 'STRIPE-AAA111')])).toEqual([]);
	const shared = credit('c1', 'STRIPE-AAA111 STRIPE-BBB222');
	expect(pairIds([p, payout('po_2', 'STRIPE-BBB222')], [shared])).toEqual([]);
});
