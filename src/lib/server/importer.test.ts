import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import { m } from '#lib/paraglide/messages.js';
import type { CsvAccountSettings, CsvFormat } from '#lib/types.ts';
import { canUploadCsv, getSessionUser } from '#lib/server/auth.ts';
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
import { load as loadLayout } from '../../routes/+layout.server';
import { load as loadAccount } from '../../routes/accounts/[account_id]/+page.server';
import { actions, load } from '../../routes/import/+page.server';
import ImportPage from '../../routes/import/+page.svelte';
import AccountPage from '../../routes/accounts/[account_id]/+page.svelte';

vi.mock('#lib/server/git.ts', () => ({
	commitAll: vi.fn().mockResolvedValue(true),
	git: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
	ensureGitRepo: vi.fn(),
	latestCommitDate: vi.fn().mockResolvedValue(null),
	statusFingerprint: vi.fn(async (dir: string) => dir)
}));
vi.mock(import('#lib/server/store.ts'), async (importOriginal) => {
	const store = await importOriginal();
	return { ...store, readTextFile: vi.fn(store.readTextFile) };
});

const ccp = await readFile(new URL('./csv/testdata/ccp-sample.csv', import.meta.url), 'utf8');
const sumup = await readFile(new URL('./csv/testdata/sumup-sample.csv', import.meta.url), 'utf8');
const stripe = await readFile(new URL('./csv/testdata/stripe-sample.csv', import.meta.url), 'utf8');
const stripePayouts = await readFile(
	new URL('./csv/testdata/stripe-payouts-sample.csv', import.meta.url),
	'utf8'
);
const helloasso = await readFile(
	new URL('./csv/testdata/helloasso-sample.csv', import.meta.url),
	'utf8'
);

let root: string;
beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'comptesperance-import-'));
	vi.stubEnv('DATA_REPO_PATH', root);
	vi.stubEnv('CACHE_DB_PATH', path.join(root, 'cache.sqlite'));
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

function csvAccount(
	csv_format: CsvFormat,
	name = csv_format.toUpperCase(),
	settings: CsvAccountSettings = {}
) {
	return createAccount({ name, source: 'csv', csv_format, ...settings }, root);
}

const writer = () => session('comptes-readwrite', '1');

it('stores unmodified contents under sortable date and hash names and writes concurrent duplicates once', async () => {
	const { id } = await csvAccount('ccp');
	const later = ccp.replace('02/10/2026', '04/10/2026');
	const before = vi.mocked(commitAll).mock.calls.length;
	const [imported, repeated] = await Promise.all([
		importCsvFile(id, later, { root }),
		importCsvFile(id, later.replaceAll('\n', '\r\n'), { root })
	]);
	expect(imported.path).toMatch(/^accounts\/ccp\/statements\/2026-10-04-[a-f0-9]{16}\.csv$/);
	expect(await readFile(path.join(root, imported.path!), 'utf8')).toBe(later);
	expect(repeated).toMatchObject({ duplicate: true, path: imported.path, transactions: 0 });
	expect(commitAll).toHaveBeenCalledTimes(before + 1);

	const earlier = await importCsvFile(id, ccp, { root });
	expect(earlier.path).toMatch(/2026-10-02-[a-f0-9]{16}\.csv$/);
	expect((await readdir(statements(id))).sort()).toEqual(
		[earlier.path!, imported.path!].map((file) => path.basename(file))
	);
});

it('recognizes contents already stored under other filenames only in the target account', async () => {
	const { id } = await csvAccount('sumup', 'With statements');
	const other = await csvAccount('sumup', 'Other');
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
	const { id } = await csvAccount('ccp');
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
	expect(await readdir(statements(id))).toEqual([path.basename(retried.path!)]);
});

it('preserves a manual checkpoint written while scanning statements before saving a confirmed account number', async () => {
	const { id } = await csvAccount('ccp');
	const user = writer();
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
	const bank = await csvAccount('ccp');
	const user = writer();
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
	const settings = { ccp_account_number: '****1234' };
	await csvAccount('ccp', 'CCP first', settings);
	const second = await csvAccount('ccp', 'CCP second', settings);
	const third = await csvAccount('ccp', 'CCP third', { ccp_account_number: '****5678' });
	await updateAccount(third.id, { ccp_account_number: '****1234' }, root);
	for (const account of [second, third]) {
		expect((await readStoredAccountById(account.id, root))?.account.ccp_account_number).toBe(
			'****1234'
		);
	}
});

it('allows saving a shared CCP number on confirmation and requires explicit selection for ambiguous imports', async () => {
	await ensureDataRepo(root);
	const first = await csvAccount('ccp', 'CCP first', { ccp_account_number: '****1234' });
	const second = await csvAccount('ccp', 'CCP second');
	const user = writer();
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
	const first = await csvAccount('sumup', 'SumUp first');
	const second = await csvAccount('sumup', 'SumUp second');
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
	for (const id of [null, first.id])
		await expect(importCsvFile(id, mixed, { root })).rejects.toThrow(m.import_sumup_conflict());
	for (const content of [extra, renamed.replaceAll('team@example.com', '')])
		await expect(importCsvFile(null, content, { root })).rejects.toThrow(m.import_pick_account());

	const user = writer();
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

it('identifies Stripe accounts by statement descriptors saved only on confirmation', async () => {
	const first = await csvAccount('stripe', 'Stripe first');
	const second = await csvAccount('stripe', 'Stripe second');
	await expect(importCsvFile(null, stripe, { root })).rejects.toThrow(m.import_pick_account());

	const user = writer();
	const { key, identifiers } = await preview(first.id, stripe, user);
	expect(identifiers).toEqual(['MYASSOCIATION']);
	const imported = await importCsvFile(first.id, stripe, {
		root,
		user,
		confirm: 'save',
		confirmationKey: key
	});
	expect(imported.path).toMatch(
		/^accounts\/stripe-first\/statements\/2026-12-14-[a-f0-9]{16}\.csv$/
	);
	expect((await readStoredAccountById(first.id, root))?.account.stripe_descriptors).toEqual([
		'MYASSOCIATION'
	]);
	const [header, ...rows] = stripe.trim().split('\n');
	const newer = [
		header,
		'newId,15/12/2026 08:00,20,0,eur,TRUE,20,0,eur,,,"0,55",,MYASSOCIATION,Paid,Payment complete.,0,card,,,new@example.com,,',
		...rows.slice(0, 2)
	].join('\n');
	await expect(importCsvFile(null, newer, { root })).resolves.toMatchObject({
		duplicate: false,
		path: expect.stringContaining(`accounts/${first.id}/statements/2026-12-15-`)
	});
	await expect(importCsvFile(null, stripePayouts, { root })).rejects.toThrow(
		m.import_pick_account()
	);
	await expect(importCsvFile(first.id, stripePayouts, { root })).resolves.toMatchObject({
		duplicate: false,
		path: expect.stringContaining(`accounts/${first.id}/statements/2026-12-09-`)
	});
	expect((await readStoredAccountById(first.id, root))?.account.stripe_descriptors).toEqual([
		'MYASSOCIATION'
	]);
	await expect(
		updateAccount(second.id, { stripe_descriptors: [' myassociation '] }, root)
	).rejects.toThrow(m.import_stripe_conflict());
	await expect(importCsvFile(second.id, stripe, { root })).rejects.toThrow(
		m.import_stripe_conflict()
	);
});

it('identifies HelloAsso accounts by slug, merges later updates and supports upload groups', async () => {
	const first = await csvAccount('helloasso', 'HelloAsso first', {
		upload_groups: ['helloasso-uploaders']
	});
	const second = await csvAccount('helloasso', 'HelloAsso second');
	await expect(importCsvFile(null, helloasso, { root })).rejects.toThrow(m.import_pick_account());

	const user = writer();
	const { key, identifiers } = await preview(first.id, helloasso, user);
	expect(identifiers).toEqual(['xxx']);
	const imported = await importCsvFile(first.id, helloasso, {
		root,
		user,
		confirm: 'save',
		confirmationKey: key
	});
	expect(imported.path).toMatch(
		/^accounts\/helloasso-first\/statements\/2026-12-22-[a-f0-9]{16}\.csv$/
	);
	expect((await readStoredAccountById(first.id, root))?.account.helloasso_slugs).toEqual(['xxx']);

	const uploader = session('comptes-readonly, helloasso-uploaders');
	expect(canUploadCsv(uploader, (await readStoredAccountById(first.id, root))!.account)).toBe(true);
	expect(canUploadCsv(uploader, (await readStoredAccountById(second.id, root))!.account)).toBe(
		false
	);

	const [header, ...rows] = helloasso.trim().split('\n');
	const refundedRow = rows[0].replace(';Payé;Non;;', ';Remboursé;Oui;24/12/2026;');
	const newer = [
		header,
		'201299999;103799999;10,00;25/12/2026 10:00:00;Payé;Non;;New;Payer;new@example.com;;;;;Event;Billetterie;Paiement unique;10,00;;;;;Carte bancaire;https://www.helloasso.com/associations/xxx/evenements/yyy/paiement-attestation/201299999;;;;;;FRA;',
		refundedRow
	].join('\n');
	await expect(importCsvFile(null, newer, { root, user: uploader })).resolves.toMatchObject({
		duplicate: false,
		added: 2,
		updated: 1,
		unchanged: 0,
		path: expect.stringContaining(`accounts/${first.id}/statements/2026-12-25-`)
	});

	await expect(updateAccount(second.id, { helloasso_slugs: [' XXX '] }, root)).rejects.toThrow(
		m.import_helloasso_conflict()
	);
	await expect(importCsvFile(second.id, helloasso, { root })).rejects.toThrow(
		m.import_helloasso_conflict()
	);
});

it('rejects an otherwise valid statement with neither a statement date nor transactions', async () => {
	const { id } = await csvAccount('sumup', 'SumUp');
	const [header] = sumup.split('\n');
	await expect(importCsvFile(id, header, { root })).rejects.toThrow(m.import_missing_date());
	expect(await readdir(statements(id))).toEqual([]);
});

it('requires a configured CSV format and rejects the wrong format in either direction', async () => {
	await expect(createAccount({ name: 'No format', source: 'csv' }, root)).rejects.toThrow(
		m.account_csv_format_required()
	);
	for (const [csv_format, content] of [
		['ccp', sumup],
		['sumup', ccp],
		['stripe', sumup],
		['ccp', stripe],
		['helloasso', stripe],
		['stripe', helloasso]
	] as const) {
		const { id } = await csvAccount(csv_format);
		await expect(importCsvFile(id, content, { root })).rejects.toThrow(m.import_wrong_format());
		expect(await readdir(statements(id))).toEqual([]);
	}
});

it('lists eligible accounts and enforces scoped upload access for explicit and Auto POSTs', async () => {
	const allowed = await csvAccount('sumup', 'Allowed', { upload_groups: ['uploaders'] });
	const blocked = await csvAccount('ccp', 'Blocked');
	await updateAccount(blocked.id, { ccp_account_number: '****1234' }, root);

	const user = session('comptes-readonly, uploaders');
	const accounts = await load({
		locals: { user },
		url: new URL('http://localhost/import')
	} as Parameters<typeof load>[0]);
	expect(accounts?.accounts).toEqual([{ id: allowed.id, name: 'Allowed', format: 'sumup' }]);
	expect(accounts?.selectedAccountId).toBe('');
	const before = vi.mocked(commitAll).mock.calls.length;
	for (const [id, content, uploader] of [
		[blocked.id, ccp, user],
		['', ccp, user],
		[allowed.id, sumup, session('comptes-readonly')],
		[blocked.id, ccp, session('comptes-readwrite')]
	] as const)
		expect((await post(id, content, uploader))?.status).toBe(403);
	expect(commitAll).toHaveBeenCalledTimes(before);
	expect(await readdir(statements(blocked.id))).toEqual([]);
	const { key } = await preview(allowed.id, sumup, writer());
	expect(
		(await post(allowed.id, sumup, user, { confirm: 'save', confirmation_key: key }))?.status
	).toBe(403);
	expect(await readdir(statements(allowed.id))).toEqual([]);
	expect(await post(allowed.id, sumup, user)).toMatchObject({ ok: true });
	expect((await readStoredAccountById(allowed.id, root))?.account.sumup_emails).toBeUndefined();
	expect(await post(blocked.id, ccp, writer())).toMatchObject({
		ok: true
	});
});

it('pins the first checkpoint from an upload-group import without saving identifiers or ignore flags', async () => {
	const { id } = await csvAccount('ccp', 'CCP', { upload_groups: ['uploaders'] });
	const user = session('comptes-readonly, uploaders');
	const first = await importCsvFile(id, ccp, { root, user });
	await importCsvFile(id, ccp.replace('02/10/2026', '03/10/2026'), { root, user });
	const stored = await readStoredAccountById(id, root);
	expect(stored).toMatchObject({
		reference_checkpoint: `statement:${path.basename(first.path!)}`,
		ignored_statement_checkpoints: []
	});
	expect(stored?.account.ccp_account_number).toBeUndefined();
});

it('denies unauthorized uploads before inspecting unsupported CSV content', async () => {
	await csvAccount('sumup', 'Allowed', { upload_groups: ['uploaders'] });
	const blocked = await csvAccount('ccp', 'Blocked');

	const user = session('comptes-readonly, uploaders');
	const reader = session('comptes-readonly');
	const unsupported = 'unsupported CSV';
	expect((await post('', unsupported, reader))?.status).toBe(403);
	expect((await post(blocked.id, unsupported, user))?.status).toBe(403);
	expect((await post('', unsupported, user))?.status).toBe(400);
});

it('scopes account-page import links, preselects requested accounts, and requires a CSV format', async () => {
	const allowed = await csvAccount('sumup', 'Allowed', { upload_groups: ['uploaders'] });
	const blocked = await csvAccount('ccp', 'Blocked');
	const user = session('comptes-readonly, uploaders');

	const allowedData = await loadAccount({
		locals: { user },
		params: { account_id: allowed.id },
		url: new URL(`http://localhost/accounts/${allowed.id}`)
	} as Parameters<typeof loadAccount>[0]);
	const blockedData = await loadAccount({
		locals: { user },
		params: { account_id: blocked.id },
		url: new URL(`http://localhost/accounts/${blocked.id}`)
	} as Parameters<typeof loadAccount>[0]);
	expect(allowedData?.canUploadCsv).toBe(true);
	expect(blockedData?.canUploadCsv).toBe(false);

	const layout = await loadLayout({
		locals: { user },
		url: new URL('http://localhost/')
	} as Parameters<typeof loadLayout>[0]);
	expect(layout?.canUploadStatements).toBe(true);

	const allowedHtml = render(AccountPage, {
		props: { data: { ...layout, ...allowedData }, form: null } as never
	}).body;
	const blockedHtml = render(AccountPage, {
		props: { data: { ...layout, ...blockedData }, form: null } as never
	}).body;
	expect(allowedHtml).toContain(`href="/import?account=${encodeURIComponent(allowed.id)}"`);
	expect(blockedHtml).not.toContain('href="/import');

	const preselected = await load({
		locals: { user },
		url: new URL(`http://localhost/import?account=${encodeURIComponent(allowed.id)}`)
	} as Parameters<typeof load>[0]);
	expect(preselected?.selectedAccountId).toBe(allowed.id);
	const importHtml = render(ImportPage, {
		props: { data: { ...layout, ...preselected }, form: null } as never
	}).body;
	expect(importHtml).toContain(`value="${allowed.id}" selected`);

	for (const query of [`account=${encodeURIComponent(blocked.id)}`, 'account=missing']) {
		const fallback = await load({
			locals: { user },
			url: new URL(`http://localhost/import?${query}`)
		} as Parameters<typeof load>[0]);
		expect(fallback?.selectedAccountId).toBe('');
	}

	expect(canUploadCsv(writer(), { ...allowed, csv_format: undefined })).toBe(false);
});

it('rejects ambiguous CCP dates on Auto, accepts an explicit date format, and persists it for cache rebuilds', async () => {
	const bank = await csvAccount('ccp', 'Bank', { ccp_account_number: '****1234' });
	const user = writer();
	const ambiguous = [
		'"Compte";"Compte";****1234;05/06/2026;;100.50',
		'03/04/2026;VIREMENT;VIR;TEST;03/04/2026;100.50'
	].join('\n');

	expect(await post(bank.id, ambiguous, user)).toMatchObject({
		status: 400,
		data: { error: m.import_date_format_ambiguous() }
	});
	expect(await post(bank.id, ambiguous, user, { date_format: 'invalid' })).toMatchObject({
		status: 400,
		data: { error: m.import_date_format_invalid() }
	});

	const imported = await post(bank.id, ambiguous, user, { date_format: 'mm/dd/yyyy' });
	expect(imported).toMatchObject({ ok: true, result: { transactions: 1, duplicate: false } });
	const fileName = path.basename((imported as { result: { path: string } }).result.path);
	expect((await readStoredAccountById(bank.id, root))?.statement_date_formats).toEqual({
		[fileName]: 'mm/dd/yyyy'
	});

	const accountPage = await loadAccount({
		locals: { user },
		params: { account_id: bank.id },
		url: new URL(`http://localhost/accounts/${bank.id}`)
	} as Parameters<typeof loadAccount>[0]);
	expect(accountPage?.account.current_balance_cents).toBe(10050);
	expect(accountPage?.account.current_balance_date).toBe('2026-05-06');
	expect(accountPage?.transactions).toMatchObject([{ date: '2026-03-04', amount_cents: 10050 }]);
});

it('uses auto-detection by default and omits statement_date_formats when auto-detection already picks the right format', async () => {
	const bank = await csvAccount('ccp', 'Auto Bank', { ccp_account_number: '****1234' });
	const user = writer();
	const isoExport = [
		'"Compte";"Compte";****1234;2026/09/28;;150.00',
		'2026/09/25;VIREMENT;VIR;ISO;2026/09/25;150.00'
	].join('\n');
	const imported = await post(bank.id, isoExport, user, { date_format: 'yyyy/mm/dd' });
	expect(imported).toMatchObject({ ok: true, result: { transactions: 1, duplicate: false } });
	expect((await readStoredAccountById(bank.id, root))?.statement_date_formats).toBeUndefined();

	const accountPage = await loadAccount({
		locals: { user },
		params: { account_id: bank.id },
		url: new URL(`http://localhost/accounts/${bank.id}`)
	} as Parameters<typeof loadAccount>[0]);
	expect(accountPage?.account.current_balance_cents).toBe(15000);
	expect(accountPage?.account.current_balance_date).toBe('2026-09-28');
	expect(accountPage?.transactions).toMatchObject([{ date: '2026-09-25', amount_cents: 15000 }]);
});

it('rejects a mismatched explicit CCP date format instead of committing partial transactions', async () => {
	const bank = await csvAccount('ccp', 'Mismatch Bank', { ccp_account_number: '****1234' });
	const user = writer();
	const partial = [
		'"Compte";"Compte";****1234;15/09/2026;;150,00',
		'05/09/2026;VIREMENT;VIR;FIRST;05/09/2026;100,00',
		'14/09/2026;VIREMENT;VIR;SECOND;14/09/2026;50,00'
	].join('\n');

	expect(await post(bank.id, partial, user, { date_format: 'mm/dd/yyyy' })).toMatchObject({
		status: 400,
		data: { error: m.import_date_format_invalid() }
	});
	expect(await readdir(statements(bank.id))).toEqual([]);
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

it('counts new, updated and unchanged transactions when importing overlapping Stripe exports', async () => {
	const account = await csvAccount('stripe', 'Stripe counts');
	await updateAccount(account.id, { stripe_descriptors: ['MYASSOCIATION'] }, root);
	const [header, ...rows] = stripe.trim().split('\n');
	const paid = rows.find((row) => row.startsWith('someLongId,'))!;
	const charge = (refunded: string, date: string) =>
		`someId2,20/11/2026 18:23,400,${refunded},eur,TRUE,400,${refunded},eur,,,"11,45",${date},MYASSOCIATION,Refunded,Payment complete.,0,otherId2,,,c@d.com,,`;
	const older = [header, charge('100', '21/11/2026 09:58')].join('\n');
	const newer = [header, paid, charge('400', '22/11/2026 09:58')].join('\n');
	expect(await importCsvFile(account.id, older, { root })).toMatchObject({
		added: 3,
		updated: 0,
		unchanged: 0
	});
	expect(await importCsvFile(account.id, newer, { root })).toMatchObject({
		added: 2,
		updated: 2,
		unchanged: 1
	});
	expect(await importCsvFile(account.id, `${older}\n`, { root })).toMatchObject({
		duplicate: false,
		added: 0,
		updated: 0,
		unchanged: 3
	});
});
