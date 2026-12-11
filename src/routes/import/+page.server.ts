import { fail, isHttpError } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { m } from '#lib/paraglide/messages.js';
import { canUploadCsv } from '#lib/server/auth.ts';
import { ImportConfirmationRequired, importCsvFile } from '#lib/server/importer.ts';
import { listStoredAccounts } from '#lib/server/repository.ts';
import { isCsvFormat } from '#lib/server/csv-accounts.ts';

export const load: PageServerLoad = async ({ locals }) => {
	const accounts = await listStoredAccounts();
	return {
		accounts: accounts
			.filter(
				({ account }) => canUploadCsv(locals.user, account) && isCsvFormat(account.csv_format)
			)
			.map(({ account }) => ({ id: account.id, name: account.name, format: account.csv_format }))
	};
};

export const actions: Actions = {
	default: async ({ request, locals }) => {
		const form = await request.formData();
		const accountId = String(form.get('account_id') ?? '') || null;
		const file = form.get('file');
		const confirm = form.get('confirm');
		if (!file || typeof file === 'string' || !file.size)
			return fail(400, { error: m.import_file_required() });
		try {
			const result = await importCsvFile(accountId, await file.text(), {
				user: locals.user,
				confirm: confirm === 'save' || confirm === 'import' ? confirm : undefined,
				confirmationKey: String(form.get('confirmation_key') ?? '')
			});
			return { ok: true, result };
		} catch (e) {
			if (e instanceof ImportConfirmationRequired) return { confirmation: e.preview };
			if (isHttpError(e)) return fail(e.status, { error: e.body.message });
			return fail(400, { error: e instanceof Error ? e.message : m.import_failed() });
		}
	}
};
