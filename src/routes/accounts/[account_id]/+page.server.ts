import { transactionFilterState } from '#lib/server/transaction-list.ts';
import { m } from '#lib/paraglide/messages.js';
import { error, fail, isHttpError } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { canSyncStripe, canUploadCsv, requireWrite } from '#lib/server/auth.ts';
import { readCsvAccountFields } from '#lib/server/csv-accounts.ts';
import { ImportConfirmationRequired } from '#lib/server/importer.ts';
import { hasStripeApiKey, syncStripeAccount } from '#lib/server/stripe-api.ts';
import { parseDecimalToCents } from '#lib/server/money.ts';
import { getAccountWithTotals, listIssues, listTransactions } from '#lib/server/queries.ts';
import {
	createManualTransaction,
	readStoredAccountById,
	updateAccount,
	addManualCheckpoint,
	deleteManualCheckpoint,
	setReferenceCheckpoint,
	setStatementCheckpointIgnored
} from '#lib/server/repository.ts';

export const load: PageServerLoad = async ({ locals, params, url }) => {
	const account = await getAccountWithTotals(params.account_id);
	if (!account) error(404, 'Account not found');
	const state = await transactionFilterState(
		url,
		{ account_id: params.account_id },
		{ include_transfers: true }
	);
	const [transactions, issues, stored] = await Promise.all([
		listTransactions(state.filters),
		listIssues(account.account_id),
		account.source === 'csv' ? readStoredAccountById(account.account_id) : null
	]);
	return {
		...state,
		...transactions,
		account,
		issues,
		canUploadCsv: !!stored && canUploadCsv(locals.user, stored.account),
		csvSettings:
			stored && locals.user.canWrite
				? {
						csv_format: stored.account.csv_format,
						ccp_account_number: stored.account.ccp_account_number,
						sumup_emails: stored.account.sumup_emails,
						stripe_descriptors: stored.account.stripe_descriptors,
						stripe_key_name: stored.account.stripe_key_name,
						stripe_sync_groups: stored.account.stripe_sync_groups,
						upload_groups: stored.account.upload_groups
					}
				: undefined,
		stripeSync:
			stored && canSyncStripe(locals.user, stored.account)
				? {
						keyName: stored.account.stripe_key_name,
						keyConfigured:
							!!stored.account.stripe_key_name &&
							(await hasStripeApiKey(stored.account.stripe_key_name))
					}
				: undefined,
		checkpointId: url.searchParams.get('checkpoint')
	};
};

export const actions: Actions = {
	set_reference_checkpoint: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		try {
			await setReferenceCheckpoint(params.account_id, String(form.get('checkpoint_id') ?? ''));
		} catch {
			return fail(400, { error: m.checkpoint_reference_invalid() });
		}
		return { ok: true };
	},
	set_checkpoint_ignored: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		const ignored = form.get('ignored');
		if (ignored !== 'true' && ignored !== 'false')
			return fail(400, { error: m.checkpoint_invalid() });
		try {
			await setStatementCheckpointIgnored(
				params.account_id,
				String(form.get('checkpoint_id') ?? ''),
				ignored === 'true'
			);
		} catch {
			return fail(400, { error: m.checkpoint_invalid() });
		}
		return { ok: true };
	},
	add_checkpoint: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		const balance = parseDecimalToCents(String(form.get('balance') ?? ''));
		if (balance === null) return fail(400, { error: m.checkpoint_invalid() });
		try {
			await addManualCheckpoint(params.account_id, {
				date: String(form.get('date') ?? ''),
				balance_cents: balance,
				note: String(form.get('note') ?? '')
			});
		} catch {
			return fail(400, { error: m.checkpoint_invalid() });
		}
		return { ok: true };
	},
	delete_checkpoint: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		try {
			await deleteManualCheckpoint(params.account_id, String(form.get('checkpoint_id') ?? ''));
		} catch {
			return fail(400, { error: m.checkpoint_invalid() });
		}
		return { ok: true };
	},
	update: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		const name = String(form.get('name') ?? '').trim();
		try {
			await updateAccount(params.account_id, {
				name: name || undefined,
				notes: String(form.get('notes') ?? '').trim() || undefined,
				...(form.has('csv_format') ? readCsvAccountFields(form) : {})
			});
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : 'Update failed' });
		}
		return { ok: true };
	},
	stripe_sync: async ({ request, locals, params }) => {
		const stored = await readStoredAccountById(params.account_id);
		if (!stored || !canSyncStripe(locals.user, stored.account)) error(403, m.import_forbidden());
		const form = await request.formData();
		const confirm = form.get('confirm');
		try {
			const sync = await syncStripeAccount(params.account_id, {
				user: locals.user,
				confirm: confirm === 'save' || confirm === 'import' ? confirm : undefined,
				confirmationKey: String(form.get('confirmation_key') ?? '')
			});
			return { sync };
		} catch (e) {
			if (e instanceof ImportConfirmationRequired) return { syncConfirmation: e.preview };
			if (isHttpError(e)) return fail(e.status, { error: e.body.message });
			return fail(400, { error: e instanceof Error ? e.message : m.import_failed() });
		}
	},
	add_transaction: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const account = await getAccountWithTotals(params.account_id);
		if (!account) error(404, 'Account not found');
		const form = await request.formData();
		const amount = parseDecimalToCents(String(form.get('amount') ?? ''));
		const date = String(form.get('date') ?? '').trim();
		if (!amount || !date) return fail(400, { error: 'Date and amount are required' });
		try {
			await createManualTransaction(account.account_id, {
				date,
				amount_cents: amount,
				label: String(form.get('label') ?? '').trim() || 'Manual transaction',
				description: String(form.get('description') ?? '').trim() || undefined,
				category_id: String(form.get('category_id') ?? '').trim() || undefined,
				payment_mode_id: String(form.get('payment_mode_id') ?? '').trim() || undefined,
				notes: String(form.get('notes') ?? '').trim() || undefined,
				excluded: form.get('excluded') === 'on'
			});
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : 'Create failed' });
		}
		return { ok: true };
	}
};
