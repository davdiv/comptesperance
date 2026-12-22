import { parse } from 'csv-parse/sync';
import { text } from './values';

export interface CsvRow<F extends string> {
	line: number;
	/** Cell values in the order of the header names. */
	raw: string[];
	/** All cell values in file order. */
	record: string[];
	get(field: F): string;
}

/** Parses a delimited file whose first line names the columns. */
export function parseHeaderedCsv<F extends string>(
	input: string,
	headerNames: Record<F, string>,
	optional: readonly F[] = [],
	delimiter = ','
): { rows: CsvRow<F>[] } | { error: string } {
	const records = parse(input, {
		delimiter,
		bom: true,
		skip_empty_lines: true,
		relax_quotes: true,
		relax_column_count: true
	}) as string[][];
	if (records.length === 0) return { error: 'File is empty.' };

	const header = records[0].map((name) => text(name).replaceAll('\u00a0', ' '));
	const fields = Object.keys(headerNames) as F[];
	const missing = fields.filter(
		(field) => !optional.includes(field) && !header.includes(headerNames[field])
	);
	if (missing.length > 0)
		return {
			error: `Missing expected column(s): ${missing.map((field) => headerNames[field]).join(', ')}.`
		};
	const indices = fields.map((field) => header.indexOf(headerNames[field]));
	return {
		rows: records.slice(1).map((record, offset) => {
			const raw = indices.map((index) => (index === -1 ? '' : text(record[index])));
			return {
				line: offset + 2,
				raw,
				record: record.map(text),
				get: (field: F) => raw[fields.indexOf(field)]
			};
		})
	};
}

/** Whether the first line of the contents contains all the given column names. */
export function hasHeaderColumns(input: string, names: string[], delimiter = ','): boolean {
	const line = input.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
	return line.includes(delimiter) && names.every((name) => line.includes(name));
}
