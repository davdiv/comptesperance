import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { collectReferencedIds } from '#lib/conditions.ts';
import type {
	Account,
	AccountFile,
	AccountSource,
	CsvAccountSettings,
	ManualTransaction,
	ManualCheckpoint,
	Project,
	ProjectAllocation,
	ThirdParty,
	TransactionAnnotation,
	ImportRule
} from '#lib/types.ts';
import {
	listDocumentsInRoot,
	listProjectsInRoot,
	listStoredAccountsInRoot,
	listThirdPartiesInRoot,
	readStoredAccount,
	type DocumentInfo,
	type StoredAccountFile
} from '#lib/server/account-transactions.ts';
import { commitWithProjectOutputs, withRepoWriteLock } from '#lib/server/project-outputs.ts';
import {
	automaticPartyNameKey,
	automaticThirdPartyEmail,
	nameKey,
	normalizeEmails,
	SharedIdentifiersError,
	normalizeNames
} from '#lib/server/third-parties.ts';
import { pendingReplacementDistance } from '#lib/server/pending-transactions.ts';
import {
	normalizeCsvAccountSettings,
	validateCsvAccountIdentity
} from '#lib/server/csv-accounts.ts';
import { ensureConfig, readConfig } from './config';
import { classificationFields } from './import-rules';
import { validateImportRule } from './import-rule-validation';
import { loadLedger } from './ledger';
import { detectCsvFormat, parseCsvStatement } from './csv';
import { getEnv } from './env';
import { ensureGitRepo } from './git';
import {
	getStatementCheckpoint,
	listCsvStatements,
	parseCcpStatement,
	STATEMENT_CHECKPOINT_PREFIX,
	statementCheckpointKey
} from './statement-checkpoints';
import {
	pathExists,
	readBinaryFile,
	readJsonFile,
	readTextFile,
	removeFile,
	safeJoin,
	writeBinaryFile,
	writeJsonFile
} from './store';

export type { DocumentInfo, StoredAccountFile };

export interface TransactionRef {
	account_id: string;
	transaction_id: string;
}

const ACCOUNT_SOURCES: AccountSource[] = ['csv', 'manual'];

function withAccountWrite<T>(root: string, write: () => Promise<T>): Promise<T> {
	return withRepoWriteLock(root, write);
}

async function repoRoot(root?: string): Promise<string> {
	if (root) return root;
	const { dataRepoPath } = getEnv();
	await ensureDataRepo(dataRepoPath);
	return dataRepoPath;
}

export async function ensureDataRepo(root?: string): Promise<string> {
	const { dataRepoPath } = getEnv();
	const target = root ?? dataRepoPath;
	await mkdir(target, { recursive: true });
	await ensureGitRepo(target);
	await Promise.all(
		['accounts', 'projects', 'third-parties', 'documents', 'config'].map((dir) =>
			mkdir(path.join(target, dir), { recursive: true })
		)
	);
	await ensureConfig(target);
	return target;
}

export function slugify(value: string): string {
	const slug = value
		.normalize('NFD')
		.replace(/\p{Diacritic}/gu, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.slice(0, 60)
		.replace(/^-+|-+$/g, '');
	return slug || 'item';
}

const ENTITY_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidEntityId(id: string): boolean {
	return ENTITY_ID_PATTERN.test(id);
}

function entityFilePath(root: string, dir: 'projects' | 'third-parties', id: string): string {
	if (!isValidEntityId(id)) throw new Error('Invalid id');
	return safeJoin(root, dir, `${id}.json`);
}

async function commitData(root: string, message: string): Promise<void> {
	await commitWithProjectOutputs(root, message);
}

async function writeAccountJson(file: StoredAccountFile, withAnnotations = false): Promise<void> {
	await writeJsonFile(path.join(file.dir, 'account.json'), {
		account: file.account,
		transactions: file.transactions ?? [],
		checkpoints: file.checkpoints ?? [],
		reference_checkpoint: file.reference_checkpoint,
		ignored_statement_checkpoints: file.ignored_statement_checkpoints ?? [],
		...(file.statement_date_formats && Object.keys(file.statement_date_formats).length
			? { statement_date_formats: file.statement_date_formats }
			: {})
	} satisfies AccountFile);
	if (withAnnotations && file.account.source === 'csv')
		await writeJsonFile(path.join(file.dir, 'annotations.json'), file.annotations ?? {});
}

async function writeStoredAccount(root: string, file: StoredAccountFile): Promise<void> {
	await withAccountWrite(root, async () => {
		const current = await readJsonFile<AccountFile | null>(
			path.join(file.dir, 'account.json'),
			null
		);
		await writeAccountJson(
			{
				...file,
				account: current?.account ?? file.account,
				checkpoints: current?.checkpoints ?? file.checkpoints,
				reference_checkpoint: current ? current.reference_checkpoint : file.reference_checkpoint,
				ignored_statement_checkpoints:
					current?.ignored_statement_checkpoints ?? file.ignored_statement_checkpoints,
				statement_date_formats: current?.statement_date_formats ?? file.statement_date_formats
			},
			true
		);
	});
}

function* storedTransactionMetadata(file: StoredAccountFile) {
	for (const transaction of file.transactions ?? []) yield [transaction.id, transaction] as const;
	yield* Object.entries(file.annotations ?? {});
}

function manualTransaction(file: StoredAccountFile, id: string) {
	return file.transactions?.find((transaction) => transaction.id === id);
}

function csvAnnotation(file: StoredAccountFile, id: string): TransactionAnnotation {
	return file.annotations?.[id] ?? {};
}

function transactionMetadata(
	file: StoredAccountFile,
	id: string,
	notFound = 'Transaction not found'
) {
	const transaction = manualTransaction(file, id);
	if (transaction) return { source: 'manual' as const, data: transaction };
	if (file.account.source !== 'csv') throw new Error(notFound);
	return { source: 'csv' as const, data: csvAnnotation(file, id) };
}

function storeAnnotation(file: StoredAccountFile, id: string, annotation: TransactionAnnotation) {
	const annotations = (file.annotations ??= {});
	annotations[id] = annotation;
}

export async function listStoredAccounts(root?: string): Promise<StoredAccountFile[]> {
	return listStoredAccountsInRoot(await repoRoot(root));
}

export async function readStoredAccountById(
	id: string,
	root?: string
): Promise<StoredAccountFile | null> {
	const repo = await repoRoot(root);
	return readStoredAccount(repo, id);
}

async function uniqueAccountId(root: string, name: string): Promise<string> {
	const base = slugify(name);
	let candidate = base;
	let index = 2;
	while (await pathExists(path.join(root, 'accounts', candidate, 'account.json'))) {
		candidate = `${base}-${index}`;
		index += 1;
	}
	return candidate;
}

export async function createAccount(
	input: {
		name: string;
		source: AccountSource;
		notes?: string;
		initial_checkpoint?: Omit<ManualCheckpoint, 'id'>;
	} & CsvAccountSettings,
	root?: string
): Promise<Account> {
	const repo = await repoRoot(root);
	if (!ACCOUNT_SOURCES.includes(input.source)) throw new Error('Invalid account source');
	if (input.initial_checkpoint) validateCheckpoint(input.initial_checkpoint);
	const id = await uniqueAccountId(repo, input.name);
	const account: Account = {
		id,
		name: input.name.trim(),
		notes: input.notes?.trim() || undefined,
		source: input.source
	};
	if (account.source === 'csv') Object.assign(account, normalizeCsvAccountSettings(input));
	const file: StoredAccountFile = {
		account,
		dir: path.join(repo, 'accounts', id),
		checkpoints: input.initial_checkpoint ? [{ ...input.initial_checkpoint, id: randomUUID() }] : []
	};
	await withAccountWrite(repo, async () => {
		if (account.source === 'csv') {
			validateCsvAccountIdentity(account, await listStoredAccounts(repo));
			await mkdir(path.join(file.dir, 'statements'), { recursive: true });
		}
		await writeAccountJson(file, true);
	});
	await commitData(repo, `data: create account ${id}`);
	return account;
}

export async function updateAccount(
	id: string,
	patch: Partial<Pick<Account, 'name' | 'notes'>> & CsvAccountSettings,
	root?: string
): Promise<Account> {
	const repo = await repoRoot(root);
	const { account } = await updateAccountFile(repo, id, async (file) => {
		const { account } = file;
		if (account.source === 'csv') {
			Object.assign(account, normalizeCsvAccountSettings({ ...account, ...patch }));
			validateCsvAccountIdentity(account, await listStoredAccounts(repo));
		}
		account.name = patch.name ?? account.name;
		if ('notes' in patch) account.notes = patch.notes;
		return true;
	});
	await commitData(repo, `data: update account ${id}`);
	return account;
}

export async function updateAccountFile(
	root: string,
	id: string,
	update: (file: StoredAccountFile) => boolean | Promise<boolean>
): Promise<StoredAccountFile> {
	return withAccountWrite(root, async () => {
		const file = await readStoredAccount(root, id);
		if (!file) throw new Error('Account not found');
		if (await update(file)) await writeAccountJson(file);
		return file;
	});
}

function cleanManualTransaction(transaction: ManualTransaction): ManualTransaction {
	validateAllocations(transaction.amount_cents, transaction.allocations ?? []);
	return {
		...transaction,
		amount_cents: Math.round(transaction.amount_cents),
		record_type: transaction.record_type || 'manual',
		evidence: transaction.evidence?.filter(Boolean) ?? []
	};
}

export type TransactionPatch = Partial<Omit<ManualTransaction, 'id'>>;
export type DocumentUpload = { name: string; data: Uint8Array };

function patchManualTransaction(
	file: StoredAccountFile,
	transactionId: string,
	patch: TransactionPatch
): ManualTransaction {
	const transactions = file.transactions ?? [];
	const index = transactions.findIndex((transaction) => transaction.id === transactionId);
	if (index === -1) throw new Error('Transaction not found');
	const current = transactions[index];
	const next = cleanManualTransaction({ ...current, ...patch, id: current.id });
	transactions[index] = next;
	file.transactions = transactions;
	return next;
}

async function patchAnnotation(
	file: StoredAccountFile,
	transactionId: string,
	annotation: TransactionAnnotation
): Promise<void> {
	if (file.account.source !== 'csv') throw new Error('Account does not use CSV annotations');
	const transaction = await findCsvTransaction(file, transactionId);
	if (annotation.allocations) validateAllocations(transaction.amount_cents, annotation.allocations);
	const patch = Object.fromEntries(
		Object.entries(annotation).filter(([, value]) => value !== undefined)
	);
	const cleaned = cleanAnnotation({ ...file.annotations?.[transactionId], ...patch });
	if (isEmptyAnnotation(cleaned)) {
		if (file.annotations) delete file.annotations[transactionId];
	} else storeAnnotation(file, transactionId, cleaned);
}

function annotationPatch(patch: TransactionPatch): TransactionAnnotation {
	const { notes, category_id, payment_mode_id, third_party_id, excluded, allocations, evidence } =
		patch;
	return { notes, category_id, payment_mode_id, third_party_id, excluded, allocations, evidence };
}

/**
 * Creates (`transactionId` null) or edits a transaction in one commit: manual fields or CSV
 * annotation, allocations, linked documents and new evidence uploads.
 */
export async function saveTransaction(
	accountId: string,
	transactionId: string | null,
	patch: TransactionPatch,
	uploads: DocumentUpload[] = [],
	root?: string
): Promise<string> {
	checkEvidenceFiles(uploads);
	const repo = await repoRoot(root);
	const id = transactionId ?? randomUUID();
	const paths = await writeDocumentFiles(repo, uploads);
	let current: ReturnType<typeof transactionMetadata> | null = null;
	try {
		const file = await readStoredAccount(repo, accountId);
		if (!file) throw new Error('Account not found');
		current = transactionId ? transactionMetadata(file, transactionId) : null;
		const previous = current?.data.evidence ?? [];
		const added = patch.evidence?.filter((item) => !previous.includes(item)) ?? [];
		if (added.length) {
			const documents = new Set((await listDocumentsInRoot(repo)).map((item) => item.path));
			if (added.some((item) => !documents.has(item))) throw new Error('Document not found');
		}
		const next: TransactionPatch = { ...patch };
		if (patch.allocations)
			next.allocations = await existingProjectAllocations(repo, patch.allocations);
		if (patch.evidence || paths.length)
			next.evidence = [...new Set([...(patch.evidence ?? previous), ...paths])];
		if (!current)
			file.transactions = [
				...(file.transactions ?? []),
				cleanManualTransaction({ ...(next as Omit<ManualTransaction, 'id'>), id })
			];
		else if (current.source === 'manual') patchManualTransaction(file, id, next);
		else await patchAnnotation(file, id, annotationPatch(next));
		await writeStoredAccount(repo, file);
	} catch (error) {
		await removeDocumentFiles(repo, paths);
		throw error;
	}
	await commitData(
		repo,
		!current
			? `data: add transaction to ${accountId}`
			: current.source === 'manual'
				? `data: update transaction ${id} in ${accountId}`
				: `data: annotate transaction ${id} in ${accountId}`
	);
	return id;
}

export async function createManualTransaction(
	accountId: string,
	input: Omit<ManualTransaction, 'id'>,
	root?: string
): Promise<ManualTransaction> {
	const repo = await repoRoot(root);
	const id = await saveTransaction(accountId, null, input, [], repo);
	return manualTransaction((await readStoredAccount(repo, accountId))!, id)!;
}

export async function updateManualTransaction(
	accountId: string,
	transactionId: string,
	patch: TransactionPatch,
	root?: string
): Promise<ManualTransaction> {
	const repo = await repoRoot(root);
	const file = await readStoredAccount(repo, accountId);
	if (!file) throw new Error('Account not found');
	const next = patchManualTransaction(file, transactionId, patch);
	await writeStoredAccount(repo, file);
	await commitData(repo, `data: update transaction ${transactionId} in ${accountId}`);
	return next;
}

export async function deleteManualTransaction(
	accountId: string,
	transactionId: string,
	root?: string
): Promise<void> {
	const repo = await repoRoot(root);
	const file = await readStoredAccount(repo, accountId);
	if (!file) throw new Error('Account not found');
	const transaction = manualTransaction(file, transactionId);
	if (!transaction) throw new Error('Transaction not found');
	await removeTransferMemberInternal(repo, {
		account_id: accountId,
		transaction_id: transactionId
	});
	const currentFile = await readStoredAccount(repo, accountId);
	if (!currentFile) throw new Error('Account not found');
	currentFile.transactions = (currentFile.transactions ?? []).filter(
		(transaction) => transaction.id !== transactionId
	);
	await writeStoredAccount(repo, currentFile);
	await commitData(repo, `data: delete transaction ${transactionId} from ${accountId}`);
}

function cleanAnnotation(annotation: TransactionAnnotation): TransactionAnnotation {
	const cleaned: TransactionAnnotation = {};
	if (annotation.notes?.trim()) cleaned.notes = annotation.notes.trim();
	if (annotation.category_id !== undefined) cleaned.category_id = annotation.category_id.trim();
	if (annotation.payment_mode_id !== undefined)
		cleaned.payment_mode_id = annotation.payment_mode_id.trim();
	if (annotation.allocations) cleaned.allocations = annotation.allocations;
	if (annotation.third_party_id !== undefined)
		cleaned.third_party_id = annotation.third_party_id || null;
	if (annotation.transfer_id) cleaned.transfer_id = annotation.transfer_id;
	if (annotation.no_auto_transfer) cleaned.no_auto_transfer = true;
	if (annotation.evidence?.length) cleaned.evidence = annotation.evidence.filter(Boolean);
	if (annotation.excluded !== undefined) cleaned.excluded = annotation.excluded;
	return cleaned;
}

function isEmptyAnnotation(annotation: TransactionAnnotation): boolean {
	if (
		annotation.payment_mode_id !== undefined ||
		annotation.category_id !== undefined ||
		annotation.third_party_id !== undefined ||
		annotation.excluded !== undefined ||
		annotation.allocations !== undefined
	)
		return false;
	return Object.values(annotation).every((value) => {
		if (Array.isArray(value)) return value.length === 0;
		return value === undefined || value === null || value === '';
	});
}

export async function upsertAnnotation(
	accountId: string,
	transactionId: string,
	annotation: TransactionAnnotation,
	root?: string
): Promise<void> {
	const repo = await repoRoot(root);
	const file = await readStoredAccount(repo, accountId);
	if (!file) throw new Error('Account not found');
	await patchAnnotation(file, transactionId, annotation);
	await writeStoredAccount(repo, file);
	await commitData(repo, `data: annotate transaction ${transactionId} in ${accountId}`);
}

export async function replacePendingTransaction(
	ref: TransactionRef,
	bankId: string,
	root?: string
): Promise<void> {
	const repo = await repoRoot(root);
	const file = await readStoredAccount(repo, ref.account_id);
	const pending = file && manualTransaction(file, ref.transaction_id);
	if (!file || file.account.source !== 'csv' || !pending || manualTransaction(file, bankId))
		throw new Error('Invalid pending replacement');
	const bank = await findCsvTransaction(file, bankId);
	const existing = csvAnnotation(file, bankId);
	if (pendingReplacementDistance(pending, { ...bank, transfer_id: existing.transfer_id }) === null)
		throw new Error('Invalid pending replacement');
	const merged = cleanAnnotation({
		notes: pending.notes?.trim() || existing.notes,
		category_id: pending.category_id || existing.category_id,
		payment_mode_id: pending.payment_mode_id || existing.payment_mode_id,
		third_party_id: pending.third_party_id || existing.third_party_id,
		allocations: pending.allocations?.length ? pending.allocations : existing.allocations,
		evidence: pending.evidence?.length ? pending.evidence : existing.evidence,
		transfer_id: pending.transfer_id || existing.transfer_id,
		no_auto_transfer: existing.no_auto_transfer,
		excluded: pending.excluded || existing.excluded
	});
	if (merged.allocations) validateAllocations(bank.amount_cents, merged.allocations);
	if (!isEmptyAnnotation(merged)) storeAnnotation(file, bankId, merged);
	file.transactions = file.transactions?.filter((transaction) => transaction !== pending);
	await writeStoredAccount(repo, file);
	await commitData(repo, `data: replace pending transaction ${pending.id} in ${ref.account_id}`);
}

export async function resetAutomaticField(
	accountId: string,
	transactionId: string,
	field: string,
	root?: string
): Promise<void> {
	if (!(classificationFields as readonly string[]).includes(field))
		throw new Error('Invalid field');
	const repo = await repoRoot(root);
	const file = await readStoredAccount(repo, accountId);
	if (!file || file.account.source !== 'csv') throw new Error('CSV account required');
	await findCsvTransaction(file, transactionId);
	const annotations = { ...file.annotations };
	const annotation = { ...annotations[transactionId] };
	delete annotation[field as keyof TransactionAnnotation];
	if (isEmptyAnnotation(annotation)) delete annotations[transactionId];
	else annotations[transactionId] = annotation;
	file.annotations = annotations;
	await writeStoredAccount(repo, file);
	await commitData(repo, `data: reset ${field} on ${transactionId}`);
}
async function storedTransferMembers(root: string, id: string): Promise<TransactionRef[]> {
	const members: TransactionRef[] = [];
	for (const file of await listStoredAccounts(root)) {
		for (const [transaction_id, item] of storedTransactionMetadata(file))
			if (item.transfer_id === id) members.push({ account_id: file.account.id, transaction_id });
	}
	return members;
}
async function transferRecord(root: string, ref: TransactionRef) {
	const file = await readStoredAccount(root, ref.account_id);
	if (!file) throw new Error('transfer_invalid');
	const metadata = transactionMetadata(file, ref.transaction_id, 'transfer_invalid');
	if (metadata.source === 'csv') await findCsvTransaction(file, ref.transaction_id);
	return { file, transaction: metadata.data };
}
async function setTransferId(root: string, ref: TransactionRef, transfer_id: string | null) {
	const file = await readStoredAccount(root, ref.account_id);
	if (!file) return;
	const metadata = transactionMetadata(file, ref.transaction_id);
	if (metadata.source === 'manual') {
		metadata.data.transfer_id = transfer_id;
	} else {
		storeAnnotation(file, ref.transaction_id, {
			...metadata.data,
			transfer_id
		});
	}
	await writeStoredAccount(root, file);
}
async function optOutOfAutomaticTransfers(root: string, ref: TransactionRef): Promise<boolean> {
	const file = await readStoredAccount(root, ref.account_id);
	if (!file) return false;
	const metadata = transactionMetadata(file, ref.transaction_id, 'transfer_invalid');
	if (metadata.source !== 'csv') return false;
	storeAnnotation(file, ref.transaction_id, { ...metadata.data, no_auto_transfer: true });
	await writeStoredAccount(root, file);
	return true;
}
async function removeTransferMemberInternal(root: string, ref: TransactionRef) {
	const { transaction } = await transferRecord(root, ref);
	if (!transaction.transfer_id) return;
	const remaining = (await storedTransferMembers(root, transaction.transfer_id)).filter(
		(item) => item.account_id !== ref.account_id || item.transaction_id !== ref.transaction_id
	);
	await setTransferId(root, ref, null);
	if (remaining.length < 2 || new Set(remaining.map((item) => item.account_id)).size < 2) {
		for (const member of remaining) await setTransferId(root, member, null);
	}
}
export async function createTransferGroups(
	groups: TransactionRef[][],
	root?: string
): Promise<string[]> {
	const repo = await repoRoot(root);
	const seen = new Set<string>();
	for (const refs of groups) {
		if (refs.length < 2 || new Set(refs.map((ref) => ref.account_id)).size < 2)
			throw new Error('transfer_invalid');
		for (const ref of refs) {
			const key = JSON.stringify([ref.account_id, ref.transaction_id]);
			if (seen.has(key)) throw new Error('transfer_invalid');
			seen.add(key);
			if ((await transferRecord(repo, ref)).transaction.transfer_id)
				throw new Error('transfer_invalid');
		}
	}
	const ids: string[] = [];
	for (const refs of groups) {
		const id = 'tr_' + randomUUID();
		ids.push(id);
		for (const ref of refs) await setTransferId(repo, ref, id);
	}
	if (ids.length) await commitData(repo, 'data: create transfer groups');
	return ids;
}
export async function createTransferGroup(refs: TransactionRef[], root?: string): Promise<string> {
	return (await createTransferGroups([refs], root))[0];
}
export async function addTransferMember(
	id: string,
	ref: TransactionRef,
	root?: string
): Promise<void> {
	const repo = await repoRoot(root);
	const members = await storedTransferMembers(repo, id);
	if (members.length < 2 || (await transferRecord(repo, ref)).transaction.transfer_id)
		throw new Error('transfer_invalid');
	await setTransferId(repo, ref, id);
	await commitData(repo, 'data: add transfer member');
}
export async function unlinkTransfer(ref: TransactionRef, root?: string): Promise<void> {
	const repo = await repoRoot(root);
	await removeTransferMemberInternal(repo, ref);
	await optOutOfAutomaticTransfers(repo, ref);
	await commitData(repo, 'data: remove transfer member');
}
/** Removes a row from a computed internal transfer and keeps it out of computed transfers. */
export async function unlinkAutomaticTransfer(ref: TransactionRef, root?: string): Promise<void> {
	const repo = await repoRoot(root);
	const { transaction } = await transferRecord(repo, ref);
	if (transaction.transfer_id || !(await optOutOfAutomaticTransfers(repo, ref)))
		throw new Error('transfer_invalid');
	await commitData(repo, 'data: remove automatic transfer member');
}
export async function linkTransfer(
	first: TransactionRef,
	second: TransactionRef,
	root?: string
): Promise<string> {
	return createTransferGroup([first, second], root);
}

async function readProjectFile(root: string, id: string): Promise<Project | null> {
	if (!isValidEntityId(id)) return null;
	return readJsonFile<Project | null>(entityFilePath(root, 'projects', id), null);
}

export async function listProjects(root?: string): Promise<Project[]> {
	return listProjectsInRoot(await repoRoot(root));
}

export async function readProject(id: string, root?: string): Promise<Project | null> {
	const repo = await repoRoot(root);
	return readProjectFile(repo, id);
}

async function uniqueProjectId(root: string, name: string): Promise<string> {
	const base = slugify(name);
	let candidate = base;
	let index = 2;
	while (await pathExists(entityFilePath(root, 'projects', candidate))) {
		candidate = `${base}-${index}`;
		index += 1;
	}
	return candidate;
}

export async function createProject(
	input: { name: string; description?: string },
	root?: string
): Promise<Project> {
	const repo = await repoRoot(root);
	const id = await uniqueProjectId(repo, input.name);
	const project: Project = {
		id,
		name: input.name.trim(),
		description: input.description?.trim() || undefined
	};
	await withRepoWriteLock(repo, () => writeJsonFile(entityFilePath(repo, 'projects', id), project));
	await commitData(repo, `data: create project ${id}`);
	return project;
}

async function validBudgets(
	root: string,
	budgets: Record<string, number>
): Promise<Record<string, number> | undefined> {
	const categories = new Set((await readConfig(root)).categories.map((category) => category.id));
	const entries = Object.entries(budgets).filter(([, amount]) => amount !== 0);
	for (const [categoryId, amount] of entries)
		if (!categories.has(categoryId) || !Number.isSafeInteger(amount) || amount < 0)
			throw new Error('Invalid budget');
	return entries.length ? Object.fromEntries(entries) : undefined;
}

export async function updateProject(
	id: string,
	patch: Partial<Pick<Project, 'name' | 'description' | 'budgets'>>,
	root?: string
): Promise<Project> {
	const repo = await repoRoot(root);
	const project = await readProjectFile(repo, id);
	if (!project) throw new Error('Project not found');
	const next: Project = {
		...project,
		name: patch.name?.trim() || project.name,
		description:
			patch.description === undefined ? project.description : patch.description.trim() || undefined,
		budgets: patch.budgets === undefined ? project.budgets : await validBudgets(repo, patch.budgets)
	};
	await withRepoWriteLock(repo, () => writeJsonFile(entityFilePath(repo, 'projects', id), next));
	await commitData(repo, `data: update project ${id}`);
	return next;
}

export async function deleteProject(id: string, root?: string): Promise<void> {
	const repo = await repoRoot(root);
	if ((await readConfig(repo, false)).rules.some((rule) => rule.set.project_id === id))
		throw new Error('config_in_use');
	if (!(await readProjectFile(repo, id))) throw new Error('Project not found');
	for (const file of await listStoredAccounts(repo)) {
		let changed = false;
		for (const [, item] of storedTransactionMetadata(file)) {
			const next = (item.allocations ?? []).filter((allocation) => allocation.project_id !== id);
			if (next.length !== (item.allocations ?? []).length) {
				item.allocations = next;
				changed = true;
			}
		}
		if (changed) await writeStoredAccount(repo, file);
	}
	await withRepoWriteLock(repo, () => removeFile(entityFilePath(repo, 'projects', id)));
	await commitData(repo, `data: delete project ${id}`);
}

async function readThirdPartyFile(root: string, id: string): Promise<ThirdParty | null> {
	if (!isValidEntityId(id)) return null;
	return readJsonFile<ThirdParty | null>(entityFilePath(root, 'third-parties', id), null);
}

export async function listThirdParties(root?: string): Promise<ThirdParty[]> {
	return listThirdPartiesInRoot(await repoRoot(root));
}

export async function readThirdParty(id: string, root?: string): Promise<ThirdParty | null> {
	const repo = await repoRoot(root);
	return readThirdPartyFile(repo, id);
}

async function uniqueThirdPartyId(root: string, name: string): Promise<string> {
	const base = slugify(name);
	let candidate = base;
	let index = 2;
	while (await pathExists(entityFilePath(root, 'third-parties', candidate))) {
		candidate = `${base}-${index}`;
		index += 1;
	}
	return candidate;
}

/** E-mails and name keys already owned by saved third parties other than `except`. */
async function ownedIdentifiers(root: string, except?: string) {
	const parties = (await listThirdParties(root)).filter((party) => party.id !== except);
	return {
		emails: new Set(parties.flatMap((party) => normalizeEmails(party.emails))),
		names: new Set(parties.flatMap((party) => normalizeNames(party.names).map(nameKey)))
	};
}

async function checkThirdPartyIdentifiers(
	root: string,
	emails: string[],
	names: string[],
	except?: string
) {
	const owned = await ownedIdentifiers(root, except);
	const shared = [
		...emails.filter((email) => owned.emails.has(email)),
		...names.filter((name) => owned.names.has(nameKey(name)))
	];
	if (shared.length) throw new SharedIdentifiersError(shared);
}

export async function createThirdParty(
	input: { name: string; names?: string[]; emails?: string[]; allowShared?: boolean },
	root?: string
): Promise<ThirdParty> {
	const repo = await repoRoot(root);
	const emails = normalizeEmails(input.emails);
	const names = normalizeNames(input.names);
	if (!input.allowShared) await checkThirdPartyIdentifiers(repo, emails, names);
	const id = await uniqueThirdPartyId(repo, input.name);
	const party: ThirdParty = {
		id,
		name: input.name.trim(),
		...(names.length ? { names } : {}),
		...(emails.length ? { emails } : {})
	};
	await withRepoWriteLock(repo, () =>
		writeJsonFile(entityFilePath(repo, 'third-parties', id), party)
	);
	await commitData(repo, `data: create third party ${id}`);
	return party;
}

export async function updateThirdParty(
	id: string,
	patch: Partial<Pick<ThirdParty, 'name' | 'names' | 'emails'>> & { allowShared?: boolean },
	root?: string
): Promise<ThirdParty> {
	const repo = await repoRoot(root);
	const party = await readThirdPartyFile(repo, id);
	if (!party) throw new Error('Third party not found');
	const emails = normalizeEmails(patch.emails ?? party.emails);
	const names = normalizeNames(patch.names ?? party.names);
	if (!patch.allowShared) await checkThirdPartyIdentifiers(repo, emails, names, id);
	const next: ThirdParty = {
		id: party.id,
		name: patch.name?.trim() || party.name,
		...(names.length ? { names } : {}),
		...(emails.length ? { emails } : {})
	};
	await withRepoWriteLock(repo, () =>
		writeJsonFile(entityFilePath(repo, 'third-parties', id), next)
	);
	await commitData(repo, `data: update third party ${id}`);
	return next;
}

/** E-mails and names of the transactions given an automatic third party, with its own, minus those of other saved parties. */
async function automaticPartyIdentifiers(root: string, id: string, except?: string) {
	const ledger = await loadLedger(root);
	const emails: (string | null)[] = [];
	const names: (string | null)[] = [];
	for (const item of ledger.csvItems)
		if (item.resolved.values.third_party_id === id) {
			emails.push(item.email);
			names.push(...item.names);
		}
	emails.push(automaticThirdPartyEmail(id));
	names.push(automaticPartyNameKey(id));
	const owned = await ownedIdentifiers(root, except);
	return {
		emails: normalizeEmails(emails.filter((email): email is string => !!email)).filter(
			(email) => !owned.emails.has(email)
		),
		names: normalizeNames(names.filter((name): name is string => !!name)).filter(
			(name) => !owned.names.has(nameKey(name))
		)
	};
}

/** Saves an automatic third party as a new one, with every e-mail and name of its transactions. */
export async function saveAutomaticThirdParty(
	id: string,
	input: { name: string; names?: string[]; emails?: string[]; allowShared?: boolean },
	root?: string
): Promise<ThirdParty> {
	const repo = await repoRoot(root);
	const found = await automaticPartyIdentifiers(repo, id);
	return createThirdParty(
		{
			name: input.name,
			names: [...(input.names ?? []), ...found.names],
			emails: [...(input.emails ?? []), ...found.emails],
			allowShared: input.allowShared
		},
		repo
	);
}

/** Adds every e-mail and name of an automatic third party's transactions to a saved third party. */
export async function linkAutomaticThirdParty(
	id: string,
	partyId: string,
	root?: string,
	allowShared = false
): Promise<ThirdParty> {
	const repo = await repoRoot(root);
	const party = await readThirdPartyFile(repo, partyId);
	if (!party) throw new Error('Third party not found');
	const found = await automaticPartyIdentifiers(repo, id, partyId);
	return updateThirdParty(
		partyId,
		{
			names: [...(party.names ?? []), ...found.names],
			emails: [...(party.emails ?? []), ...found.emails],
			allowShared
		},
		repo
	);
}

export async function deleteThirdParty(id: string, root?: string): Promise<void> {
	const repo = await repoRoot(root);
	if (!(await readThirdPartyFile(repo, id))) throw new Error('Third party not found');
	const config = await readConfig(repo, false);
	if (
		config.rules.some(
			(rule) =>
				rule.set.third_party_id === id ||
				collectReferencedIds(rule.conditions, 'third_party_id').has(id)
		)
	)
		throw new Error('config_in_use');
	const ledger = await loadLedger(repo, { config });
	if (ledger.transactions.some((tx) => tx.third_party_id === id)) throw new Error('config_in_use');
	await withRepoWriteLock(repo, () => removeFile(entityFilePath(repo, 'third-parties', id)));
	await commitData(repo, `data: delete third party ${id}`);
}

export async function saveImportRule(
	input: Omit<ImportRule, 'id'> & { id?: string },
	root?: string
): Promise<ImportRule> {
	const repo = await repoRoot(root);
	const config = await readConfig(repo);
	if (input.id && !config.rules.some((rule) => rule.id === input.id))
		throw new Error('config_invalid');
	validateImportRule(input, {
		config,
		accounts: (await listStoredAccounts(repo)).map((file) => file.account),
		thirdParties: await listThirdParties(repo),
		projects: await listProjects(repo)
	});
	const rule = { ...input, id: input.id ?? randomUUID(), name: input.name.trim() };
	const index = config.rules.findIndex((item) => item.id === rule.id);
	if (index < 0) config.rules.push(rule);
	else config.rules[index] = rule;
	await withRepoWriteLock(repo, () =>
		writeJsonFile(path.join(repo, 'config/rules.json'), config.rules)
	);
	await commitData(repo, `data: save import rule ${rule.id}`);
	return rule;
}

export async function deleteImportRule(id: string, root?: string): Promise<void> {
	const repo = await repoRoot(root);
	const config = await readConfig(repo);
	if (!config.rules.some((rule) => rule.id === id)) throw new Error('config_invalid');
	await withRepoWriteLock(repo, () =>
		writeJsonFile(
			path.join(repo, 'config/rules.json'),
			config.rules.filter((rule) => rule.id !== id)
		)
	);
	await commitData(repo, `data: delete import rule ${id}`);
}

export async function reorderImportRules(ids: string[], root?: string): Promise<void> {
	const repo = await repoRoot(root);
	const config = await readConfig(repo);
	if (
		ids.length !== config.rules.length ||
		new Set(ids).size !== ids.length ||
		ids.some((id) => !config.rules.some((rule) => rule.id === id))
	)
		throw new Error('config_invalid');
	await withRepoWriteLock(repo, () =>
		writeJsonFile(
			path.join(repo, 'config/rules.json'),
			ids.map((id) => config.rules.find((rule) => rule.id === id)!)
		)
	);
	await commitData(repo, 'data: reorder import rules');
}

function safeDocumentName(fileName: string): string {
	const extension = path.extname(fileName).toLowerCase();
	const base = path
		.basename(fileName, extension)
		.toLowerCase()
		.normalize('NFD')
		.replace(/\p{Diacritic}/gu, '')
		.replace(/[^a-z0-9]+/g, '-')
		.slice(0, 60)
		.replace(/^-+|-+$/g, '');
	const safeExtension = /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '';
	return `${Date.now()}-${randomUUID()}-${base || 'document'}${safeExtension}`;
}

export async function saveDocument(
	fileName: string,
	data: Uint8Array,
	root?: string
): Promise<string> {
	return (await saveDocuments([{ name: fileName, data }], root))[0];
}

function checkEvidenceFiles(files: DocumentUpload[]): void {
	for (const file of files) {
		if (!/\.(pdf|png|jpe?g|webp)$/i.test(file.name)) throw new Error('Unsupported file type');
		if (file.data.byteLength > getEnv().maxEvidenceBytes) throw new Error('File is too large');
	}
}

async function removeDocumentFiles(root: string, paths: string[]): Promise<void> {
	await Promise.all(paths.map((documentPath) => removeFile(safeJoin(root, documentPath))));
}

async function writeDocumentFiles(root: string, files: DocumentUpload[]): Promise<string[]> {
	const paths: string[] = [];
	try {
		for (const file of files) {
			const documentPath = `documents/${safeDocumentName(file.name)}`;
			paths.push(documentPath);
			await writeBinaryFile(safeJoin(root, documentPath), file.data);
		}
	} catch (error) {
		await removeDocumentFiles(root, paths);
		throw error;
	}
	return paths;
}

export async function saveDocuments(files: DocumentUpload[], root?: string): Promise<string[]> {
	if (!files.length) throw new Error('Select at least one file');
	const repo = await repoRoot(root);
	const paths = await writeDocumentFiles(repo, files);
	await commitData(repo, `data: add ${paths.length} documents`);
	return paths;
}

export async function deleteDocument(documentPath: string, root?: string): Promise<void> {
	const repo = await repoRoot(root);
	const normalizedPath = documentPath.split(path.sep).join('/');
	if (
		path.posix.normalize(normalizedPath) !== normalizedPath ||
		!normalizedPath.startsWith('documents/')
	) {
		throw new Error('Invalid document path');
	}
	const fullPath = safeJoin(repo, normalizedPath);
	for (const file of await listStoredAccounts(repo)) {
		let changed = false;
		for (const [, item] of storedTransactionMetadata(file)) {
			if (item.evidence?.includes(normalizedPath)) {
				item.evidence = item.evidence.filter((evidence) => evidence !== normalizedPath);
				changed = true;
			}
		}
		if (changed) await writeStoredAccount(repo, file);
	}
	await removeFile(fullPath);
	await commitData(repo, `data: delete document ${documentPath}`);
}

export async function listDocuments(root?: string): Promise<DocumentInfo[]> {
	const repo = await repoRoot(root);
	return listDocumentsInRoot(repo);
}

export async function readDocument(documentPath: string, root?: string): Promise<Buffer> {
	const repo = await repoRoot(root);
	if (!documentPath.startsWith('documents/')) throw new Error('Invalid document path');
	return readBinaryFile(safeJoin(repo, documentPath));
}

export async function writeAccountFile(root: string, file: StoredAccountFile): Promise<void> {
	await writeStoredAccount(root, file);
}

export function validateAllocations(amount: number, allocations: ProjectAllocation[]): void {
	if (!Number.isSafeInteger(amount)) throw new Error('allocation_invalid');
	const ids = new Set<string>();
	let allocated = 0;
	for (const allocation of allocations) {
		if (
			!allocation.project_id ||
			ids.has(allocation.project_id) ||
			!Number.isSafeInteger(allocation.amount_cents) ||
			allocation.amount_cents === 0 ||
			Math.sign(allocation.amount_cents) !== Math.sign(amount)
		)
			throw new Error('allocation_invalid');
		ids.add(allocation.project_id);
		allocated += Math.abs(allocation.amount_cents);
	}
	if (allocated > Math.abs(amount)) throw new Error('allocation_exceeded');
}

async function findCsvTransaction(file: StoredAccountFile, id: string) {
	for (const relative of await listCsvStatements(file.dir)) {
		const content = await readTextFile(safeJoin(file.dir, 'statements', relative));
		const format = detectCsvFormat(content);
		if (!format) continue;
		const transaction = parseCsvStatement(content, format, {
			dateFormat: file.statement_date_formats?.[relative]
		}).transactions.find((item) => item.id === id);
		if (transaction) return transaction;
	}
	throw new Error('Transaction not found');
}

async function existingProjectAllocations(
	root: string,
	allocations: ProjectAllocation[]
): Promise<ProjectAllocation[]> {
	const existing: ProjectAllocation[] = [];
	for (const allocation of allocations)
		if (await readProjectFile(root, allocation.project_id)) existing.push(allocation);
	return existing;
}

export async function setTransactionAllocations(
	ref: TransactionRef,
	allocations: ProjectAllocation[],
	root?: string
): Promise<void> {
	await saveTransaction(ref.account_id, ref.transaction_id, { allocations }, [], root);
}

function validateCheckpoint(input: Omit<ManualCheckpoint, 'id'>): void {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !Number.isSafeInteger(input.balance_cents))
		throw new Error('checkpoint_invalid');
	const parsed = new Date(input.date + 'T00:00:00.000Z');
	if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== input.date)
		throw new Error('checkpoint_invalid');
}

export async function setReferenceCheckpoint(
	accountId: string,
	id: string,
	root?: string
): Promise<void> {
	const repo = await repoRoot(root);
	await updateAccountFile(repo, accountId, async (file) => {
		if (!file.checkpoints?.some((checkpoint) => checkpoint.id === id)) {
			const key = await readStatementCheckpointKey(file, id, true);
			if (file.ignored_statement_checkpoints?.includes(key))
				throw new Error('Checkpoint not found');
		}
		if (file.reference_checkpoint === id) return false;
		file.reference_checkpoint = id;
		return true;
	});
	await commitData(repo, `data: set reference checkpoint on ${accountId}`);
}

async function readStatementCheckpointKey(file: StoredAccountFile, id: string, listed = false) {
	if (file.account.source !== 'csv' || !id.startsWith(STATEMENT_CHECKPOINT_PREFIX))
		throw new Error('Checkpoint not found');
	const name = id.slice(STATEMENT_CHECKPOINT_PREFIX.length);
	if (listed && !(await listCsvStatements(file.dir)).includes(name))
		throw new Error('Checkpoint not found');
	const content = await readTextFile(safeJoin(file.dir, 'statements', name));
	if (!getStatementCheckpoint(parseCcpStatement(content, file.statement_date_formats?.[name])))
		throw new Error('Checkpoint not found');
	return statementCheckpointKey(content);
}

export async function setStatementCheckpointIgnored(
	accountId: string,
	id: string,
	ignored: boolean,
	root?: string
): Promise<void> {
	const repo = await repoRoot(root);
	await updateAccountFile(repo, accountId, async (file) => {
		const key = await readStatementCheckpointKey(file, id);
		const keys = new Set(file.ignored_statement_checkpoints ?? []);
		if (ignored) keys.add(key);
		else keys.delete(key);
		file.ignored_statement_checkpoints = [...keys];
		return true;
	});
	await commitData(
		repo,
		`data: ${ignored ? 'ignore' : 'restore'} statement checkpoint on ${accountId}`
	);
}

export async function addManualCheckpoint(
	accountId: string,
	input: Omit<ManualCheckpoint, 'id'>,
	root?: string
): Promise<ManualCheckpoint> {
	validateCheckpoint(input);
	const repo = await repoRoot(root);
	const checkpoint = { ...input, note: input.note?.trim() || undefined, id: randomUUID() };
	await updateAccountFile(repo, accountId, (file) => {
		file.checkpoints = [...(file.checkpoints ?? []), checkpoint];
		return true;
	});
	await commitData(repo, `data: add checkpoint to ${accountId}`);
	return checkpoint;
}

export async function deleteManualCheckpoint(
	accountId: string,
	id: string,
	root?: string
): Promise<void> {
	const repo = await repoRoot(root);
	await updateAccountFile(repo, accountId, (file) => {
		if (!file.checkpoints?.some((checkpoint) => checkpoint.id === id))
			throw new Error('Checkpoint not found');
		file.checkpoints = file.checkpoints.filter((checkpoint) => checkpoint.id !== id);
		if (file.reference_checkpoint === id) delete file.reference_checkpoint;
		return true;
	});
	await commitData(repo, `data: delete checkpoint from ${accountId}`);
}
