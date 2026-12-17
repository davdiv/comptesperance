import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commitAll } from './git';
import {
	DEFAULT_IMPORT_RULES,
	ensureConfig,
	mutateConfig,
	readConfig,
	saveAppName
} from './config';
import { parseCsvStatement } from './csv';

vi.mock('./git', () => ({ commitAll: vi.fn().mockResolvedValue(true) }));
let root: string;
beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'comptesperance-config-'));
	await ensureConfig(root);
	vi.clearAllMocks();
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
it('initializes missing files once without overwriting existing configuration', async () => {
	expect((await readConfig(root)).app.name).toBe('Comptesperance');
	await saveAppName('Custom', root);
	vi.clearAllMocks();
	await ensureConfig(root);
	expect(commitAll).not.toHaveBeenCalled();
	await rm(path.join(root, 'config/payment-modes.json'));
	await rm(path.join(root, 'config/rules.json'));
	await ensureConfig(root);
	expect((await readConfig(root)).app.name).toBe('Custom');
	expect((await readConfig(root)).paymentModes.map((mode) => mode.id)).toEqual([
		'carte',
		'virement',
		'especes',
		'cheque',
		'prelevement'
	]);
	expect((await readConfig(root)).rules).toEqual(DEFAULT_IMPORT_RULES);
	expect(commitAll).toHaveBeenCalledTimes(1);
});

it('seeds default rules filtered to existing categories and payment modes', async () => {
	await writeFile(
		path.join(root, 'config/categories.json'),
		JSON.stringify([{ id: 'achats', name: 'Achats', kind: 'expense' }])
	);
	await writeFile(
		path.join(root, 'config/payment-modes.json'),
		JSON.stringify([{ id: 'prelevement', name: 'Prélèvement' }])
	);
	await rm(path.join(root, 'config/rules.json'));
	await ensureConfig(root);
	expect((await readConfig(root)).rules).toEqual([
		{
			id: 'default-fee',
			name: 'Frais bancaires',
			conditions: { field: 'record_type', operator: 'eq', value: 'fee' },
			set: { payment_mode_id: 'prelevement' }
		},
		{
			id: 'default-bank-direct-debit',
			name: 'Prélèvements bancaires',
			conditions: {
				op: 'and',
				children: [
					{ field: 'record_type', operator: 'eq', value: 'bank' },
					{
						op: 'or',
						children: [
							{ field: 'label', operator: 'matches', value: '^prelevement\\b' },
							{ field: 'description', operator: 'matches', value: '^prelevement\\b' }
						]
					}
				]
			},
			set: { payment_mode_id: 'prelevement' }
		}
	]);
});

it('auto-migrates legacy flat rule conditions when reading config/rules.json', async () => {
	await writeFile(
		path.join(root, 'config/rules.json'),
		JSON.stringify([
			{
				id: 'legacy-1',
				name: 'Legacy',
				conditions: { text: 'ecole', format: 'ccp', min_cents: 500 },
				set: { excluded: true }
			}
		])
	);
	const rules = (await readConfig(root)).rules;
	expect(rules).toEqual([
		{
			id: 'legacy-1',
			name: 'Legacy',
			conditions: {
				op: 'and',
				children: [
					{
						op: 'or',
						children: [
							{ field: 'label', operator: 'contains', value: 'ecole' },
							{ field: 'description', operator: 'contains', value: 'ecole' },
							{ field: 'email', operator: 'contains', value: 'ecole' },
							{ field: 'payer_name', operator: 'contains', value: 'ecole' },
							{ field: 'payer_description', operator: 'contains', value: 'ecole' }
						]
					},
					{ field: 'abs_amount_cents', operator: 'gte', value: 500 },
					{ field: 'format', operator: 'eq', value: 'ccp' }
				]
			},
			set: { excluded: true }
		}
	]);
});
it('trims app names and rejects empty names without committing', async () => {
	await expect(saveAppName('  ', root)).rejects.toThrow('config_invalid');
	expect(commitAll).not.toHaveBeenCalled();
	await saveAppName(' My accounts ', root);
	expect(JSON.parse(await readFile(path.join(root, 'config/app.json'), 'utf8'))).toEqual({
		name: 'My accounts'
	});
	expect(commitAll).toHaveBeenCalledTimes(1);
});
it('adds, renames, changes kind, archives, unarchives and removes an unused category', async () => {
	await mutateConfig('categories', { name: 'Extra', kind: 'income' }, root);
	let category = (await readConfig(root)).categories.find((entry) => entry.name === 'Extra')!;
	expect(category.kind).toBe('income');
	await mutateConfig(
		'categories',
		{ id: category.id, name: 'Renamed', kind: 'expense', archived: true },
		root
	);
	category = (await readConfig(root)).categories.find((entry) => entry.id === category.id)!;
	expect(category).toMatchObject({ name: 'Renamed', kind: 'expense', archived: true });
	await mutateConfig('categories', { ...category, archived: false }, root);
	expect(
		(await readConfig(root)).categories.find((entry) => entry.id === category.id)?.archived
	).toBe(false);
	await mutateConfig('categories', { id: category.id, remove: true }, root);
	expect((await readConfig(root)).categories.some((entry) => entry.id === category.id)).toBe(false);
	expect(commitAll).toHaveBeenCalledTimes(4);
});
it('adds, renames, archives and deletes unused payment modes', async () => {
	await mutateConfig('paymentModes', { name: 'Other' }, root);
	const mode = (await readConfig(root)).paymentModes.find((entry) => entry.name === 'Other')!;
	await mutateConfig('paymentModes', { ...mode, name: 'Updated', archived: true }, root);
	expect((await readConfig(root)).paymentModes.find((entry) => entry.id === mode.id)).toMatchObject(
		{ name: 'Updated', archived: true }
	);
	await mutateConfig('paymentModes', { id: mode.id, remove: true }, root);
	expect((await readConfig(root)).paymentModes.some((entry) => entry.id === mode.id)).toBe(false);
	expect(commitAll).toHaveBeenCalledTimes(3);
});
it.each(['manual', 'csv'])(
	'blocks deletion of entries used in %s transactions but allows archiving',
	async (source) => {
		const dir = path.join(root, 'accounts/test');
		await mkdir(dir, { recursive: true });
		const transaction = { id: 'tx', category_id: 'dons', payment_mode_id: 'carte' };
		await writeFile(
			path.join(dir, 'account.json'),
			JSON.stringify({ account: { id: 'test', source }, transactions: [transaction] })
		);
		await writeFile(path.join(dir, 'annotations.json'), JSON.stringify({ tx: transaction }));
		await expect(mutateConfig('categories', { id: 'dons', remove: true }, root)).rejects.toThrow(
			'config_in_use'
		);
		await expect(mutateConfig('paymentModes', { id: 'carte', remove: true }, root)).rejects.toThrow(
			'config_in_use'
		);
		expect(commitAll).not.toHaveBeenCalled();
		await mutateConfig(
			'categories',
			{ id: 'dons', name: 'Dons', kind: 'income', archived: true },
			root
		);
		expect(commitAll).toHaveBeenCalledTimes(1);
	}
);
it('rejects unknown ids, empty names and invalid kinds without writes', async () => {
	await expect(mutateConfig('categories', { name: '', kind: 'income' }, root)).rejects.toThrow(
		'config_invalid'
	);
	await expect(mutateConfig('categories', { name: 'New', kind: 'other' }, root)).rejects.toThrow(
		'config_invalid'
	);
	await expect(mutateConfig('categories', { id: 'missing', remove: true }, root)).rejects.toThrow(
		'config_invalid'
	);
	expect(commitAll).not.toHaveBeenCalled();
});

it.each([
	['categories', 'category_id', 'dons'],
	['paymentModes', 'payment_mode_id', 'carte']
] as const)(
	'blocks deletion from %s referenced only by a disabled rule',
	async (collection, field, id) => {
		await writeFile(
			path.join(root, 'config/rules.json'),
			JSON.stringify([
				{
					id: 'disabled',
					name: 'Disabled rule',
					enabled: false,
					conditions: { text: 'receipt' },
					set: { [field]: id }
				}
			])
		);
		await expect(mutateConfig(collection, { id, remove: true }, root)).rejects.toThrow(
			'config_in_use'
		);
		expect((await readConfig(root))[collection].some((entry) => entry.id === id)).toBe(true);
		expect(commitAll).not.toHaveBeenCalled();
	}
);

it.each([
	['ccp', 'virement', ''],
	['ccp', 'virement', 'cheque'],
	['sumup', 'carte', ''],
	['sumup', 'carte', 'cheque']
] as const)(
	'blocks deletion of a guessed %s mode unless overridden with %j',
	async (format, mode, override) => {
		const dir = path.join(root, 'accounts/imported');
		await mkdir(path.join(dir, 'statements'), { recursive: true });
		const content = await readFile(
			new URL('./csv/testdata/' + format + '-sample.csv', import.meta.url),
			'utf8'
		);
		await writeFile(
			path.join(dir, 'account.json'),
			JSON.stringify({ account: { id: 'imported', source: 'csv', csv_format: format } })
		);
		await writeFile(path.join(dir, 'statements/sample.csv'), content);
		await expect(mutateConfig('paymentModes', { id: mode, remove: true }, root)).rejects.toThrow(
			'config_in_use'
		);
		expect(commitAll).not.toHaveBeenCalled();
		expect((await readConfig(root)).paymentModes.some((entry) => entry.id === mode)).toBe(true);
		const annotations = Object.fromEntries(
			parseCsvStatement(content, format).transactions.map((transaction) => [
				transaction.id,
				{ payment_mode_id: override }
			])
		);
		await writeFile(path.join(dir, 'annotations.json'), JSON.stringify(annotations));
		await expect(mutateConfig('paymentModes', { id: mode, remove: true }, root)).rejects.toThrow(
			'config_in_use'
		);
		await writeFile(
			path.join(root, 'config/rules.json'),
			JSON.stringify(
				(await readConfig(root)).rules.filter((rule) => rule.set.payment_mode_id !== mode)
			)
		);
		await mutateConfig('paymentModes', { id: mode, remove: true }, root);
		expect((await readConfig(root)).paymentModes.some((entry) => entry.id === mode)).toBe(false);
		expect(commitAll).toHaveBeenCalledTimes(1);
	}
);

it('initializes defaults once for concurrent readers', async () => {
	await rm(path.join(root, 'config'), { recursive: true });
	const configs = await Promise.all([readConfig(root), readConfig(root), readConfig(root)]);
	expect(configs.map((config) => config.app.name)).toEqual([
		'Comptesperance',
		'Comptesperance',
		'Comptesperance'
	]);
	expect(commitAll).toHaveBeenCalledTimes(1);
});

it('blocks deleting a derived fee category unless the fee has an explicit override', async () => {
	const dir = path.join(root, 'accounts/sumup');
	await mkdir(path.join(dir, 'statements'), { recursive: true });
	const content = await readFile(
		new URL('./csv/testdata/sumup-sample.csv', import.meta.url),
		'utf8'
	);
	await writeFile(
		path.join(dir, 'account.json'),
		JSON.stringify({ account: { id: 'sumup', source: 'csv', csv_format: 'sumup' } })
	);
	await writeFile(path.join(dir, 'statements/sample.csv'), content);
	await expect(
		mutateConfig('categories', { id: 'frais-bancaires', remove: true }, root)
	).rejects.toThrow('config_in_use');
	expect(commitAll).not.toHaveBeenCalled();
	const fee = parseCsvStatement(content, 'sumup').transactions.find(
		(item) => item.record_type === 'fee'
	)!;
	await writeFile(
		path.join(dir, 'annotations.json'),
		JSON.stringify({ [fee.id]: { category_id: 'achats' } })
	);
	await expect(
		mutateConfig('categories', { id: 'frais-bancaires', remove: true }, root)
	).rejects.toThrow('config_in_use');
	await writeFile(
		path.join(root, 'config/rules.json'),
		JSON.stringify(
			(await readConfig(root)).rules.filter((rule) => rule.set.category_id !== 'frais-bancaires')
		)
	);
	await mutateConfig('categories', { id: 'frais-bancaires', remove: true }, root);
	expect((await readConfig(root)).categories.some((item) => item.id === 'frais-bancaires')).toBe(
		false
	);
	expect(commitAll).toHaveBeenCalledTimes(1);
});

it('blocks deleting a category that has a project budget', async () => {
	await mkdir(path.join(root, 'projects'));
	await writeFile(
		path.join(root, 'projects/fete.json'),
		JSON.stringify({ id: 'fete', name: 'Fête', budgets: { achats: 5000 } })
	);
	await expect(mutateConfig('categories', { id: 'achats', remove: true }, root)).rejects.toThrow(
		'config_in_use'
	);
	expect(commitAll).not.toHaveBeenCalled();
});
