import type { Account, CsvAccountSettings, CsvFormat } from '#lib/types.ts';
import type { ParsedCsvStatement } from '#lib/server/csv/index.ts';
import { m } from '#lib/paraglide/messages.js';

export function normalizeCsvAccountSettings(settings: CsvAccountSettings): CsvAccountSettings {
	const format = settings.csv_format;
	if (!isCsvFormat(format)) throw new Error(m.account_csv_format_required());
	return {
		csv_format: format,
		ccp_account_number:
			format === 'ccp' ? settings.ccp_account_number?.trim() || undefined : undefined,
		sumup_emails:
			format === 'sumup'
				? uniqueValues(settings.sumup_emails?.map((email) => email.toLowerCase()))
				: undefined,
		upload_groups: uniqueValues(settings.upload_groups)
	};
}

export function isCsvFormat(value: unknown): value is CsvFormat {
	return value === 'ccp' || value === 'sumup';
}

export function readCsvAccountFields(form: FormData): CsvAccountSettings {
	const format = form.get('csv_format');
	if (!isCsvFormat(format)) throw new Error(m.account_csv_format_required());
	return normalizeCsvAccountSettings({
		csv_format: format,
		ccp_account_number: String(form.get('ccp_account_number') ?? ''),
		sumup_emails: String(form.get('sumup_emails') ?? '').split(/[,\n]/),
		upload_groups: String(form.get('upload_groups') ?? '').split(/[,\n]/)
	});
}

function uniqueValues(values?: string[]): string[] | undefined {
	const unique = [...new Set(values?.map((value) => value.trim()).filter(Boolean))];
	return unique.length ? unique : undefined;
}

export function validateCsvAccountIdentity(account: Account, accounts: Account[]): void {
	const identity = normalizeCsvAccountSettings(account);
	for (const other of accounts) {
		if (
			other.source !== 'csv' ||
			other.id === account.id ||
			other.csv_format !== account.csv_format
		)
			continue;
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
		.filter(({ account }) => account.csv_format === statement.format)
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

export function suggestCsvAccountIdentity(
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
