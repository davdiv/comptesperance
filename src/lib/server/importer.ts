import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import type { Account, BalanceCheckpoint, CcpDateFormat } from '#lib/types.ts';
import {
	detectCsvFormat,
	parseCsvStatement,
	type CsvFormat,
	type ParsedCsvStatement
} from '#lib/server/csv/index.ts';
import { canUploadCsv, requireWrite, type SessionUser } from '#lib/server/auth.ts';
import { selectBalanceAnchor } from '#lib/server/balances.ts';
import { autoCsvAccount, importIdentity } from '#lib/server/csv-accounts.ts';
import { commitAll, git } from '#lib/server/git.ts';
import { syncProjectOutputs } from '#lib/server/project-outputs.ts';
import {
	ensureDataRepo,
	listStoredAccounts,
	updateAccountFile,
	type StoredAccountFile
} from '#lib/server/repository.ts';
import {
	listCsvStatements,
	parseCcpStatement,
	statementCheckpointKey,
	toStatementBalanceCheckpoint
} from '#lib/server/statement-checkpoints.ts';
import { readTextFile, removeFile, writeTextFile } from '#lib/server/store.ts';

interface ImportOptions {
	root?: string;
	user?: SessionUser;
	confirm?: 'save' | 'import';
	confirmationKey?: string;
	ccpDateFormat?: CcpDateFormat;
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

const imports = new Map<string, Promise<unknown>>();
const confirmationSecret = randomBytes(32);

export async function importCsvFile(
	accountId: string | null,
	content: string,
	options: ImportOptions = {}
) {
	const repo = options.root ?? (await ensureDataRepo());
	const pending = Promise.resolve(imports.get(repo))
		.catch(() => undefined)
		.then(() => importStatement(repo, accountId, content, options));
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
	{ user, confirm, confirmationKey, ccpDateFormat }: ImportOptions
) {
	if (confirm === 'save') requireWrite(user ?? null);
	const accounts = (await listStoredAccounts(repo)).filter(
		({ account }) => account.source === 'csv'
	);
	const canUpload = ({ account }: StoredAccountFile) => !user || canUploadCsv(user, account);
	const requireUpload = (allowed: boolean) => {
		if (!allowed) error(403, m.import_forbidden());
	};
	requireUpload(accounts.some(canUpload));
	const selected = accounts.find(({ account }) => account.id === accountId);
	if (accountId && !selected) throw new Error(m.import_invalid_account());
	if (selected) requireUpload(canUpload(selected));

	const format = detectCsvFormat(content);
	if (!format) throw new Error(m.import_unsupported());
	if (selected) requireAccountFormat(selected.account, format);
	const parsed = parseCsvStatement(content, format, { ccpDateFormat });
	if (parsed.transactions.length === 0 && parsed.errors.length > 0) {
		throw new Error(parsed.errors.join(' '));
	}

	const accountFile = selected ?? autoCsvAccount(parsed, accounts);
	const { account, dir } = accountFile;
	if (!selected) requireUpload(canUpload(accountFile));
	importIdentity(account, parsed, accounts);

	const date =
		parsed.account?.statement_date ??
		parsed.transactions.reduce(
			(latest, { date }) => (date.slice(0, 10) > latest ? date.slice(0, 10) : latest),
			''
		);
	if (!date) throw new Error(m.import_missing_date());
	const hash = importContentHash(content);
	const statementsDir = path.join(dir, 'statements');
	const commitMessage = `data: import ${format} csv into ${account.id}`;
	const duplicateResult = async (file: string) => {
		const relative = path.relative(repo, path.join(statementsDir, file));
		if (
			(await git(repo, ['--literal-pathspecs', 'status', '--porcelain', '--', relative])).stdout
		) {
			await syncProjectOutputs(repo);
			await commitAll(repo, commitMessage);
		}
		return { path: relative, format, transactions: 0, errors: [], duplicate: true };
	};
	for (const file of await listCsvStatements(dir))
		if (hash === importContentHash(await readTextFile(path.join(statementsDir, file))))
			return duplicateResult(file);

	const name = `${date}-${hash.slice(0, 16)}.csv`;
	const target = path.join(statementsDir, name);
	let created = false;
	await updateAccountFile(repo, account.id, async (file) => {
		const { account: current } = file;
		requireUpload(canUpload(file));
		requireAccountFormat(current, format);
		const identity = importIdentity(current, parsed, await listStoredAccounts(repo));
		if (identity && user?.canWrite) {
			const key = createHmac('sha256', confirmationSecret)
				.update(JSON.stringify([user.name, current.id, current.name, hash, identity]))
				.digest('hex');
			if (!confirm || confirmationKey !== key) {
				throw new ImportConfirmationRequired({
					key,
					accountId: current.id,
					accountName: current.name,
					format,
					identifiers: identity.sumup_emails
						? identity.sumup_emails.filter((email) => !current.sumup_emails?.includes(email))
						: [identity.ccp_account_number]
				});
			}
		}
		const reference =
			format === 'ccp' ? await referenceForImport(file, parsed, name, content) : undefined;
		try {
			await writeTextFile(target, content, 'wx');
			created = true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
			if (hash !== importContentHash(await readTextFile(target)))
				throw new Error(m.import_filename_conflict(), { cause: err });
			return false;
		}
		if (reference) file.reference_checkpoint = reference;
		const saveDateFormat =
			format === 'ccp' &&
			!!ccpDateFormat &&
			parseCsvStatement(content, 'ccp').dateFormat !== ccpDateFormat;
		if (saveDateFormat)
			file.statement_date_formats = { ...file.statement_date_formats, [name]: ccpDateFormat };
		const saveIdentity = confirm === 'save' && identity;
		if (saveIdentity) file.account = { ...current, ...saveIdentity };
		return !!reference || !!saveIdentity || saveDateFormat;
	}).catch(async (err) => {
		if (created) await removeFile(target);
		throw err;
	});
	if (!created) return duplicateResult(name);
	await syncProjectOutputs(repo);
	await commitAll(repo, commitMessage);
	return {
		path: path.relative(repo, target),
		format,
		transactions: parsed.transactions.length,
		errors: parsed.errors,
		duplicate: false
	};
}

async function referenceForImport(
	file: StoredAccountFile,
	parsed: ParsedCsvStatement,
	name: string,
	content: string
): Promise<string | undefined> {
	const saved = file.reference_checkpoint;
	if (file.checkpoints?.some(({ id }) => id === saved)) return;
	const checkpoints: BalanceCheckpoint[] = (file.checkpoints ?? []).map((checkpoint) => ({
		...checkpoint,
		source: 'manual'
	}));
	const ignoredKeys = file.ignored_statement_checkpoints;
	for (const relative of await listCsvStatements(file.dir)) {
		const existing = await readTextFile(path.join(file.dir, 'statements', relative));
		try {
			const checkpoint = toStatementBalanceCheckpoint(
				parseCcpStatement(existing, file.statement_date_formats?.[relative]),
				relative,
				existing,
				ignoredKeys
			);
			if (checkpoint && checkpoint.id === saved) return;
			if (checkpoint) checkpoints.push(checkpoint);
		} catch {
			continue;
		}
	}
	const anchor = selectBalanceAnchor(checkpoints);
	if (anchor) return anchor.id;
	const checkpoint = toStatementBalanceCheckpoint(parsed, name, content, ignoredKeys);
	return checkpoint?.ignored ? undefined : checkpoint?.id;
}

function requireAccountFormat(account: Account, detected: CsvFormat): void {
	if (!account.csv_format) throw new Error(m.account_csv_format_required());
	if (account.csv_format !== detected) throw new Error(m.import_wrong_format());
}

function importContentHash(content: string): string {
	return statementCheckpointKey(content.replace(/\r\n?/g, '\n'));
}
