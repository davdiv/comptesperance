import type { BalanceCheckpoint } from '#lib/types.ts';

export interface ReconciledCheckpoint extends BalanceCheckpoint {
	computed_balance_cents: number;
	difference_cents: number;
	is_anchor: boolean;
}
export interface BalanceResult {
	current_balance_cents: number;
	current_balance_date: string | null;
	anchor: BalanceCheckpoint | null;
	checkpoints: ReconciledCheckpoint[];
	mismatch_count: number;
}
export interface BalanceTransaction {
	date: string;
	amount_cents: number;
	excluded?: boolean;
}

function compareCheckpointTie(a: BalanceCheckpoint, b: BalanceCheckpoint): number {
	return (
		Number(b.source === 'statement') - Number(a.source === 'statement') || a.id.localeCompare(b.id)
	);
}

export function selectBalanceAnchor(
	checkpoints: BalanceCheckpoint[],
	referenceCheckpoint?: string
): BalanceCheckpoint | null {
	let anchor: BalanceCheckpoint | null = null;
	for (const checkpoint of checkpoints) {
		if (checkpoint.ignored) continue;
		if (checkpoint.id === referenceCheckpoint) return checkpoint;
		if (
			!anchor ||
			checkpoint.date < anchor.date ||
			(checkpoint.date === anchor.date && compareCheckpointTie(checkpoint, anchor) < 0)
		)
			anchor = checkpoint;
	}
	return anchor;
}

export function calculateBalance(
	checkpoints: BalanceCheckpoint[],
	transactions: BalanceTransaction[],
	referenceCheckpoint?: string
): BalanceResult {
	const ordered = [...checkpoints].sort(
		(a, b) => b.date.localeCompare(a.date) || compareCheckpointTie(a, b)
	);
	const anchor = selectBalanceAnchor(checkpoints, referenceCheckpoint);
	const included = transactions.filter((transaction) => !transaction.excluded);
	const currentBalanceDate = included.reduce<string | null>((latest, transaction) => {
		const date = transaction.date.slice(0, 10);
		return date > (latest ?? '') ? date : latest;
	}, anchor?.date ?? null);
	const sumBetween = (after: string, through?: string) =>
		included
			.filter(
				(transaction) =>
					transaction.date.slice(0, 10) > after &&
					(!through || transaction.date.slice(0, 10) <= through)
			)
			.reduce((sum, transaction) => sum + transaction.amount_cents, 0);
	const reconciled = ordered.map((checkpoint) => {
		const computed = !anchor
			? sumBetween('', checkpoint.date)
			: checkpoint.date > anchor.date
				? anchor.balance_cents + sumBetween(anchor.date, checkpoint.date)
				: anchor.balance_cents - sumBetween(checkpoint.date, anchor.date);
		return {
			...checkpoint,
			computed_balance_cents: computed,
			difference_cents: checkpoint.balance_cents - computed,
			is_anchor: checkpoint === anchor
		};
	});
	return {
		current_balance_cents: anchor ? anchor.balance_cents + sumBetween(anchor.date) : sumBetween(''),
		current_balance_date: currentBalanceDate,
		anchor,
		checkpoints: reconciled,
		mismatch_count: reconciled.filter(
			(checkpoint) => !checkpoint.ignored && checkpoint.difference_cents !== 0
		).length
	};
}
