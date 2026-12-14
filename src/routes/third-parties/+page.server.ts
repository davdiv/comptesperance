import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { requireWrite } from '#lib/server/auth.ts';
import { listThirdPartiesWithCounts, listUnmatchedEmails } from '#lib/server/queries.ts';
import { createThirdParty } from '#lib/server/repository.ts';
import { safeReturnPath } from '#lib/server/return-to.ts';
import { readThirdPartyFields } from '#lib/server/third-parties.ts';

export const load: PageServerLoad = async ({ locals }) => ({
	thirdParties: await listThirdPartiesWithCounts(),
	unmatchedEmails: locals.user?.canWrite ? await listUnmatchedEmails() : []
});

export const actions: Actions = {
	default: async ({ request, locals, url }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		const fields = readThirdPartyFields(form);
		if (!fields.name) return fail(400, { error: 'Name is required' });
		let id: string;
		try {
			id = (await createThirdParty(fields)).id;
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : 'Creation failed' });
		}
		redirect(303, safeReturnPath(form.get('return_to'), url, `/third-parties/${id}`));
	}
};
