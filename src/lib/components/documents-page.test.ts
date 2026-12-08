import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import Documents from '../../routes/documents/+page.svelte';

it('opens documents in a new tab', () => {
	const html = render(Documents, {
		props: {
			data: {
				documents: [{ path: 'documents/receipt.pdf', size: 10, transactions: [] }],
				user: { name: 'Reader', canWrite: false, groups: [] }
			},
			form: null
		} as never
	}).body;
	expect(html).toMatch(
		/href="\/documents\/download\?path=documents%2Freceipt\.pdf" target="_blank" rel="noopener"/
	);
});
