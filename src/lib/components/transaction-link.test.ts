import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import { formatDate, formatMoney } from '#lib/format.ts';
import TransactionLink from './TransactionLink.svelte';
import TransferMembers from './TransferMembers.svelte';

const transaction = {
	account_id: 'cash',
	id: 'a/1',
	label: 'VIREMENT',
	description: 'Cotisation Jean Martin',
	date: '2026-10-03',
	amount_cents: -1250,
	is_pending: true
};

it('shows account, date, label, pending badge and amount in one transaction link', () => {
	const html = render(TransactionLink, { props: { transaction, accountName: 'Cash' } }).body;
	expect(html).toContain('href="/transactions/cash/a/1"');
	expect(html).toContain(`Cash · ${formatDate('2026-10-03')}`);
	expect(html).toContain('VIREMENT');
	expect(html).toContain('Cotisation Jean Martin');
	expect(html).toContain(formatMoney(-1250));
	expect(html).toContain('row-link');
	const bare = render(TransactionLink, {
		props: { transaction: { account_id: 'cash', id: '1', label: 'Sale' } }
	}).body;
	expect(bare).not.toContain('text-xs font-normal');
	expect(bare).not.toContain('money');
});

it('uses the shared transaction link for transfer members', () => {
	const html = render(TransferMembers, {
		props: { members: [transaction], accountNames: { cash: 'Cash' }, canRemove: true }
	}).body;
	expect(html).toContain(`Cash · ${formatDate('2026-10-03')}`);
	expect(html).toContain('Cotisation Jean Martin');
	expect(html).toContain('name="member" value="cash:a/1"');
});
