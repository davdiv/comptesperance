import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import Documents from '../../routes/documents/+page.svelte';

it('opens documents in a new tab and renders responsive mobile details without an empty action column for readers', () => {
	const html = render(Documents, {
		props: {
			data: {
				documents: [
					{
						path: 'documents/2026-03/receipt-long-name.pdf',
						size: 2048,
						transactions: [
							{
								account_id: 'bank',
								account_name: 'Main bank',
								id: 'tx-1',
								label: 'Office supplies'
							}
						]
					}
				],
				user: { name: 'Reader', canWrite: false, groups: [] }
			},
			form: null
		} as never
	}).body;
	expect(html).toMatch(
		/href="\/documents\/download\?path=documents%2F2026-03%2Freceipt-long-name\.pdf" target="_blank" rel="noopener"/
	);
	expect(html).toContain('table-fixed md:table-auto');
	expect(html).toContain('2.0 KB');
	expect(html).toContain('>pdf<');
	expect(html).toContain('/transactions/bank/tx-1');
	expect(html).not.toContain('action="?/delete"');
});

it('shows upload and delete controls for writers and empty state when no documents exist', () => {
	const emptyHtml = render(Documents, {
		props: {
			data: {
				documents: [],
				user: { name: 'Writer', canWrite: true, groups: [] }
			},
			form: null
		} as never
	}).body;
	expect(emptyHtml).toContain('action="?/upload"');
	expect(emptyHtml).not.toContain('<table');

	const populatedHtml = render(Documents, {
		props: {
			data: {
				documents: [{ path: 'documents/notes', size: 12, transactions: [] }],
				user: { name: 'Writer', canWrite: true, groups: [] }
			},
			form: null
		} as never
	}).body;
	expect(populatedHtml).toContain('action="?/delete"');
	expect(populatedHtml).not.toContain('badge-neutral');
});
