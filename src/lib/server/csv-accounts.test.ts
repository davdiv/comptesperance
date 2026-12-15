import { expect, it } from 'vitest';
import { normalizeCsvAccountSettings, readCsvAccountFields } from './csv-accounts';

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

it('keeps Stripe sync groups on Stripe accounts only', () => {
	const settings = {
		csv_format: 'stripe' as const,
		stripe_sync_groups: [' syncers', 'syncers', '']
	};
	expect(normalizeCsvAccountSettings(settings).stripe_sync_groups).toEqual(['syncers']);
	expect(
		normalizeCsvAccountSettings({ ...settings, csv_format: 'sumup' }).stripe_sync_groups
	).toBeUndefined();
});

it('keeps a trimmed Stripe account id on Stripe accounts only', () => {
	const form = new FormData();
	form.set('csv_format', 'stripe');
	form.set('stripe_account_id', ' acct_1Example ');
	const settings = readCsvAccountFields(form);
	expect(normalizeCsvAccountSettings(settings).stripe_account_id).toBe('acct_1Example');
	expect(
		normalizeCsvAccountSettings({ ...settings, csv_format: 'sumup' }).stripe_account_id
	).toBeUndefined();
	expect(
		normalizeCsvAccountSettings({ ...settings, stripe_account_id: ' ' }).stripe_account_id
	).toBeUndefined();
});
