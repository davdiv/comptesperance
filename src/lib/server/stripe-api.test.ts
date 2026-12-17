import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { m } from '#lib/paraglide/messages.js';
import { getSessionUser } from '#lib/server/auth.ts';
import { commitAll } from '#lib/server/git.ts';
import { ImportConfirmationRequired, importCsvFile } from '#lib/server/importer.ts';
import { createAccount, readStoredAccountById } from '#lib/server/repository.ts';
import {
	fetchStripeSnapshot,
	readStripeApiKey,
	STRIPE_API_VERSION,
	StripeClient,
	syncStripeAccount
} from '#lib/server/stripe-api.ts';
import { parseStripeSnapshot } from '#lib/server/csv/stripe-snapshot.ts';
import type { StripeSnapshot } from '#lib/server/csv/stripe-snapshot.ts';
import { render } from 'svelte/server';
import { load as loadLayout } from '../../routes/+layout.server';
import { actions, load } from '../../routes/accounts/[account_id]/+page.server';
import AccountPage from '../../routes/accounts/[account_id]/+page.svelte';

vi.mock('#lib/server/git.ts', () => ({
	commitAll: vi.fn().mockResolvedValue(true),
	git: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
	ensureGitRepo: vi.fn(),
	latestCommitDate: vi.fn().mockResolvedValue(null),
	statusFingerprint: vi.fn(async (dir: string) => dir)
}));

/** Recorded API objects, the same charges and payouts as the CSV samples. */
const recorded: StripeSnapshot = JSON.parse(
	readFileSync(new URL('./csv/testdata/stripe-snapshot-sample.json', import.meta.url), 'utf8')
);
const stripeCsv = readFileSync(
	new URL('./csv/testdata/stripe-sample.csv', import.meta.url),
	'utf8'
);
const now = new Date(recorded.fetched_at * 1000);
const DAY = 24 * 60 * 60;

let root: string;
let keysFile: string;
beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'comptesperance-stripe-api-'));
	keysFile = path.join(root, 'stripe-keys.json');
	vi.stubEnv('TZ', 'Europe/Paris');
	vi.stubEnv('AUTH_DISABLED', 'false');
	vi.stubEnv('AUTH_READONLY_GROUP', 'comptes-readonly');
	vi.stubEnv('AUTH_READWRITE_GROUP', 'comptes-readwrite');
	vi.clearAllMocks();
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

const session = (groups: string, editMode?: string) =>
	getSessionUser({
		request: new Request('http://localhost/', {
			headers: { 'remote-user': 'someone', 'remote-groups': groups }
		}),
		cookies: { get: () => editMode }
	} as unknown as Parameters<typeof getSessionUser>[0])!;
const writer = () => session('comptes-readwrite', '1');

interface Api {
	charges?: StripeSnapshot['charges'];
	payouts?: StripeSnapshot['payouts'];
	refunds?: { id: string; charge: string; [field: string]: unknown }[];
}

/** A fetch answering like the Stripe API, two objects per page, and recording every request. */
function stripeApi(api: Api) {
	const requests: { path: string; params: URLSearchParams; key: string | null }[] = [];
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
	const page = <T extends { id: string }>(items: T[], params: URLSearchParams) => {
		const after = params.get('starting_after');
		const start = after ? items.findIndex(({ id }) => id === after) + 1 : 0;
		return json({
			object: 'list',
			data: items.slice(start, start + 2),
			has_more: start + 2 < items.length
		});
	};
	const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		expect(headers.get('stripe-version')).toBe(STRIPE_API_VERSION);
		const resource = url.pathname.replace('/v1/', '');
		requests.push({ path: resource, params: url.searchParams, key: headers.get('authorization') });
		if (resource === 'charges') return page(api.charges ?? recorded.charges, url.searchParams);
		if (resource === 'payouts') return page(api.payouts ?? recorded.payouts, url.searchParams);
		if (resource === 'refunds') {
			const charge = url.searchParams.get('charge');
			const refunds = (api.refunds ?? []).filter((refund) => !charge || refund.charge === charge);
			return page(refunds, url.searchParams);
		}
		const charge = recorded.charges.find(({ id }) => resource === `charges/${id}`);
		return charge
			? json(charge)
			: json({ error: { message: `No such resource ${resource}` } }, 404);
	});
	return { fetch: fetch as unknown as typeof globalThis.fetch, requests };
}

async function stripeAccount(name = 'Stripe', keyName: string | null = 'main') {
	return createAccount(
		{ name, source: 'csv', csv_format: 'stripe', stripe_key_name: keyName ?? undefined },
		root
	);
}

async function writeKeys(keys: Record<string, string>) {
	await writeFile(keysFile, JSON.stringify(keys));
}

it('reads one key per account from the keys file', async () => {
	await expect(readStripeApiKey('stripe', null)).resolves.toBeNull();
	await writeKeys({ stripe: ' rk_test_1 ', other: '' });
	await expect(readStripeApiKey('stripe', keysFile)).resolves.toBe('rk_test_1');
	await expect(readStripeApiKey('other', keysFile)).resolves.toBeNull();
	await expect(readStripeApiKey('missing', keysFile)).resolves.toBeNull();
	await writeFile(keysFile, '["rk_test_1"]');
	await expect(readStripeApiKey('stripe', keysFile)).rejects.toThrow(m.stripe_keys_file_invalid());
	await expect(readStripeApiKey('stripe', path.join(root, 'none.json'))).rejects.toThrow(
		m.stripe_keys_file_invalid()
	);
});

it('fetches every page, confirms new descriptors and stores a JSON snapshot', async () => {
	const { id } = await stripeAccount();
	await writeKeys({ main: 'rk_test_1' });
	const api = stripeApi({});
	const user = writer();
	const options = { root, user, keysFile, fetch: api.fetch, now };

	const preview = await syncStripeAccount(id, options).catch((err) => err);
	expect(preview).toBeInstanceOf(ImportConfirmationRequired);
	expect(preview.preview.identifiers).toEqual(['MYASSOCIATION']);
	expect(await readdir(path.join(root, 'accounts', id, 'statements')).catch(() => [])).toEqual([]);

	const result = await syncStripeAccount(id, {
		...options,
		confirm: 'save',
		confirmationKey: preview.preview.key
	});
	expect(result).toMatchObject({ added: 12, updated: 0, unchanged: 0, duplicate: false });
	expect(result.path).toMatch(
		new RegExp(`^accounts/${id}/statements/2026-12-15T223000-[a-f0-9]{16}\\.json$`)
	);
	expect((await readStoredAccountById(id, root))?.account).toMatchObject({
		stripe_key_name: 'main',
		stripe_descriptors: ['MYASSOCIATION']
	});
	expect(new Set(api.requests.map(({ path }) => path))).toEqual(new Set(['charges', 'payouts']));
	const charges = api.requests.filter(({ path }) => path === 'charges').slice(-3);
	expect(charges.map(({ params }) => params.get('starting_after'))).toEqual([
		null,
		'someOtherId',
		'someId1'
	]);
	expect(charges[0].params.getAll('expand[]')).toEqual([
		'data.balance_transaction',
		'data.customer',
		'data.payment_intent',
		'data.refunds.data.balance_transaction'
	]);
	expect(charges[0].params.has('created[gte]')).toBe(false);
	expect(api.requests.some(({ path }) => path === 'refunds')).toBe(false);
	expect(api.requests.every(({ key }) => key === 'Bearer rk_test_1')).toBe(true);
	expect(vi.mocked(commitAll)).toHaveBeenCalledWith(root, `data: sync stripe api into ${id}`);
});

it('fetches from a week before the last sync, with older refunded charges, and stores nothing unchanged', async () => {
	const { id } = await stripeAccount();
	await writeKeys({ main: 'rk_test_1' });
	await syncStripeAccount(id, { root, keysFile, fetch: stripeApi({}).fetch, now });
	vi.mocked(commitAll).mockClear();

	const recent = recorded.charges.filter(({ created }) => created >= recorded.fetched_at - 7 * DAY);
	const api = stripeApi({
		charges: recent,
		payouts: [],
		refunds: [{ id: 're_someId2', charge: 'someId2' }]
	});
	const later = new Date(now.getTime() + DAY * 1000);
	const result = await syncStripeAccount(id, { root, keysFile, fetch: api.fetch, now: later });
	expect(result).toMatchObject({ path: null, added: 0, updated: 0, unchanged: 9 });
	expect(vi.mocked(commitAll)).not.toHaveBeenCalled();
	const since = String(recorded.fetched_at - 7 * DAY);
	const param = (resource: string, name: string) =>
		api.requests.find(({ path }) => path === resource)?.params.get(name);
	expect(param('charges', 'created[gte]')).toBe(since);
	expect(param('refunds', 'created[gte]')).toBe(since);
	expect(param('payouts', 'arrival_date[gte]')).toBe(since);
	expect(param('payouts', 'created[gte]')).toBeNull();
	expect(api.requests.map(({ path }) => path)).toContain('charges/someId2');
});

it('fetches everything again when the only earlier snapshots are version 1', async () => {
	const { id } = await stripeAccount();
	await writeKeys({ main: 'rk_test_1' });
	await mkdir(path.join(root, 'accounts', id, 'statements'), { recursive: true });
	await writeFile(
		path.join(root, 'accounts', id, 'statements', '2026-12-14T000000-0123456789abcdef.json'),
		JSON.stringify({ ...recorded, stripe_snapshot: 1 })
	);
	const api = stripeApi({});
	await syncStripeAccount(id, { root, keysFile, fetch: api.fetch, now });
	const charges = api.requests.find(({ path }) => path === 'charges');
	expect(charges?.params.get('created[gte]')).toBeNull();
});

it('fetches everything again when the key changes between test and live mode', async () => {
	const { id } = await stripeAccount();
	await writeKeys({ main: 'rk_test_1' });
	await syncStripeAccount(id, { root, keysFile, fetch: stripeApi({}).fetch, now });

	await writeKeys({ main: 'rk_live_1' });
	const later = new Date(now.getTime() + DAY * 1000);
	const api = stripeApi({});
	await syncStripeAccount(id, { root, keysFile, fetch: api.fetch, now: later });
	const charges = api.requests.find(({ path }) => path === 'charges');
	expect(charges?.params.get('created[gte]')).toBeNull();
	expect(api.requests.map(({ path }) => path)).not.toContain('refunds');
});

it('uses the key named in the account settings and rejects accounts without a key', async () => {
	const first = await stripeAccount('First', 'association');
	const second = await stripeAccount('Second', 'shop');
	const unnamed = await stripeAccount('Unnamed', null);
	await writeKeys({ association: 'rk_test_1', shop: 'rk_test_2', [unnamed.id]: 'rk_test_3' });
	for (const [{ id }, key] of [
		[first, 'rk_test_1'],
		[second, 'rk_test_2']
	] as const) {
		const api = stripeApi({ charges: [], payouts: [] });
		await syncStripeAccount(id, { root, keysFile, fetch: api.fetch, now });
		expect(api.requests.every((request) => request.key === `Bearer ${key}`)).toBe(true);
	}
	const api = stripeApi({});
	await expect(
		syncStripeAccount(unnamed.id, { root, keysFile, fetch: api.fetch, now })
	).rejects.toThrow(m.stripe_key_missing());
	await writeKeys({ shop: 'rk_test_2' });
	await expect(
		syncStripeAccount(first.id, { root, keysFile, fetch: api.fetch, now })
	).rejects.toThrow(m.stripe_key_missing());
	expect(api.requests).toEqual([]);
});

it('lets members of the sync groups sync without edit mode, without saving descriptors', async () => {
	const { id } = await createAccount(
		{
			name: 'Stripe',
			source: 'csv',
			csv_format: 'stripe',
			stripe_key_name: 'main',
			stripe_sync_groups: ['syncers'],
			upload_groups: ['uploaders']
		},
		root
	);
	await writeKeys({ main: 'rk_test_1' });
	const api = stripeApi({});
	const options = { root, keysFile, fetch: api.fetch, now };
	for (const user of [session('comptes-readonly, uploaders'), session('comptes-readwrite')])
		await expect(syncStripeAccount(id, { ...options, user })).rejects.toMatchObject({
			status: 403
		});
	expect(api.requests).toEqual([]);

	const user = session('comptes-readonly, syncers');
	await expect(
		syncStripeAccount(id, { ...options, user, confirm: 'save', confirmationKey: 'x' })
	).rejects.toMatchObject({ status: 403 });
	const result = await syncStripeAccount(id, { ...options, user });
	expect(result).toMatchObject({ added: 12, updated: 0, unchanged: 0 });
	expect((await readStoredAccountById(id, root))?.account.stripe_descriptors).toBeUndefined();
	await expect(
		importCsvFile(id, stripeCsv, { root, user, dateFormat: undefined })
	).rejects.toMatchObject({ status: 403 });
});

it('refuses snapshots uploaded as a statement, as they set where the next sync starts', async () => {
	const { id } = await stripeAccount();
	const snapshot = JSON.stringify({ ...recorded, fetched_at: recorded.fetched_at + 365 * DAY });
	await expect(importCsvFile(id, snapshot, { root })).rejects.toThrow(m.import_unsupported());
	await expect(importCsvFile(null, snapshot, { root })).rejects.toThrow(m.import_unsupported());
});

it('fetches every refund page of charges converted to EUR', async () => {
	const charges = structuredClone(recorded.charges);
	const [charge] = charges;
	const refund = (id: string, status = 'succeeded') => ({
		id,
		charge: charge.id,
		amount: 1100,
		created: charge.created,
		status,
		balance_transaction: { id: `txn_${id}`, amount: -1000, fee: 0, currency: 'eur' }
	});
	Object.assign(charge, { currency: 'usd', amount: 11000, amount_refunded: 3300 });
	charge.refunds = { data: [refund('re_1')], has_more: true };
	const api = stripeApi({
		charges,
		refunds: [refund('re_1'), refund('re_2'), refund('re_3', 'failed'), refund('re_4')]
	});
	const snapshot = await fetchStripeSnapshot(new StripeClient('rk_test_1', api.fetch), null, now);
	expect(snapshot.charges[0].refunds).toMatchObject({ has_more: false });
	expect(snapshot.charges[0].refunds?.data).toHaveLength(4);
	const rows = parseStripeSnapshot(JSON.stringify(snapshot)).transactions;
	expect(rows.find(({ id }) => id === `${charge.id}:refund`)).toMatchObject({
		amount_cents: -3000
	});
});

it('reports Stripe errors', async () => {
	const { id } = await stripeAccount();
	await writeKeys({ main: 'rk_test_1' });
	const failing = (async () =>
		new Response(JSON.stringify({ error: { message: 'Invalid API Key provided' } }), {
			status: 401
		})) as unknown as typeof fetch;
	await expect(syncStripeAccount(id, { root, keysFile, fetch: failing, now })).rejects.toThrow(
		m.stripe_api_error({ message: 'Invalid API Key provided' })
	);
});

it('keeps the ids of rows imported from a payments export', async () => {
	const { id } = await stripeAccount();
	await writeKeys({ main: 'rk_test_1' });
	await importCsvFile(id, stripeCsv, { root });
	const result = await syncStripeAccount(id, {
		root,
		keysFile,
		fetch: stripeApi({ payouts: [] }).fetch,
		now
	});
	expect(result).toMatchObject({ added: 0, transactions: 10 });
	expect(result.updated + result.unchanged).toBe(10);
});

it('syncs from the account page, for writers and sync groups', async () => {
	vi.stubEnv('DATA_REPO_PATH', root);
	vi.stubEnv('CACHE_DB_PATH', path.join(root, 'cache.sqlite'));
	vi.stubEnv('AUTH_READONLY_GROUP', 'comptes-readonly');
	vi.stubEnv('STRIPE_API_KEYS_FILE', keysFile);
	vi.stubGlobal('fetch', stripeApi({}).fetch);
	try {
		const { id } = await createAccount(
			{
				name: 'Stripe',
				source: 'csv',
				csv_format: 'stripe',
				stripe_key_name: 'main',
				stripe_sync_groups: ['syncers']
			},
			root
		);
		const other = await stripeAccount('Without key', null);
		await writeKeys({ main: 'rk_test_1' });
		const user = writer();
		const page = async (account = id, form: unknown = null, viewer = user) => {
			const data = await load({
				locals: { user: viewer },
				params: { account_id: account },
				url: new URL(`http://localhost/accounts/${account}`)
			} as Parameters<typeof load>[0]);
			const layout = await loadLayout({
				locals: { user: viewer },
				url: new URL('http://localhost/')
			} as Parameters<typeof loadLayout>[0]);
			return {
				data,
				html: render(AccountPage, { props: { data: { ...layout, ...data }, form } as never }).body
			};
		};
		const sync = (fields: Record<string, string> = {}, viewer = user) => {
			const body = new FormData();
			for (const [name, value] of Object.entries(fields)) body.set(name, value);
			return actions.stripe_sync({
				request: new Request('http://localhost/', { method: 'POST', body }),
				locals: { user: viewer },
				params: { account_id: id }
			} as never) as Promise<{
				sync?: Awaited<ReturnType<typeof syncStripeAccount>>;
				syncConfirmation?: ImportConfirmationRequired['preview'];
			}>;
		};

		const initial = await page();
		expect(initial.data?.stripeSync).toEqual({ keyConfigured: true, keyName: 'main' });
		expect(initial.html).toContain('action="?/stripe_sync"');
		const missing = await page(other.id);
		expect(missing.data?.stripeSync).toEqual({ keyConfigured: false, keyName: undefined });
		expect(missing.html).toContain(m.stripe_key_not_configured());
		expect(missing.html).not.toContain('action="?/stripe_sync"');
		const reader = session('comptes-readonly');
		expect((await page(id, null, reader)).data?.stripeSync).toBeUndefined();
		await expect(sync({}, reader)).rejects.toMatchObject({ status: 403 });
		const member = session('comptes-readonly, syncers');
		const memberPage = await page(id, null, member);
		expect(memberPage.data?.stripeSync).toEqual({ keyConfigured: true, keyName: 'main' });
		expect(memberPage.data?.csvSettings).toBeUndefined();
		expect(memberPage.html).toContain('action="?/stripe_sync"');

		const preview = await sync();
		expect(preview.syncConfirmation).toMatchObject({
			identifiers: ['MYASSOCIATION']
		});
		const confirming = await page(id, preview);
		expect(confirming.html).toContain(preview.syncConfirmation!.key);
		expect(confirming.html).toContain(m.stripe_sync_confirm_only());

		const saved = await sync({ confirm: 'save', confirmation_key: preview.syncConfirmation!.key });
		expect(saved.sync).toMatchObject({ added: 12, updated: 0, unchanged: 0 });
		const synced = await page(id, saved);

		expect(synced.html).toContain(m.import_success({ added: 12, updated: 0, unchanged: 0 }));

		const again = await sync({}, member);
		expect(again.sync).toMatchObject({ path: null, unchanged: 12 });
		expect((await page(id, again)).html).toContain(m.stripe_sync_up_to_date({ unchanged: 12 }));
	} finally {
		vi.unstubAllGlobals();
	}
});
