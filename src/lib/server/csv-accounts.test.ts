import { expect, it } from 'vitest';
import { readCsvAccountFields } from './csv-accounts';

it('splits Stripe descriptors on lines only, so descriptors may contain commas', () => {
	const form = new FormData();
	form.set('csv_format', 'stripe');
	form.set('stripe_descriptors', 'ASSO, PARIS\nOTHER');
	form.set('sumup_emails', 'a@b.com,c@d.com');
	expect(readCsvAccountFields(form)).toMatchObject({
		stripe_descriptors: ['ASSO, PARIS', 'OTHER'],
		sumup_emails: ['a@b.com', 'c@d.com']
	});
});
