import {
	transactionFilterState,
	thirdPartyPerspective,
	thirdPartyQueryFilters
} from '#lib/server/transaction-list.ts';
import { error, fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { requireWrite } from '#lib/server/auth.ts';
import { getThirdParty, listTransactions } from '#lib/server/queries.ts';
import { createThirdParty, deleteThirdParty, updateThirdParty } from '#lib/server/repository.ts';
import { automaticThirdPartyEmail, readThirdPartyFields } from '#lib/server/third-parties.ts';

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
		if (automaticEmail) {
			if (!name) return fail(400, { error: 'Name is required' });
			let id: string;
			try {
				id = (await createThirdParty({ name, aliases, emails: [automaticEmail, ...emails] })).id;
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
		await deleteThirdParty(params.id);
		redirect(303, '/third-parties');
	}
};
