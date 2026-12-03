import { expect, it } from 'vitest';
import { pendingReplacementDistance } from '#lib/server/pending-transactions.ts';

const pending = { date: '2026-09-28', amount_cents: -1200, transfer_id: 'group' };

it('matches the same signed amount within seven calendar days, inclusive', () => {
	expect(pendingReplacementDistance(pending, { ...pending, date: '2026-09-21T23:59:00Z' })).toBe(7);
	expect(pendingReplacementDistance(pending, { ...pending, date: '2026-10-05' })).toBe(7);
	expect(pendingReplacementDistance(pending, { ...pending, date: '2026-10-06' })).toBeNull();
	expect(pendingReplacementDistance(pending, { ...pending, amount_cents: 1200 })).toBeNull();
	expect(pendingReplacementDistance(pending, { ...pending, date: 'invalid' })).toBeNull();
});

it('allows a matching or absent transfer group but rejects conflicting groups', () => {
	expect(pendingReplacementDistance(pending, pending)).toBe(0);
	expect(pendingReplacementDistance(pending, { ...pending, transfer_id: null })).toBe(0);
	expect(pendingReplacementDistance(pending, { ...pending, transfer_id: 'other' })).toBeNull();
});
