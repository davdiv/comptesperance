import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renameSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
	ensureRepoDirectories,
	listDocumentsInRoot,
	listProjectsInRoot,
	listStoredAccountsInRoot,
	listThirdPartiesInRoot,
	loadAccountData,
	readConfigInRoot,
	type ResolvedTransaction
} from '#lib/server/account-transactions.ts';
import {
	automaticThirdPartyEmail,
	automaticThirdPartyId,
	automaticThirdPartyName
} from './third-parties';
import type { ParsedTransaction } from '#lib/types.ts';
import { getEnv } from './env';
import { statusFingerprint } from './git';

let database: DatabaseSync | null = null;
let databasePath: string | null = null;
let databaseFingerprint: string | null = null;
let databasePromise: Promise<DatabaseSync> | null = null;

export interface TempDatabaseHandle {
	db: DatabaseSync;
	buildPath: string;
	installPath: string | null;
}

export async function getDatabase(): Promise<DatabaseSync> {
	const env = getEnv();
	const root = await ensureRepoDirectories(env.dataRepoPath);
	const fingerprint = await statusFingerprint(root);
	if (database && databasePath === env.cacheDbPath && databaseFingerprint === fingerprint) {
		return database;
	}
	if (databasePromise) {
		return databasePromise;
	}
	databasePromise = rebuildDatabase(root, env.cacheDbPath, fingerprint)
		.then(() => database as DatabaseSync)
		.finally(() => {
			databasePromise = null;
		});
	return databasePromise;
}

export async function rebuildCache(): Promise<void> {
	database = null;
	databaseFingerprint = null;
	await getDatabase();
}

function isInsideDir(parent: string, child: string): boolean {
	const rel = path.relative(path.resolve(parent), path.resolve(child));
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function openTempDatabase(root: string): Promise<TempDatabaseHandle> {
	const env = getEnv();
	const isActiveRepo = path.resolve(root) === path.resolve(env.dataRepoPath);
	const installPath = isActiveRepo && !isInsideDir(root, env.cacheDbPath) ? env.cacheDbPath : null;
	const buildPath = installPath
		? `${installPath}.build-${process.pid}-${randomUUID()}`
		: path.join(tmpdir(), `comptesperance-cache-${process.pid}-${randomUUID()}.sqlite`);
	const db = await buildTempDatabase(root, buildPath, '');
	return { db, buildPath, installPath };
}

export async function finalizeTempDatabase(
	handle: TempDatabaseHandle,
	root: string
): Promise<void> {
	if (!handle.installPath) {
		await discardTempDatabase(handle);
		return;
	}
	const fingerprint = await statusFingerprint(root);
	try {
		handle.db
			.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('fingerprint', ?)")
			.run(fingerprint);
	} finally {
		handle.db.close();
	}
	await installDatabaseFile(handle.buildPath, handle.installPath, fingerprint);
}

export async function discardTempDatabase(handle: TempDatabaseHandle): Promise<void> {
	try {
		handle.db.close();
	} catch {
		// ignore close errors during cleanup
	}
	await rm(handle.buildPath, { force: true });
}

async function buildTempDatabase(
	root: string,
	buildPath: string,
	fingerprint: string
): Promise<DatabaseSync> {
	await mkdir(path.dirname(buildPath), { recursive: true });
	await rm(buildPath, { force: true });
	const db = new DatabaseSync(buildPath);
	try {
		db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; BEGIN');
		await fillDatabase(db, root, fingerprint);
		db.exec('COMMIT');
		return db;
	} catch (error) {
		try {
			db.close();
		} catch {
			// ignore close errors on failed build
		}
		await rm(buildPath, { force: true });
		throw error;
	}
}

async function installDatabaseFile(
	buildPath: string,
	dbPath: string,
	fingerprint: string
): Promise<void> {
	await mkdir(path.dirname(dbPath), { recursive: true });
	try {
		database?.close();
	} catch {
		// ignore close errors on a disposable cache
	}
	renameSync(buildPath, dbPath);
	await rm(`${dbPath}-wal`, { force: true });
	await rm(`${dbPath}-shm`, { force: true });
	database = new DatabaseSync(dbPath);
	database.exec('PRAGMA busy_timeout = 5000');
	databasePath = dbPath;
	databaseFingerprint = fingerprint;
}

async function rebuildDatabase(root: string, dbPath: string, fingerprint: string): Promise<void> {
	const buildPath = `${dbPath}.build-${process.pid}-${randomUUID()}`;
	const db = await buildTempDatabase(root, buildPath, fingerprint);
	db.close();
	await installDatabaseFile(buildPath, dbPath, fingerprint);
}

async function fillDatabase(db: DatabaseSync, root: string, fingerprint: string): Promise<void> {
	const config = await readConfigInRoot(root);
	db.exec(`
		PRAGMA foreign_keys = OFF;
		PRAGMA busy_timeout = 5000;
		CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, archived INTEGER NOT NULL);
		CREATE TABLE payment_modes (id TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER NOT NULL);
		CREATE TABLE accounts (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			notes TEXT,
			source TEXT NOT NULL,
			reference_checkpoint TEXT
		);
		CREATE TABLE balance_checkpoints (
   account_id TEXT NOT NULL,
   id TEXT NOT NULL,
   date TEXT NOT NULL,
   balance_cents INTEGER NOT NULL,
   source TEXT NOT NULL,
   note TEXT,
   statement_file TEXT,
   ignored INTEGER NOT NULL DEFAULT 0,
   PRIMARY KEY (account_id, id)
  );
		CREATE TABLE transactions (
			account_id TEXT NOT NULL,
			id TEXT NOT NULL,
			date TEXT NOT NULL,
			value_date TEXT,
			amount_cents INTEGER NOT NULL,
			label TEXT NOT NULL,
			description TEXT,
			record_type TEXT NOT NULL,
			status TEXT,
			raw_json TEXT NOT NULL,
			attributes_json TEXT NOT NULL,
			source TEXT NOT NULL,
			source_files_json TEXT NOT NULL,
			third_party_id TEXT,
			third_party_is_guessed INTEGER NOT NULL,
			email TEXT,
			notes TEXT NOT NULL,
			category_id TEXT NOT NULL,
			payment_mode_id TEXT NOT NULL,
			category_is_guessed INTEGER NOT NULL,
			payment_mode_is_guessed INTEGER NOT NULL,
			allocations_json TEXT NOT NULL,
			transfer_id TEXT,
			evidence_json TEXT NOT NULL,
			excluded INTEGER NOT NULL,
			PRIMARY KEY (account_id, id)
		);
		CREATE INDEX transactions_date_idx ON transactions(date);
		CREATE INDEX transactions_third_party_idx ON transactions(third_party_id);
		CREATE INDEX transactions_transfer_idx ON transactions(transfer_id);
		CREATE TABLE projects (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			description TEXT,
			budgets_json TEXT NOT NULL
		);
		CREATE TABLE project_allocations (
			project_id TEXT NOT NULL,
			account_id TEXT NOT NULL,
			transaction_id TEXT NOT NULL,
			amount_cents INTEGER NOT NULL,
			note TEXT,
			PRIMARY KEY (project_id, account_id, transaction_id)
		);
		CREATE INDEX project_allocations_tx_idx ON project_allocations(account_id, transaction_id);
		CREATE TABLE third_parties (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			aliases_json TEXT NOT NULL,
			emails_json TEXT NOT NULL,
			automatic INTEGER NOT NULL
		);
		CREATE TABLE documents (
			path TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			size INTEGER NOT NULL
		);
		CREATE TABLE issues (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			account_id TEXT,
			source_file TEXT,
			message TEXT NOT NULL
		);
	`);

	const insertCategory = db.prepare('INSERT INTO categories VALUES (?, ?, ?, ?)');
	for (const category of config.categories)
		insertCategory.run(category.id, category.name, category.kind, category.archived ? 1 : 0);
	const insertPaymentMode = db.prepare('INSERT INTO payment_modes VALUES (?, ?, ?)');
	for (const mode of config.paymentModes)
		insertPaymentMode.run(mode.id, mode.name, mode.archived ? 1 : 0);
	const insertMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
	insertMeta.run('fingerprint', fingerprint);

	const insertAccount = db.prepare(`
		INSERT INTO accounts (id, name, notes, source, reference_checkpoint)
		VALUES (?, ?, ?, ?, ?)
	`);
	const insertTransaction = db.prepare(`
		INSERT INTO transactions (
			account_id, id, date, value_date, amount_cents, label, description,
			record_type, status, raw_json, attributes_json, source, source_files_json,
			third_party_id, notes, category_id, payment_mode_id, allocations_json, transfer_id, evidence_json, excluded,
			category_is_guessed, payment_mode_is_guessed, third_party_is_guessed, email
		 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	const insertCheckpoint = db.prepare(
		'INSERT INTO balance_checkpoints (account_id, id, date, balance_cents, source, note, statement_file, ignored) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
	);
	const insertIssue = db.prepare(
		'INSERT INTO issues (account_id, source_file, message) VALUES (?, ?, ?)'
	);

	const thirdParties = await listThirdPartiesInRoot(root);
	const emailParties = new Map(
		thirdParties.flatMap((party) => (party.emails ?? []).map((email) => [email, party.id]))
	);
	const resolveParty = (id: string | null | undefined): string | null => {
		const email = id ? automaticThirdPartyEmail(id) : null;
		return email ? (emailParties.get(email) ?? id!) : (id ?? null);
	};
	const emailTransactions = new Map<string, ParsedTransaction[]>();
	const accounts = await listStoredAccountsInRoot(root);
	for (const accountFile of accounts) {
		const account = accountFile.account;
		insertAccount.run(
			account.id,
			account.name ?? account.id,
			account.notes ?? null,
			account.source ?? 'manual',
			accountFile.reference_checkpoint ?? null
		);

		const { checkpoints, transactions, issues } = await loadAccountData(accountFile, {
			...config,
			emailParties,
			resolveParty
		});
		for (const checkpoint of checkpoints) {
			insertCheckpoint.run(
				account.id,
				checkpoint.id,
				checkpoint.date,
				checkpoint.balance_cents,
				checkpoint.source,
				checkpoint.note ?? null,
				checkpoint.statement_file ?? null,
				Number(Boolean(checkpoint.ignored))
			);
		}
		for (const issue of issues) {
			insertIssue.run(issue.account_id, issue.source_file, issue.message);
		}
		for (const transaction of transactions) {
			const email = transaction.email;
			if (email)
				emailTransactions.set(email, [...(emailTransactions.get(email) ?? []), transaction]);
			insertTransaction.run(...transactionValues(transaction));
		}
	}

	const insertProject = db.prepare(`
		INSERT INTO projects (id, name, description, budgets_json)
		VALUES (?, ?, ?, ?)
	`);
	const insertAllocation = db.prepare(`
		INSERT INTO project_allocations (project_id, account_id, transaction_id, amount_cents, note)
		VALUES (?, ?, ?, ?, ?)
	`);
	for (const project of await listProjectsInRoot(root)) {
		insertProject.run(
			project.id,
			project.name,
			project.description ?? null,
			JSON.stringify(project.budgets ?? {})
		);
	}

	for (const row of db.prepare('SELECT account_id, id, allocations_json FROM transactions').all()) {
		for (const allocation of JSON.parse(String(row.allocations_json))) {
			insertAllocation.run(
				allocation.project_id,
				row.account_id,
				row.id,
				allocation.amount_cents,
				allocation.note ?? null
			);
		}
	}
	insertMeta.run('config', JSON.stringify(config));
	const insertThirdParty = db.prepare(
		'INSERT INTO third_parties (id, name, aliases_json, emails_json, automatic) VALUES (?, ?, ?, ?, ?)'
	);
	for (const party of thirdParties) {
		insertThirdParty.run(
			party.id,
			party.name,
			JSON.stringify(party.aliases),
			JSON.stringify(party.emails ?? []),
			0
		);
	}
	const automaticParties = db
		.prepare('SELECT DISTINCT third_party_id AS id FROM transactions WHERE third_party_id LIKE ?')
		.all(automaticThirdPartyId('%')) as { id: string }[];
	for (const { id } of automaticParties) {
		const email = automaticThirdPartyEmail(id)!;
		insertThirdParty.run(
			id,
			automaticThirdPartyName(email, emailTransactions.get(email) ?? []),
			'[]',
			JSON.stringify([email]),
			1
		);
	}

	const insertDocument = db.prepare('INSERT INTO documents (path, name, size) VALUES (?, ?, ?)');
	for (const document of await listDocumentsInRoot(root)) {
		insertDocument.run(document.path, document.name, document.size);
	}
}

function transactionValues(transaction: ResolvedTransaction): (string | number | null)[] {
	return [
		transaction.account_id,
		transaction.id,
		transaction.date,
		transaction.value_date ?? null,
		transaction.amount_cents,
		transaction.label,
		transaction.description ?? null,
		transaction.record_type,
		transaction.status ?? null,
		JSON.stringify(transaction.raw),
		JSON.stringify(transaction.attributes ?? {}),
		transaction.source,
		JSON.stringify(transaction.source_files),
		transaction.third_party_id,
		transaction.notes,
		transaction.category_id,
		transaction.payment_mode_id,
		JSON.stringify(transaction.allocations),
		transaction.transfer_id,
		JSON.stringify(transaction.evidence),
		transaction.excluded ? 1 : 0,
		transaction.category_is_guessed ? 1 : 0,
		transaction.payment_mode_is_guessed ? 1 : 0,
		transaction.third_party_is_guessed ? 1 : 0,
		transaction.email
	];
}
