import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { ConditionNode } from '#lib/conditions.ts';
import { m } from '#lib/paraglide/messages.js';
import { actions, load } from '../../routes/settings/rules/+page.server';
import { commitAll } from './git';
import { readConfig } from './config';
import {
	createAccount,
	createManualTransaction,
	createProject,
	saveImportRule,
	upsertAnnotation
} from './repository';
import {
	loadRuleContext,
	previewImportRule,
	ruleDraftFromForm,
	ruleMatchCount
} from './rules-editor';
import { parseCsvStatement } from './csv';

vi.mock('./git', () => ({
	commitAll: vi.fn().mockResolvedValue(true),
	ensureGitRepo: vi.fn(),
	statusFingerprint: vi.fn().mockResolvedValue('fp')
}));
let root: string;
let accountId: string;
let transactionId: string;
const writer = { canEdit: true, editMode: true, canWrite: true };
const labelText = 'VERSEMENT ESPECES';
const defaultCondition: ConditionNode = {
	op: 'and',
	children: [{ field: 'label', operator: 'contains', value: labelText }]
};
const values = {
	name: 'Cash receipts',
	enabled: 'on',
	conditions_json: JSON.stringify(defaultCondition),
	set_category_id: 'ventes'
};
beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'comptesperance-rules-editor-'));
	vi.stubEnv('DATA_REPO_PATH', root);
	const account = await createAccount({ name: 'CCP', source: 'csv', csv_format: 'ccp' }, root);
	accountId = account.id;
	const content = await readFile(new URL('./csv/testdata/ccp-sample.csv', import.meta.url), 'utf8');
	transactionId = parseCsvStatement(content, 'ccp').transactions.find(
		(item) => item.label === labelText
	)!.id;
	for (const name of ['sample.csv', 'duplicate.csv'])
		await writeFile(path.join(root, 'accounts', accountId, 'statements', name), content);
	const manual = await createAccount({ name: 'Manual', source: 'manual' }, root);
	await createManualTransaction(
		manual.id,
		{ date: '2026-01-01', label: labelText, amount_cents: 100 },
		root
	);
	await readConfig(root);
	vi.clearAllMocks();
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});
function event(input: Record<string, string> = values) {
	const form = new FormData();
	for (const [key, value] of Object.entries(input)) form.set(key, value);
	return {
		locals: { user: writer },
		request: new Request('http://localhost/settings/rules', { method: 'POST', body: form })
	};
}
const submit = (name: string, input?: Record<string, string>) =>
	actions[name]!(event(input) as never);

it('previews deduplicated CSV rows without commits or changing stored rules', async () => {
	const initialRuleCount = (await readConfig(root)).rules.length;
	const result = await submit('preview');
	expect(result).toMatchObject({
		preview: {
			count: 1,
			rows: [
				{
					account_id: accountId,
					label: labelText,
					amount_cents: 12000,
					changes: [{ field: 'category_id', before: '', after: 'ventes', explicit: false }]
				}
			]
		}
	});
	expect((await readConfig(root)).rules).toHaveLength(initialRuleCount);
	expect(commitAll).not.toHaveBeenCalled();
	expect(
		await submit('preview', {
			...values,
			conditions_json: JSON.stringify({
				field: 'label',
				operator: 'contains',
				value: 'Nothing matches'
			})
		})
	).toMatchObject({
		preview: { count: 0, rows: [] }
	});
});

it('keeps explicit values untouched and previews in actual rule order', async () => {
	const first = await saveImportRule(
		{ name: 'First', conditions: defaultCondition, set: { category_id: 'dons' } },
		root
	);
	const context = await loadRuleContext(root);
	const draft = {
		name: 'Later',
		conditions: defaultCondition,
		set: { category_id: 'ventes' }
	};
	expect(previewImportRule(draft, context).rows[0].changes[0]).toMatchObject({
		before: 'dons',
		after: 'dons',
		explicit: false
	});
	expect(previewImportRule({ ...draft, id: first.id }, context).rows[0].changes[0]).toMatchObject({
		before: 'dons',
		after: 'ventes'
	});
	await upsertAnnotation(
		accountId,
		transactionId,
		{ category_id: '', excluded: false, third_party_id: null, allocations: [] },
		root
	);
	const project = await createProject({ name: 'Project' }, root);
	const preview = previewImportRule(
		{ ...draft, set: { category_id: 'ventes', excluded: true, project_id: project.id } },
		await loadRuleContext(root)
	);
	expect(preview.rows[0].changes).toEqual([
		{ field: 'category_id', before: '', after: '', explicit: true },
		{ field: 'excluded', before: false, after: false, explicit: true },
		{ field: 'project_id', before: null, after: null, explicit: true }
	]);
});

it('counts disabled conditions but previews no effect and caps previews at eight', async () => {
	const context = await loadRuleContext(root);
	const draft = {
		id: 'new',
		name: 'Disabled',
		enabled: false,
		conditions: defaultCondition,
		set: { category_id: 'ventes' }
	};
	expect(ruleMatchCount(draft, context)).toBe(1);
	expect(previewImportRule({ ...draft, id: undefined }, context).rows[0].changes[0]).toMatchObject({
		before: '',
		after: ''
	});
	const item = context.items.find((entry) => entry.transaction.id === transactionId)!;
	const transaction = context.transactions.find(
		(entry) => entry.account_id === accountId && entry.id === transactionId
	)!;
	context.items = Array.from({ length: 12 }, (_, index) => ({
		...item,
		transaction: { ...item.transaction, id: String(index) }
	}));
	context.csvItems = context.items;
	context.transactions = context.items.map((entry) => ({
		...transaction,
		id: entry.transaction.id
	}));
	const preview = previewImportRule({ ...draft, id: undefined }, context);
	expect(preview.count).toBe(12);
	expect(preview.rows).toHaveLength(8);
});

it('returns friendly validation errors from save and preview, retaining the draft', async () => {
	for (const action of ['save', 'preview']) {
		for (const [overrides, error] of [
			[
				{
					conditions_json: JSON.stringify({ field: 'label', operator: 'matches', value: '[' })
				},
				m.rules_error_pattern()
			],
			[
				{ conditions_json: JSON.stringify({ op: 'and', children: [] }) },
				m.rules_error_conditions()
			],
			[{ set_category_id: '' }, m.rules_error_outputs()],
			[{ set_category_id: 'missing' }, m.rules_error_reference()],
			[
				{
					conditions_json: JSON.stringify({
						field: 'account_id',
						operator: 'eq',
						value: 'missing'
					})
				},
				m.rules_error_reference()
			],
			[
				{
					conditions_json: JSON.stringify({
						field: 'abs_amount_cents',
						operator: 'gte',
						value: -100
					})
				},
				m.rules_error_invalid()
			],
			[
				{
					conditions_json: JSON.stringify({
						field: 'date',
						operator: 'gte',
						value: 'not-a-date'
					})
				},
				m.rules_error_invalid()
			]
		] as [Record<string, string>, string][])
			expect(await submit(action, { ...values, ...overrides })).toMatchObject({
				status: 400,
				data: { error, draft: { name: values.name } }
			});
	}
	expect(commitAll).not.toHaveBeenCalled();
});

it('parses JSON conditions and explicit false correctly', () => {
	const tree: ConditionNode = {
		op: 'and',
		children: [
			{ field: 'label', operator: 'contains', value: labelText },
			{ field: 'abs_amount_cents', operator: 'gte', value: 0 },
			{ field: 'abs_amount_cents', operator: 'lte', value: 1234 }
		]
	};
	const form = new FormData();
	for (const [key, value] of Object.entries({
		...values,
		conditions_json: JSON.stringify(tree),
		set_excluded: 'false'
	}))
		form.set(key, value);
	expect(ruleDraftFromForm(form)).toMatchObject({
		conditions: tree,
		set: { category_id: 'ventes', excluded: false }
	});
	form.set('set_excluded', 'invalid');
	expect(() => ruleDraftFromForm(form)).toThrow('config_invalid');
});

it('creates, edits, toggles, reorders and deletes with one commit per action', async () => {
	const initialIds = (await readConfig(root)).rules.map((rule) => rule.id);
	await expect(submit('save')).rejects.toMatchObject({ status: 303 });
	const first = (await readConfig(root)).rules.at(-1)!;
	expect(commitAll).toHaveBeenCalledTimes(1);
	vi.clearAllMocks();
	await expect(submit('save', { ...values, id: first.id, name: 'Edited' })).rejects.toMatchObject({
		status: 303
	});
	expect((await readConfig(root)).rules.find((r) => r.id === first.id)?.name).toBe('Edited');
	expect(commitAll).toHaveBeenCalledTimes(1);
	vi.clearAllMocks();
	await expect(submit('toggle', { id: first.id })).rejects.toMatchObject({ status: 303 });
	expect((await readConfig(root)).rules.find((r) => r.id === first.id)?.enabled).toBe(false);
	expect(commitAll).toHaveBeenCalledTimes(1);
	await expect(submit('save', { ...values, name: 'Second' })).rejects.toMatchObject({
		status: 303
	});
	const second = (await readConfig(root)).rules.at(-1)!;
	vi.clearAllMocks();
	await expect(submit('move', { id: second.id, direction: 'up' })).rejects.toMatchObject({
		status: 303
	});
	expect((await readConfig(root)).rules.map((rule) => rule.id)).toEqual([
		...initialIds,
		second.id,
		first.id
	]);
	expect(commitAll).toHaveBeenCalledTimes(1);
	vi.clearAllMocks();
	expect(await submit('move', { id: initialIds[0], direction: 'up' })).toMatchObject({
		status: 400
	});
	expect(await submit('move', { id: 'missing', direction: 'down' })).toMatchObject({ status: 400 });
	expect(await submit('toggle', { id: 'missing' })).toMatchObject({ status: 400 });
	expect(commitAll).not.toHaveBeenCalled();
	await expect(submit('delete', { id: first.id })).rejects.toMatchObject({ status: 303 });
	expect((await readConfig(root)).rules.map((rule) => rule.id)).toEqual([...initialIds, second.id]);
	expect(commitAll).toHaveBeenCalledTimes(1);
});

it('prefills the editor from current CSV values (including description) and hides it outside edit mode', async () => {
	await saveImportRule(
		{
			name: 'Current',
			conditions: defaultCondition,
			set: { category_id: 'ventes' }
		},
		root
	);
	const url = new URL(
		`http://localhost/settings/rules?new=1&from_account=${accountId}&from_transaction=${transactionId}`
	);
	const result = await load({ url, locals: { user: writer } } as never);
	expect(result).toMatchObject({
		editor: {
			name: labelText,
			conditions: {
				op: 'and',
				children: expect.arrayContaining([
					{ field: 'label', operator: 'contains', value: labelText },
					{ field: 'account_id', operator: 'eq', value: accountId },
					{ field: 'direction', operator: 'eq', value: 'in' }
				])
			},
			set: { category_id: 'ventes', payment_mode_id: 'especes' }
		},
		rules: expect.arrayContaining([expect.objectContaining({ name: 'Current', matchCount: 1 })])
	});
	expect(await load({ url, locals: { user: { canWrite: false } } } as never)).toMatchObject({
		editor: null
	});
	url.searchParams.set('from_transaction', 'missing');
	await expect(load({ url, locals: { user: writer } } as never)).rejects.toMatchObject({
		status: 404
	});
});

it('converts a filter into a rule condition and reports omitted filter-only fields', async () => {
	const filter: ConditionNode = {
		op: 'and',
		children: [
			{ field: 'label', operator: 'contains', value: 'EDF' },
			{ field: 'category_id', operator: 'is_empty' },
			{
				op: 'or',
				children: [
					{ field: 'notes', operator: 'contains', value: 'urgent' },
					{ field: 'account_id', operator: 'eq', value: accountId }
				]
			}
		]
	};
	const url = new URL(
		`http://localhost/settings/rules?new=1&from_filter=${encodeURIComponent(JSON.stringify(filter))}`
	);
	const loaded = await load({ url, locals: { user: writer } } as never);
	expect(loaded).toMatchObject({
		editor: {
			conditions: {
				op: 'and',
				children: [
					{ field: 'label', operator: 'contains', value: 'EDF' },
					{ field: 'account_id', operator: 'eq', value: accountId }
				]
			}
		},
		omittedFilterFields: ['category_id', 'notes']
	});

	const autoPartyFilter: ConditionNode = {
		field: 'third_party_id',
		operator: 'eq',
		value: 'email:alice@example.com'
	};
	const autoPartyUrl = new URL(
		`http://localhost/settings/rules?new=1&from_filter=${encodeURIComponent(JSON.stringify(autoPartyFilter))}`
	);
	expect(await load({ url: autoPartyUrl, locals: { user: writer } } as never)).toMatchObject({
		editor: {
			conditions: { field: 'email', operator: 'equals', value: 'alice@example.com' }
		}
	});
});

it('refuses all rule actions to readers and writers outside edit mode', async () => {
	for (const action of Object.values(actions))
		for (const user of [{ canEdit: false }, { canEdit: true, editMode: false, canWrite: false }])
			await expect(action!({ locals: { user } } as never)).rejects.toMatchObject({ status: 403 });
	expect(commitAll).not.toHaveBeenCalled();
});

it('supports date ranges, third_party_id, Stripe format, richer preview counts, project prefill and record type suggestions', async () => {
	const project = await createProject({ name: 'Event 2026' }, root);
	await upsertAnnotation(
		accountId,
		transactionId,
		{ allocations: [{ project_id: project.id, amount_cents: 12000 }] },
		root
	);
	const url = new URL(
		`http://localhost/settings/rules?new=1&from_account=${accountId}&from_transaction=${transactionId}`
	);
	const loaded = await load({ url, locals: { user: writer } } as never);
	expect(loaded).toMatchObject({
		editor: { set: { project_id: project.id } },
		options: { recordTypes: expect.arrayContaining(['bank', 'vente', 'fee']) }
	});

	const stripeTree: ConditionNode = {
		op: 'and',
		children: [
			{ field: 'format', operator: 'eq', value: 'stripe' },
			{ field: 'date', operator: 'gte', value: '2026-01-01' },
			{ field: 'date', operator: 'lte', value: '2026-12-31' }
		]
	};
	const form = new FormData();
	for (const [k, v] of Object.entries({
		name: 'Stripe event',
		enabled: 'on',
		conditions_json: JSON.stringify(stripeTree),
		set_project_id: project.id
	}))
		form.set(k, v);
	expect(ruleDraftFromForm(form)).toMatchObject({
		conditions: stripeTree,
		set: { project_id: project.id }
	});

	const context = await loadRuleContext(root);
	const preview = previewImportRule(
		{
			name: 'All CCP',
			conditions: { field: 'format', operator: 'eq', value: 'ccp' },
			set: { project_id: project.id }
		},
		context
	);
	expect(preview.overriddenCount).toBe(1);
	expect(preview.changedCount).toBe(preview.count - 1);
	expect(preview.rows[0].changes[0].explicit).toBe(false);
});
