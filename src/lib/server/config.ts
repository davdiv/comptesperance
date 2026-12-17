import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeConditionNode, type ConditionNode } from '#lib/conditions.ts';
import type { AppConfig, Category, DataConfig, ImportRule, PaymentMode } from '#lib/types.ts';
import { commitWithProjectOutputs, withRepoWriteLock } from '#lib/server/project-outputs.ts';
import { getEnv } from './env';
import { loadLedger } from './ledger';
import { pathExists, readJsonFile, writeJsonFile } from './store';

function bankPatternCondition(pattern: string): ConditionNode {
	return {
		op: 'and',
		children: [
			{ field: 'record_type', operator: 'eq', value: 'bank' },
			{
				op: 'or',
				children: [
					{ field: 'label', operator: 'matches', value: pattern },
					{ field: 'description', operator: 'matches', value: pattern }
				]
			}
		]
	};
}

export const DEFAULT_IMPORT_RULES: ImportRule[] = [
	{
		id: 'default-fee',
		name: 'Frais bancaires',
		conditions: { field: 'record_type', operator: 'eq', value: 'fee' },
		set: { category_id: 'frais-bancaires', payment_mode_id: 'prelevement' }
	},
	{
		id: 'default-sale-card',
		name: 'Ventes par carte',
		conditions: { field: 'record_type', operator: 'eq', value: 'vente' },
		set: { payment_mode_id: 'carte' }
	},
	{
		id: 'default-refund-card',
		name: 'Remboursements par carte',
		conditions: { field: 'record_type', operator: 'eq', value: 'refund' },
		set: { payment_mode_id: 'carte' }
	},
	{
		id: 'default-payout-transfer',
		name: 'Virements (reversements)',
		conditions: { field: 'record_type', operator: 'eq', value: 'virement' },
		set: { payment_mode_id: 'virement' }
	},
	{
		id: 'default-bank-transfer',
		name: 'Virements bancaires',
		conditions: bankPatternCondition('^(virement|vir)\\b'),
		set: { payment_mode_id: 'virement' }
	},
	{
		id: 'default-bank-cash',
		name: 'Espèces bancaires',
		conditions: bankPatternCondition('^(versement especes|retrait)\\b'),
		set: { payment_mode_id: 'especes' }
	},
	{
		id: 'default-bank-check',
		name: 'Chèques bancaires',
		conditions: bankPatternCondition('^(cheque|remise cheque)\\b'),
		set: { payment_mode_id: 'cheque' }
	},
	{
		id: 'default-bank-direct-debit',
		name: 'Prélèvements bancaires',
		conditions: bankPatternCondition('^prelevement\\b'),
		set: { payment_mode_id: 'prelevement' }
	},
	{
		id: 'default-bank-card',
		name: 'Paiements par carte',
		conditions: bankPatternCondition('^(cb|carte|achat cb)\\b'),
		set: { payment_mode_id: 'carte' }
	}
];

const defaults: DataConfig = {
	rules: DEFAULT_IMPORT_RULES,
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

function defaultRulesFor(categories: Category[], paymentModes: PaymentMode[]): ImportRule[] {
	const categoryIds = new Set(categories.map((item) => item.id));
	const modeIds = new Set(paymentModes.map((item) => item.id));
	return DEFAULT_IMPORT_RULES.flatMap((rule) => {
		const set: ImportRule['set'] = {};
		if (rule.set.category_id && categoryIds.has(rule.set.category_id))
			set.category_id = rule.set.category_id;
		if (rule.set.payment_mode_id && modeIds.has(rule.set.payment_mode_id))
			set.payment_mode_id = rule.set.payment_mode_id;
		return Object.keys(set).length ? [{ ...rule, set }] : [];
	});
}

async function initializeConfig(root: string): Promise<void> {
	const changed = await withRepoWriteLock(root, async () => {
		let wrote = false;
		for (const key of ['app', 'categories', 'paymentModes'] as const) {
			const file = path.join(root, 'config', files[key]);
			if (!(await pathExists(file))) {
				await writeJsonFile(file, defaults[key]);
				wrote = true;
			}
		}
		const rulesFile = path.join(root, 'config', files.rules);
		if (!(await pathExists(rulesFile))) {
			const categories = await readJsonFile<Category[]>(
				path.join(root, 'config', files.categories),
				[]
			);
			const paymentModes = await readJsonFile<PaymentMode[]>(
				path.join(root, 'config', files.paymentModes),
				[]
			);
			await writeJsonFile(rulesFile, defaultRulesFor(categories, paymentModes));
			wrote = true;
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
	const rawRules = await readJsonFile<ImportRule[]>(
		path.join(root, 'config/rules.json'),
		defaults.rules
	);
	return {
		rules: rawRules.map((rule) => ({
			...rule,
			conditions: normalizeConditionNode(rule.conditions)
		})),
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
