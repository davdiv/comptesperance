import { decode } from 'he';
import type { CcpDateFormat } from '#lib/types.ts';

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

const CCP_DATE_PATTERNS: Record<CcpDateFormat, RegExp> = {
	'dd/mm/yyyy': /^(\d{2})\/(\d{2})\/(\d{4})$/,
	'mm/dd/yyyy': /^(\d{2})\/(\d{2})\/(\d{4})$/,
	'yyyy/mm/dd': /^(\d{4})\/(\d{2})\/(\d{2})$/,
	'dd/mm/yy': /^(\d{2})\/(\d{2})\/(\d{2})$/,
	'mm/dd/yy': /^(\d{2})\/(\d{2})\/(\d{2})$/,
	'yy/mm/dd': /^(\d{2})\/(\d{2})\/(\d{2})$/
};

export function parseCcpDate(value: string, format: CcpDateFormat): string | null {
	const match = CCP_DATE_PATTERNS[format].exec(value.trim());
	if (!match) return null;
	const [, first, second, third] = match;
	let year: string;
	let month: string;
	let day: string;
	switch (format) {
		case 'dd/mm/yyyy':
			[day, month, year] = [first, second, third];
			break;
		case 'mm/dd/yyyy':
			[month, day, year] = [first, second, third];
			break;
		case 'yyyy/mm/dd':
			[year, month, day] = [first, second, third];
			break;
		case 'dd/mm/yy':
			[day, month, year] = [first, second, `20${third}`];
			break;
		case 'mm/dd/yy':
			[month, day, year] = [first, second, `20${third}`];
			break;
		case 'yy/mm/dd':
			[year, month, day] = [`20${first}`, second, third];
			break;
	}
	const iso = `${year}-${month}-${day}`;
	return isValidDateOnly(iso) ? iso : null;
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
	const trimmed = value.trim();
	const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
	if (dateOnly) {
		const iso = `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`;
		return isValidDateOnly(iso) ? iso : null;
	}
	const dateTime = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
	if (!dateTime) return null;
	const [, year, month, day, hour, minute, second = '00'] = dateTime;
	const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
	return isValidDateTime(iso) ? iso : null;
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
