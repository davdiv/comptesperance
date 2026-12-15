import type { ParsedTransaction } from '#lib/types.ts';

function formList(form: FormData, name: string): string[] {
	return [
		...new Set(
			String(form.get(name) ?? '')
				.split(/[\n,]/)
				.map((item) => item.trim())
				.filter(Boolean)
		)
	];
}

export function normalizeEmails(emails: string[] = []): string[] {
	return [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
}

export function readThirdPartyFields(form: FormData) {
	return {
		name: String(form.get('name') ?? '').trim(),
		aliases: formList(form, 'aliases'),
		emails: normalizeEmails(formList(form, 'emails'))
	};
}

type EmailSource = Pick<ParsedTransaction, 'record_type' | 'attributes'>;

/** Customer e-mail of a transaction; fee rows have none, refunds inherit it from their sale. */
export function transactionEmail(transaction: EmailSource, parent?: EmailSource): string | null {
	if (transaction.record_type === 'fee') return null;
	const email = transaction.attributes?.customer_email;
	if (email) return email.trim().toLowerCase();
	return parent ? transactionEmail(parent) : null;
}

export function suggestedThirdPartyName(
	transaction: Pick<ParsedTransaction, 'attributes'>,
	email: string
): string {
	return (
		transaction.attributes?.resource_name?.trim() ||
		transaction.attributes?.customer_description?.trim() ||
		email
	);
}
