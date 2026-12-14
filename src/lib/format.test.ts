import { expect, it } from 'vitest';
import { formatDate } from './format';

it('formats empty values, dates, and ISO timestamps with or without timezone offsets', () => {
	expect(formatDate(null)).toBe('—');
	expect(formatDate('')).toBe('—');
	expect(formatDate('not-a-date')).toBe('not-a-date');

	const dateOnly = formatDate('2026-12-14');
	expect(dateOnly).toContain('2026');
	expect(dateOnly).not.toContain(':');

	const naive = formatDate('2026-12-14T12:30:00');
	expect(naive).toContain('12:30');

	const utc = formatDate('2026-12-14T11:30:00Z');
	const offset = formatDate('2026-12-14T12:30:00+01:00');
	expect(utc).toBe(offset);
});
