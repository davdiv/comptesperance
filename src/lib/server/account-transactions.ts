import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AccountFile, Project, ThirdParty, TransactionAnnotation } from '#lib/types.ts';
import { ensureGitRepo } from '#lib/server/git.ts';
import {
	listDirectoryNames,
	listFilesRecursive,
	pathExists,
	readJsonFile,
	safeJoin
} from '#lib/server/store.ts';

export interface StoredAccountFile extends AccountFile {
	dir: string;
}

export interface DocumentInfo {
	path: string;
	name: string;
	size: number;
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
