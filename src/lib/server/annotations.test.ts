import { expect, it } from 'vitest';
import { annotationFromTransaction, editedClassification } from './annotations';
import type { TransactionView } from './queries';
const transaction = {
	category_id: 'frais-bancaires',
	payment_mode_id: 'carte',
	sources: {
		category_id: { source: 'guess' },
		payment_mode_id: { source: 'guess' },
		third_party_id: { source: 'none' },
		excluded: { source: 'guess' },
		allocations: { source: 'none' }
	},
	notes: '',
	allocations: [],
	evidence: ['doc.pdf'],
	excluded: false
} as unknown as TransactionView;
it('does not copy effective classifications into non-edit annotation rewrites', () => {
	expect(annotationFromTransaction(transaction, { evidence: [] })).toEqual({ evidence: [] });
	expect(
		annotationFromTransaction({
			...transaction,
			sources: {
				...transaction.sources,
				category_id: { source: 'explicit' },
				payment_mode_id: { source: 'explicit' }
			},
			category_id: '',
			payment_mode_id: ''
		})
	).toEqual({});
});
it('keeps unchanged defaults dynamic but persists changed, cleared or existing explicit classifications', () => {
	for (const [category, mode, expected] of [
		['frais-bancaires', 'carte', { category_id: undefined, payment_mode_id: undefined }],
		['achats', 'cheque', { category_id: 'achats', payment_mode_id: 'cheque' }],
		['', '', { category_id: '', payment_mode_id: '' }]
	] as const) {
		const form = new FormData();
		form.set('category_id', category);
		form.set('payment_mode_id', mode);
		expect(editedClassification(transaction, form)).toMatchObject(expected);
	}
	const form = new FormData();
	form.set('category_id', 'frais-bancaires');
	form.set('payment_mode_id', 'carte');
	expect(
		editedClassification(
			{
				...transaction,
				sources: {
					...transaction.sources,
					category_id: { source: 'explicit' },
					payment_mode_id: { source: 'explicit' }
				}
			},
			form
		)
	).toMatchObject({ category_id: 'frais-bancaires', payment_mode_id: 'carte' });
});
it('keeps an unchanged e-mail match computed but persists a changed, cleared or explicit third party', () => {
	const matched = {
		...transaction,
		third_party_id: 'jane',
		sources: { ...transaction.sources, third_party_id: { source: 'email' as const } }
	};
	const explicit = {
		...matched,
		sources: { ...transaction.sources, third_party_id: { source: 'explicit' as const } }
	};
	const edited = (party: string, base: TransactionView = matched) => {
		const form = new FormData();
		form.set('third_party_id', party);
		return editedClassification(base, form).third_party_id;
	};
	expect(edited('jane')).toBeUndefined();
	expect(edited('john')).toBe('john');
	expect(edited('')).toBeNull();
	expect(edited('jane', explicit)).toBe('jane');
	expect(annotationFromTransaction(matched).third_party_id).toBeUndefined();
	expect(annotationFromTransaction(explicit, { third_party_id: null }).third_party_id).toBeNull();
});
