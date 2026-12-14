import { decode } from 'he';
import { m } from '#lib/paraglide/messages.js';
import { DATE_FORMATS, type DateFormat } from '#lib/types.ts';

export function text(value: unknown): string {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

export function decodeHtmlEntities(value: string, maxPasses = 5): string {
	let current = value;
	for (let index = 0; index < maxPasses; index += 1) {
		const next = decode(current);
		if (next === current) break;
		current = next;
	}
	return current;
}

export function parseDate(value: string, format: DateFormat): string | null {
	const [, date, time] = /^(\S+)(?:[ T](\d{2}:\d{2}(?::\d{2})?))?$/.exec(value.trim()) ?? [];
	if (!date) return null;
	const separator = format.includes('-') ? '-' : '/';
	const tokens = format.split(separator);
	const parts = date.split(separator);
	if (
		parts.length !== tokens.length ||
		parts.some((part, index) => part.length !== tokens[index].length || !/^\d+$/.test(part))
	)
		return null;
	const part = (token: string) => parts[tokens.findIndex((item) => item.startsWith(token))];
	const year = part('y');
	const iso = `${year.length === 2 ? `20${year}` : year}-${part('m')}-${part('d')}`;
	if (!isValidDateOnly(iso)) return null;
	if (!time) return iso;
	const dateTime = `${iso}T${time.length === 5 ? `${time}:00` : time}`;
	return isValidDateTime(dateTime) ? dateTime : null;
}

export interface DateSample {
	/** Every date of the file, in any order. */
	dates: string[];
	/** Dates that must be sorted (empty values are skipped). */
	sorted: string[];
	descending?: boolean;
	/** Date that no sorted date may exceed. */
	upperBound?: string;
}

export type DateFormatResult =
	{ ok: true; format: DateFormat } | { ok: false; reason: 'ambiguous' | 'invalid' };

/** Validates the requested date format, or detects the only one consistent with the sample. */
export function resolveDateFormat(sample: DateSample, requested?: DateFormat): DateFormatResult {
	const dates = sample.dates.filter(Boolean);
	if (requested)
		return dates.length === 0 || matchesDateFormat(sample, requested)
			? { ok: true, format: requested }
			: { ok: false, reason: 'invalid' };
	if (dates.length === 0) return { ok: false, reason: 'invalid' };
	const matches = DATE_FORMATS.filter((format) => matchesDateFormat(sample, format));
	if (matches.length === 1) return { ok: true, format: matches[0] };
	return { ok: false, reason: matches.length > 1 ? 'ambiguous' : 'invalid' };
}

export function dateFormatError(reason: 'ambiguous' | 'invalid'): string {
	return reason === 'ambiguous' ? m.import_date_format_ambiguous() : m.import_date_format_invalid();
}

function matchesDateFormat(sample: DateSample, format: DateFormat): boolean {
	const parse = (raw: string) => parseDate(raw, format);
	if (!sample.dates.every((raw) => !raw || parse(raw))) return false;
	const bound = sample.upperBound ? parse(sample.upperBound) : null;
	let previous: string | null = null;
	for (const raw of sample.sorted) {
		const parsed = raw ? parse(raw) : null;
		if (!parsed) continue;
		if (bound && parsed.slice(0, 10) > bound.slice(0, 10)) return false;
		if (previous && (sample.descending ? parsed > previous : parsed < previous)) return false;
		previous = parsed;
	}
	return true;
}

/** Converts a naive UTC date-time to the server's local time (TZ). */
export function utcToLocal(isoDateTime: string): string {
	if (isoDateTime.length === 10) return isoDateTime;
	const date = new Date(`${isoDateTime}Z`);
	const pad = (value: number) => String(value).padStart(2, '0');
	return (
		`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
		`T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
	);
}

export function detectDecimalSeparator(values: string[]): ',' | '.' | null {
	let detected: ',' | '.' | null = null;
	for (const value of values) {
		const candidate = inferAmountDecimalSeparator(value);
		if (!candidate) continue;
		if (detected && detected !== candidate) return null;
		detected = candidate;
	}
	return detected ?? ',';
}

function inferAmountDecimalSeparator(value: string): ',' | '.' | null {
	const normalized = value
		.trim()
		.replace(/[\s\u00A0\u202F]/g, '')
		.replace(/^[+-]/, '');
	if (!normalized) return null;
	const hasComma = normalized.includes(',');
	const hasDot = normalized.includes('.');
	if (hasComma && hasDot) {
		return normalized.lastIndexOf(',') > normalized.lastIndexOf('.') ? ',' : '.';
	}
	if (hasComma) {
		if (/^\d+,\d{1,2}$/.test(normalized)) return ',';
		if (/^\d{1,3}(,\d{3})+$/.test(normalized)) return '.';
		return null;
	}
	if (hasDot) {
		if (/^\d+\.\d{1,2}$/.test(normalized)) return '.';
		if (/^\d{1,3}(\.\d{3})+$/.test(normalized)) return ',';
		return null;
	}
	return null;
}

export function parseIsoDate(value: string): string | null {
	return parseDate(value, 'yyyy-mm-dd');
}

export function parseAmountToCents(value: string, decimalSeparator: ',' | '.'): number | null {
	let normalized = value.trim().replace(/[\s\u00A0\u202F]/g, '');
	if (!normalized) return null;
	let negative = false;
	if (normalized.startsWith('-')) {
		negative = true;
		normalized = normalized.slice(1);
	} else if (normalized.startsWith('+')) {
		normalized = normalized.slice(1);
	}
	if (decimalSeparator === ',') {
		normalized = normalized.replace(/\./g, '').replace(',', '.');
	} else {
		normalized = normalized.replace(/,/g, '');
	}
	if (!/^\d+(\.\d+)?$/.test(normalized)) return null;
	const cents = Math.round(Number.parseFloat(normalized) * 100);
	if (!Number.isFinite(cents)) return null;
	return negative ? -cents : cents;
}

function isValidDateOnly(value: string): boolean {
	const [year, month, day] = value.split('-').map(Number);
	const date = new Date(Date.UTC(year, month - 1, day));
	return (
		date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
	);
}

function isValidDateTime(value: string): boolean {
	const [datePart, timePart] = value.split('T');
	if (!isValidDateOnly(datePart)) return false;
	const [hour, minute, second] = timePart.split(':').map(Number);
	return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}
