import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { m } from '#lib/paraglide/messages.js';
import type { SessionUser } from '#lib/server/auth.ts';
import { getEnv } from '#lib/server/env.ts';
import { importCsvFile } from '#lib/server/importer.ts';
import { readStoredAccountById } from '#lib/server/repository.ts';
import { listCsvStatements } from '#lib/server/statement-checkpoints.ts';
import { readTextFile } from '#lib/server/store.ts';
import {
	STRIPE_SNAPSHOT_VERSION,
	type StripeApiCharge,
	type StripeApiPayout,
	type StripeSnapshot
} from '#lib/server/csv/stripe-snapshot.ts';

const STRIPE_API = 'https://api.stripe.com/v1';
/** Pinned so that response shapes do not depend on the Stripe account's default version. */
export const STRIPE_API_VERSION = '2024-06-20';
/** Each sync refetches this window before the previous sync, to catch late captures and payout failures. */
const SYNC_OVERLAP_SECONDS = 7 * 24 * 60 * 60;
const CHARGE_EXPANSIONS = ['balance_transaction', 'customer', 'refunds.data.balance_transaction'];

type Params = [string, string][];

export class StripeApiError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(m.stripe_api_error({ message }));
	}
}

/** The Stripe API key of an account, read from the `STRIPE_API_KEYS_FILE` JSON object `{ accountId: key }`. */
export async function readStripeApiKey(
	accountId: string,
	file = getEnv().stripeApiKeysFile
): Promise<string | null> {
	if (!file) return null;
	let keys: unknown;
	try {
		keys = JSON.parse(await readFile(path.resolve(file), 'utf8'));
	} catch (err) {
		throw new Error(m.stripe_keys_file_invalid(), { cause: err });
	}
	if (!keys || typeof keys !== 'object' || Array.isArray(keys))
		throw new Error(m.stripe_keys_file_invalid());
	const key = (keys as Record<string, unknown>)[accountId];
	return typeof key === 'string' && key.trim() ? key.trim() : null;
}

export class StripeClient {
	constructor(
		private readonly key: string,
		private readonly fetchImpl: typeof fetch = fetch
	) {}

	async get<T>(resource: string, params: Params = []): Promise<T> {
		const url = new URL(`${STRIPE_API}/${resource}`);
		for (const [name, value] of params) url.searchParams.append(name, value);
		const response = await this.fetchImpl(url, {
			headers: { Authorization: `Bearer ${this.key}`, 'Stripe-Version': STRIPE_API_VERSION }
		});
		const body = await response.json().catch(() => null);
		if (!response.ok)
			throw new StripeApiError(
				response.status,
				body?.error?.message || `${response.status} ${response.statusText}`
			);
		return body as T;
	}

	/** Every object of a list endpoint, following `has_more` pages. */
	async list<T extends { id: string }>(resource: string, params: Params = []): Promise<T[]> {
		const items: T[] = [];
		let after: string | undefined;
		do {
			const page = await this.get<{ data: T[]; has_more: boolean }>(resource, [
				...params,
				['limit', '100'],
				...(after ? ([['starting_after', after]] as Params) : [])
			]);
			items.push(...page.data);
			after = page.has_more ? page.data.at(-1)?.id : undefined;
		} while (after);
		return items;
	}

	/** The key's Stripe account, or null when a restricted key may not read it. */
	async account(): Promise<{ id: string } | null> {
		try {
			const { id } = await this.get<{ id: string }>('account');
			return { id };
		} catch (err) {
			if (err instanceof StripeApiError && err.status === 403) return null;
			throw err;
		}
	}
}

/** Charges, with their fees and refunds, and payouts created since `since`, or all of them when null. */
export async function fetchStripeSnapshot(
	client: StripeClient,
	since: number | null,
	now = new Date()
): Promise<StripeSnapshot> {
	const created: Params = since === null ? [] : [['created[gte]', String(since)]];
	const expand = (prefix: string) =>
		CHARGE_EXPANSIONS.map((field) => ['expand[]', prefix + field] as [string, string]);
	const [account, charges, payouts, refunds] = await Promise.all([
		client.account(),
		client.list<StripeApiCharge>('charges', [...created, ...expand('data.')]),
		client.list<StripeApiPayout>('payouts', [...created, ['expand[]', 'data.destination']]),
		since === null
			? []
			: client.list<{ id: string; charge?: string | { id: string } | null }>('refunds', created)
	]);
	const fetched = new Set(charges.map(({ id }) => id));
	const refundedCharges = new Set(
		refunds
			.map(({ charge }) => (typeof charge === 'string' ? charge : charge?.id))
			.filter((id): id is string => !!id && !fetched.has(id))
	);
	for (const id of refundedCharges)
		charges.push(
			await client.get<StripeApiCharge>(`charges/${encodeURIComponent(id)}`, expand(''))
		);
	return {
		stripe_snapshot: STRIPE_SNAPSHOT_VERSION,
		fetched_at: Math.floor(now.getTime() / 1000),
		since,
		account,
		charges,
		payouts
	};
}

/** Start of the next sync: the previous sync time minus the overlap, or null before the first sync. */
export async function nextSyncStart(accountDir: string): Promise<number | null> {
	let latest: number | null = null;
	for (const file of await listCsvStatements(accountDir)) {
		if (!file.toLowerCase().endsWith('.json')) continue;
		try {
			const snapshot = JSON.parse(
				await readTextFile(path.join(accountDir, 'statements', file))
			) as Partial<StripeSnapshot>;
			if (snapshot.stripe_snapshot !== STRIPE_SNAPSHOT_VERSION) continue;
			const start = snapshot.fetched_at;
			if (typeof start === 'number' && (latest === null || start > latest)) latest = start;
		} catch {
			continue;
		}
	}
	return latest === null ? null : latest - SYNC_OVERLAP_SECONDS;
}

export interface StripeSyncOptions {
	root?: string;
	user?: SessionUser;
	confirm?: 'save' | 'import';
	confirmationKey?: string;
	keysFile?: string | null;
	fetch?: typeof fetch;
	now?: Date;
}

/**
 * Fetches what changed in a Stripe account through the API and stores it as a statement snapshot,
 * like an imported export. Nothing is stored when the ledger already has every fetched row.
 */
export async function syncStripeAccount(accountId: string, options: StripeSyncOptions = {}) {
	const stored = await readStoredAccountById(accountId, options.root);
	if (!stored || stored.account.source !== 'csv') throw new Error(m.import_invalid_account());
	if (stored.account.csv_format !== 'stripe') throw new Error(m.import_wrong_format());
	const key = await readStripeApiKey(
		accountId,
		options.keysFile === undefined ? getEnv().stripeApiKeysFile : options.keysFile
	);
	if (!key) throw new Error(m.stripe_key_missing());
	const client = new StripeClient(key, options.fetch);
	const snapshot = await fetchStripeSnapshot(client, await nextSyncStart(stored.dir), options.now);
	return importCsvFile(accountId, `${JSON.stringify(snapshot, null, '\t')}\n`, {
		root: options.root,
		user: options.user,
		confirm: options.confirm,
		confirmationKey: options.confirmationKey,
		confirmationScope: 'stripe-api',
		skipUnchanged: true
	});
}
