import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import { formatMoney } from '#lib/format.ts';
import { m } from '#lib/paraglide/messages.js';
import TransactionTable from './TransactionTable.svelte';
const row = {
	id: 'sale',
	account_id: 'cash',
	date: '2026-10-03',
	label: 'Sale',
	description: 'A long CSV description',
	amount_cents: 1000
};

it('keeps transaction rows read-only in edit mode, including project allocation amounts and notes', () => {
	const html = render(TransactionTable, {
		props: {
			transactions: [
				{
					...row,
					allocation_details: [
						{ project_id: 'p', project_name: 'Project', amount_cents: 400, note: 'Allocation note' }
					]
				}
			],
			projectId: 'p',
			canWrite: true
		}
	}).body;
	expect(html).toContain(formatMoney(400));
	expect(html).toContain('Allocation note');
	expect(html).not.toContain('href="/projects/p"');
	expect(html).toContain('href="/transactions/cash/sale"');
	for (const tag of ['<input', '<select', '<textarea', '<form']) expect(html).not.toContain(tag);
});
it('wraps descriptions on desktop while retaining a mobile clamp and complete title', () => {
	const html = render(TransactionTable, { props: { transactions: [row] } }).body;
	expect(html).toContain('line-clamp-2');
	expect(html).toContain('sm:line-clamp-none');
	expect(html).toContain('sm:whitespace-normal');
	expect(html).toContain('sm:w-full');
	expect(html).not.toContain('max-w-md');
	expect(html).toContain('table w-full table-fixed sm:table-auto');
	expect(html).toContain('title="A long CSV description"');
	for (const description of ['', 'Sale', ' Sale ']) {
		expect(
			render(TransactionTable, { props: { transactions: [{ ...row, description }] } }).body
		).not.toContain('line-clamp-2');
	}
});

it('shows project names without allocation amounts or hints when fully allocated', () => {
	for (const allocations of [
		[{ project_id: 'p', project_name: 'Project', amount_cents: 1000 }],
		[
			{ project_id: 'p', project_name: 'Project', amount_cents: 400 },
			{ project_id: 'q', project_name: 'Other project', amount_cents: 600 }
		]
	]) {
		const html = render(TransactionTable, {
			props: { transactions: [{ ...row, allocation_details: allocations }] }
		}).body;
		expect(html).toContain('href="/projects/p"');
		expect(html).toContain('Project');
		expect(html).not.toContain('Unallocated:');
		expect(html).not.toContain('· ');
	}
});
it('omits hints on fully unallocated and zero-amount rows, including excluded and orphan-only rows', () => {
	for (const [amount, excluded] of [
		[1000, false],
		[-1000, false],
		[1000, true],
		[0, false]
	] as const) {
		const html = render(TransactionTable, {
			props: { transactions: [{ ...row, amount_cents: amount, excluded }] }
		}).body;
		expect(html).not.toContain('Unallocated:');
		expect(html).not.toContain('data-filter="allocation_status"');
	}
	const orphan = render(TransactionTable, {
		props: {
			transactions: [
				{
					...row,
					allocation_details: [{ project_id: 'missing', project_name: null, amount_cents: 1000 }]
				}
			]
		}
	}).body;
	expect(orphan).not.toContain('Unallocated:');
	expect(orphan).not.toContain('· ');
});
it('shows amounts and a clickable remainder only for partially allocated rows in either perspective', () => {
	for (const [amount, allocated, remainder, excluded] of [
		[1000, 400, 600, false],
		[-1000, -400, -600, false],
		[1000, 400, 600, true]
	] as const) {
		const html = render(TransactionTable, {
			props: {
				transactions: [
					{
						...row,
						amount_cents: amount,
						excluded,
						allocation_details: [
							{ project_id: 'p', project_name: 'Project', amount_cents: allocated }
						]
					}
				],
				filterUrl: '/transactions?search=sale&offset=5'
			}
		}).body;
		expect(html).toContain('· ' + formatMoney(allocated));
		expect(html).toContain('Unallocated: ' + formatMoney(remainder));
		expect(html).toContain('href="/transactions?search=sale&amp;allocation_status=partial"');
	}
});
it('shows categories in their own column, with a mobile fallback and unknown ids', () => {
	const html = render(TransactionTable, {
		props: {
			transactions: [
				{ ...row, category_id: 'food', category_name: 'Food' },
				{ ...row, id: 'other', category_id: 'gone' }
			],
			compact: true
		}
	}).body;
	expect(html).toContain(`<th class="hidden sm:table-cell">${m.common_category()}</th>`);
	expect(html.match(/data-filter="category_id"/g)).toHaveLength(4);
	expect(html).toContain('Food');
	expect(html).toContain('gone');
	expect(html).not.toContain('badge-blue');
});
it('lists only the other projects of split transactions on a project page', () => {
	const html = render(TransactionTable, {
		props: {
			transactions: [
				{
					...row,
					allocation_details: [
						{ project_id: 'p', project_name: 'Current project', amount_cents: 400 },
						{ project_id: 'q', project_name: 'Other project', amount_cents: 300 }
					]
				}
			],
			projectId: 'p'
		}
	}).body;
	expect(html).not.toContain('Current project');
	expect(html).toContain('href="/projects/q"');
	expect(html).toContain(m.allocation_remaining({ amount: formatMoney(300) }));
});
it('keeps the project filter on third-party links from a project page', () => {
	const transactions = [{ ...row, third_party_id: 'a b', third_party_name: 'Party' }];
	expect(
		render(TransactionTable, {
			props: { transactions, fixedFilters: { project_id: 'p' }, projectId: 'p' }
		}).body
	).toContain('href="/third-parties/a%20b?project_id=p"');
	expect(render(TransactionTable, { props: { transactions } }).body).toContain(
		'href="/third-parties/a%20b"'
	);
});
it('links every entity column to its filter and its page, keeping the entity fixed by the page', () => {
	const tx = {
		...row,
		category_id: 'c',
		category_name: 'Category',
		third_party_id: 't',
		third_party_name: 'Party',
		allocation_details: [{ project_id: 'p', project_name: 'Project', amount_cents: 1000 }]
	};
	const html = render(TransactionTable, {
		props: {
			transactions: [tx],
			accountNames: { cash: 'Cash' },
			filterUrl: '/transactions',
			fixedFilters: {}
		}
	}).body;
	for (const filter of ['account_id=cash', 'third_party_id=t', 'project_id=p', 'category_id=c'])
		expect(html).toContain(`href="/transactions?${filter}"`);
	for (const page of ['/accounts/cash"', '/third-parties/t"', '/projects/p"'])
		expect(html).toContain(`href="${page}`);
	const fromParty = render(TransactionTable, {
		props: {
			transactions: [tx],
			accountNames: { cash: 'Cash' },
			filterUrl: '/third-parties/t',
			fixedFilters: { third_party_id: 't' }
		}
	}).body;
	expect(fromParty).toContain('href="/accounts/cash?third_party_id=t"');
	expect(fromParty).toContain('href="/projects/p?third_party_id=t"');
});
