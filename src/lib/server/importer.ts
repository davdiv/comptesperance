import path from 'node:path';
import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import type { Account } from '#lib/types.ts';
import { detectCsvFormat, parseCsvStatement, type CsvFormat } from '#lib/server/csv/index.ts';
import {
	autoCsvAccount,
	learnCsvAccountIdentity,
	validateCsvAccountIdentity
} from '#lib/server/csv-accounts.ts';
import { commitAll, git } from '#lib/server/git.ts';
import { ensureDataRepo, listStoredAccounts, saveAccountSettings } from '#lib/server/repository.ts';
import { statementCheckpointKey } from '#lib/server/statement-checkpoints.ts';
import { listFilesRecursive, readTextFile, writeTextFile } from '#lib/server/store.ts';

export interface ImportResult {
	path: string;
	format: CsvFormat;
	transactions: number;
	errors: string[];
	duplicate: boolean;
}

interface ImportOptions {
	format?: CsvFormat;
	root?: string;
	canUpload?: (account: Account) => boolean;
}

const imports = new Map<string, Promise<ImportResult>>();

export async function importCsvFile(
	accountId: string | null,
	content: string,
	options: ImportOptions = {}
): Promise<ImportResult> {
	const repo = options.root ?? (await ensureDataRepo());
	const prior = imports.get(repo);
	const pending = (prior?.catch(() => undefined) ?? Promise.resolve()).then(() =>
		importStatement(repo, accountId, content, options)
	);
	imports.set(repo, pending);
	try {
		return await pending;
	} finally {
		if (imports.get(repo) === pending) imports.delete(repo);
	}
}

async function importStatement(
	repo: string,
	accountId: string | null,
	content: string,
	options: ImportOptions
): Promise<ImportResult> {
	const accounts = (await listStoredAccounts(repo)).filter(
		({ account }) => account.source === 'csv'
	);
	const canUpload = options.canUpload ?? (() => true);
	if (!accounts.some(({ account }) => canUpload(account))) error(403, m.import_forbidden());
	const selected = accountId ? accounts.find(({ account }) => account.id === accountId) : null;
	if (accountId && !selected) throw new Error(m.import_invalid_account());
	if (selected && !canUpload(selected.account)) error(403, m.import_forbidden());

	const format = options.format ?? detectCsvFormat(content);
	if (!format) throw new Error(m.import_unsupported());
	const parsed = parseCsvStatement(content, format);
	if (parsed.transactions.length === 0 && parsed.errors.length > 0) {
		throw new Error(parsed.errors.join(' '));
	}

	const accountFile = selected ?? autoCsvAccount(parsed, accounts);
	const { account } = accountFile;
	if (!selected && !canUpload(account)) error(403, m.import_forbidden());

	const identity = learnCsvAccountIdentity(account, parsed);
	validateCsvAccountIdentity(
		{ ...account, ...identity },
		accounts.map((file) => file.account)
	);

	const date =
		parsed.account?.statement_date ??
		parsed.transactions.reduce(
			(latest, { date }) => (date.slice(0, 10) > latest ? date.slice(0, 10) : latest),
			''
		);
	if (!date) throw new Error(m.import_missing_date());
	const hash = importContentHash(content);
	const statementsDir = path.join(accountFile.dir, 'statements');
	const result = (name: string, duplicate: boolean): ImportResult => ({
		path: path.relative(repo, path.join(statementsDir, name)),
		format,
		transactions: duplicate ? 0 : parsed.transactions.length,
		errors: duplicate ? [] : parsed.errors,
		duplicate
	});
	const commitMessage = `data: import ${format} csv into ${account.id}`;
	const duplicateResult = async (file: string) => {
		const duplicate = result(file, true);
		const status = await git(repo, [
			'--literal-pathspecs',
			'status',
			'--porcelain',
			'--',
			duplicate.path
		]);
		if (status.stdout) await commitAll(repo, commitMessage);
		return duplicate;
	};
	for (const file of await listFilesRecursive(statementsDir, (name) =>
		name.toLowerCase().endsWith('.csv')
	)) {
		if (hash === importContentHash(await readTextFile(path.join(statementsDir, file))))
			return duplicateResult(file);
	}

	const name = `${date}-${hash.slice(0, 16)}.csv`;
	const target = path.join(statementsDir, name);
	try {
		await writeTextFile(target, content, 'wx');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
		if (hash === importContentHash(await readTextFile(target))) return duplicateResult(name);
		throw new Error(m.import_filename_conflict(), { cause: err });
	}
	if (identity)
		await saveAccountSettings(repo, account.id, (current) =>
			learnCsvAccountIdentity(current, parsed)
		);
	await commitAll(repo, commitMessage);
	return result(name, false);
}

function importContentHash(content: string): string {
	return statementCheckpointKey(content.replace(/\r\n?/g, '\n'));
}
