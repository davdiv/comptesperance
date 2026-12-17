import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { m } from '#lib/paraglide/messages.js';
import { canSyncStripe, type SessionUser } from '#lib/server/auth.ts';
import { error } from '@sveltejs/kit';
import { getEnv } from '#lib/server/env.ts';
import { importCsvFile } from '#lib/server/importer.ts';
import { readStoredAccountById } from '#lib/server/repository.ts';
import { listCsvStatements } from '#lib/server/statement-checkpoints.ts';
import { readTextFile, safeJoin } from '#lib/server/store.ts';
import {
	STRIPE_SNAPSHOT_VERSION,
	type StripeApiCharge,
	type StripeApiPayout,
	type StripeSnapshot
} from '#lib/server/csv/stripe-snapshot.ts';

const STRIPE_API = 'https://api.stripe.com/v1';
/** Pinned so that response shapes do not depend on the Stripe account's default version. */
/** The first version whose payouts have `trace_id`, the bank reference matched to bank credits. */
export const STRIPE_API_VERSION = '2024-11-20.acacia';
/** Each sync refetches this window before the previous sync, to catch late captures and payout failures. */
const SYNC_OVERLAP_SECONDS = 7 * 24 * 60 * 60;
const CHARGE_EXPANSIONS = [
	'balance_transaction',
	'customer',
	'payment_intent',
	'refunds.data.balance_transaction'
];

type Params = [string, string][];

export class StripeApiError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(m.stripe_api_error({ message }));
	}
}

/** A Stripe API key, read from the `STRIPE_API_KEYS_FILE` JSON object `{ name: key }`. */
export async function readStripeApiKey(
	name: string,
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
	const key = (keys as Record<string, unknown>)[name];
	return typeof key === 'string' && key.trim() ? key.trim() : null;
}

/** Whether the keys file has the named key; an unreadable file counts as none. */
export function hasStripeApiKey(name: string): Promise<boolean> {
	return readStripeApiKey(name).then(Boolean, () => false);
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
}

/** Charges created since `since`, with their fees and refunds, and payouts arrived since then; everything when null. */
export async function fetchStripeSnapshot(
	client: StripeClient,
	since: number | null,
	now = new Date(),
	livemode = false
): Promise<StripeSnapshot> {
	const created: Params = since === null ? [] : [['created[gte]', String(since)]];
	const expand = (prefix: string) =>
		CHARGE_EXPANSIONS.map((field) => ['expand[]', prefix + field] as [string, string]);
	const [charges, payouts, refunds] = await Promise.all([
		client.list<StripeApiCharge>('charges', [...created, ...expand('data.')]),
		// By arrival date, so that a payout failing after it arrived is refetched.
		client.list<StripeApiPayout>('payouts', [
			...(since === null ? [] : ([['arrival_date[gte]', String(since)]] as Params)),
			['expand[]', 'data.destination']
		]),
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
	for (const charge of charges)
		if (charge.refunds?.has_more)
			charge.refunds = {
				data: await client.list<NonNullable<StripeApiCharge['refunds']>['data'][number]>(
					'refunds',
					[
						['charge', charge.id],
						['expand[]', 'data.balance_transaction']
					]
				),
				has_more: false
			};
	return {
		stripe_snapshot: STRIPE_SNAPSHOT_VERSION,
		fetched_at: Math.floor(now.getTime() / 1000),
		livemode,
		since,
		charges,
		payouts
	};
}

/** Start of the next sync: the previous sync time in the same mode minus the overlap, or null before the first one. */
export async function nextSyncStart(accountDir: string, livemode: boolean): Promise<number | null> {
	let latest: number | null = null;
	for (const file of await listCsvStatements(accountDir)) {
		if (!file.toLowerCase().endsWith('.json')) continue;
		try {
			const snapshot = JSON.parse(
				await readTextFile(safeJoin(accountDir, 'statements', file))
			) as Partial<StripeSnapshot>;
			if (snapshot.stripe_snapshot !== STRIPE_SNAPSHOT_VERSION) continue;
			if ((snapshot.livemode ?? false) !== livemode) continue;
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
	if (options.user && !canSyncStripe(options.user, stored.account))
		error(403, m.import_forbidden());
	const keyName = stored.account.stripe_key_name?.trim();
	const key =
		keyName &&
		(await readStripeApiKey(
			keyName,
			options.keysFile === undefined ? getEnv().stripeApiKeysFile : options.keysFile
		));
	if (!key) throw new Error(m.stripe_key_missing());
	const client = new StripeClient(key, options.fetch);
	const livemode = !/^[a-z]+_test_/.test(key);
	const since = await nextSyncStart(stored.dir, livemode);
	const snapshot = await fetchStripeSnapshot(client, since, options.now, livemode);
	return importCsvFile(accountId, `${JSON.stringify(snapshot, null, '\t')}\n`, {
		root: options.root,
		user: options.user,
		confirm: options.confirm,
		confirmationKey: options.confirmationKey,
		confirmationScope: 'stripe-api',
		skipUnchanged: true,
		stripeSnapshot: true
	});
}
