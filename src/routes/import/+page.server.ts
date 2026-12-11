import { error, fail, isHttpError } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { m } from '#lib/paraglide/messages.js';
import { canUploadCsv } from '#lib/server/auth.ts';
import type { CsvFormat } from '#lib/server/csv/index.ts';
import { importCsvFile } from '#lib/server/importer.ts';
import { listStoredAccounts } from '#lib/server/repository.ts';

export const load: PageServerLoad = async ({ locals }) => {
	const accounts = await listStoredAccounts();
	return {
		accounts: accounts
			.filter(({ account }) => canUploadCsv(locals.user, account))
			.map(({ account }) => ({ id: account.id, name: account.name }))
	};
};

export const actions: Actions = {
	default: async ({ request, locals }) => {
		const form = await request.formData();
		const accountId = String(form.get('account_id') ?? '') || null;
		const file = form.get('file');
		const format = String(form.get('format') ?? '') as CsvFormat | '';
		if (!file || typeof file === 'string' || !file.size)
			return fail(400, { error: m.import_file_required() });
		try {
			const result = await importCsvFile(accountId, await file.text(), {
				format: format === 'ccp' || format === 'sumup' ? format : undefined,
				authorize: (account) => {
					if (!canUploadCsv(locals.user, account)) error(403, m.import_forbidden());
				}
			});
			return { ok: true, result };
		} catch (e) {
			if (isHttpError(e)) return fail(e.status, { error: e.body.message });
			return fail(400, { error: e instanceof Error ? e.message : m.import_failed() });
		}
	}
};
