import type { Account, CsvAccountSettings, CsvFormat } from '#lib/types.ts';
import type { ParsedCsvStatement } from '#lib/server/csv/index.ts';
import type { StoredAccountFile } from '#lib/server/repository.ts';
import { m } from '#lib/paraglide/messages.js';

export function normalizeCsvAccountSettings(settings: CsvAccountSettings): CsvAccountSettings {
	const format = settings.csv_format;
	if (!isCsvFormat(format)) throw new Error(m.account_csv_format_required());
	return {
		csv_format: format,
		ccp_account_number:
			format === 'ccp' ? settings.ccp_account_number?.trim() || undefined : undefined,
		sumup_emails: format === 'sumup' ? sumupEmails(settings) : undefined,
		upload_groups: uniqueValues(settings.upload_groups)
	};
}

export function isCsvFormat(value: unknown): value is CsvFormat {
	return value === 'ccp' || value === 'sumup';
}

export function readCsvAccountFields(form: FormData): CsvAccountSettings {
	const format = form.get('csv_format');
	if (!isCsvFormat(format)) throw new Error(m.account_csv_format_required());
	return {
		csv_format: format,
		ccp_account_number: String(form.get('ccp_account_number') ?? ''),
		sumup_emails: String(form.get('sumup_emails') ?? '').split(/[,\n]/),
		upload_groups: String(form.get('upload_groups') ?? '').split(/[,\n]/)
	};
}

function uniqueValues(values?: string[]): string[] | undefined {
	const unique = [...new Set(values?.map((value) => value.trim()).filter(Boolean))];
	return unique.length ? unique : undefined;
}

function sumupEmails(settings: CsvAccountSettings) {
	return uniqueValues(settings.sumup_emails?.map((email) => email.toLowerCase()));
}

function sumupMatches(accounts: StoredAccountFile[], emails: string[], except?: string) {
	return accounts.filter(({ account }) => {
		if (account.source !== 'csv' || account.csv_format !== 'sumup' || account.id === except)
			return false;
		const known = sumupEmails(account);
		return emails.some((email) => known?.includes(email));
	});
}

export function validateCsvAccountIdentity(account: Account, accounts: StoredAccountFile[]): void {
	if (
		account.csv_format === 'sumup' &&
		sumupMatches(accounts, sumupEmails(account) ?? [], account.id).length
	)
		throw new Error(m.import_sumup_conflict());
}

export function autoCsvAccount(statement: ParsedCsvStatement, accounts: StoredAccountFile[]) {
	const number = statement.account?.account_number;
	const emails = statement.emails ?? [];
	const ccp = statement.format === 'ccp';
	const [match, another] = ccp
		? accounts.filter(
				({ account }) =>
					account.csv_format === 'ccp' && number && account.ccp_account_number?.trim() === number
			)
		: sumupMatches(accounts, emails);
	if (another) throw new Error(ccp ? m.import_ccp_ambiguous() : m.import_sumup_conflict());
	const known = !ccp && match ? sumupEmails(match.account) : undefined;
	if (!match || (!ccp && !emails.every((email) => known?.includes(email))))
		throw new Error(m.import_pick_account());
	return match;
}

export function importIdentity(
	account: Account,
	statement: ParsedCsvStatement,
	accounts: StoredAccountFile[]
) {
	if (statement.format === 'ccp') {
		const number = statement.account?.account_number;
		const saved = account.ccp_account_number?.trim();
		if (!number) throw new Error(m.import_ccp_missing_number());
		if (saved && saved !== number) throw new Error(m.import_ccp_mismatch());
		if (!saved) return { ccp_account_number: number };
		return;
	}
	const saved = sumupEmails(account) ?? [];
	const emails = [...new Set([...saved, ...(statement.emails ?? [])])];
	if (sumupMatches(accounts, emails, account.id).length) throw new Error(m.import_sumup_conflict());
	if (emails.length !== saved.length) return { sumup_emails: emails };
}
