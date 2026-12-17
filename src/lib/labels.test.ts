import { expect, it } from 'vitest';
import { transactionDetail, transactionLabel, transactionText } from './labels.ts';

it('shows the description next to a transaction label unless it repeats it', () => {
	const transfer = { label: 'VIREMENT', description: ' Cotisation Jean ' };
	expect(transactionLabel(transfer)).toBe('VIREMENT');
	expect(transactionDetail(transfer)).toBe('Cotisation Jean');
	expect(transactionText(transfer)).toBe('VIREMENT · Cotisation Jean');
	expect(transactionText({ label: 'Rent', description: 'Rent' })).toBe('Rent');
	expect(transactionText({ label: 'Rent', description: null })).toBe('Rent');
	expect(transactionText({ label: '', description: 'Only description' })).toBe('Only description');
	expect(transactionText({ label: '', description: '' })).toBe('—');
});
