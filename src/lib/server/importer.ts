import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import type { Account, BalanceCheckpoint, DateFormat, ParsedTransaction } from '#lib/types.ts';
import {
	detectCsvFormat,
	parseCsvStatement,
	type CsvFormat,
	type ParsedCsvStatement
} from '#lib/server/csv/index.ts';
import { detectStripeSnapshot } from '#lib/server/csv/stripe-snapshot.ts';
import { canSyncStripe, canUploadCsv, requireWrite, type SessionUser } from '#lib/server/auth.ts';
import { selectBalanceAnchor } from '#lib/server/balances.ts';
import { addedIdentifiers, autoCsvAccount, importIdentity } from '#lib/server/csv-accounts.ts';
import { git } from '#lib/server/git.ts';
import { commitWithProjectOutputs } from '#lib/server/project-outputs.ts';
import {
	ensureDataRepo,
	listStoredAccounts,
	updateAccountFile,
	type StoredAccountFile
} from '#lib/server/repository.ts';
import {
	listCsvStatements,
	mergeStatementRows,
	parseCcpStatement,
	readStatementRows,
	statementCheckpointKey,
	toStatementBalanceCheckpoint
} from '#lib/server/statement-checkpoints.ts';
import { readTextFile, removeFile, writeTextFile } from '#lib/server/store.ts';

interface ImportOptions {
	root?: string;
	user?: SessionUser;
	confirm?: 'save' | 'import';
	confirmationKey?: string;
	dateFormat?: DateFormat;
	/** What a confirmation applies to; defaults to the file contents. */
	confirmationScope?: string;
	/** Store nothing when every row is already in the ledger unchanged. */
	skipUnchanged?: boolean;
	/** Accept a Stripe API snapshot: only the API sync may store one, as it sets the next sync's start. */
	stripeSnapshot?: boolean;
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
	{
		user,
		confirm,
		confirmationKey,
		dateFormat,
		confirmationScope,
		skipUnchanged,
		stripeSnapshot
	}: ImportOptions
) {
	if (confirm === 'save') requireWrite(user ?? null);
	const accounts = (await listStoredAccounts(repo)).filter(
		({ account }) => account.source === 'csv'
	);
	const canUpload = ({ account }: StoredAccountFile) =>
		!user || (stripeSnapshot ? canSyncStripe(user, account) : canUploadCsv(user, account));
	const requireUpload = (allowed: boolean) => {
		if (!allowed) error(403, m.import_forbidden());
	};
	requireUpload(accounts.some(canUpload));
	const selected = accounts.find(({ account }) => account.id === accountId);
	if (accountId && !selected) throw new Error(m.import_invalid_account());
	if (selected) requireUpload(canUpload(selected));

	const format = detectCsvFormat(content);
	const snapshot = detectStripeSnapshot(content);
	if (!format || (snapshot && !stripeSnapshot)) throw new Error(m.import_unsupported());
	if (selected) requireAccountFormat(selected.account, format);
	const parsed = parseCsvStatement(content, format, { dateFormat });
	if (parsed.transactions.length === 0 && parsed.errors.length > 0) {
		throw new Error(parsed.errors.join(' '));
	}

	const accountFile = selected ?? autoCsvAccount(parsed, accounts);
	const { account, dir } = accountFile;
	if (!selected) requireUpload(canUpload(accountFile));
	importIdentity(account, parsed, accounts);

	const date =
		parsed.statementDate ??
		parsed.account?.statement_date ??
		parsed.transactions.reduce(
			(latest, { date }) => (date.slice(0, 10) > latest ? date.slice(0, 10) : latest),
			''
		);
	if (!date) throw new Error(m.import_missing_date());
	const hash = importContentHash(content);
	const statementsDir = path.join(dir, 'statements');
	const commitMessage = snapshot
		? `data: sync stripe api into ${account.id}`
		: `data: import ${format} csv into ${account.id}`;
	const duplicateResult = async (file: string) => {
		const relative = path.relative(repo, path.join(statementsDir, file));
		if (
			(await git(repo, ['--literal-pathspecs', 'status', '--porcelain', '--', relative])).stdout
		) {
			await commitWithProjectOutputs(repo, commitMessage);
		}
		return {
			path: relative,
			format,
			transactions: 0,
			added: 0,
			updated: 0,
			unchanged: 0,
			errors: [],
			duplicate: true
		};
	};
	for (const file of await listCsvStatements(dir))
		if (hash === importContentHash(await readTextFile(path.join(statementsDir, file))))
			return duplicateResult(file);

	const name = `${date}-${hash.slice(0, 16)}.${snapshot ? 'json' : 'csv'}`;
	const target = path.join(statementsDir, name);
	const counts = await importCounts(accountFile, name, format, parsed);
	if (skipUnchanged && !counts.added && !counts.updated)
		return {
			path: null,
			format,
			transactions: parsed.transactions.length,
			...counts,
			errors: parsed.errors,
			duplicate: false
		};
	let created = false;
	await updateAccountFile(repo, account.id, async (file) => {
		const { account: current } = file;
		requireUpload(canUpload(file));
		requireAccountFormat(current, format);
		const identity = importIdentity(current, parsed, await listStoredAccounts(repo));
		if (identity && user?.canWrite) {
			const key = createHmac('sha256', confirmationSecret)
				.update(
					JSON.stringify([user.name, current.id, current.name, confirmationScope ?? hash, identity])
				)
				.digest('hex');
			if (!confirm || confirmationKey !== key) {
				throw new ImportConfirmationRequired({
					key,
					accountId: current.id,
					accountName: current.name,
					format,
					identifiers: addedIdentifiers(current, identity)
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
			!!parsed.dateFormat &&
			!!dateFormat &&
			parseCsvStatement(content, format).dateFormat !== dateFormat;
		if (saveDateFormat)
			file.statement_date_formats = { ...file.statement_date_formats, [name]: dateFormat };
		const saveIdentity = confirm === 'save' && identity;
		if (saveIdentity) file.account = { ...current, ...saveIdentity };
		return !!reference || !!saveIdentity || saveDateFormat;
	}).catch(async (err) => {
		if (created) await removeFile(target);
		throw err;
	});
	if (!created) return duplicateResult(name);
	await commitWithProjectOutputs(repo, commitMessage);
	return {
		path: path.relative(repo, target),
		format,
		transactions: parsed.transactions.length,
		...counts,
		errors: parsed.errors,
		duplicate: false
	};
}

async function importCounts(
	{ dir, statement_date_formats }: StoredAccountFile,
	file: string,
	format: CsvFormat,
	parsed: ParsedCsvStatement
) {
	const stored = await readStatementRows(dir, statement_date_formats);
	const previous = mergeStatementRows(stored);
	const next = mergeStatementRows([...stored, { file, format, transactions: parsed.transactions }]);
	const comparable = (transaction: ParsedTransaction) =>
		JSON.stringify({ ...transaction, raw: undefined });
	const counts = { added: 0, updated: 0, unchanged: 0 };
	for (const transaction of parsed.transactions) {
		const before = previous.get(transaction.id)?.transaction;
		const after = next.get(transaction.id)?.transaction;
		if (!before) counts.added++;
		else if (after === transaction && comparable(before) !== comparable(transaction))
			counts.updated++;
		else counts.unchanged++;
	}
	return counts;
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
