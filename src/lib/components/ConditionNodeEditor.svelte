<script lang="ts">
	import {
		CONDITION_FIELDS,
		RULE_CONDITION_FIELDS,
		defaultLeaf,
		isConditionGroup,
		isConditionNot,
		operatorsForField,
		type ConditionField,
		type ConditionGroup,
		type ConditionLeaf,
		type ConditionNode,
		type ConditionOperator
	} from '#lib/conditions.ts';
	import { conditionFieldLabel, conditionOperatorLabel } from '#lib/rule-display.ts';
	import { CSV_FORMATS, type Category, type PaymentMode } from '#lib/types.ts';
	import { m } from '#lib/paraglide/messages.js';
	import ConditionNodeEditor from './ConditionNodeEditor.svelte';

	export interface ConditionBuilderOptions {
		accounts: { id: string; name: string; source?: string }[];
		thirdParties: { id: string; name: string }[];
		projects: { id: string; name: string }[];
		categories: Category[];
		paymentModes: PaymentMode[];
		recordTypes?: string[];
	}

	const {
		node,
		mode,
		options,
		hiddenFields = new Set<string>(),
		depth = 0,
		isRoot = false,
		onChange,
		onRemove
	}: {
		node: ConditionNode;
		mode: 'rule' | 'filter';
		options: ConditionBuilderOptions;
		hiddenFields?: ReadonlySet<string>;
		depth?: number;
		isRoot?: boolean;
		onChange: (next: ConditionNode) => void;
		onRemove?: () => void;
	} = $props();

	const formatLabels: Record<(typeof CSV_FORMATS)[number], string> = {
		ccp: 'CCP',
		sumup: 'SumUp',
		stripe: 'Stripe'
	};

	const availableFields = $derived(
		(mode === 'rule' ? RULE_CONDITION_FIELDS : CONDITION_FIELDS).filter(
			(field) => !hiddenFields.has(field)
		)
	);

	const firstField = $derived<ConditionField>(availableFields[0] ?? 'label');

	function parseDecimalInput(raw: string): number | undefined {
		const trimmed = raw.trim().replace(/\s+/g, '').replace(',', '.');
		if (!trimmed) return undefined;
		if (!/^-?\d+(?:\.\d{1,2})?$/.test(trimmed)) return NaN;
		const negative = trimmed.startsWith('-');
		const unsigned = negative ? trimmed.slice(1) : trimmed;
		const [whole, fraction = ''] = unsigned.split('.');
		const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
		return negative ? (cents === 0 ? 0 : -cents) : cents;
	}

	function formatCentsInput(value: unknown): string {
		if (typeof value !== 'number' || !Number.isFinite(value)) return '';
		return (value / 100).toFixed(2);
	}

	function updateGroup(group: ConditionGroup, patch: Partial<ConditionGroup>) {
		onChange({ ...group, ...patch });
	}

	function addCondition(group: ConditionGroup) {
		updateGroup(group, { children: [...group.children, defaultLeaf(firstField)] });
	}

	function addGroup(group: ConditionGroup) {
		const nestedOp = group.op === 'and' ? 'or' : 'and';
		updateGroup(group, {
			children: [...group.children, { op: nestedOp, children: [defaultLeaf(firstField)] }]
		});
	}

	function addNot(group: ConditionGroup) {
		updateGroup(group, {
			children: [
				...group.children,
				{ op: 'not', child: { op: 'and', children: [defaultLeaf(firstField)] } }
			]
		});
	}

	function updateChild(group: ConditionGroup, index: number, nextChild: ConditionNode) {
		const children = group.children.map((item, i) => (i === index ? nextChild : item));
		updateGroup(group, { children });
	}

	function removeChild(group: ConditionGroup, index: number) {
		updateGroup(group, { children: group.children.filter((_, i) => i !== index) });
	}

	function changeLeafField(leaf: ConditionLeaf, field: ConditionField) {
		onChange(defaultLeaf(field));
	}

	function changeLeafOperator(leaf: ConditionLeaf, operator: ConditionOperator) {
		if (operator === 'is_empty') {
			onChange({ field: leaf.field, operator });
			return;
		}
		if (leaf.operator === 'is_empty') {
			const fallback = defaultLeaf(leaf.field);
			onChange({ field: leaf.field, operator, value: fallback.value });
			return;
		}
		onChange({ ...leaf, operator });
	}

	function changeLeafValue(leaf: ConditionLeaf, value: string | number | boolean | undefined) {
		onChange({ ...leaf, value });
	}

	const ruleAccounts = $derived(
		mode === 'rule'
			? options.accounts.filter(
					(account) => account.source === 'csv' || account.source === undefined
				)
			: options.accounts
	);
</script>

{#if isConditionGroup(node)}
	<div
		class="space-y-2.5 rounded-lg border border-stone-200 bg-stone-50/70 p-3"
		data-condition-group={node.op}
		data-depth={depth}
	>
		<div class="flex flex-wrap items-center gap-2">
			<select
				class="control w-auto text-xs font-semibold"
				aria-label={m.rules_conditions()}
				value={node.op}
				onchange={(event) => updateGroup(node, { op: event.currentTarget.value as 'and' | 'or' })}
			>
				<option value="and">{m.condition_op_and()}</option>
				<option value="or">{m.condition_op_or()}</option>
			</select>
			<button
				type="button"
				class="btn-secondary px-2.5 py-1 text-xs"
				onclick={() => addCondition(node)}
			>
				+ {m.condition_add()}
			</button>
			<button
				type="button"
				class="btn-secondary px-2.5 py-1 text-xs"
				onclick={() => addGroup(node)}
			>
				+ {m.condition_add_group()}
			</button>
			<button type="button" class="btn-secondary px-2.5 py-1 text-xs" onclick={() => addNot(node)}>
				+ {m.condition_add_not()}
			</button>
			{#if !isRoot && onRemove}
				<button
					type="button"
					class="btn-ghost ml-auto px-2 py-1 text-xs text-stone-500 hover:text-red-700"
					onclick={onRemove}
				>
					{m.condition_remove()}
				</button>
			{/if}
		</div>
		{#if !node.children.length}
			<p class="text-xs text-stone-500">{m.condition_empty()}</p>
		{:else}
			<div class="space-y-2 border-l-2 border-stone-200 pl-2">
				{#each node.children as child, index (index)}
					<ConditionNodeEditor
						node={child}
						{mode}
						{options}
						{hiddenFields}
						depth={depth + 1}
						onChange={(nextChild) => updateChild(node, index, nextChild)}
						onRemove={() => removeChild(node, index)}
					/>
				{/each}
			</div>
		{/if}
	</div>
{:else if isConditionNot(node)}
	<div
		class="space-y-2 rounded-lg border border-amber-200 bg-amber-50/40 p-3"
		data-condition-not="true"
		data-depth={depth}
	>
		<div class="flex items-center justify-between gap-2">
			<span class="rounded bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900">
				{m.condition_op_not()}
			</span>
			{#if !isRoot && onRemove}
				<button
					type="button"
					class="btn-ghost px-2 py-1 text-xs text-stone-500 hover:text-red-700"
					onclick={onRemove}
				>
					{m.condition_remove()}
				</button>
			{/if}
		</div>
		<div class="border-l-2 border-amber-200 pl-2">
			<ConditionNodeEditor
				node={node.child}
				{mode}
				{options}
				{hiddenFields}
				depth={depth + 1}
				onChange={(nextChild) => onChange({ op: 'not', child: nextChild })}
			/>
		</div>
	</div>
{:else}
	{@const fields = availableFields.includes(node.field)
		? availableFields
		: [node.field, ...availableFields]}
	{@const ops = operatorsForField(node.field)}
	<div
		class="flex flex-wrap items-center gap-2 rounded-md border border-stone-200 bg-white p-2"
		data-condition-leaf={node.field}
	>
		<select
			class="control w-auto text-sm"
			aria-label={conditionFieldLabel(node.field)}
			value={node.field}
			onchange={(event) => changeLeafField(node, event.currentTarget.value as ConditionField)}
		>
			{#each fields as field (field)}
				<option value={field}>{conditionFieldLabel(field)}</option>
			{/each}
		</select>

		<select
			class="control w-auto text-sm"
			value={node.operator}
			onchange={(event) => changeLeafOperator(node, event.currentTarget.value as ConditionOperator)}
		>
			{#each ops as op (op)}
				<option value={op}>{conditionOperatorLabel(op)}</option>
			{/each}
		</select>

		{#if node.operator !== 'is_empty'}
			{#if node.field === 'account_id'}
				<select
					class="control min-w-44 flex-1 text-sm"
					value={String(node.value ?? '')}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value)}
				>
					<option value="">—</option>
					{#if node.value && !options.accounts.some((a) => a.id === node.value)}
						<option value={String(node.value)}>{m.config_unknown()} ({node.value})</option>
					{/if}
					{#each ruleAccounts as account (account.id)}
						<option value={account.id}>{account.name}</option>
					{/each}
				</select>
			{:else if node.field === 'third_party_id'}
				<select
					class="control min-w-44 flex-1 text-sm"
					value={String(node.value ?? '')}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value)}
				>
					<option value="">—</option>
					{#if node.value && !options.thirdParties.some((p) => p.id === node.value)}
						<option value={String(node.value)}>{m.config_unknown()} ({node.value})</option>
					{/if}
					{#each options.thirdParties as party (party.id)}
						<option value={party.id}>{party.name}</option>
					{/each}
				</select>
			{:else if node.field === 'category_id'}
				<select
					class="control min-w-44 flex-1 text-sm"
					value={String(node.value ?? '')}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value)}
				>
					<option value="">—</option>
					{#if node.value && !options.categories.some((c) => c.id === node.value)}
						<option value={String(node.value)}>{m.config_unknown()} ({node.value})</option>
					{/if}
					{#each ['income', 'expense'] as const as kind (kind)}
						<optgroup label={kind === 'income' ? m.category_income() : m.category_expense()}>
							{#each options.categories.filter((item) => item.kind === kind && (!item.archived || item.id === node.value)) as item (item.id)}
								<option value={item.id}>
									{item.name}{item.archived ? ' · ' + m.config_archived() : ''}
								</option>
							{/each}
						</optgroup>
					{/each}
				</select>
			{:else if node.field === 'payment_mode_id'}
				<select
					class="control min-w-44 flex-1 text-sm"
					value={String(node.value ?? '')}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value)}
				>
					<option value="">—</option>
					{#if node.value && !options.paymentModes.some((pm) => pm.id === node.value)}
						<option value={String(node.value)}>{m.config_unknown()} ({node.value})</option>
					{/if}
					{#each options.paymentModes.filter((item) => !item.archived || item.id === node.value) as item (item.id)}
						<option value={item.id}>
							{item.name}{item.archived ? ' · ' + m.config_archived() : ''}
						</option>
					{/each}
				</select>
			{:else if node.field === 'project_id'}
				<select
					class="control min-w-44 flex-1 text-sm"
					value={String(node.value ?? '')}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value)}
				>
					<option value="">—</option>
					{#each options.projects as project (project.id)}
						<option value={project.id}>{project.name}</option>
					{/each}
				</select>
			{:else if node.field === 'format'}
				<select
					class="control w-auto text-sm"
					value={String(node.value ?? 'ccp')}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value)}
				>
					{#each CSV_FORMATS as format (format)}
						<option value={format}>{formatLabels[format]}</option>
					{/each}
				</select>
			{:else if node.field === 'direction'}
				<select
					class="control w-auto text-sm"
					value={String(node.value ?? 'out')}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value)}
				>
					<option value="in">{m.account_incoming()}</option>
					<option value="out">{m.account_outgoing()}</option>
				</select>
			{:else if node.field === 'allocation_status'}
				<select
					class="control w-auto text-sm"
					value={String(node.value ?? 'unallocated')}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value)}
				>
					<option value="allocated">{m.allocation_allocated()}</option>
					<option value="unallocated">{m.allocation_unallocated()}</option>
					<option value="partial">{m.allocation_partial()}</option>
				</select>
			{:else if node.field === 'excluded'}
				<select
					class="control w-auto text-sm"
					value={node.value ? 'true' : 'false'}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value === 'true')}
				>
					<option value="true">{m.rules_yes()}</option>
					<option value="false">{m.rules_no()}</option>
				</select>
			{:else if node.field === 'date'}
				<input
					type="date"
					class="control w-auto text-sm"
					value={String(node.value ?? '')}
					oninput={(event) => changeLeafValue(node, event.currentTarget.value)}
				/>
			{:else if node.field === 'amount_cents' || node.field === 'abs_amount_cents'}
				<input
					type="text"
					inputmode="decimal"
					class="control w-32 text-sm"
					placeholder={node.field === 'amount_cents' ? '-50.00' : '50.00'}
					value={formatCentsInput(node.value)}
					onchange={(event) => changeLeafValue(node, parseDecimalInput(event.currentTarget.value))}
				/>
			{:else if node.field === 'record_type'}
				{@const recordTypes = options.recordTypes ?? []}
				{@const currentValue = String(node.value ?? '')}
				<select
					class="control min-w-40 flex-1 text-sm"
					value={currentValue}
					onchange={(event) => changeLeafValue(node, event.currentTarget.value)}
				>
					<option value="">—</option>
					{#if currentValue && !recordTypes.includes(currentValue)}
						<option value={currentValue}>{currentValue}</option>
					{/if}
					{#each recordTypes as type (type)}
						<option value={type}>{type}</option>
					{/each}
				</select>
			{:else}
				<input
					type="text"
					class="control min-w-44 flex-1 text-sm"
					value={String(node.value ?? '')}
					oninput={(event) => changeLeafValue(node, event.currentTarget.value)}
				/>
			{/if}
		{/if}

		{#if onRemove}
			<button
				type="button"
				class="btn-ghost px-2 py-1 text-xs text-stone-500 hover:text-red-700"
				onclick={onRemove}
				aria-label={m.condition_remove()}
			>
				×
			</button>
		{/if}
	</div>
{/if}
