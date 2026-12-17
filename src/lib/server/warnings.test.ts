import { beforeEach, expect, it, vi } from 'vitest';
import {
	listAccountsWithTotals,
	listAmbiguousThirdPartyTransactions,
	listIssues,
	listOverduePendingTransactions,
	listThirdPartiesWithCounts,
	listTransferGroups,
	type TransactionView
} from './queries';
import { calculateBalance } from './balances';
import { summarizeTransferGroup } from './transfer-groups';
import { listWarnings } from './warnings';
import { load } from '../../routes/warnings/+page.server';
import { render } from 'svelte/server';
import Warnings from '../../routes/warnings/+page.svelte';

vi.mock('./queries', () => ({
	listAccountsWithTotals: vi.fn(),
	listAmbiguousThirdPartyTransactions: vi.fn(),
	listIssues: vi.fn(),
	listOverduePendingTransactions: vi.fn(),
	listThirdPartiesWithCounts: vi.fn(),
	listTransferGroups: vi.fn()
}));
beforeEach(() => {
	vi.resetAllMocks();
	vi.mocked(listAccountsWithTotals).mockResolvedValue([]);
	vi.mocked(listTransferGroups).mockResolvedValue([]);
	vi.mocked(listIssues).mockResolvedValue([]);
	vi.mocked(listOverduePendingTransactions).mockResolvedValue([]);
	vi.mocked(listThirdPartiesWithCounts).mockResolvedValue([]);
	vi.mocked(listAmbiguousThirdPartyTransactions).mockResolvedValue([]);
});

function group(id: string, incoming = 100, differentProjects = false) {
	return summarizeTransferGroup(
		id,
		['a', 'b'].map((account_id, i) => ({
			id: `${id}-${i}`,
			account_id,
			amount_cents: i ? incoming : -100,
			allocations: [
				{
					project_id: differentProjects && i ? 'other' : 'project',
					amount_cents: i ? incoming : -100
				}
			],
			allocation_details: []
		})) as unknown as TransactionView[]
	);
}

it('aggregates every existing warning type, excluding ignored/valid checkpoints and balanced transfers', async () => {
	vi.mocked(listAccountsWithTotals).mockResolvedValue([
		{
			account_id: 'a',
			name: 'Cash',
			...calculateBalance(
				[
					{ id: 'latest', date: '2026-11-03', balance_cents: 10000, source: 'manual' },
					{ id: 'earlier', date: '2026-11-02', balance_cents: 8000, source: 'manual' },
					{
						id: 'ignored',
						date: '2026-11-01',
						balance_cents: 0,
						source: 'statement',
						ignored: true
					}
				],
				[]
			)
		},
		{ account_id: 'b', name: 'Bank', checkpoints: [] }
	] as never);
	vi.mocked(listTransferGroups).mockResolvedValue([
		group('healthy'),
		group('broken', 80),
		group('different-projects', 100, true)
	]);
	vi.mocked(listIssues).mockResolvedValue([
		{ id: 1, account_id: 'a', source_file: 'statement.csv', message: 'Unsupported CSV format.' },
		{ id: 2, account_id: null, source_file: null, message: 'Import error' }
	]);
	const warnings = await listWarnings();
	expect(warnings).toHaveLength(7);
	expect(warnings.filter((item) => item.kind === 'transfer_balance')).toMatchObject([
		{ subject: 'Cash ↔ Bank', difference_cents: -20 }
	]);
	expect(warnings.filter((item) => item.kind === 'transfer_allocations')).toHaveLength(3);
	expect(warnings.filter((item) => item.kind === 'checkpoint')).toEqual([
		{
			id: 'checkpoint:a:latest',
			kind: 'checkpoint',
			subject: 'Cash',
			href: '/accounts/a?checkpoint=latest#checkpoints',
			date: '2026-11-03',
			difference_cents: 2000,
			detail: undefined
		}
	]);
	expect(warnings.find((item) => item.id === 'import:1')).toMatchObject({
		href: '/accounts/a#account-issues',
		detail: 'statement.csv · Unsupported CSV format.'
	});
	expect(warnings.find((item) => item.id === 'import:2')?.href).toBe('/import');
	expect(warnings.some((item) => item.id.includes('healthy'))).toBe(false);
	expect(new Set(warnings.map((item) => item.id)).size).toBe(warnings.length);
});

it('flags internal transfer members that have a category', async () => {
	const categorized = group('categorized');
	Object.assign(categorized.members[1], {
		category_id: 'food',
		category_name: 'Food',
		label: 'Card payment',
		date: '2026-11-05'
	});
	vi.mocked(listAccountsWithTotals).mockResolvedValue([
		{ account_id: 'a', name: 'Cash', checkpoints: [] },
		{ account_id: 'b', name: 'Bank', checkpoints: [] }
	] as never);
	vi.mocked(listTransferGroups).mockResolvedValue([categorized]);
	expect(await listWarnings()).toEqual([
		{
			id: 'category:b:categorized-1',
			kind: 'transfer_category',
			subject: 'Bank',
			href: '/transactions/b/categorized-1',
			detail: 'Card payment · Food',
			date: '2026-11-05'
		}
	]);
});

it('flags internal transfer members that have a third party', async () => {
	const withParty = group('party');
	Object.assign(withParty.members[0], {
		third_party_id: 'stripe',
		third_party_name: 'Stripe',
		label: 'Payout',
		date: '2026-11-06'
	});
	vi.mocked(listAccountsWithTotals).mockResolvedValue([
		{ account_id: 'a', name: 'Cash', checkpoints: [] },
		{ account_id: 'b', name: 'Bank', checkpoints: [] }
	] as never);
	vi.mocked(listTransferGroups).mockResolvedValue([withParty]);
	expect(await listWarnings()).toEqual([
		{
			id: 'third_party:a:party-0',
			kind: 'transfer_third_party',
			subject: 'Cash',
			href: '/transactions/a/party-0',
			detail: 'Payout · Stripe',
			date: '2026-11-06'
		}
	]);
});

it('flags transactions matching several third parties', async () => {
	vi.mocked(listThirdPartiesWithCounts).mockResolvedValue([
		{ id: 'jean', name: 'Jean', automatic: false },
		{ id: 'other', name: 'Other', automatic: false }
	] as never);
	vi.mocked(listAmbiguousThirdPartyTransactions).mockResolvedValue([
		{
			account_id: 'b',
			account_name: 'Bank',
			id: 'tx',
			label: 'VIR SEPA RECU /FRM JEAN MARTIN',
			description: 'Cotisation 2026',
			date: '2026-11-07',
			party_ids: ['jean', 'other']
		}
	]);
	expect(await listWarnings()).toEqual([
		{
			id: 'third_party_ambiguous:b:tx',
			kind: 'third_party_ambiguous',
			subject: 'Bank',
			href: '/transactions/b/tx',
			detail: 'VIR SEPA RECU /FRM JEAN MARTIN · Cotisation 2026 · Jean · Other',
			date: '2026-11-07'
		}
	]);
});

it('reports no warnings for reconciled data', async () => {
	vi.mocked(listTransferGroups).mockResolvedValue([group('healthy')]);
	expect(await listWarnings()).toEqual([]);
	const data = await load({ url: new URL('http://localhost/warnings') } as never);
	const html = render(Warnings, { props: { data } as never }).body;
	expect(html).toContain('No warnings found.');
	expect(html).not.toContain('<article');
});

it('links overdue pending transactions from the warnings page', async () => {
	vi.mocked(listOverduePendingTransactions).mockResolvedValue([
		{
			account_id: 'bank',
			account_name: 'Checking',
			id: 'one',
			date: '2026-10-01',
			label: 'Rent',
			description: null
		}
	]);
	const data = await load({ url: new URL('http://localhost/warnings') } as never);
	const html = render(Warnings, { props: { data } as never }).body;
	expect(html).toContain('Pending transaction to reconcile');
	expect(html).toContain('href="/transactions/bank/one"');
	expect(html).toContain('Rent');
});

it('paginates the complete warning list with stale-page recovery and escapes imported text', async () => {
	vi.mocked(listIssues).mockResolvedValue(
		Array.from({ length: 115 }, (_, id) => ({
			id,
			account_id: null,
			source_file: null,
			message: '<script>unsafe</script>'
		}))
	);
	const page = async (query = '') =>
		(await load({ url: new URL('http://localhost/warnings?' + query) } as never)) as Awaited<
			ReturnType<typeof load>
		> & { rows: unknown[]; total: number; offset: number };
	expect((await page()).rows).toHaveLength(50);
	expect((await page('limit=25&offset=25')).rows).toHaveLength(25);
	const last = await page('offset=999');
	expect(last).toMatchObject({ total: 115, offset: 100 });
	expect(last.rows).toHaveLength(15);
	const html = render(Warnings, {
		props: { data: { ...last, canUploadStatements: false } } as never
	}).body;
	expect(html).not.toContain('<script>unsafe');
	expect(html).toContain('&lt;script>unsafe&lt;/script>');
	expect(html).toContain('aria-label="Warnings"');
	expect(html.match(/<article/g)).toHaveLength(15);
	expect(html).not.toContain('href="/import"');

	const writableHtml = render(Warnings, {
		props: { data: { ...last, canUploadStatements: true } } as never
	}).body;
	expect(writableHtml).toContain('href="/import"');
});
