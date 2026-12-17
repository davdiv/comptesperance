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

const AUTOMATIC_PREFIX = 'email:';

export function automaticThirdPartyId(email: string): string {
	return AUTOMATIC_PREFIX + email;
}

/** E-mail of an automatic third party id, or null for a saved third party. */
export function automaticThirdPartyEmail(id: string): string | null {
	return id.startsWith(AUTOMATIC_PREFIX) ? id.slice(AUTOMATIC_PREFIX.length) : null;
}

/** Name of an automatic third party: the latest Stripe customer or card name, then `resource_name`, customer description, e-mail. */
export function automaticThirdPartyName(
	email: string,
	transactions: Pick<ParsedTransaction, 'date' | 'attributes'>[]
): string {
	const latest = [...transactions].sort((a, b) => b.date.localeCompare(a.date));
	const find = (field: string) =>
		latest.map((transaction) => transaction.attributes?.[field]?.trim()).find(Boolean);
	return find('customer_name') || find('resource_name') || find('customer_description') || email;
}

const SENDER_PREFIX = 'name:';

export function senderKey(name: string): string {
	return name
		.normalize('NFD')
		.replace(/\p{Diacritic}/gu, '')
		.replace(/\s+/g, ' ')
		.trim()
		.toUpperCase();
}

/** Normalized transfer counterparty (`/FRM` sender or `/BEN` beneficiary) of a bank transaction, or null. */
export function transactionSender(
	transaction: Pick<ParsedTransaction, 'record_type' | 'attributes'>
): string | null {
	if (transaction.record_type !== 'bank') return null;
	const sender = transaction.attributes?.FRM || transaction.attributes?.BEN;
	return sender ? senderKey(sender) || null : null;
}

export function automaticSenderThirdPartyId(sender: string): string {
	return SENDER_PREFIX + sender;
}

/** Counterparty name of an automatic `/FRM` or `/BEN` third party id, or null. */
export function automaticThirdPartySender(id: string): string | null {
	return id.startsWith(SENDER_PREFIX) ? id.slice(SENDER_PREFIX.length) : null;
}

/** Name of an automatic `/FRM` or `/BEN` third party: the latest spelling. */
export function automaticSenderThirdPartyName(
	sender: string,
	transactions: Pick<ParsedTransaction, 'date' | 'attributes'>[]
): string {
	const latest = [...transactions].sort((a, b) => b.date.localeCompare(a.date));
	return (
		latest
			.map((transaction) =>
				(transaction.attributes?.FRM || transaction.attributes?.BEN)?.replace(/\s+/g, ' ').trim()
			)
			.find(Boolean) || sender
	);
}
