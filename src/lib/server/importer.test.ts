import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { m } from '#lib/paraglide/messages.js';
import { getSessionUser } from '#lib/server/auth.ts';
import { commitAll, git } from '#lib/server/git.ts';
import { ImportConfirmationRequired, importCsvFile } from '#lib/server/importer.ts';
import {
	addManualCheckpoint,
	createAccount,
	ensureDataRepo,
	readStoredAccountById,
	updateAccount
} from '#lib/server/repository.ts';
import { readTextFile } from '#lib/server/store.ts';
import { actions, load } from '../../routes/import/+page.server';

vi.mock('#lib/server/git.ts', () => ({
	commitAll: vi.fn().mockResolvedValue(true),
	git: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
	ensureGitRepo: vi.fn()
}));
vi.mock(import('#lib/server/store.ts'), async (importOriginal) => {
	const store = await importOriginal();
	return { ...store, readTextFile: vi.fn(store.readTextFile) };
});

const ccp = await readFile(new URL('./csv/testdata/ccp-sample.csv', import.meta.url), 'utf8');
const sumup = await readFile(new URL('./csv/testdata/sumup-sample.csv', import.meta.url), 'utf8');

let root: string;
beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'comptesperance-import-'));
	vi.stubEnv('DATA_REPO_PATH', root);
	vi.stubEnv('AUTH_DISABLED', 'false');
	vi.stubEnv('AUTH_READONLY_GROUP', 'comptes-readonly');
	vi.stubEnv('AUTH_READWRITE_GROUP', 'comptes-readwrite');
	vi.clearAllMocks();
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

function statements(id: string) {
	return path.join(root, 'accounts', id, 'statements');
}

it('stores unmodified contents under sortable date and hash names and writes concurrent duplicates once', async () => {
	const { id } = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	const later = ccp.replace('02/10/2026', '04/10/2026');
	const before = vi.mocked(commitAll).mock.calls.length;
	const [imported, repeated] = await Promise.all([
		importCsvFile(id, later, { root }),
		importCsvFile(id, later.replaceAll('\n', '\r\n'), { root })
	]);
	expect(imported.path).toMatch(/^accounts\/ccp\/statements\/2026-10-04-[a-f0-9]{16}\.csv$/);
	expect(await readFile(path.join(root, imported.path), 'utf8')).toBe(later);
	expect(repeated).toMatchObject({ duplicate: true, path: imported.path, transactions: 0 });
	expect(commitAll).toHaveBeenCalledTimes(before + 1);

	const earlier = await importCsvFile(id, ccp, { root });
	expect(earlier.path).toMatch(/2026-10-02-[a-f0-9]{16}\.csv$/);
	expect((await readdir(statements(id))).sort()).toEqual(
		[earlier.path, imported.path].map((file) => path.basename(file))
	);
});

it('recognizes contents already stored under other filenames only in the target account', async () => {
	const { id } = await createAccount(
		{ name: 'With statements', source: 'csv', csv_format: 'sumup' },
		root
	);
	const other = await createAccount({ name: 'Other', source: 'csv', csv_format: 'sumup' }, root);
	const content = sumup.replaceAll('t.duval@example.com', '');
	await writeFile(path.join(statements(id), 'old-bank-name.CSV'), content);
	const before = vi.mocked(commitAll).mock.calls.length;
	expect(await importCsvFile(id, content, { root })).toMatchObject({
		duplicate: true,
		path: `accounts/${id}/statements/old-bank-name.CSV`
	});
	expect(commitAll).toHaveBeenCalledTimes(before);
	expect(await readdir(statements(id))).toEqual(['old-bank-name.CSV']);
	const imported = await importCsvFile(other.id, content, { root });
	expect(imported.duplicate).toBe(false);
	expect(imported.path).toMatch(/2026-09-28-[a-f0-9]{16}\.csv$/);
});

it('commits a staged statement when the same import is retried after a Git failure', async () => {
	const actualGit =
		await vi.importActual<typeof import('#lib/server/git.ts')>('#lib/server/git.ts');
	const { id } = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	await actualGit.ensureGitRepo(root);
	await actualGit.commitAll(root, 'test: initialize data');
	const before = await actualGit.currentHead(root);

	vi.mocked(commitAll).mockImplementationOnce(async (repo) => {
		await actualGit.git(repo, ['add', '-A']);
		throw new Error('Commit failed');
	});
	await expect(importCsvFile(id, ccp, { root })).rejects.toThrow('Commit failed');
	expect(await actualGit.currentHead(root)).toBe(before);

	vi.mocked(git).mockImplementationOnce(actualGit.git);
	vi.mocked(commitAll).mockImplementationOnce(actualGit.commitAll);
	const retried = await importCsvFile(id, ccp, { root });
	expect(retried.duplicate).toBe(true);
	expect(await actualGit.currentHead(root)).not.toBe(before);
	expect((await actualGit.git(root, ['show', `HEAD:${retried.path}`])).stdout).toBe(ccp.trimEnd());
	expect((await actualGit.git(root, ['status', '--porcelain'])).stdout).toBe('');
	expect(await readdir(statements(id))).toEqual([path.basename(retried.path)]);
});

it('preserves a manual checkpoint written while scanning statements before saving a confirmed account number', async () => {
	const { id } = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	const user = session('comptes-readwrite', '1');
	const { key } = await preview(id, ccp, user);
	await writeFile(path.join(statements(id), 'older.csv'), ccp.replace('02/10/2026', '01/10/2026'));
	vi.mocked(readTextFile).mockImplementationOnce(async (file) => {
		await addManualCheckpoint(id, { date: '2026-10-01', balance_cents: 25000 }, root);
		return readFile(file, 'utf8');
	});

	await importCsvFile(id, ccp, { root, user, confirm: 'save', confirmationKey: key });
	expect(await readStoredAccountById(id, root)).toMatchObject({
		account: { ccp_account_number: '****1234' },
		checkpoints: [{ date: '2026-10-01', balance_cents: 25000 }]
	});
});

it('previews CCP settings without mutating, saves only on confirmation, and rejects a number mismatch', async () => {
	const bank = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	const user = session('comptes-readwrite', '1');
	await expect(importCsvFile(null, ccp, { root })).rejects.toThrow(m.import_pick_account());
	const commits = vi.mocked(commitAll).mock.calls.length;
	const proposal = await preview(bank.id, ccp, user);
	expect(proposal).toMatchObject({ format: 'ccp', identifiers: ['****1234'] });
	expect(await readdir(statements(bank.id))).toEqual([]);
	expect((await readStoredAccountById(bank.id, root))?.account.ccp_account_number).toBeUndefined();
	expect(commitAll).toHaveBeenCalledTimes(commits);
	await expect(importCsvFile(bank.id, ccp, { root, user, confirm: 'save' })).rejects.toBeInstanceOf(
		ImportConfirmationRequired
	);
	await importCsvFile(bank.id, ccp, { root, user, confirm: 'save', confirmationKey: proposal.key });
	expect((await readStoredAccountById(bank.id, root))?.account.ccp_account_number).toBe('****1234');
	const next = ccp.replace('02/10/2026', '04/10/2026');
	await expect(importCsvFile(null, next, { root })).resolves.toMatchObject({
		duplicate: false,
		path: expect.stringContaining(`accounts/${bank.id}/`)
	});
	await expect(
		importCsvFile(bank.id, ccp.replace('****1234', '****6789'), { root })
	).rejects.toThrow(m.import_ccp_mismatch());
});

it('allows creating and updating CCP accounts with the same masked number', async () => {
	const settings = {
		source: 'csv',
		csv_format: 'ccp',
		ccp_account_number: '****1234'
	} as const;
	await createAccount({ name: 'CCP first', ...settings }, root);
	const second = await createAccount({ name: 'CCP second', ...settings }, root);
	const third = await createAccount(
		{ name: 'CCP third', ...settings, ccp_account_number: '****5678' },
		root
	);
	await updateAccount(third.id, { ccp_account_number: '****1234' }, root);
	for (const account of [second, third]) {
		expect((await readStoredAccountById(account.id, root))?.account.ccp_account_number).toBe(
			'****1234'
		);
	}
});

it('allows saving a shared CCP number on confirmation and requires explicit selection for ambiguous imports', async () => {
	await ensureDataRepo(root);
	const first = await createAccount(
		{ name: 'CCP first', source: 'csv', csv_format: 'ccp', ccp_account_number: '****1234' },
		root
	);
	const second = await createAccount(
		{ name: 'CCP second', source: 'csv', csv_format: 'ccp' },
		root
	);
	const user = session('comptes-readwrite', '1');
	const { key } = await preview(second.id, ccp, user);
	await expect(
		importCsvFile(second.id, ccp, { root, user, confirm: 'save', confirmationKey: key })
	).resolves.toMatchObject({ duplicate: false });
	expect((await readStoredAccountById(second.id, root))?.account.ccp_account_number).toBe(
		'****1234'
	);

	const commits = vi.mocked(commitAll).mock.calls.length;
	expect(await post('', ccp, user)).toMatchObject({
		status: 400,
		data: { error: m.import_ccp_ambiguous() }
	});
	expect(await readdir(statements(first.id))).toEqual([]);
	expect(commitAll).toHaveBeenCalledTimes(commits);
	expect(await post(first.id, ccp, user)).toMatchObject({
		ok: true,
		result: { duplicate: false, path: expect.stringContaining(`accounts/${first.id}/`) }
	});
});

it('can import without updating SumUp settings and routes Auto only when all addresses belong to one account', async () => {
	const first = await createAccount(
		{ name: 'SumUp first', source: 'csv', csv_format: 'sumup' },
		root
	);
	const second = await createAccount(
		{ name: 'SumUp second', source: 'csv', csv_format: 'sumup' },
		root
	);
	const renamed = sumup.replaceAll('t.duval@example.com', 'team@example.com');
	const mixed = sumup.replace('t.duval@example.com', 'team@example.com');
	const extra = sumup.replace('t.duval@example.com', 'new@example.com');

	await updateAccount(first.id, { sumup_emails: ['t.duval@example.com'] }, root);
	await updateAccount(second.id, { sumup_emails: ['team@example.com'] }, root);
	await importCsvFile(second.id, renamed, { root });
	await expect(importCsvFile(null, renamed, { root })).resolves.toMatchObject({
		duplicate: true,
		path: expect.stringContaining(`accounts/${second.id}/`)
	});
	await expect(importCsvFile(null, mixed, { root })).rejects.toThrow(m.import_sumup_conflict());
	await expect(importCsvFile(first.id, mixed, { root })).rejects.toThrow(m.import_sumup_conflict());
	await expect(importCsvFile(null, extra, { root })).rejects.toThrow(m.import_pick_account());
	await expect(
		importCsvFile(null, renamed.replaceAll('team@example.com', ''), { root })
	).rejects.toThrow(m.import_pick_account());

	const user = session('comptes-readwrite', '1');
	const { key, identifiers } = await preview(first.id, extra, user);
	expect(identifiers).toEqual(['new@example.com']);
	await importCsvFile(first.id, extra, { root, user, confirm: 'import', confirmationKey: key });
	expect((await readStoredAccountById(first.id, root))?.account.sumup_emails).toEqual([
		't.duval@example.com'
	]);
	const next = extra.replaceAll('2026-09-27', '2026-09-26');
	await importCsvFile(first.id, next, {
		root,
		user,
		confirm: 'save',
		confirmationKey: (await preview(first.id, next, user)).key
	});
	expect((await readStoredAccountById(first.id, root))?.account.sumup_emails).toEqual([
		't.duval@example.com',
		'new@example.com'
	]);
	await expect(importCsvFile(null, extra, { root })).resolves.toMatchObject({ duplicate: true });
	await expect(
		updateAccount(second.id, { sumup_emails: [' NEW@example.com '] }, root)
	).rejects.toThrow(m.import_sumup_conflict());
});

it('rejects an otherwise valid statement with neither a statement date nor transactions', async () => {
	const { id } = await createAccount({ name: 'SumUp', source: 'csv', csv_format: 'sumup' }, root);
	const [header] = sumup.split('\n');
	await expect(importCsvFile(id, header, { root })).rejects.toThrow(m.import_missing_date());
	expect(await readdir(statements(id))).toEqual([]);
});

it('requires a configured CSV format and rejects the wrong format in either direction', async () => {
	await expect(createAccount({ name: 'No format', source: 'csv' }, root)).rejects.toThrow(
		m.account_csv_format_required()
	);
	const bank = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	const card = await createAccount({ name: 'SumUp', source: 'csv', csv_format: 'sumup' }, root);
	await expect(importCsvFile(bank.id, sumup, { root })).rejects.toThrow(m.import_wrong_format());
	await expect(importCsvFile(card.id, ccp, { root })).rejects.toThrow(m.import_wrong_format());
	expect(await readdir(statements(bank.id))).toEqual([]);
	expect(await readdir(statements(card.id))).toEqual([]);
});

it('lists eligible accounts and enforces scoped upload access for explicit and Auto POSTs', async () => {
	const allowed = await createAccount(
		{ name: 'Allowed', source: 'csv', csv_format: 'sumup' },
		root
	);
	const blocked = await createAccount({ name: 'Blocked', source: 'csv', csv_format: 'ccp' }, root);
	await updateAccount(allowed.id, { upload_groups: ['uploaders'] }, root);
	await updateAccount(blocked.id, { ccp_account_number: '****1234' }, root);

	const user = session('comptes-readonly, uploaders');
	const accounts = await load({ locals: { user } } as Parameters<typeof load>[0]);
	expect(accounts?.accounts).toEqual([{ id: allowed.id, name: 'Allowed', format: 'sumup' }]);
	const before = vi.mocked(commitAll).mock.calls.length;
	expect((await post(blocked.id, ccp, user))?.status).toBe(403);
	expect((await post('', ccp, user))?.status).toBe(403);
	expect((await post(allowed.id, sumup, session('comptes-readonly')))?.status).toBe(403);
	expect((await post(blocked.id, ccp, session('comptes-readwrite')))?.status).toBe(403);
	expect(commitAll).toHaveBeenCalledTimes(before);
	expect(await readdir(statements(blocked.id))).toEqual([]);
	const { key } = await preview(allowed.id, sumup, session('comptes-readwrite', '1'));
	expect(
		(await post(allowed.id, sumup, user, { confirm: 'save', confirmation_key: key }))?.status
	).toBe(403);
	expect(await readdir(statements(allowed.id))).toEqual([]);
	expect(await post(allowed.id, sumup, user)).toMatchObject({ ok: true });
	expect((await readStoredAccountById(allowed.id, root))?.account.sumup_emails).toBeUndefined();
	expect(await post(blocked.id, ccp, session('comptes-readwrite', '1'))).toMatchObject({
		ok: true
	});
});

it('pins the first checkpoint from an upload-group import without saving identifiers or ignore flags', async () => {
	const { id } = await createAccount(
		{ name: 'CCP', source: 'csv', csv_format: 'ccp', upload_groups: ['uploaders'] },
		root
	);
	const user = session('comptes-readonly, uploaders');
	const first = await importCsvFile(id, ccp, { root, user });
	await importCsvFile(id, ccp.replace('02/10/2026', '03/10/2026'), { root, user });
	const stored = await readStoredAccountById(id, root);
	expect(stored).toMatchObject({
		reference_checkpoint: `statement:${path.basename(first.path)}`,
		ignored_statement_checkpoints: []
	});
	expect(stored?.account.ccp_account_number).toBeUndefined();
});

it('denies unauthorized uploads before inspecting unsupported CSV content', async () => {
	const allowed = await createAccount(
		{ name: 'Allowed', source: 'csv', csv_format: 'sumup' },
		root
	);
	const blocked = await createAccount({ name: 'Blocked', source: 'csv', csv_format: 'ccp' }, root);
	await updateAccount(allowed.id, { upload_groups: ['uploaders'] }, root);

	const user = session('comptes-readonly, uploaders');
	const reader = session('comptes-readonly');
	const unsupported = 'unsupported CSV';
	expect((await post('', unsupported, reader))?.status).toBe(403);
	expect((await post(blocked.id, unsupported, user))?.status).toBe(403);
	expect((await post('', unsupported, user))?.status).toBe(400);
});

function session(groups: string, cookie?: string) {
	const user = getSessionUser({
		request: new Request('http://localhost/import', {
			headers: { 'remote-user': 'someone', 'remote-groups': groups }
		}),
		cookies: { get: () => cookie }
	} as unknown as Parameters<typeof getSessionUser>[0]);
	if (!user) throw new Error('Expected an admitted test user');
	return user;
}

async function preview(id: string, content: string, user: ReturnType<typeof session>) {
	try {
		await importCsvFile(id, content, { root, user });
	} catch (err) {
		if (err instanceof ImportConfirmationRequired) return err.preview;
		throw err;
	}
	throw new Error('Expected a confirmation preview');
}

async function post(
	id: string,
	content: string,
	user: ReturnType<typeof session>,
	fields: Record<string, string> = {}
) {
	const form = new FormData();
	form.set('account_id', id);
	form.set('file', new File([content], 'uploaded.csv'));
	for (const [name, value] of Object.entries(fields)) form.set(name, value);
	return actions.default({
		request: new Request('http://localhost/import', { method: 'POST', body: form }),
		locals: { user }
	} as Parameters<typeof actions.default>[0]);
}
