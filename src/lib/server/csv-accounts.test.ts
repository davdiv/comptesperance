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

it('keeps a trimmed Stripe API key name on Stripe accounts only', () => {
	const form = new FormData();
	form.set('csv_format', 'stripe');
	form.set('stripe_key_name', ' association ');
	const settings = readCsvAccountFields(form);
	expect(normalizeCsvAccountSettings(settings).stripe_key_name).toBe('association');
	expect(
		normalizeCsvAccountSettings({ ...settings, csv_format: 'sumup' }).stripe_key_name
	).toBeUndefined();
	expect(
		normalizeCsvAccountSettings({ ...settings, stripe_key_name: ' ' }).stripe_key_name
	).toBeUndefined();
});

it('normalizes HelloAsso organization slugs to lowercase on HelloAsso accounts only', () => {
	const form = new FormData();
	form.set('csv_format', 'helloasso');
	form.set('helloasso_slugs', ' My-Asso, other-asso \n my-asso ');
	form.set('upload_groups', ' helloasso-uploaders ');
	const settings = readCsvAccountFields(form);
	expect(normalizeCsvAccountSettings(settings)).toMatchObject({
		csv_format: 'helloasso',
		helloasso_slugs: ['my-asso', 'other-asso'],
		upload_groups: ['helloasso-uploaders']
	});
	expect(
		normalizeCsvAccountSettings({ ...settings, csv_format: 'stripe' }).helloasso_slugs
	).toBeUndefined();
});
