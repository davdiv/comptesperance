import { beforeEach, expect, it, vi } from 'vitest';
import { m } from '#lib/paraglide/messages.js';
import { actions } from '../../routes/transactions/[account_id]/[id]/+page.server';
import { getTransaction, getAccountWithTotals } from './queries';
import { saveTransaction, resetAutomaticField } from './repository';
vi.mock('./queries', () => ({ getTransaction: vi.fn(), getAccountWithTotals: vi.fn() }));
vi.mock('./repository', () => ({
	saveTransaction: vi.fn(),
	resetAutomaticField: vi.fn()
}));
const transaction = {
	account_id: 'sumup',
	id: 'sale',
	source: 'csv',
	amount_cents: 1000,
	category_id: 'frais-bancaires',
	payment_mode_id: 'carte',
	sources: {
		category_id: { source: 'guess' },
		payment_mode_id: { source: 'guess' },
		third_party_id: { source: 'none' },
		excluded: { source: 'guess' },
		allocations: { source: 'rule' }
	},
	third_party_id: null,
	allocations: [],
	evidence: ['doc.pdf'],
	excluded: false
};
beforeEach(() => {
	vi.resetAllMocks();
	vi.mocked(saveTransaction).mockResolvedValue('sale');
	vi.mocked(getTransaction).mockResolvedValue(transaction as never);
	vi.mocked(getAccountWithTotals).mockResolvedValue({
		account_id: 'sumup',
		source: 'csv'
	} as never);
});
async function submit(action: string, values: Record<string, string | string[]>) {
	const form = new FormData();
	for (const [key, value] of Object.entries(values))
		for (const item of [value].flat()) form.append(key, item);
	return actions[action]!({
		request: new Request('http://localhost/transactions/sumup/sale', {
			method: 'POST',
			body: form
		}),
		params: { account_id: 'sumup', id: 'sale' },
		locals: { user: { canWrite: true, canEdit: true, editMode: true } }
	} as never);
}
it('resets only allowed keys for writers and rejects unauthorized resets', async () => {
	for (const field of ['category_id', 'allocations']) {
		expect(await submit('reset_automatic', { field })).toEqual({ ok: true });
		expect(resetAutomaticField).toHaveBeenCalledWith('sumup', 'sale', field);
	}
	vi.mocked(resetAutomaticField).mockRejectedValue(new Error('Invalid field'));
	expect(await submit('reset_automatic', { field: 'notes' })).toMatchObject({ status: 400 });
	for (const [canEdit, editMode] of [
		[false, false],
		[false, true],
		[true, false]
	]) {
		await expect(
			actions.reset_automatic!({
				locals: { user: { canWrite: false, canEdit, editMode } }
			} as never)
		).rejects.toMatchObject({ status: 403 });
	}
});

it('does not persist guesses when editing only notes or unlinking evidence', async () => {
	expect(
		await submit('save', {
			notes: 'Changed',
			category_id: 'frais-bancaires',
			payment_mode_id: 'carte',
			allocations_shown: '1',
			evidence_shown: '1',
			evidence_listed: 'doc.pdf'
		})
	).toEqual({ ok: true, id: 'sale' });
	expect(saveTransaction).toHaveBeenLastCalledWith(
		'sumup',
		'sale',
		expect.objectContaining({
			notes: 'Changed',
			category_id: undefined,
			payment_mode_id: undefined,
			evidence: []
		}),
		[]
	);
	expect(vi.mocked(saveTransaction).mock.lastCall![2]).not.toHaveProperty('allocations');
});
it('persists changed or deliberately cleared classifications from the main form', async () => {
	for (const value of ['cheque', '']) {
		expect(await submit('save', { category_id: '', payment_mode_id: value, notes: '' })).toEqual({
			ok: true,
			id: 'sale'
		});
		expect(saveTransaction).toHaveBeenLastCalledWith(
			'sumup',
			'sale',
			expect.objectContaining({ category_id: '', payment_mode_id: value, notes: '' }),
			[]
		);
		expect(vi.mocked(saveTransaction).mock.lastCall![2]).not.toHaveProperty('evidence');
	}
});
it('saves allocations, kept and linked documents and uploads in one call', async () => {
	const form = new FormData();
	for (const [key, value] of [
		['allocations_shown', '1'],
		['allocation_project_id', 'project'],
		['allocation_amount', '6'],
		['allocation_note', 'Part'],
		['allocation_project_id', ''],
		['allocation_amount', ''],
		['allocation_note', ''],
		['evidence_shown', '1'],
		['evidence_listed', 'doc.pdf'],
		['evidence', 'doc.pdf'],
		['evidence', 'documents/foreign.pdf'],
		['link_document', 'documents/other.pdf']
	])
		form.append(key, value);
	form.append('file', new File(['x'], 'receipt.pdf'));
	expect(
		await actions.save!({
			request: new Request('http://localhost/transactions/sumup/sale', {
				method: 'POST',
				body: form
			}),
			params: { account_id: 'sumup', id: 'sale' },
			locals: { user: { canWrite: true, canEdit: true, editMode: true } }
		} as never)
	).toEqual({ ok: true, id: 'sale' });
	expect(saveTransaction).toHaveBeenCalledExactlyOnceWith(
		'sumup',
		'sale',
		expect.objectContaining({
			allocations: [{ project_id: 'project', amount_cents: 600, note: 'Part' }],
			evidence: ['doc.pdf', 'documents/other.pdf']
		}),
		[{ name: 'receipt.pdf', data: new Uint8Array([120]) }]
	);
});
it('keeps changes saved elsewhere since the form was opened', async () => {
	vi.mocked(getTransaction).mockResolvedValue({
		...transaction,
		allocations: [{ project_id: 'newer', amount_cents: 1000 }],
		evidence: ['doc.pdf', 'newer.pdf']
	} as never);
	expect(
		await submit('save', {
			notes: 'Changed',
			allocations_shown: '1',
			allocations_original: '[]',
			evidence_shown: '1',
			evidence_listed: 'doc.pdf',
			evidence: 'doc.pdf'
		})
	).toEqual({ ok: true, id: 'sale' });
	const patch = vi.mocked(saveTransaction).mock.lastCall![2];
	expect(patch).not.toHaveProperty('allocations');
	expect(patch).not.toHaveProperty('evidence');
	await submit('save', { evidence_shown: '1', evidence_listed: 'doc.pdf' });
	expect(vi.mocked(saveTransaction).mock.lastCall![2]).toMatchObject({ evidence: ['newer.pdf'] });
});
it('rejects incomplete allocation rows and unsupported uploads before saving', async () => {
	expect(
		await submit('save', {
			allocations_shown: '1',
			allocation_project_id: '',
			allocation_amount: '5'
		})
	).toMatchObject({ status: 400, data: { error: m.allocation_invalid() } });
	const form = new FormData();
	form.append('file', new File(['x'], 'bad.exe'));
	expect(
		await actions.save!({
			request: new Request('http://localhost/transactions/sumup/sale', {
				method: 'POST',
				body: form
			}),
			params: { account_id: 'sumup', id: 'sale' },
			locals: { user: { canWrite: true, canEdit: true, editMode: true } }
		} as never)
	).toMatchObject({ status: 400, data: { error: m.upload_unsupported_type() } });
	expect(saveTransaction).not.toHaveBeenCalled();
});
