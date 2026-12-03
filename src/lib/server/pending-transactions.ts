interface DatedTransaction {
	date: string;
	amount_cents: number;
	transfer_id?: string | null;
}

export function pendingReplacementDistance(
	pending: DatedTransaction,
	bank: DatedTransaction
): number | null {
	if (
		pending.amount_cents !== bank.amount_cents ||
		(pending.transfer_id && bank.transfer_id && pending.transfer_id !== bank.transfer_id)
	)
		return null;
	const days =
		Math.abs(Date.parse(pending.date.slice(0, 10)) - Date.parse(bank.date.slice(0, 10))) / 86400000;
	return Number.isFinite(days) && days <= 7 ? days : null;
}
