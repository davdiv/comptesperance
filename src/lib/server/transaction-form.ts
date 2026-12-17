import { fail } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { allocationsKey } from '#lib/allocations.ts';
import type { ProjectAllocation } from '#lib/types.ts';
import { editedClassification } from './annotations';
import { parseDecimalToCents } from './money';
import type { TransactionView } from './queries';
import { saveTransaction, type TransactionPatch } from './repository';
import { readFormData, uploadedFiles, uploadFilesError } from './uploads';

function text(form: FormData, name: string): string {
	return String(form.get(name) ?? '').trim();
}

function readAllocations(form: FormData): ProjectAllocation[] | null {
	const amounts = form.getAll('allocation_amount').map(String);
	const notes = form.getAll('allocation_note').map(String);
	const allocations: ProjectAllocation[] = [];
	for (const [index, value] of form.getAll('allocation_project_id').entries()) {
		const project_id = String(value);
		const amount = amounts[index]?.trim() ?? '';
		if (!project_id && !amount) continue;
		const amount_cents = parseDecimalToCents(amount);
		if (!project_id || amount_cents === null) return null;
		allocations.push({ project_id, amount_cents, note: notes[index]?.trim() || undefined });
	}
	return allocations;
}

/** Reads the fields of `TransactionForm.svelte` and saves them in one commit. */
export async function saveTransactionForm(
	request: Request,
	accountId: string,
	transaction?: TransactionView
) {
	const read = await readFormData(request);
	if ('error' in read) return fail(read.status, { error: read.error });
	const { form } = read;
	const files = uploadedFiles(form);
	const fileError = uploadFilesError(files, true);
	if (fileError) return fail(400, { error: fileError });
	const allocations = form.has('allocations_shown') ? readAllocations(form) : undefined;
	if (allocations === null) return fail(400, { error: m.allocation_invalid() });
	const excluded = form.get('excluded') === 'on';
	let patch: TransactionPatch;
	if (!transaction || transaction.source === 'manual') {
		const date = form.has('date') ? text(form, 'date') : transaction?.date;
		const amount = form.has('amount')
			? parseDecimalToCents(text(form, 'amount'))
			: transaction?.amount_cents;
		if (!date || amount == null || (!transaction && !amount))
			return fail(400, { error: m.transaction_date_amount_required() });
		const label = form.has('label') ? text(form, 'label') : (transaction?.label ?? '');
		patch = {
			date,
			amount_cents: amount,
			label: label || (transaction ? '' : 'Manual transaction'),
			description: text(form, 'description') || undefined,
			category_id: text(form, 'category_id') || undefined,
			payment_mode_id: text(form, 'payment_mode_id') || undefined,
			third_party_id: text(form, 'third_party_id') || null,
			notes: text(form, 'notes') || undefined,
			excluded
		};
	} else
		patch = {
			notes: text(form, 'notes'),
			...editedClassification(transaction, form),
			excluded:
				transaction.sources.excluded.source !== 'explicit' && excluded === transaction.excluded
					? undefined
					: excluded
		};
	if (transaction)
		for (const key of ['description', 'category_id', 'payment_mode_id', 'third_party_id', 'notes'])
			if (!form.has(key)) delete patch[key as keyof TransactionPatch];
	if (
		allocations &&
		(transaction
			? ![
					String(form.get('allocations_original') ?? ''),
					allocationsKey(transaction.allocations)
				].includes(allocationsKey(allocations))
			: allocations.length)
	)
		patch.allocations = allocations;
	if (form.has('evidence_shown')) {
		const kept = form.getAll('evidence').map(String);
		const removed = form
			.getAll('evidence_listed')
			.map(String)
			.filter((item) => !kept.includes(item));
		const linked = form.getAll('link_document').map(String).filter(Boolean);
		if (removed.length || linked.length)
			patch.evidence = [
				...(transaction?.evidence ?? []).filter((item) => !removed.includes(item)),
				...linked
			];
	}
	try {
		const id = await saveTransaction(
			accountId,
			transaction?.id ?? null,
			patch,
			await Promise.all(
				files.map(async (file) => ({
					name: file.name,
					data: new Uint8Array(await file.arrayBuffer())
				}))
			)
		);
		return { ok: true, id };
	} catch (e) {
		return fail(400, {
			error:
				e instanceof Error && e.message.startsWith('allocation_')
					? m.allocation_invalid()
					: e instanceof Error
						? e.message
						: 'Save failed'
		});
	}
}
