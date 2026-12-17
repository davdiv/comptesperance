<script lang="ts">
	import { ensureRootGroup, hasConditions, type ConditionNode } from '#lib/conditions.ts';
	import ConditionNodeEditor, { type ConditionBuilderOptions } from './ConditionNodeEditor.svelte';

	const {
		initial,
		mode,
		name,
		options,
		hiddenFields = new Set<string>(),
		onUpdate
	}: {
		initial: ConditionNode | null | undefined;
		mode: 'rule' | 'filter';
		name: string;
		options: ConditionBuilderOptions;
		hiddenFields?: ReadonlySet<string>;
		onUpdate?: (node: ConditionNode) => void;
	} = $props();

	let userTree = $state<ConditionNode | null>(null);
	let lastInitialJson = $state('');

	const initialNormalized = $derived(ensureRootGroup(initial));
	const initialJson = $derived(JSON.stringify(initialNormalized));
	const tree = $derived(userTree && lastInitialJson === initialJson ? userTree : initialNormalized);
	const serialized = $derived(hasConditions(tree) ? JSON.stringify(tree) : '');

	function handleChange(next: ConditionNode) {
		lastInitialJson = initialJson;
		userTree = next;
		onUpdate?.(next);
	}
</script>

<input type="hidden" {name} value={serialized} />
<ConditionNodeEditor node={tree} {mode} {options} {hiddenFields} isRoot onChange={handleChange} />
{#if options.recordTypes?.length}
	<datalist id="condition-record-types">
		{#each options.recordTypes as type (type)}
			<option value={type}></option>
		{/each}
	</datalist>
{/if}
