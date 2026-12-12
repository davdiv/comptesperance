import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import CheckpointPanel from './CheckpointPanel.svelte';
import { calculateBalance } from '#lib/server/balances.ts';
const checkpoints = calculateBalance(
	[
		{
			id: 'statement:file.csv',
			date: '2026-10-02',
			balance_cents: 1000,
			source: 'statement',
			statement_file: 'file.csv'
		},
		{ id: 'manual', date: '2026-10-01', balance_cents: 900, source: 'manual' }
	],
	[],
	'statement:file.csv'
).checkpoints;
it('shows checkpoints and differences but no forms for readers', () => {
	const html = render(CheckpointPanel, { props: { checkpoints, canWrite: false } }).body;
	expect(html).toContain('file.csv');
	expect(html).toContain('badge-amber');
	expect(html).not.toContain('<form');
});
it('shows add, manual delete and statement ignore forms for writers', () => {
	const html = render(CheckpointPanel, { props: { checkpoints, canWrite: true } }).body;
	expect(html).toContain('?/add_checkpoint');
	expect(html.match(/action="\?\/delete_checkpoint"/g)).toHaveLength(1);
	expect(html).toContain('value="manual"');
	expect(html).toContain('?/set_checkpoint_ignored');
	expect(html.match(/action="\?\/set_reference_checkpoint"/g)).toHaveLength(2);
	expect(html).toContain('value="statement:file.csv"');
	expect(html).toContain('value="true"');
});

it.each([
	{ difference: 100, suffix: ' · +€1.00' },
	{ difference: -100, suffix: ' · -€1.00' },
	{ difference: 0, suffix: '' }
])(
	'shows the computed balance and difference ($difference) for ignored statements',
	({ difference, suffix }) => {
		const [statement, manual] = checkpoints;
		const ignored = calculateBalance(
			[{ ...statement, balance_cents: manual.balance_cents + difference, ignored: true }, manual],
			[]
		).checkpoints.filter((checkpoint) => checkpoint.ignored);
		for (const canWrite of [false, true]) {
			const html = render(CheckpointPanel, { props: { checkpoints: ignored, canWrite } }).body;
			expect(html).toContain('bg-stone-50 text-stone-400');
			expect(html).toContain('<td class="num">€9.00</td>');
			expect(html).toContain('Ignored');
			if (suffix) expect(html).toContain(suffix);
			else expect(html).not.toContain('·');
			expect(html).not.toContain('badge-amber');
			expect(html).not.toContain('Mismatch');
			expect(html).not.toContain('Balance anchor');
			expect(html).not.toContain('Use as reference');
			if (canWrite) {
				expect(html).toContain('Restore');
				expect(html).toContain('value="false"');
			} else expect(html).not.toContain('<form');
		}
	}
);
it('shows an empty state without checkpoints', () => {
	const html = render(CheckpointPanel, { props: { checkpoints: [], canWrite: false } }).body;
	expect(html).not.toContain('<table');
	expect(html).not.toContain('<form');
});

it('shows the reference above history even when a newer statement is ignored', () => {
	const [statement, manual] = checkpoints;
	const html = render(CheckpointPanel, {
		props: {
			checkpoints: [
				{ ...statement, ignored: true, is_anchor: false },
				{ ...manual, is_anchor: true }
			],
			canWrite: true,
			selectedId: statement.id
		}
	}).body;
	const history = html.indexOf('<details');
	expect(html.slice(0, history)).toContain('Balance anchor');
	expect(html.slice(0, history)).not.toContain('file.csv');
	expect(html.slice(history)).toContain('Other checkpoints (1)');
	expect(html.slice(history)).toContain('Restore');
	expect(html).toMatch(/<details[^>]*\sopen(?:=|\s|>)/);
});

it('keeps only the explicit reference outside collapsed history and opens a warning target', () => {
	const html = render(CheckpointPanel, { props: { checkpoints, canWrite: true } }).body;
	const history = html.indexOf('<details');
	expect(html.slice(0, history)).toContain('file.csv');
	expect(html.slice(0, history)).not.toContain('value="manual"');
	expect(html).toContain('Earlier checkpoints (1)');
	expect(html.match(/<details[^>]*\sopen(?:=|\s|>)/g)).toBeNull();
	const targeted = render(CheckpointPanel, {
		props: { checkpoints, canWrite: false, selectedId: 'manual' }
	}).body;
	expect(targeted).toMatch(/<details[^>]*\sopen(?:=|\s|>)/);
	const latest = render(CheckpointPanel, {
		props: { checkpoints, canWrite: false, selectedId: checkpoints[0].id }
	}).body;
	expect(latest).not.toMatch(/<details[^>]*\sopen(?:=|\s|>)/);
	const single = render(CheckpointPanel, {
		props: { checkpoints: checkpoints.slice(0, 1), canWrite: false }
	}).body;
	expect(single).not.toContain('<details');
});
