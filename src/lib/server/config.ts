import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AppConfig, Category, DataConfig, PaymentMode } from '#lib/types.ts';
import { commitWithProjectOutputs, withRepoWriteLock } from '#lib/server/project-outputs.ts';
import { getEnv } from './env';
import { loadLedger } from './ledger';
import { pathExists, readJsonFile, writeJsonFile } from './store';

const defaults: DataConfig = {
	rules: [],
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
const files = {
	rules: 'rules.json',
	app: 'app.json',
	categories: 'categories.json',
	paymentModes: 'payment-modes.json'
};

const initializations = new Map<string, Promise<void>>();

export async function ensureConfig(root: string): Promise<void> {
	const existing = initializations.get(root);
	if (existing) return existing;
	const pending = initializeConfig(root).finally(() => initializations.delete(root));
	initializations.set(root, pending);
	return pending;
}

async function initializeConfig(root: string): Promise<void> {
	const changed = await withRepoWriteLock(root, async () => {
		let wrote = false;
		for (const key of ['app', 'categories', 'paymentModes', 'rules'] as const) {
			const file = path.join(root, 'config', files[key]);
			if (!(await pathExists(file))) {
				await writeJsonFile(file, defaults[key]);
				wrote = true;
			}
		}
		return wrote;
	});
	if (changed) await commitWithProjectOutputs(root, 'data: initialize configuration');
}

export async function readConfig(
	root = getEnv().dataRepoPath,
	initialize = true
): Promise<DataConfig> {
	if (initialize) await ensureConfig(root);
	return {
		rules: await readJsonFile(path.join(root, 'config/rules.json'), defaults.rules),
		app: await readJsonFile<AppConfig>(path.join(root, 'config/app.json'), defaults.app),
		categories: await readJsonFile<Category[]>(
			path.join(root, 'config/categories.json'),
			defaults.categories
		),
		paymentModes: await readJsonFile<PaymentMode[]>(
			path.join(root, 'config/payment-modes.json'),
			defaults.paymentModes
		)
	};
}

export async function saveAppName(name: string, root = getEnv().dataRepoPath): Promise<void> {
	if (!name.trim()) throw new Error('config_invalid');
	await withRepoWriteLock(root, () =>
		writeJsonFile(path.join(root, 'config/app.json'), { name: name.trim() })
	);
	await commitWithProjectOutputs(root, 'data: update app name');
}

async function isUsed(
	root: string,
	field: 'category_id' | 'payment_mode_id',
	id: string,
	config: DataConfig
): Promise<boolean> {
	if (config.rules.some((rule) => rule.set[field] === id)) return true;
	const ledger = await loadLedger(root, { config });
	if (field === 'category_id' && ledger.projects.some((project) => project.budgets?.[id]))
		return true;
	if (ledger.transactions.some((tx) => tx[field] === id)) return true;
	return ledger.accounts.some((file) =>
		Object.values(file.annotations ?? {}).some((annotation) => annotation[field] === id)
	);
}

export async function mutateConfig(
	collection: 'categories' | 'paymentModes',
	input: { id?: string; name?: string; kind?: string; archived?: boolean; remove?: boolean },
	root = getEnv().dataRepoPath
): Promise<void> {
	const config = await readConfig(root);
	const entries = config[collection];
	const current = input.id ? entries.find((entry) => entry.id === input.id) : undefined;
	if (input.id && !current) throw new Error('config_invalid');
	if (input.remove) {
		if (!current) throw new Error('config_invalid');
		if (
			await isUsed(
				root,
				collection === 'categories' ? 'category_id' : 'payment_mode_id',
				current.id,
				config
			)
		)
			throw new Error('config_in_use');
	} else {
		if (
			!input.name?.trim() ||
			(collection === 'categories' && !['income', 'expense'].includes(input.kind ?? ''))
		)
			throw new Error('config_invalid');
	}
	const next = input.remove
		? entries.filter((entry) => entry.id !== input.id)
		: [
				...entries.filter((entry) => entry.id !== input.id),
				{
					id: current?.id ?? randomUUID(),
					name: input.name!.trim(),
					archived: input.archived ?? false,
					...(collection === 'categories' ? { kind: input.kind as Category['kind'] } : {})
				}
			];
	await withRepoWriteLock(root, () =>
		writeJsonFile(path.join(root, 'config', files[collection]), next)
	);
	await commitWithProjectOutputs(root, `data: update ${collection}`);
}
