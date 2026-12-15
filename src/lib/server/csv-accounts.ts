import { CSV_FORMATS, type Account, type CsvAccountSettings, type CsvFormat } from '#lib/types.ts';
import type { ParsedCsvStatement } from '#lib/server/csv/index.ts';
import type { StoredAccountFile } from '#lib/server/repository.ts';
import { m } from '#lib/paraglide/messages.js';

/** Formats identified by a list of identifiers that no two accounts may share. */
const IDENTIFIER_LISTS = {
	sumup: {
		field: 'sumup_emails',
		normalize: (value: string) => value.toLowerCase(),
		conflict: () => m.import_sumup_conflict()
	},
	stripe: {
		field: 'stripe_descriptors',
		normalize: (value: string) => value.toUpperCase(),
		conflict: () => m.import_stripe_conflict()
	}
} as const;
type ListFormat = keyof typeof IDENTIFIER_LISTS;
type IdentityUpdate = Pick<
	CsvAccountSettings,
	'ccp_account_number' | 'sumup_emails' | 'stripe_descriptors' | 'stripe_account_id'
>;

function isListFormat(format: unknown): format is ListFormat {
	return typeof format === 'string' && Object.hasOwn(IDENTIFIER_LISTS, format);
}

export function normalizeCsvAccountSettings(settings: CsvAccountSettings): CsvAccountSettings {
	const format = settings.csv_format;
	if (!isCsvFormat(format)) throw new Error(m.account_csv_format_required());
	const normalized: CsvAccountSettings = {
		csv_format: format,
		ccp_account_number:
			format === 'ccp' ? settings.ccp_account_number?.trim() || undefined : undefined,
		stripe_account_id:
			format === 'stripe' ? settings.stripe_account_id?.trim() || undefined : undefined,
		upload_groups: uniqueValues(settings.upload_groups)
	};
	for (const [listFormat, { field }] of Object.entries(IDENTIFIER_LISTS))
		normalized[field] =
			format === listFormat ? savedIdentifiers(settings, listFormat as ListFormat) : undefined;
	return normalized;
}

export function isCsvFormat(value: unknown): value is CsvFormat {
	return (CSV_FORMATS as readonly unknown[]).includes(value);
}

export function readCsvAccountFields(form: FormData): CsvAccountSettings {
	const format = form.get('csv_format');
	if (!isCsvFormat(format)) throw new Error(m.account_csv_format_required());
	const list = (name: string, separator = /[,\n]/) => String(form.get(name) ?? '').split(separator);
	return {
		csv_format: format,
		ccp_account_number: String(form.get('ccp_account_number') ?? ''),
		sumup_emails: list('sumup_emails'),
		stripe_descriptors: list('stripe_descriptors', /\n/),
		upload_groups: list('upload_groups')
	};
}

function uniqueValues(values?: string[]): string[] | undefined {
	const unique = [...new Set(values?.map((value) => value.trim()).filter(Boolean))];
	return unique.length ? unique : undefined;
}

function savedIdentifiers(settings: CsvAccountSettings, format: ListFormat) {
	const { field, normalize } = IDENTIFIER_LISTS[format];
	return uniqueValues(settings[field]?.map(normalize));
}

function listMatches(
	accounts: StoredAccountFile[],
	format: ListFormat,
	identifiers: string[],
	except?: string
) {
	return accounts.filter(({ account }) => {
		if (account.source !== 'csv' || account.csv_format !== format || account.id === except)
			return false;
		const known = savedIdentifiers(account, format);
		return identifiers.some((identifier) => known?.includes(identifier));
	});
}

function stripeAccountOwner(
	accounts: StoredAccountFile[],
	stripeAccountId: string,
	except: string
) {
	return accounts.find(
		({ account }) =>
			account.source === 'csv' &&
			account.csv_format === 'stripe' &&
			account.id !== except &&
			account.stripe_account_id?.trim() === stripeAccountId
	);
}

export function validateCsvAccountIdentity(account: Account, accounts: StoredAccountFile[]): void {
	const format = account.csv_format;
	const stripeAccountId = format === 'stripe' ? account.stripe_account_id?.trim() : undefined;
	if (stripeAccountId && stripeAccountOwner(accounts, stripeAccountId, account.id))
		throw new Error(m.import_stripe_account_conflict());
	if (
		isListFormat(format) &&
		listMatches(accounts, format, savedIdentifiers(account, format) ?? [], account.id).length
	)
		throw new Error(IDENTIFIER_LISTS[format].conflict());
}

export function autoCsvAccount(statement: ParsedCsvStatement, accounts: StoredAccountFile[]) {
	const format = statement.format;
	if (!isListFormat(format)) {
		const number = statement.account?.account_number;
		const [match, another] = accounts.filter(
			({ account }) =>
				account.csv_format === 'ccp' && number && account.ccp_account_number?.trim() === number
		);
		if (another) throw new Error(m.import_ccp_ambiguous());
		if (!match) throw new Error(m.import_pick_account());
		return match;
	}
	const identifiers = statement.identifiers ?? [];
	const [match, another] = listMatches(accounts, format, identifiers);
	if (another) throw new Error(IDENTIFIER_LISTS[format].conflict());
	const known = match && savedIdentifiers(match.account, format);
	if (!match || !identifiers.every((identifier) => known?.includes(identifier)))
		throw new Error(m.import_pick_account());
	return match;
}

/** Account settings the statement would add, or undefined when it adds none. */
export function importIdentity(
	account: Account,
	statement: ParsedCsvStatement,
	accounts: StoredAccountFile[]
): IdentityUpdate | undefined {
	const format = statement.format;
	if (!isListFormat(format)) {
		const number = statement.account?.account_number;
		const saved = account.ccp_account_number?.trim();
		if (!number) throw new Error(m.import_ccp_missing_number());
		if (saved && saved !== number) throw new Error(m.import_ccp_mismatch());
		if (!saved) return { ccp_account_number: number };
		return;
	}
	const update: IdentityUpdate = {};
	const stripeAccountId = statement.stripeAccountId;
	if (stripeAccountId) {
		const savedId = account.stripe_account_id?.trim();
		if (savedId && savedId !== stripeAccountId)
			throw new Error(m.import_stripe_account_mismatch({ id: stripeAccountId }));
		if (stripeAccountOwner(accounts, stripeAccountId, account.id))
			throw new Error(m.import_stripe_account_conflict());
		if (!savedId) update.stripe_account_id = stripeAccountId;
	}
	const saved = savedIdentifiers(account, format) ?? [];
	const identifiers = [...new Set([...saved, ...(statement.identifiers ?? [])])];
	if (listMatches(accounts, format, identifiers, account.id).length)
		throw new Error(IDENTIFIER_LISTS[format].conflict());
	if (identifiers.length !== saved.length) update[IDENTIFIER_LISTS[format].field] = identifiers;
	return Object.keys(update).length ? update : undefined;
}

/** Identifiers that saving the identity update would add to the account. */
export function addedIdentifiers(account: Account, identity: IdentityUpdate): string[] {
	if (identity.ccp_account_number) return [identity.ccp_account_number];
	const format = account.csv_format;
	if (!isListFormat(format)) return [];
	const saved = savedIdentifiers(account, format) ?? [];
	return [
		...(identity.stripe_account_id ? [identity.stripe_account_id] : []),
		...(identity[IDENTIFIER_LISTS[format].field] ?? []).filter((item) => !saved.includes(item))
	];
}
