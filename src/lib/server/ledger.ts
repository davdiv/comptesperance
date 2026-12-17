import path from 'node:path';
import type {
	Account,
	AccountFile,
	AccountSource,
	BalanceCheckpoint,
	Category,
	ClassificationField,
	CsvFormat,
	DataConfig,
	FieldSource,
	ImportRule,
	ManualTransaction,
	ParsedTransaction,
	PaymentMode,
	Project,
	ProjectAllocation,
	ThirdParty,
	TransactionAnnotation
} from '#lib/types.ts';
import { detectCsvFormat, parseCsvStatement } from './csv';
import { enrichSumupSales } from './csv/sumup';
import { automaticPartyResolver, explicitSources, resolveImport } from './import-rules';
import { automaticTransferPairs } from './transfer-matcher';
import { AUTOMATIC_TRANSFER_PREFIX } from '#lib/transfers.ts';
import {
	listCsvStatements,
	mergeStatementTransactions,
	statementCheckpointKey,
	toStatementBalanceCheckpoint,
	type StatementTransaction
} from './statement-checkpoints';
import {
	listDirectoryNames,
	listFilesRecursive,
	pathExists,
	readJsonFile,
	readTextFile,
	safeJoin
} from './store';
import {
	automaticNamePartyName,
	automaticPartyNameKey,
	automaticThirdPartyEmail,
	automaticThirdPartyName,
	isAutomaticThirdParty,
	nameKey,
	transactionEmail,
	transactionNames
} from './third-parties';

export interface LedgerAccount extends AccountFile {
	dir: string;
}

export interface LedgerCheckpoint extends BalanceCheckpoint {
	account_id: string;
}

export interface LedgerIssue {
	account_id: string | null;
	source_file: string | null;
	message: string;
}

export interface LedgerTransaction {
	account_id: string;
	id: string;
	date: string;
	value_date: string | null;
	amount_cents: number;
	label: string;
	description: string | null;
	record_type: string;
	status: string | null;
	raw: string[];
	attributes: Record<string, string>;
	source: AccountSource;
	source_files: string[];
	third_party_id: string | null;
	email: string | null;
	notes: string;
	category_id: string;
	payment_mode_id: string;
	allocations: ProjectAllocation[];
	transfer_id: string | null;
	evidence: string[];
	excluded: boolean;
	sources: Record<ClassificationField, FieldSource>;
}

export interface LedgerCsvItem {
	account: Account;
	transaction: ParsedTransaction;
	annotation: TransactionAnnotation;
	format: CsvFormat;
	email: string | null;
	names: string[];
	resolved: ReturnType<typeof resolveImport>;
}

export interface LedgerThirdParty extends ThirdParty {
	names: string[];
	emails: string[];
	automatic: boolean;
}

export interface LoadedLedger {
	config: DataConfig;
	accounts: LedgerAccount[];
	projects: Project[];
	thirdParties: ThirdParty[];
	allThirdParties: LedgerThirdParty[];
	transactions: LedgerTransaction[];
	csvItems: LedgerCsvItem[];
	checkpoints: LedgerCheckpoint[];
	issues: LedgerIssue[];
}

async function readLedgerConfig(root: string): Promise<DataConfig> {
	return {
		app: await readJsonFile(path.join(root, 'config/app.json'), { name: 'Comptesperance' }),
		categories: await readJsonFile<Category[]>(path.join(root, 'config/categories.json'), []),
		paymentModes: await readJsonFile<PaymentMode[]>(
			path.join(root, 'config/payment-modes.json'),
			[]
		),
		rules: await readJsonFile<ImportRule[]>(path.join(root, 'config/rules.json'), [])
	};
}

async function readLedgerEntities<T extends { id: string; name: string }>(
	root: string,
	dir: 'projects' | 'third-parties'
): Promise<T[]> {
	const files = await listFilesRecursive(path.join(root, dir), (name) => name.endsWith('.json'));
	const items = await Promise.all(
		files.map((file) => readJsonFile<T | null>(path.join(root, dir, file), null))
	);
	const list: T[] = [];
	for (const item of items) if (item) list.push(item as T);
	return list.sort((a, b) => a.name.localeCompare(b.name));
}

async function readLedgerAccounts(root: string): Promise<LedgerAccount[]> {
	const ids = await listDirectoryNames(path.join(root, 'accounts'));
	const accounts: LedgerAccount[] = [];
	for (const id of ids) {
		const dir = safeJoin(root, 'accounts', id);
		const accountPath = path.join(dir, 'account.json');
		if (!(await pathExists(accountPath))) continue;
		const parsed = await readJsonFile<AccountFile | null>(accountPath, null);
		if (!parsed?.account) continue;
		const account = { ...parsed.account, id: parsed.account.id || id };
		const file: LedgerAccount = {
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
		accounts.push(file);
	}
	return accounts.sort((a, b) => a.account.name.localeCompare(b.account.name));
}

function manualLedgerTransaction(
	accountId: string,
	transaction: ManualTransaction,
	resolveParty: (id: string | null | undefined) => string | null
): LedgerTransaction {
	return {
		account_id: accountId,
		id: transaction.id,
		date: transaction.date ?? '',
		value_date: transaction.value_date ?? null,
		amount_cents: Math.round(transaction.amount_cents ?? 0),
		label: transaction.label ?? '',
		description: transaction.description ?? null,
		record_type: transaction.record_type ?? 'manual',
		status: transaction.status ?? null,
		raw: [transaction.label ?? '', transaction.description ?? ''],
		attributes: {},
		source: 'manual',
		source_files: [],
		third_party_id: resolveParty(transaction.third_party_id),
		email: null,
		notes: transaction.notes ?? '',
		category_id: transaction.category_id ?? '',
		payment_mode_id: transaction.payment_mode_id ?? '',
		allocations: transaction.allocations ?? [],
		transfer_id: transaction.transfer_id ?? null,
		evidence: transaction.evidence ?? [],
		excluded: transaction.excluded ?? false,
		sources: explicitSources()
	};
}

export async function loadLedger(
	root: string,
	options: { config?: DataConfig } = {}
): Promise<LoadedLedger> {
	const [config, projects, thirdParties, accounts] = await Promise.all([
		options.config ? Promise.resolve(options.config) : readLedgerConfig(root),
		readLedgerEntities<Project>(root, 'projects'),
		readLedgerEntities<ThirdParty>(root, 'third-parties'),
		readLedgerAccounts(root)
	]);

	const resolveParty = automaticPartyResolver(thirdParties);

	const transactions: LedgerTransaction[] = [];
	const csvItems: LedgerCsvItem[] = [];
	const checkpoints: LedgerCheckpoint[] = [];
	const issues: LedgerIssue[] = [];
	const emailTransactions = new Map<string, ParsedTransaction[]>();
	const nameTransactions = new Map<string, ParsedTransaction[]>();

	for (const accountFile of accounts) {
		const account = accountFile.account;
		for (const checkpoint of accountFile.checkpoints ?? []) {
			checkpoints.push({
				account_id: account.id,
				id: checkpoint.id,
				date: checkpoint.date,
				balance_cents: checkpoint.balance_cents,
				source: 'manual',
				note: checkpoint.note
			});
		}

		for (const transaction of accountFile.transactions ?? []) {
			transactions.push(manualLedgerTransaction(account.id, transaction, resolveParty));
		}
		if (account.source === 'manual') continue;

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
					checkpoints.push({ ...checkpoint, account_id: account.id });
				}
				for (const error of parsed.errors) {
					issues.push({ account_id: account.id, source_file: relativeFile, message: error });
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
		for (const { transaction, sourceFiles, format } of byId.values()) {
			const parentId = transaction.attributes?.parent_id;
			const email = transactionEmail(
				transaction,
				parentId ? byId.get(parentId)?.transaction : undefined
			);
			if (email) {
				emailTransactions.set(email, [...(emailTransactions.get(email) ?? []), transaction]);
			}
			const parent = parentId ? byId.get(parentId)?.transaction : undefined;
			const names = transactionNames(transaction, parent);
			for (const key of new Set(names.map(nameKey)))
				nameTransactions.set(key, [...(nameTransactions.get(key) ?? []), transaction]);
			const annotation = accountFile.annotations?.[transaction.id] ?? {};
			const resolved = resolveImport(
				transaction,
				annotation,
				account.id,
				format,
				config,
				thirdParties,
				projects,
				email,
				names
			);
			csvItems.push({ account, transaction, annotation, format, email, names, resolved });
			transactions.push({
				account_id: account.id,
				id: transaction.id,
				date: transaction.date,
				value_date: transaction.value_date ?? null,
				amount_cents: transaction.amount_cents,
				label: transaction.label,
				description: transaction.description ?? null,
				record_type: transaction.record_type,
				status: transaction.status ?? null,
				raw: transaction.raw,
				attributes: transaction.attributes ?? {},
				source: 'csv',
				source_files: [...sourceFiles].sort(),
				third_party_id: resolved.values.third_party_id,
				email,
				notes: annotation.notes ?? '',
				category_id: resolved.values.category_id,
				payment_mode_id: resolved.values.payment_mode_id,
				allocations: resolved.values.allocations,
				transfer_id: annotation.transfer_id ?? null,
				evidence: annotation.evidence ?? [],
				excluded: resolved.values.excluded,
				sources: resolved.sources
			});
		}
	}

	applyComputedTransfers(transactions, csvItems, (item, annotation) =>
		resolveImport(
			item.transaction,
			annotation,
			item.account.id,
			item.format,
			config,
			thirdParties,
			projects,
			item.email,
			item.names
		)
	);

	const automaticIds = [
		...new Set(
			transactions
				.map((tx) => tx.third_party_id)
				.filter((id): id is string => isAutomaticThirdParty(id))
		)
	].sort();

	const allThirdParties: LedgerThirdParty[] = [
		...thirdParties.map((party) => ({
			...party,
			names: party.names ?? [],
			emails: party.emails ?? [],
			automatic: false
		})),
		...automaticIds.map((id) => {
			const key = automaticPartyNameKey(id);
			if (key) {
				const name = automaticNamePartyName(key, nameTransactions.get(key) ?? []);
				return {
					id,
					name,
					names: [name],
					emails: [],
					automatic: true
				};
			}
			const email = automaticThirdPartyEmail(id)!;
			return {
				id,
				name: automaticThirdPartyName(email, emailTransactions.get(email) ?? []),
				names: [],
				emails: [email],
				automatic: true
			};
		})
	];

	return {
		config,
		accounts,
		projects,
		thirdParties,
		allThirdParties,
		transactions,
		csvItems,
		checkpoints,
		issues
	};
}

type ResolveCsvItem = (
	item: LedgerCsvItem,
	annotation: TransactionAnnotation
) => LedgerCsvItem['resolved'];

const transactionKey = (accountId: string, id: string) => JSON.stringify([accountId, id]);

/** Classification of CSV rows that depends on other rows: automatic transfers and opposite allocations. */
export function applyComputedTransfers(
	transactions: LedgerTransaction[],
	csvItems: LedgerCsvItem[],
	resolve: ResolveCsvItem
) {
	linkAutomaticTransfers(transactions, csvItems, resolve);
	const groups = new Map<string, LedgerTransaction[]>();
	for (const item of transactions)
		if (item.transfer_id)
			groups.set(item.transfer_id, [...(groups.get(item.transfer_id) ?? []), item]);
	for (const members of groups.values()) {
		if (members.length !== 2) continue;
		mirrorAllocations(members[0], members[1]);
		mirrorAllocations(members[1], members[0]);
	}
}

/** Classifies the CSV rows of a loaded ledger again, e.g. with draft rules, the same way `loadLedger` does. */
export function reclassifyLedger(
	ledger: Pick<LoadedLedger, 'transactions' | 'csvItems'>,
	resolve: ResolveCsvItem
): Pick<LoadedLedger, 'transactions' | 'csvItems'> {
	const csvItems = ledger.csvItems.map((item) => ({
		...item,
		resolved: resolve(item, item.annotation)
	}));
	const items = new Map(
		csvItems.map((item) => [transactionKey(item.account.id, item.transaction.id), item])
	);
	const transactions = ledger.transactions.map((transaction) => {
		const item =
			transaction.source === 'csv'
				? items.get(transactionKey(transaction.account_id, transaction.id))
				: undefined;
		if (!item) return { ...transaction };
		return {
			...transaction,
			...item.resolved.values,
			sources: item.resolved.sources,
			transfer_id: item.annotation.transfer_id ?? null
		};
	});
	applyComputedTransfers(transactions, csvItems, resolve);
	return { transactions, csvItems };
}

function mirrorAllocations(from: LedgerTransaction, to: LedgerTransaction) {
	if (!from.allocations.length || to.allocations.length || to.excluded) return;
	if (to.amount_cents !== -from.amount_cents) return;
	if (to.sources.allocations.source === 'explicit') return;
	to.allocations = from.allocations.map((item) => ({
		project_id: item.project_id,
		amount_cents: -item.amount_cents
	}));
	to.sources = { ...to.sources, allocations: { source: 'transfer' } };
}

/** Links each Stripe payout to the bank credit quoting its trace id, in the cache only. */
function linkAutomaticTransfers(
	transactions: LedgerTransaction[],
	csvItems: LedgerCsvItem[],
	resolve: ResolveCsvItem
) {
	const key = transactionKey;
	const payoutKeys = new Set<string>();
	const optedOut = new Set<string>();
	const items = new Map(csvItems.map((item) => [key(item.account.id, item.transaction.id), item]));
	for (const { account, transaction, annotation, format } of csvItems) {
		if (annotation.no_auto_transfer) optedOut.add(key(account.id, transaction.id));
		else if (
			format === 'stripe' &&
			transaction.record_type === 'virement' &&
			transaction.attributes?.trace_id
		)
			payoutKeys.add(key(account.id, transaction.id));
	}
	const pool = transactions.filter(
		(item) => item.source === 'csv' && !optedOut.has(key(item.account_id, item.id))
	);
	const payouts = pool.filter((item) => payoutKeys.has(key(item.account_id, item.id)));
	for (const [payout, credit] of automaticTransferPairs(payouts, pool)) {
		const id = AUTOMATIC_TRANSFER_PREFIX + payout.id;
		// Members are resolved again as transfer members, e.g. without automatic third parties.
		const updates = [payout, credit].flatMap((member) => {
			const item = items.get(key(member.account_id, member.id));
			if (!item) return [];
			return [{ member, item, resolved: resolve(item, { ...item.annotation, transfer_id: id }) }];
		});
		if (updates.some(({ resolved }) => resolved.values.excluded)) continue;
		for (const { member, item, resolved } of updates) {
			item.resolved = resolved;
			Object.assign(member, resolved.values, { sources: resolved.sources });
		}
		payout.transfer_id = credit.transfer_id = id;
	}
}
