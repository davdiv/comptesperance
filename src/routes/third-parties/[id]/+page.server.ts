import {
	transactionFilterState,
	thirdPartyPerspective,
	thirdPartyQueryFilters
} from '#lib/server/transaction-list.ts';
import { m } from '#lib/paraglide/messages.js';
import { error, fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { requireWrite } from '#lib/server/auth.ts';
import {
	getThirdParty,
	listThirdPartiesWithCounts,
	listTransactions
} from '#lib/server/queries.ts';
import {
	deleteThirdParty,
	linkAutomaticThirdParty,
	saveAutomaticThirdParty,
	updateThirdParty
} from '#lib/server/repository.ts';
import {
	isAutomaticThirdParty,
	readThirdPartyFields,
	sharedIdentifiersFailure
} from '#lib/server/third-parties.ts';

export const load: PageServerLoad = async ({ params, url }) => {
	const state = await transactionFilterState(url, { third_party_id: params.id });
	const [party, result, parties] = await Promise.all([
		getThirdParty(params.id),
		listTransactions(thirdPartyQueryFilters(state.filters)),
		listThirdPartiesWithCounts()
	]);
	if (!party) error(404, 'Third party not found');
	return {
		...state,
		...thirdPartyPerspective(result),
		party,
		savedParties: party.automatic
			? parties.filter((item) => !item.automatic).map(({ id, name }) => ({ id, name }))
			: [],
		accounts: state.filterOptions.accounts
	};
};

export const actions: Actions = {
	update: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const { name, names, emails, allowShared } = readThirdPartyFields(await request.formData());
		const sharedFields = { name, names: names.join('\n'), emails: emails.join('\n') };
		if (isAutomaticThirdParty(params.id)) {
			if (!name) return fail(400, { error: 'Name is required' });
			let id: string;
			try {
				id = (await saveAutomaticThirdParty(params.id, { name, names, emails, allowShared })).id;
			} catch (e) {
				const shared = sharedIdentifiersFailure(e, '?/update', sharedFields);
				if (shared) return fail(400, shared);
				return fail(400, { error: e instanceof Error ? e.message : 'Creation failed' });
			}
			redirect(303, `/third-parties/${id}`);
		}
		try {
			await updateThirdParty(params.id, { name: name || undefined, names, emails, allowShared });
		} catch (e) {
			const shared = sharedIdentifiersFailure(e, '?/update', sharedFields);
			if (shared) return fail(400, shared);
			return fail(400, { error: e instanceof Error ? e.message : 'Update failed' });
		}
		return { ok: true };
	},
	link: async ({ request, locals, params, url }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		const partyId = String(form.get('party_id') ?? '');
		if (!isAutomaticThirdParty(params.id) || !partyId)
			return fail(400, { error: 'Third party not found' });
		let id: string;
		try {
			id = (
				await linkAutomaticThirdParty(
					params.id,
					partyId,
					undefined,
					form.get('allow_shared') === '1'
				)
			).id;
		} catch (e) {
			const shared = sharedIdentifiersFailure(e, '?/link', { party_id: partyId });
			if (shared) return fail(400, shared);
			return fail(400, { error: e instanceof Error ? e.message : 'Update failed' });
		}
		redirect(303, new URL(`/third-parties/${encodeURIComponent(id)}`, url.origin).pathname);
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
