import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import TransactionFilters from './TransactionFilters.svelte';
import FilterLink from './FilterLink.svelte';
import TransactionPagination from './Pagination.svelte';
import TransferFilters from './TransferFilters.svelte';
it('collapses empty filters, opens active ones, hides fixed fields and shows create-rule link when writable', () => {
	expect(render(TransactionFilters).body).not.toContain(' open');
	const html = render(TransactionFilters, {
		props: {
			current: '/third-parties/t?search=cake&mode=custom',
			filters: { search: 'cake', third_party_id: 't' },
			fixed: { third_party_id: 't' },
			canWrite: true
		}
	}).body;
	expect(html).toContain(' open');
	expect(html).not.toContain('data-condition-leaf="third_party_id"');
	expect(html).toContain('name="filter"');
	expect(html).toContain('cake');
	expect(html).toContain('name="mode" value="custom"');
	expect(html).toContain('/settings/rules?new=1&amp;from_filter=');
	const withAmount = render(TransactionFilters, {
		props: {
			current: '/transactions?amount_min=-10&amount_max=50',
			filters: { amount_min: '-10', amount_max: '50' }
		}
	}).body;
	expect(withAmount).toContain(' open');
	expect(withAmount).toContain('value="-10.00"');
	expect(withAmount).toContain('value="50.00"');
	expect(withAmount).not.toContain('/settings/rules?new=1&amp;from_filter=');
});
it('adds a filter while retaining navigation and renders fixed dimensions as text', () => {
	const props = {
		field: 'project_id' as const,
		value: 'p',
		label: 'Project',
		entityHref: '/projects/p',
		current: '/accounts/cash?search=cake&offset=5'
	};
	const html = render(FilterLink, { props }).body;
	expect(html).toContain('/accounts/cash?search=cake&amp;project_id=p');
	expect(html).toContain('href="/projects/p"');
	expect(html).not.toContain('offset=');
	expect(
		render(FilterLink, { props: { ...props, fixed: { project_id: 'p' } } }).body
	).not.toContain('data-filter=');
});
it('preserves active filters in pagination and omits empty page controls', () => {
	expect(render(TransactionPagination).body).not.toContain('<nav');
	const html = render(TransactionPagination, {
		props: { current: '/transactions?category_id=c', filters: { limit: 2 }, total: 5, hidden: 1 }
	}).body;
	expect(html).toContain('category_id=c&amp;offset=2');
});

it('shows page sizes and clamps stale pages while keeping filters and candidate pagination separate', () => {
	const html = render(TransactionPagination, {
		props: {
			current:
				'/transfers?tab=suggestions&search=Bank&offset=50&pool_offset=100&pool_limit=25#transfer-create',
			filters: { limit: 25, offset: 999 },
			total: 56,
			offsetKey: 'pool_offset',
			limitKey: 'pool_limit'
		}
	}).body;
	expect(html).toContain('51–56 of 56');
	expect(html).toContain('Page 3 / 3');
	expect(html).toContain('offset=50&amp;pool_offset=25&amp;pool_limit=25#transfer-create');
	expect(html).toContain('name="pool_limit"');
	expect(html).toContain('name="offset" value="50"');
	for (const size of [25, 50, 100]) expect(html).toContain('value="' + size + '"');
});

it('resets candidate filters without changing the main transfer page or filters', () => {
	const html = render(TransferFilters, {
		props: {
			current:
				'/transfers?tab=suggestions&offset=50&search=Group&pool_search=Bank&pool_offset=25&pool_limit=25#transfer-create',
			filters: { search: 'Bank', balance: '', limit: 25, offset: 25 },
			accounts: [],
			prefix: 'pool_'
		}
	}).body;
	expect(html).toContain(
		'href="/transfers?tab=suggestions&amp;offset=50&amp;search=Group#transfer-create"'
	);
});
it('keeps the project filter on the open-third-party link of a project page', () => {
	const html = render(TransactionFilters, {
		props: {
			current: '/projects/p?third_party_id=t',
			filters: { third_party_id: 't', project_id: 'p' },
			fixed: { project_id: 'p' }
		}
	}).body;
	expect(html).toContain('href="/third-parties/t?project_id=p"');
});
it('opens the filtered account while keeping the third party fixed by the page', () => {
	const html = render(TransactionFilters, {
		props: {
			current: '/third-parties/t?account_id=a',
			filters: { third_party_id: 't', account_id: 'a' },
			fixed: { third_party_id: 't' }
		}
	}).body;
	expect(html).toContain('href="/accounts/a?third_party_id=t"');
	expect(html).toContain('Open account');
});
