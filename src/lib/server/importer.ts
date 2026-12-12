import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import type { Account, BalanceCheckpoint } from '#lib/types.ts';
import {
	detectCsvFormat,
	parseCsvStatement,
	type CsvFormat,
	type ParsedCsvStatement
} from '#lib/server/csv/index.ts';
import { canUploadCsv, requireWrite, type SessionUser } from '#lib/server/auth.ts';
import { selectBalanceAnchor } from '#lib/server/balances.ts';
import {
	autoCsvAccount,
	suggestCsvAccountIdentity,
	validateCsvAccountIdentity
} from '#lib/server/csv-accounts.ts';
import { commitAll, git } from '#lib/server/git.ts';
import {
	ensureDataRepo,
	listStoredAccounts,
	updateAccountFile,
	type StoredAccountFile
} from '#lib/server/repository.ts';
import {
	statementCheckpointKey,
	toStatementBalanceCheckpoint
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
	for (const file of await listCsvStatements(statementsDir)) {
		const statement = await readTextFile(path.join(statementsDir, file));
		if (hash === importContentHash(statement)) return duplicateResult(file);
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
		const reference =
			format === 'ccp'
				? await referenceForImport(file, statementsDir, parsed, name, content)
				: undefined;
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
		if (reference) file.reference_checkpoint = reference;
		const saveIdentity = options.confirm === 'save' && identity;
		if (saveIdentity)
			file.account = { ...current, ...saveIdentity, updated_at: new Date().toISOString() };
		return !!reference || !!saveIdentity;
	}).catch(async (err) => {
		if (created) await removeFile(target);
		throw err;
	});
	if (duplicate) return duplicateResult(name);
	await commitAll(repo, commitMessage);
	return result(name, false);
}

function listCsvStatements(directory: string): Promise<string[]> {
	return listFilesRecursive(directory, (name) => name.toLowerCase().endsWith('.csv'));
}

async function referenceForImport(
	file: StoredAccountFile,
	directory: string,
	parsed: ParsedCsvStatement,
	name: string,
	content: string
): Promise<string | undefined> {
	const checkpoints: BalanceCheckpoint[] = (file.checkpoints ?? []).map((checkpoint) => ({
		...checkpoint,
		source: 'manual'
	}));
	const ignoredKeys = file.ignored_statement_checkpoints;
	for (const relative of await listCsvStatements(directory)) {
		const existing = await readTextFile(path.join(directory, relative));
		if (detectCsvFormat(existing) !== 'ccp') continue;
		try {
			const checkpoint = toStatementBalanceCheckpoint(
				parseCsvStatement(existing, 'ccp'),
				relative,
				existing,
				ignoredKeys
			);
			if (checkpoint) checkpoints.push(checkpoint);
		} catch {
			continue;
		}
	}
	const anchor = selectBalanceAnchor(checkpoints, file.reference_checkpoint);
	if (anchor) return anchor.id === file.reference_checkpoint ? undefined : anchor.id;
	const checkpoint = toStatementBalanceCheckpoint(parsed, name, content, ignoredKeys);
	return checkpoint?.ignored ? undefined : checkpoint?.id;
}

function accountFormat(account: Account, detected: CsvFormat): CsvFormat {
	if (!account.csv_format) throw new Error(m.account_csv_format_required());
	if (account.csv_format !== detected) throw new Error(m.import_wrong_format());
	return account.csv_format;
}

function identityForImport(account: Account, statement: ParsedCsvStatement, accounts: Account[]) {
	const identity = suggestCsvAccountIdentity(account, statement);
	validateCsvAccountIdentity({ ...account, ...identity }, accounts);
	return identity;
}

function importContentHash(content: string): string {
	return statementCheckpointKey(content.replace(/\r\n?/g, '\n'));
}
