import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import type { Account } from '#lib/types.ts';
import {
	detectCsvFormat,
	parseCsvStatement,
	type CsvFormat,
	type ParsedCsvStatement
} from '#lib/server/csv/index.ts';
import { canUploadCsv, requireWrite, type SessionUser } from '#lib/server/auth.ts';
import {
	autoCsvAccount,
	suggestCsvAccountIdentity,
	validateCsvAccountIdentity
} from '#lib/server/csv-accounts.ts';
import { commitAll, git } from '#lib/server/git.ts';
import { ensureDataRepo, listStoredAccounts, updateAccountFile } from '#lib/server/repository.ts';
import {
	getStatementCheckpoint,
	statementCheckpointKey
} from '#lib/server/statement-checkpoints.ts';
import { listFilesRecursive, readTextFile, removeFile, writeTextFile } from '#lib/server/store.ts';

export interface ImportResult {
	path: string;
	format: CsvFormat;
	transactions: number;
	errors: string[];
	duplicate: boolean;
}

interface ImportOptions {
	root?: string;
	user?: SessionUser;
	confirm?: 'save' | 'import';
	confirmationKey?: string;
}

export class ImportConfirmationRequired extends Error {
	constructor(
		readonly preview: {
			key: string;
			accountId: string;
			accountName: string;
			format: CsvFormat;
			identifiers: string[];
		}
	) {
		super('Import confirmation required');
	}
}

const imports = new Map<string, Promise<ImportResult>>();
const confirmationSecret = randomBytes(32);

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
	if (options.confirm === 'save') requireWrite(options.user ?? null);
	const accounts = (await listStoredAccounts(repo)).filter(
		({ account }) => account.source === 'csv'
	);
	const user = options.user;
	const canUpload = (account: Account) => !user || canUploadCsv(user, account);
	if (!accounts.some(({ account }) => canUpload(account))) error(403, m.import_forbidden());
	const selected = accountId ? accounts.find(({ account }) => account.id === accountId) : null;
	if (accountId && !selected) throw new Error(m.import_invalid_account());
	if (selected && !canUpload(selected.account)) error(403, m.import_forbidden());

	const format = detectCsvFormat(content);
	if (!format) throw new Error(m.import_unsupported());
	const parsed = parseCsvStatement(
		content,
		selected ? accountFormat(selected.account, format) : format
	);
	if (parsed.transactions.length === 0 && parsed.errors.length > 0) {
		throw new Error(parsed.errors.join(' '));
	}

	const accountFile = selected ?? autoCsvAccount(parsed, accounts);
	const { account } = accountFile;
	if (!selected && !canUpload(account)) error(403, m.import_forbidden());

	identityForImport(
		account,
		parsed,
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
	const addsCheckpoint = !!getStatementCheckpoint(parsed);
	const statementKeys = new Set<string>();
	for (const file of await listFilesRecursive(statementsDir, (name) =>
		name.toLowerCase().endsWith('.csv')
	)) {
		const statement = await readTextFile(path.join(statementsDir, file));
		if (hash === importContentHash(statement)) return duplicateResult(file);
		if (addsCheckpoint && hasStatementCheckpoint(statement))
			statementKeys.add(statementCheckpointKey(statement));
	}

	const name = `${date}-${hash.slice(0, 16)}.csv`;
	const target = path.join(statementsDir, name);
	let duplicate = false;
	let created = false;
	await updateAccountFile(repo, account.id, async (file) => {
		const current = file.account;
		if (!canUpload(current)) error(403, m.import_forbidden());
		accountFormat(current, format);
		const latest = await listStoredAccounts(repo);
		const identity = identityForImport(
			current,
			parsed,
			latest.map((file) => file.account)
		);
		if (identity && user?.canWrite) {
			const key = createHmac('sha256', confirmationSecret)
				.update(JSON.stringify([user.name, current.id, current.name, hash, identity]))
				.digest('hex');
			if (!options.confirm || options.confirmationKey !== key) {
				const identifiers = identity.ccp_account_number
					? [identity.ccp_account_number]
					: (identity.sumup_emails?.filter((email) => !current.sumup_emails?.includes(email)) ??
						[]);
				throw new ImportConfirmationRequired({
					key,
					accountId: current.id,
					accountName: current.name,
					format,
					identifiers
				});
			}
		}
		try {
			await writeTextFile(target, content, 'wx');
			created = true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
			if (hash !== importContentHash(await readTextFile(target)))
				throw new Error(m.import_filename_conflict(), { cause: err });
			duplicate = true;
		}
		if (duplicate) return false;
		const ignored = new Set(file.ignored_statement_checkpoints);
		const hasReference =
			!!file.checkpoints?.length || [...statementKeys].some((key) => !ignored.has(key));
		let checkpointChanged = false;
		if (addsCheckpoint) {
			const key = statementCheckpointKey(content);
			checkpointChanged = hasReference !== ignored.has(key);
			if (checkpointChanged) {
				if (hasReference) ignored.add(key);
				else ignored.delete(key);
				file.ignored_statement_checkpoints = [...ignored];
			}
		}
		const saveIdentity = options.confirm === 'save' && identity;
		if (saveIdentity)
			file.account = { ...current, ...saveIdentity, updated_at: new Date().toISOString() };
		return checkpointChanged || !!saveIdentity;
	}).catch(async (err) => {
		if (created) await removeFile(target);
		throw err;
	});
	if (duplicate) return duplicateResult(name);
	await commitAll(repo, commitMessage);
	return result(name, false);
}

function accountFormat(account: Account, detected: CsvFormat): CsvFormat {
	if (!account.csv_format) throw new Error(m.account_csv_format_required());
	if (account.csv_format !== detected) throw new Error(m.import_wrong_format());
	return account.csv_format;
}

function hasStatementCheckpoint(content: string): boolean {
	try {
		return (
			detectCsvFormat(content) === 'ccp' &&
			!!getStatementCheckpoint(parseCsvStatement(content, 'ccp'))
		);
	} catch {
		return false;
	}
}

function identityForImport(account: Account, statement: ParsedCsvStatement, accounts: Account[]) {
	const identity = suggestCsvAccountIdentity(account, statement);
	validateCsvAccountIdentity({ ...account, ...identity }, accounts);
	return identity;
}

function importContentHash(content: string): string {
	return statementCheckpointKey(content.replace(/\r\n?/g, '\n'));
}
