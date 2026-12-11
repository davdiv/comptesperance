import type { Account, CsvAccountSettings } from '#lib/types.ts';
import type { ParsedCsvStatement } from '#lib/server/csv/index.ts';
import { m } from '#lib/paraglide/messages.js';

export function normalizeCsvAccountSettings(settings: CsvAccountSettings): CsvAccountSettings {
	return {
		ccp_account_number: settings.ccp_account_number?.trim() || undefined,
		sumup_emails: uniqueValues(settings.sumup_emails?.map((email) => email.toLowerCase())),
		upload_groups: uniqueValues(settings.upload_groups)
	};
}

function uniqueValues(values?: string[]): string[] | undefined {
	const unique = [...new Set(values?.map((value) => value.trim()).filter(Boolean))];
	return unique.length ? unique : undefined;
}

export function validateCsvAccountIdentity(account: Account, accounts: Account[]): void {
	const identity = normalizeCsvAccountSettings(account);
	for (const other of accounts) {
		if (other.source !== 'csv' || other.id === account.id) continue;
		const settings = normalizeCsvAccountSettings(other);
		if (identity.ccp_account_number && identity.ccp_account_number === settings.ccp_account_number)
			throw new Error(m.import_ccp_conflict());
		if (identity.sumup_emails?.some((email) => settings.sumup_emails?.includes(email)))
			throw new Error(m.import_sumup_conflict());
	}
}

export function autoCsvAccount<T extends { account: Account }>(
	statement: ParsedCsvStatement,
	accounts: T[]
): T {
	const number = statement.account?.account_number;
	const emails = statement.emails ?? [];
	const matches = accounts
		.map((file) => ({
			file,
			settings: normalizeCsvAccountSettings(file.account)
		}))
		.filter(({ settings }) => {
			return statement.format === 'ccp'
				? number && number === settings.ccp_account_number
				: emails.some((email) => settings.sumup_emails?.includes(email));
		});
	if (matches.length > 1)
		throw new Error(
			statement.format === 'ccp' ? m.import_ccp_conflict() : m.import_sumup_conflict()
		);
	const match = matches[0];
	if (
		!match ||
		(statement.format === 'sumup' &&
			!emails.every((email) => match.settings.sumup_emails?.includes(email)))
	)
		throw new Error(m.import_pick_account());
	return match.file;
}

export function learnCsvAccountIdentity(
	account: Account,
	statement: ParsedCsvStatement
): Pick<CsvAccountSettings, 'ccp_account_number' | 'sumup_emails'> | undefined {
	const settings = normalizeCsvAccountSettings(account);
	if (statement.format === 'ccp') {
		const number = statement.account?.account_number;
		if (!number) throw new Error(m.import_ccp_missing_number());
		if (settings.ccp_account_number && settings.ccp_account_number !== number)
			throw new Error(m.import_ccp_mismatch());
		return settings.ccp_account_number ? undefined : { ccp_account_number: number };
	}
	const emails = new Set(settings.sumup_emails);
	const previousSize = emails.size;
	for (const email of statement.emails ?? []) emails.add(email);
	return emails.size === previousSize ? undefined : { sumup_emails: [...emails] };
}
