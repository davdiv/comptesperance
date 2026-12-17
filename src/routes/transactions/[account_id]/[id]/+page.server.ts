import { transactionText } from '#lib/labels.ts';
import { suggestTransferGroups } from '#lib/server/transfer-matcher.ts';
import { linkBalancedSuggestions } from '#lib/server/transfer-suggestions.ts';
import { m } from '#lib/paraglide/messages.js';
import { rankTransferCandidates } from '#lib/server/transfer-matcher.ts';
import { listTransferPool } from '#lib/server/queries.ts';
import { error, fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { requireWrite } from '#lib/server/auth.ts';
import { saveTransactionForm } from '#lib/server/transaction-form.ts';
import { isAutomaticTransfer } from '#lib/transfers.ts';
import {
	listTransferGroups,
	getAccountWithTotals,
	getTransaction,
	listAccountsWithTotals,
	listPendingReplacementCandidates,
	listProjectsWithTotals,
	listThirdPartiesWithCounts
} from '#lib/server/queries.ts';
import {
	addTransferMember,
	createTransferGroup,
	deleteManualTransaction,
	linkTransfer,
	listDocuments,
	replacePendingTransaction,
	unlinkTransfer,
	unlinkAutomaticTransfer,
	setTransactionAllocations,
	resetAutomaticField
} from '#lib/server/repository.ts';
function parseCounterpart(value: string): { account_id: string; transaction_id: string } | null {
	const index = value.indexOf(':');
	if (index <= 0) return null;
	return { account_id: value.slice(0, index), transaction_id: value.slice(index + 1) };
}

export const load: PageServerLoad = async ({ params, locals }) => {
	const [transaction, account, accounts, candidates, projects, thirdParties] = await Promise.all([
		getTransaction(params.account_id, params.id),
		getAccountWithTotals(params.account_id),
		listAccountsWithTotals(),
		listTransferPool(),
		listProjectsWithTotals(),
		listThirdPartiesWithCounts()
	]);
	if (!transaction || !account) error(404, 'Transaction not found');
	const groups = await listTransferGroups();
	const group = groups.find((item) => item.id === transaction.transfer_id) ?? null;
	const accountNames = new Map(accounts.map((item) => [item.account_id, item.name]));
	return {
		transaction,
		replacementCandidates:
			locals.user?.canWrite && transaction.is_pending
				? await listPendingReplacementCandidates(transaction)
				: [],
		saleLinks:
			transaction.record_type === 'vente'
				? {
						fee: await getTransaction(transaction.account_id, transaction.id + ':fee'),
						refund: await getTransaction(transaction.account_id, transaction.id + ':refund'),
						payout: transaction.attributes?.payout_transaction_id
							? await getTransaction(
									transaction.account_id,
									transaction.attributes?.payout_transaction_id
								)
							: null
					}
				: null,
		group,
		groupSuggestions: suggestTransferGroups(candidates).filter((item) =>
			item.members.some(
				(member) => member.account_id === transaction.account_id && member.id === transaction.id
			)
		),
		account,
		accounts,
		projects,
		thirdParties,
		documents: (await listDocuments()).filter(
			(document) => !transaction.evidence.includes(document.path)
		),
		suggestion: rankTransferCandidates(transaction, candidates)[0] ?? null,
		candidates: [...candidates]
			.filter((item) => group || item.account_id !== transaction.account_id)
			.sort(
				(a, b) =>
					Number((group?.total_cents ?? transaction.amount_cents) + b.amount_cents === 0) -
					Number((group?.total_cents ?? transaction.amount_cents) + a.amount_cents === 0)
			)
			.map((item) => ({
				value: `${item.account_id}:${item.id}`,
				account_id: item.account_id,
				transaction_id: item.id,
				label: `${accountNames.get(item.account_id) ?? item.account_id} · ${item.date} · ${transactionText(item)} · ${(item.amount_cents / 100).toFixed(2)} EUR`
			}))
	};
};

export const actions: Actions = {
	reset_automatic: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		try {
			await resetAutomaticField(params.account_id, params.id, String(form.get('field') ?? ''));
		} catch {
			return fail(400, { error: m.config_invalid() });
		}
		return { ok: true };
	},
	link_group_suggestion: linkBalancedSuggestions,
	save: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const transaction = await getTransaction(params.account_id, params.id);
		if (!transaction) error(404, 'Transaction not found');
		return saveTransactionForm(request, params.account_id, transaction);
	},
	delete: async ({ locals, params }) => {
		requireWrite(locals.user);
		const transaction = await getTransaction(params.account_id, params.id);
		if (!transaction) error(404, 'Transaction not found');
		if (transaction.source !== 'manual')
			return fail(400, { error: 'CSV transactions are read-only' });
		await deleteManualTransaction(params.account_id, params.id);
		redirect(303, `/accounts/${params.account_id}`);
	},
	replace_pending: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const form = await request.formData();
		const bankId = String(form.get('bank_id') ?? '');
		if (!bankId) return fail(400, { error: m.transaction_pending_invalid() });
		try {
			await replacePendingTransaction(
				{ account_id: params.account_id, transaction_id: params.id },
				bankId
			);
		} catch {
			return fail(400, { error: m.transaction_pending_invalid() });
		}
		redirect(303, `/transactions/${params.account_id}/${encodeURIComponent(bankId)}`);
	},
	link_transfer: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const transaction = await getTransaction(params.account_id, params.id);
		if (!transaction) error(404, 'Transaction not found');

		const form = await request.formData();
		const counterpart = parseCounterpart(String(form.get('counterpart') ?? ''));
		if (!counterpart) return fail(400, { error: m.transfer_invalid() });
		const other = await getTransaction(counterpart.account_id, counterpart.transaction_id);
		if (!other || other.transfer_id || other.excluded)
			return fail(400, { error: m.transfer_suggestion_invalid() });
		try {
			if (isAutomaticTransfer(transaction.transfer_id)) {
				const group = (await listTransferGroups()).find(
					(item) => item.id === transaction.transfer_id
				);
				if (!group) return fail(400, { error: m.transfer_invalid() });
				for (const member of group.members.filter(
					(item) => item.sources.allocations.source === 'transfer'
				))
					await setTransactionAllocations(
						{ account_id: member.account_id, transaction_id: member.id },
						member.allocations
					);
				await createTransferGroup([
					...group.members.map((item) => ({
						account_id: item.account_id,
						transaction_id: item.id
					})),
					counterpart
				]);
			} else if (transaction.transfer_id)
				await addTransferMember(transaction.transfer_id, counterpart);
			else
				await linkTransfer(
					{ account_id: transaction.account_id, transaction_id: transaction.id },
					counterpart
				);
		} catch {
			return fail(400, { error: m.transfer_invalid() });
		}
		return { ok: true };
	},
	unlink_transfer: async ({ request, locals, params }) => {
		requireWrite(locals.user);
		const transaction = await getTransaction(params.account_id, params.id);
		if (!transaction) error(404, 'Transaction not found');
		if (!transaction.transfer_id) return fail(400, { error: 'Transaction is not linked' });
		const form = await request.formData();
		const member = parseCounterpart(String(form.get('member') ?? '')) ?? {
			account_id: transaction.account_id,
			transaction_id: transaction.id
		};
		const group = (await listTransferGroups()).find((item) => item.id === transaction.transfer_id);
		if (
			!group?.members.some(
				(item) => item.account_id === member.account_id && item.id === member.transaction_id
			)
		)
			return fail(400, { error: m.transfer_suggestion_invalid() });
		if (isAutomaticTransfer(group.id)) await unlinkAutomaticTransfer(member);
		else await unlinkTransfer(member);
		return { ok: true };
	}
};
