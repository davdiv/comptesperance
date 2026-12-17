import type { ParsedTransaction } from '#lib/types.ts';

function formList(form: FormData, name: string, separator: RegExp = /[\n,]/): string[] {
	return [
		...new Set(
			String(form.get(name) ?? '')
				.split(separator)
				.map((item) => item.trim())
				.filter(Boolean)
		)
	];
}

export function normalizeEmails(emails: string[] = []): string[] {
	return [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
}

/** Comparison key of a name: accents removed, slashes and spaces collapsed (keys are used in URLs), uppercase. */
export function nameKey(name: string): string {
	return name
		.normalize('NFD')
		.replace(/\p{Diacritic}/gu, '')
		.replace(/[\s/\\\p{Cc}]+/gu, ' ')
		.trim()
		.toUpperCase();
}

/** Trimmed names without duplicates (by `nameKey`), keeping the first spelling. */
export function normalizeNames(names: string[] = []): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const name of names) {
		const spelling = name.replace(/\s+/g, ' ').trim();
		const key = nameKey(spelling);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		result.push(spelling);
	}
	return result;
}

export function readThirdPartyFields(form: FormData) {
	return {
		name: String(form.get('name') ?? '').trim(),
		names: normalizeNames(formList(form, 'names', /\n/)),
		emails: normalizeEmails(formList(form, 'emails'))
	};
}

export interface PartyIdentifiers {
	id: string;
	name: string;
	names?: string[];
	emails?: string[];
}

export interface PartyIndex {
	/** E-mail -> id of the only saved party owning it. */
	emails: Map<string, string>;
	/** Name key -> id of the only saved party owning it. */
	names: Map<string, string>;
	/** Values owned by several parties; they match none of them. */
	duplicates: { kind: 'email' | 'name'; value: string; party_ids: string[] }[];
}

export function partyIndex(parties: PartyIdentifiers[]): PartyIndex {
	const index: PartyIndex = { emails: new Map(), names: new Map(), duplicates: [] };
	const collect = (kind: 'email' | 'name', values: (party: PartyIdentifiers) => string[]) => {
		const owners = new Map<string, string[]>();
		for (const party of parties)
			for (const value of new Set(values(party)))
				owners.set(value, [...(owners.get(value) ?? []), party.id]);
		for (const [value, ids] of owners) {
			if (ids.length === 1) index[kind === 'email' ? 'emails' : 'names'].set(value, ids[0]);
			else index.duplicates.push({ kind, value, party_ids: ids });
		}
	};
	collect('email', (party) => normalizeEmails(party.emails));
	collect('name', (party) => normalizeNames(party.names).map(nameKey));
	return index;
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

type NameSource = Pick<ParsedTransaction, 'record_type' | 'attributes'>;

const NAME_ATTRIBUTES = ['customer_name', 'billing_name', 'resource_name'];

/**
 * Names of a transaction as written: the `/FRM` sender or `/BEN` beneficiary of bank rows,
 * the Stripe customer, card holder and `resource_name` otherwise. Fee rows have none, refunds inherit them from their sale.
 */
export function transactionNames(transaction: NameSource, parent?: NameSource): string[] {
	if (transaction.record_type === 'fee') return [];
	const attributes = transaction.attributes ?? {};
	const values =
		transaction.record_type === 'bank'
			? [attributes.FRM || attributes.BEN]
			: NAME_ATTRIBUTES.map((field) => attributes[field]);
	const names = normalizeNames(values.filter((value): value is string => Boolean(value)));
	return names.length || !parent ? names : transactionNames(parent);
}

const NAME_PREFIX = 'name:';

export function automaticNamePartyId(name: string): string {
	return NAME_PREFIX + nameKey(name);
}

/** Name key of an automatic name third party id, or null. */
export function automaticPartyNameKey(id: string): string | null {
	return id.startsWith(NAME_PREFIX) ? id.slice(NAME_PREFIX.length) : null;
}

export function isAutomaticThirdParty(id: string | null | undefined): boolean {
	return !!id && (automaticThirdPartyEmail(id) !== null || automaticPartyNameKey(id) !== null);
}

/** Name of an automatic name third party: the latest spelling. */
export function automaticNamePartyName(
	key: string,
	transactions: Pick<ParsedTransaction, 'date' | 'record_type' | 'attributes'>[]
): string {
	const latest = [...transactions].sort((a, b) => b.date.localeCompare(a.date));
	for (const transaction of latest) {
		const spelling = transactionNames(transaction).find((name) => nameKey(name) === key);
		if (spelling) return spelling;
	}
	return key;
}
