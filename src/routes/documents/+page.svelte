<script lang="ts">
	import { documentDisplayName } from '#lib/documents.ts';
	import { m } from '#lib/paraglide/messages.js';
	import PageHeader from '#lib/components/PageHeader.svelte';
	import Alert from '#lib/components/Alert.svelte';
	import Icon from '#lib/components/Icon.svelte';
	import EmptyState from '#lib/components/EmptyState.svelte';
	import type { PageProps } from './$types';

	const { data, form }: PageProps = $props();
	type DocumentRow = PageProps['data']['documents'][number];

	function formatSize(size: number): string {
		if (size < 1024) return `${size} B`;
		if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
		return `${(size / (1024 * 1024)).toFixed(1)} MB`;
	}

	function documentExtension(filePath: string): string {
		const name = documentDisplayName(filePath);
		const dot = name.lastIndexOf('.');
		return dot > 0 ? name.slice(dot + 1) : '';
	}
</script>

{#snippet linkedTransactions(document: DocumentRow)}
	<ul class="space-y-1">
		{#each document.transactions as transaction (transaction.account_id + transaction.id)}
			<li>
				<a
					class="link text-sm [overflow-wrap:anywhere]"
					href="/transactions/{transaction.account_id}/{transaction.id}"
				>
					{transaction.label}
					<span class="text-xs text-stone-500">· {transaction.account_name}</span>
				</a>
			</li>
		{:else}
			<li class="text-stone-400">—</li>
		{/each}
	</ul>
{/snippet}

<div class="space-y-6">
	<PageHeader title={m.documents_title()} subtitle={m.documents_subtitle()} />
	{#if form?.error}<Alert tone="error">{form.error}</Alert>{/if}
	{#if data.user.canWrite}
		<form
			method="POST"
			action="?/upload"
			enctype="multipart/form-data"
			class="card flex flex-col gap-3 p-4 sm:flex-row sm:flex-wrap sm:items-end"
		>
			<label class="field min-w-0 flex-1">
				<span class="field-label">{m.document_label()}</span><input
					type="file"
					name="file"
					multiple
					required
					class="file-input"
				/>
			</label>
			<button class="btn w-full sm:w-auto">{m.document_upload()}</button>
		</form>
	{/if}
	<div class="table-wrap">
		{#if data.documents.length}
			<table class="table w-full table-fixed md:table-auto">
				<thead>
					<tr>
						<th>{m.account_name()}</th>
						<th class="hidden md:table-cell">{m.document_size()}</th>
						<th class="hidden md:table-cell">{m.document_type()}</th>
						<th class="hidden md:table-cell">{m.document_linked_transactions()}</th>
						{#if data.user.canWrite}<th class="w-12 md:w-auto"></th>{/if}
					</tr>
				</thead>
				<tbody class="divide-y divide-stone-100">
					{#each data.documents as document (document.path)}
						{@const extension = documentExtension(document.path)}
						<tr class="hover:bg-stone-50">
							<td class="min-w-0 [overflow-wrap:anywhere]">
								<a
									class="link inline-flex items-start gap-2 [overflow-wrap:anywhere]"
									href="/documents/download?path={encodeURIComponent(document.path)}"
									target="_blank"
									rel="noopener"
									title={document.path}
								>
									<Icon name="file" class="mt-0.5 size-4 shrink-0" />
									<span>{documentDisplayName(document.path)}</span>
								</a>
								<div
									class="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-stone-500 md:hidden"
								>
									{#if extension}<span class="badge badge-neutral">{extension}</span>{/if}
									<span class="tabular-nums">{formatSize(document.size)}</span>
								</div>
								{#if document.transactions.length}
									<div class="mt-2 md:hidden">
										<div class="mb-1 text-[11px] font-medium text-stone-500">
											{m.document_linked_transactions()}
										</div>
										{@render linkedTransactions(document)}
									</div>
								{/if}
							</td>
							<td class="hidden whitespace-nowrap text-stone-600 tabular-nums md:table-cell">
								{formatSize(document.size)}
							</td>
							<td class="hidden whitespace-nowrap md:table-cell">
								{#if extension}
									<span class="badge badge-neutral">{extension}</span>
								{:else}
									<span class="text-stone-400">—</span>
								{/if}
							</td>
							<td class="hidden md:table-cell">
								{@render linkedTransactions(document)}
							</td>
							{#if data.user.canWrite}
								<td class="num w-12 align-top md:w-auto md:align-middle">
									<form
										method="POST"
										action="?/delete"
										onsubmit={(event) => {
											if (
												!confirm(
													document.transactions.length
														? m.document_confirm_delete_linked()
														: m.common_confirm_delete()
												)
											)
												event.preventDefault();
										}}
									>
										<input type="hidden" name="path" value={document.path} /><button
											class="btn-icon text-red-700"
											aria-label={m.common_delete()}
										>
											<Icon name="trash" />
										</button>
									</form>
								</td>
							{/if}
						</tr>
					{/each}
				</tbody>
			</table>
		{:else}
			<EmptyState message={m.document_no_documents()} icon="documents" />
		{/if}
	</div>
</div>
