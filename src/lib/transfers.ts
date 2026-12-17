/** Id prefix of internal transfers computed from Stripe payouts, never stored. */
export const AUTOMATIC_TRANSFER_PREFIX = 'auto:';

export function isAutomaticTransfer(id: string | null | undefined): boolean {
	return !!id?.startsWith(AUTOMATIC_TRANSFER_PREFIX);
}
