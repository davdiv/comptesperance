import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { m } from '#lib/paraglide/messages.js';
import { getSessionUser } from '#lib/server/auth.ts';
import { commitAll } from '#lib/server/git.ts';
import { ImportConfirmationRequired, importCsvFile } from '#lib/server/importer.ts';
import { createAccount, readStoredAccountById } from '#lib/server/repository.ts';
import { readStripeApiKey, STRIPE_API_VERSION, syncStripeAccount } from '#lib/server/stripe-api.ts';
import type { StripeSnapshot } from '#lib/server/csv/stripe-snapshot.ts';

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
	vi.stubEnv('AUTH_READWRITE_GROUP', 'comptes-readwrite');
	vi.clearAllMocks();
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

const writer = () =>
	getSessionUser({
		request: new Request('http://localhost/', {
			headers: { 'remote-user': 'someone', 'remote-groups': 'comptes-readwrite' }
		}),
		cookies: { get: () => '1' }
	} as unknown as Parameters<typeof getSessionUser>[0])!;

interface Api {
	account?: { id: string } | 403;
	charges?: StripeSnapshot['charges'];
	payouts?: StripeSnapshot['payouts'];
	refunds?: { id: string; charge: string }[];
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
		if (resource === 'account')
			return api.account === 403
				? json(
						{ error: { message: 'The provided key does not have the required permissions' } },
						403
					)
				: json(api.account ?? recorded.account);
		if (resource === 'charges') return page(api.charges ?? recorded.charges, url.searchParams);
		if (resource === 'payouts') return page(api.payouts ?? recorded.payouts, url.searchParams);
		if (resource === 'refunds') return page(api.refunds ?? [], url.searchParams);
		const charge = recorded.charges.find(({ id }) => resource === `charges/${id}`);
		return charge
			? json(charge)
			: json({ error: { message: `No such resource ${resource}` } }, 404);
	});
	return { fetch: fetch as unknown as typeof globalThis.fetch, requests };
}

async function stripeAccount(name = 'Stripe', stripe_account_id?: string) {
	return createAccount({ name, source: 'csv', csv_format: 'stripe', stripe_account_id }, root);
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

it('fetches every page, confirms the Stripe account and stores a JSON snapshot', async () => {
	const { id } = await stripeAccount();
	await writeKeys({ [id]: 'rk_test_1' });
	const api = stripeApi({});
	const user = writer();
	const options = { root, user, keysFile, fetch: api.fetch, now };

	const preview = await syncStripeAccount(id, options).catch((err) => err);
	expect(preview).toBeInstanceOf(ImportConfirmationRequired);
	expect(preview.preview.identifiers).toEqual(['acct_1Example', 'MYASSOCIATION']);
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
		stripe_account_id: 'acct_1Example',
		stripe_descriptors: ['MYASSOCIATION']
	});
	const charges = api.requests.filter(({ path }) => path === 'charges').slice(-3);
	expect(charges.map(({ params }) => params.get('starting_after'))).toEqual([
		null,
		'someOtherId',
		'someId1'
	]);
	expect(charges[0].params.getAll('expand[]')).toEqual([
		'data.balance_transaction',
		'data.customer',
		'data.refunds.data.balance_transaction'
	]);
	expect(charges[0].params.has('created[gte]')).toBe(false);
	expect(api.requests.some(({ path }) => path === 'refunds')).toBe(false);
	expect(api.requests.every(({ key }) => key === 'Bearer rk_test_1')).toBe(true);
	expect(vi.mocked(commitAll)).toHaveBeenCalledWith(root, `data: sync stripe api into ${id}`);
});

it('fetches from a week before the last sync, with older refunded charges, and stores nothing unchanged', async () => {
	const { id } = await stripeAccount();
	await writeKeys({ [id]: 'rk_test_1' });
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
	for (const resource of ['charges', 'payouts', 'refunds'])
		expect(api.requests.find(({ path }) => path === resource)?.params.get('created[gte]')).toBe(
			since
		);
	expect(api.requests.map(({ path }) => path)).toContain('charges/someId2');
});

it('rejects a key of another Stripe account and accounts without a key', async () => {
	const first = await stripeAccount('First', 'acct_1Example');
	const second = await stripeAccount('Second');
	await writeKeys({ [first.id]: 'rk_test_1', [second.id]: 'rk_test_2' });
	const firstApi = stripeApi({});
	await syncStripeAccount(first.id, { root, keysFile, fetch: firstApi.fetch, now });
	expect(firstApi.requests.every(({ key }) => key === 'Bearer rk_test_1')).toBe(true);

	await expect(
		syncStripeAccount(first.id, {
			root,
			keysFile,
			fetch: stripeApi({ account: { id: 'acct_other' } }).fetch,
			now
		})
	).rejects.toThrow(m.import_stripe_account_mismatch({ id: 'acct_other' }));
	const secondApi = stripeApi({ charges: [], payouts: [] });
	await expect(
		syncStripeAccount(second.id, { root, keysFile, fetch: secondApi.fetch, now })
	).rejects.toThrow(m.import_stripe_account_conflict());
	expect(secondApi.requests.every(({ key }) => key === 'Bearer rk_test_2')).toBe(true);

	await writeKeys({ [first.id]: 'rk_test_1' });
	await expect(syncStripeAccount(second.id, { root, keysFile, now })).rejects.toThrow(
		m.stripe_key_missing()
	);
});

it('syncs with a key that cannot read its account and reports Stripe errors', async () => {
	const { id } = await stripeAccount();
	await writeKeys({ [id]: 'rk_test_1' });
	await expect(
		syncStripeAccount(id, { root, keysFile, fetch: stripeApi({ account: 403 }).fetch, now })
	).resolves.toMatchObject({ added: 12 });
	expect((await readStoredAccountById(id, root))?.account.stripe_account_id).toBeUndefined();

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
	await writeKeys({ [id]: 'rk_test_1' });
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
