import { parseDecimalToCents } from './money';

export function parseBudgetForm(form: FormData): Record<string, number> | null {
	const budgets: Record<string, number> = {};
	for (const [key, value] of form) {
		if (!key.startsWith('budget:')) continue;
		const text = String(value).trim();
		if (!text) continue;
		const cents = parseDecimalToCents(text);
		if (cents === null || cents < 0) return null;
		budgets[key.slice('budget:'.length)] = cents;
	}
	return budgets;
}
