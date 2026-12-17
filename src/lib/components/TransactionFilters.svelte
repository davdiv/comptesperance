<script lang="ts">
	import {
		hasConditions,
		isConditionGroup,
		negateAmountPerspective,
		type ConditionNode
	} from '#lib/conditions.ts';
	import { m } from '#lib/paraglide/messages.js';
	import {
		filterFields,
		filtersToCondition,
		flatFiltersToNodes,
		resetFilterHref,
		entityHref,
		type EntityField,
		type TransactionFilters,
		type FixedFilters,
		type FilterField
	} from '#lib/transaction-filters.ts';
	import ConditionBuilder from './ConditionBuilder.svelte';
	import FilterPanel from './FilterPanel.svelte';

	let {
		filters = {},
		options = { accounts: [], thirdParties: [], projects: [] },
		config = { categories: [], paymentModes: [] },
		current = '/transactions',
		fixed = {},
		hide = [],
		canWrite = false,
		thirdPartyPerspective = false
	}: {
		filters?: TransactionFilters;
		options?: {
			accounts: { account_id: string; name: string; source?: string }[];
			thirdParties: { id: string; name: string }[];
			projects: { id: string; name: string }[];
			recordTypes?: string[];
		};
		config?: {
			categories: import('#lib/types.ts').Category[];
			paymentModes: import('#lib/types.ts').PaymentMode[];
		};
		current?: string;
		fixed?: FixedFilters;
		hide?: FilterField[];
		canWrite?: boolean;
		thirdPartyPerspective?: boolean;
	} = $props();

	const openLinks: [EntityField, string][] = [
		['account_id', m.filters_open_account()],
		['project_id', m.filters_open_project()],
		['third_party_id', m.filters_open_party()]
	];
	const hidden = $derived(new Set<string>([...Object.keys(fixed), ...hide]));
	const url = $derived(new URL(current, 'http://localhost'));
	const active = $derived(
		filterFields.some((key) => !hidden.has(key) && !!url.searchParams.get(key))
	);

	const initialCondition = $derived(filtersToCondition(filters, hidden));
	let liveCondition = $derived<ConditionNode>(initialCondition);

	const builderOptions = $derived({
		accounts: options.accounts.map((a) => ({ id: a.account_id, name: a.name, source: a.source })),
		thirdParties: options.thirdParties,
		projects: options.projects,
		categories: config.categories,
		paymentModes: config.paymentModes,
		recordTypes: options.recordTypes
	});

	const ruleCondition = $derived.by(() => {
		const base = liveCondition ?? initialCondition;
		const fixedNodes = flatFiltersToNodes(fixed);
		let combined: ConditionNode;
		if (hasConditions(base) && fixedNodes.length) {
			combined =
				isConditionGroup(base) && base.op === 'and'
					? { op: 'and', children: [...fixedNodes, ...base.children] }
					: { op: 'and', children: [...fixedNodes, base] };
		} else if (hasConditions(base)) {
			combined = base;
		} else if (fixedNodes.length) {
			combined = { op: 'and', children: fixedNodes };
		} else {
			return null;
		}
		return thirdPartyPerspective ? negateAmountPerspective(combined) : combined;
	});

	const createRuleHref = $derived(
		ruleCondition
			? `/settings/rules?new=1&from_filter=${encodeURIComponent(JSON.stringify(ruleCondition))}#editor`
			: null
	);
</script>

<FilterPanel
	{current}
	{active}
	fields={filterFields}
	limit={filters.limit}
	resetHref={resetFilterHref(current)}
>
	<div class="sm:col-span-2 lg:col-span-3">
		<ConditionBuilder
			initial={initialCondition}
			mode="filter"
			name="filter"
			options={builderOptions}
			hiddenFields={hidden}
			onUpdate={(next) => (liveCondition = next)}
		/>
	</div>
	<label class="field">
		<span class="field-label">{m.common_transfers()}</span><select
			class="control"
			name="include_transfers"
			value={filters.include_transfers ? '1' : '0'}
		>
			<option value="0">{m.common_hide_transfers()}</option><option value="1">
				{m.common_include_transfers()}
			</option>
		</select>
	</label>
	{#snippet actions()}
		{#if canWrite && createRuleHref}
			<a class="btn-secondary text-sm" href={createRuleHref}>
				{m.rules_from_filter()}
			</a>
		{/if}
		{#each openLinks as [field, label] (field)}{#if filters[field] && !hidden.has(field)}<a
					class="link text-sm"
					href={entityHref(field, filters[field], fixed)}
				>
					{label}
				</a>{/if}{/each}
	{/snippet}
</FilterPanel>
