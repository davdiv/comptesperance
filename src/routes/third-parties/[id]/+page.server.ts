import {
	transactionFilterState,
	thirdPartyPerspective,
	thirdPartyQueryFilters
} from '#lib/server/transaction-list.ts';
import { m } from '#lib/paraglide/messages.js';
import { error, fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { requireWrite } from '#lib/server/auth.ts';
import { getThirdParty, listTransactions } from '#lib/server/queries.ts';
import { createThirdParty, deleteThirdParty, updateThirdParty } from '#lib/server/repository.ts';
import {
	automaticThirdPartyEmail,
	automaticThirdPartySender,
	readThirdPartyFields
} from '#lib/server/third-parties.ts';

export const load: PageServerLoad = async ({ params, url }) => {
	const state = await transactionFilterState(url, { third_party_id: params.id });
	const [party, result] = await Promise.all([
		getThirdParty(params.id),
		listTransactions(thirdPartyQueryFilters(state.filters))
	]);
	if (!party) error(404, 'Third party not found');
	return {
		...state,
		...thirdPartyPerspective(result),
		party,
		accounts: state.filterOptions.accounts
	};
};

export const actions: Actions = {
	update: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const { name, aliases, emails } = readThirdPartyFields(await request.formData());
		const automaticEmail = automaticThirdPartyEmail(params.id);
		const automaticSender = automaticThirdPartySender(params.id);
		if (automaticEmail || automaticSender) {
			if (!name) return fail(400, { error: 'Name is required' });
			let id: string;
			try {
				id = (
					await createThirdParty({
						name,
						aliases: automaticSender ? [...new Set([automaticSender, ...aliases])] : aliases,
						emails: automaticEmail ? [automaticEmail, ...emails] : emails
					})
				).id;
			} catch (e) {
				return fail(400, { error: e instanceof Error ? e.message : 'Creation failed' });
			}
			redirect(303, `/third-parties/${id}`);
		}
		try {
			await updateThirdParty(params.id, { name: name || undefined, aliases, emails });
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : 'Update failed' });
		}
		return { ok: true };
	},
	delete: async ({ locals, params }) => {
		requireWrite(locals.user);
		try {
			await deleteThirdParty(params.id);
		} catch (e) {
			return fail(400, {
				error:
					e instanceof Error && e.message === 'config_in_use'
						? m.import_reference_in_use()
						: e instanceof Error
							? e.message
							: 'Delete failed'
			});
		}
		redirect(303, '/third-parties');
	}
};
