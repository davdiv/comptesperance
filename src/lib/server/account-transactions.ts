import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type {
	AccountFile,
	AppConfig,
	BalanceCheckpoint,
	CachedTransaction,
	Category,
	DataConfig,
	ManualTransaction,
	ParsedTransaction,
	PaymentMode,
	Project,
	ThirdParty,
	TransactionAnnotation
} from '#lib/types.ts';
import { detectCsvFormat, parseCsvStatement } from '#lib/server/csv/index.ts';
import { enrichSumupSales } from '#lib/server/csv/sumup.ts';
import { ensureGitRepo } from '#lib/server/git.ts';
import { guessPaymentMode } from '#lib/server/payment-modes.ts';
import {
	listCsvStatements,
	mergeStatementTransactions,
	statementCheckpointKey,
	toStatementBalanceCheckpoint,
	type StatementTransaction
} from '#lib/server/statement-checkpoints.ts';
import {
	listDirectoryNames,
	listFilesRecursive,
	pathExists,
	readJsonFile,
	readTextFile,
	safeJoin
} from '#lib/server/store.ts';
import { automaticThirdPartyId, transactionEmail } from '#lib/server/third-parties.ts';
import { defaultCategory } from '#lib/server/transaction-defaults.ts';

export interface StoredAccountFile extends AccountFile {
	dir: string;
}

export interface DocumentInfo {
	path: string;
	name: string;
	size: number;
}

export interface ResolvedTransaction extends CachedTransaction {
	category_is_guessed: boolean;
	payment_mode_is_guessed: boolean;
}

export interface AccountLoadIssue {
	account_id: string;
	source_file: string;
	message: string;
}

export interface AccountLoadResult {
	checkpoints: BalanceCheckpoint[];
	transactions: ResolvedTransaction[];
	issues: AccountLoadIssue[];
}

export async function readStoredAccount(
	root: string,
	id: string
): Promise<StoredAccountFile | null> {
	const dir = safeJoin(root, 'accounts', id);
	const accountPath = path.join(dir, 'account.json');
	if (!(await pathExists(accountPath))) return null;
	const parsed = await readJsonFile<AccountFile | null>(accountPath, null);
	if (!parsed?.account) return null;
	const account = parsed.account;
	account.id = account.id || id;
	const file: StoredAccountFile = {
		account,
		dir,
		transactions: parsed.transactions ?? [],
		checkpoints: parsed.checkpoints ?? [],
		reference_checkpoint: parsed.reference_checkpoint,
		ignored_statement_checkpoints: parsed.ignored_statement_checkpoints ?? [],
		...(parsed.statement_date_formats
			? { statement_date_formats: parsed.statement_date_formats }
			: {})
	};
	if (account.source === 'csv') {
		file.annotations = await readJsonFile<Record<string, TransactionAnnotation>>(
			path.join(dir, 'annotations.json'),
			{}
		);
	}
	return file;
}

export async function listStoredAccountsInRoot(root: string): Promise<StoredAccountFile[]> {
	const ids = await listDirectoryNames(path.join(root, 'accounts'));
	const accounts = await Promise.all(ids.map((id) => readStoredAccount(root, id)));
	return accounts
		.filter((account): account is StoredAccountFile => account !== null)
		.sort((a, b) => a.account.name.localeCompare(b.account.name));
}

export async function listProjectsInRoot(root: string): Promise<Project[]> {
	const files = await listFilesRecursive(path.join(root, 'projects'), (name) =>
		name.endsWith('.json')
	);
	const projects = await Promise.all(
		files.map((file) => readJsonFile<Project | null>(path.join(root, 'projects', file), null))
	);
	return projects
		.filter((project): project is Project => project !== null)
		.sort((a, b) => a.name.localeCompare(b.name));
}

export async function listThirdPartiesInRoot(root: string): Promise<ThirdParty[]> {
	const files = await listFilesRecursive(path.join(root, 'third-parties'), (name) =>
		name.endsWith('.json')
	);
	const parties = await Promise.all(
		files.map((file) =>
			readJsonFile<ThirdParty | null>(path.join(root, 'third-parties', file), null)
		)
	);
	return parties
		.filter((party): party is ThirdParty => party !== null)
		.sort((a, b) => a.name.localeCompare(b.name));
}

export const DEFAULT_DATA_CONFIG: DataConfig = {
	app: { name: 'Comptesperance' },
	categories: [
		{ id: 'dons', name: 'Dons', kind: 'income' },
		{ id: 'ventes', name: 'Ventes', kind: 'income' },
		{ id: 'subventions', name: 'Subventions', kind: 'income' },
		{ id: 'cotisations', name: 'Cotisations', kind: 'income' },
		{ id: 'achats', name: 'Achats', kind: 'expense' },
		{ id: 'fournitures', name: 'Fournitures', kind: 'expense' },
		{ id: 'frais-bancaires', name: 'Frais bancaires', kind: 'expense' },
		{ id: 'remboursements', name: 'Remboursements', kind: 'expense' }
	],
	paymentModes: [
		{ id: 'carte', name: 'Carte bancaire' },
		{ id: 'virement', name: 'Virement' },
		{ id: 'especes', name: 'Espèces' },
		{ id: 'cheque', name: 'Chèque' },
		{ id: 'prelevement', name: 'Prélèvement' }
	]
};

export async function ensureRepoDirectories(root: string): Promise<string> {
	await mkdir(root, { recursive: true });
	await ensureGitRepo(root);
	await Promise.all(
		['accounts', 'projects', 'third-parties', 'documents', 'config'].map((dir) =>
			mkdir(path.join(root, dir), { recursive: true })
		)
	);
	return root;
}

export async function readConfigInRoot(root: string): Promise<DataConfig> {
	const [app, categories, paymentModes] = await Promise.all([
		readJsonFile<AppConfig>(path.join(root, 'config/app.json'), DEFAULT_DATA_CONFIG.app),
		readJsonFile<Category[]>(
			path.join(root, 'config/categories.json'),
			DEFAULT_DATA_CONFIG.categories
		),
		readJsonFile<PaymentMode[]>(
			path.join(root, 'config/payment-modes.json'),
			DEFAULT_DATA_CONFIG.paymentModes
		)
	]);
	return { app, categories, paymentModes };
}

export async function listDocumentsInRoot(root: string): Promise<DocumentInfo[]> {
	const files = await listFilesRecursive(path.join(root, 'documents'));
	const documents = await Promise.all(
		files.map(async (file) => {
			const fullPath = safeJoin(root, 'documents', file);
			const info = await stat(fullPath);
			return {
				path: `documents/${file.split(path.sep).join('/')}`,
				name: path.basename(file),
				size: info.size
			};
		})
	);
	return documents.sort((a, b) => a.path.localeCompare(b.path));
}

export async function loadAccountData(
	accountFile: StoredAccountFile,
	config: {
		categories: Category[];
		paymentModes: PaymentMode[];
		emailParties?: Map<string, string>;
		resolveParty?: (id: string | null | undefined) => string | null;
	}
): Promise<AccountLoadResult> {
	const account = accountFile.account;
	const checkpoints: BalanceCheckpoint[] = (accountFile.checkpoints ?? []).map((checkpoint) => ({
		...checkpoint,
		source: 'manual',
		ignored: false
	}));
	const resolveParty = config.resolveParty ?? ((id: string | null | undefined) => id ?? null);
	const transactions: ResolvedTransaction[] = (accountFile.transactions ?? []).map((transaction) =>
		resolveManualTransaction(accountFile, transaction, resolveParty)
	);
	const issues: AccountLoadIssue[] = [];

	if (account.source === 'manual') {
		return { checkpoints, transactions, issues };
	}

	const statementFiles = await listCsvStatements(accountFile.dir);
	const byId = new Map<string, StatementTransaction>();
	const statementCheckpointKeys = new Set<string>();

	for (const relativeFile of statementFiles) {
		const fullPath = safeJoin(accountFile.dir, 'statements', relativeFile);
		try {
			const content = await readTextFile(fullPath);
			const format = detectCsvFormat(content);
			if (!format) {
				issues.push({
					account_id: account.id,
					source_file: relativeFile,
					message: 'Unsupported CSV format.'
				});
				continue;
			}
			const parsed = parseCsvStatement(content, format, {
				dateFormat: accountFile.statement_date_formats?.[relativeFile]
			});
			const checkpoint = toStatementBalanceCheckpoint(
				parsed,
				relativeFile,
				content,
				accountFile.ignored_statement_checkpoints
			);
			if (checkpoint) {
				statementCheckpointKeys.add(statementCheckpointKey(content));
				checkpoints.push(checkpoint);
			}
			for (const error of parsed.errors) {
				issues.push({
					account_id: account.id,
					source_file: relativeFile,
					message: error
				});
			}
			mergeStatementTransactions(byId, relativeFile, format, parsed.transactions);
		} catch (error) {
			issues.push({
				account_id: account.id,
				source_file: relativeFile,
				message: error instanceof Error ? error.message : String(error)
			});
		}
	}

	for (const id of Object.keys(accountFile.annotations ?? {})) {
		if (!byId.has(id)) {
			issues.push({
				account_id: account.id,
				source_file: 'annotations.json',
				message: `Annotation references unknown transaction ${id}.`
			});
		}
	}
	for (const key of accountFile.ignored_statement_checkpoints ?? []) {
		if (!statementCheckpointKeys.has(key)) {
			issues.push({
				account_id: account.id,
				source_file: 'account.json',
				message: `Ignored statement checkpoint ${key} does not match any statement.`
			});
		}
	}

	enrichSumupSales([...byId.values()].map((item) => item.transaction));
	for (const { transaction, sourceFiles } of byId.values()) {
		const parentId = transaction.attributes?.parent_id;
		const email = transactionEmail(
			transaction,
			parentId ? byId.get(parentId)?.transaction : undefined
		);
		transactions.push(
			resolveCsvTransaction(
				accountFile,
				transaction,
				[...sourceFiles].sort(),
				config.paymentModes,
				defaultCategory(transaction, config.categories),
				resolveParty,
				email,
				email ? (config.emailParties?.get(email) ?? automaticThirdPartyId(email)) : undefined
			)
		);
	}

	return { checkpoints, transactions, issues };
}

function resolveCsvTransaction(
	accountFile: StoredAccountFile,
	transaction: ParsedTransaction,
	sourceFiles: string[],
	modes: PaymentMode[],
	feeCategory: string,
	resolveParty: (id: string | null | undefined) => string | null,
	email?: string | null,
	emailParty?: string
): ResolvedTransaction {
	const annotation = accountFile.annotations?.[transaction.id];
	const excluded = annotation?.excluded ?? transaction.excluded;
	return {
		account_id: accountFile.account.id,
		id: transaction.id,
		date: transaction.date,
		value_date: transaction.value_date,
		amount_cents: transaction.amount_cents,
		label: transaction.label,
		description: transaction.description,
		record_type: transaction.record_type,
		status: transaction.status,
		raw: transaction.raw,
		attributes: transaction.attributes ?? {},
		source: 'csv',
		source_files: sourceFiles,
		third_party_id:
			annotation?.third_party_id === undefined
				? (emailParty ?? null)
				: resolveParty(annotation.third_party_id),
		third_party_is_guessed: annotation?.third_party_id === undefined,
		email: email ?? null,
		notes: annotation?.notes ?? '',
		category_id: annotation?.category_id ?? (transaction.record_type === 'fee' ? feeCategory : ''),
		payment_mode_id: annotation?.payment_mode_id ?? guessPaymentMode(transaction, modes),
		allocations: annotation?.allocations ?? [],
		transfer_id: annotation?.transfer_id ?? null,
		evidence: annotation?.evidence ?? [],
		excluded,
		category_is_guessed: annotation?.category_id === undefined,
		payment_mode_is_guessed: annotation?.payment_mode_id === undefined
	};
}

function resolveManualTransaction(
	accountFile: StoredAccountFile,
	transaction: ManualTransaction,
	resolveParty: (id: string | null | undefined) => string | null
): ResolvedTransaction {
	return {
		account_id: accountFile.account.id,
		id: transaction.id,
		date: transaction.date ?? '',
		value_date: transaction.value_date,
		amount_cents: Number.isFinite(transaction.amount_cents)
			? Math.round(transaction.amount_cents)
			: 0,
		label: transaction.label ?? '',
		description: transaction.description,
		record_type: transaction.record_type ?? 'manual',
		status: transaction.status,
		raw: [transaction.label ?? '', transaction.description ?? ''],
		attributes: {},
		source: 'manual',
		source_files: [],
		third_party_id: resolveParty(transaction.third_party_id),
		third_party_is_guessed: false,
		email: null,
		notes: transaction.notes ?? '',
		category_id: transaction.category_id ?? '',
		payment_mode_id: transaction.payment_mode_id ?? '',
		allocations: transaction.allocations ?? [],
		transfer_id: transaction.transfer_id ?? null,
		evidence: transaction.evidence ?? [],
		excluded: transaction.excluded ?? false,
		category_is_guessed: false,
		payment_mode_is_guessed: false
	};
}
