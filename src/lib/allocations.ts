import type { ProjectAllocation } from '#lib/types.ts';

export function allocationsKey(allocations: ProjectAllocation[]): string {
	return JSON.stringify(
		allocations.map((item) => [item.project_id, item.amount_cents, item.note || ''])
	);
}
