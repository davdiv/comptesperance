import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { requireWrite } from '#lib/server/auth.ts';
import { listThirdPartiesWithCounts } from '#lib/server/queries.ts';
import { createThirdParty } from '#lib/server/repository.ts';
import { readThirdPartyFields, sharedIdentifiersFailure } from '#lib/server/third-parties.ts';
import { thirdPartyQueryFilters, transactionFilterState } from '#lib/server/transaction-list.ts';

export const load: PageServerLoad = async ({ url }) => {
	const state = await transactionFilterState(url);
	const thirdParties = await listThirdPartiesWithCounts(thirdPartyQueryFilters(state.filters));
	return {
		...state,
		thirdParties
	};
};

export const actions: Actions = {
	default: async ({ request, locals }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		const fields = readThirdPartyFields(form);
		if (!fields.name) return fail(400, { error: 'Name is required' });
		let id: string;
		try {
			id = (await createThirdParty(fields)).id;
		} catch (e) {
			const shared = sharedIdentifiersFailure(e, '', {
				name: fields.name,
				names: fields.names.join('\n'),
				emails: fields.emails.join('\n')
			});
			if (shared) return fail(400, shared);
			return fail(400, { error: e instanceof Error ? e.message : 'Creation failed' });
		}
		redirect(303, `/third-parties/${id}`);
	}
};
