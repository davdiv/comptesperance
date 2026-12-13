import type { CcpDateFormat, CsvFormat, ParsedTransaction } from '#lib/types.ts';
import { detectCcp, parseCcpReport, type CcpAccountMeta } from './ccp';
import { detectSumup, parseSumupReport } from './sumup';

export type { CcpDateFormat, CsvFormat } from '#lib/types.ts';

export interface ParsedCsvStatement {
	format: CsvFormat;
	transactions: ParsedTransaction[];
	errors: string[];
	account?: CcpAccountMeta | null;
	dateFormat?: CcpDateFormat;
	emails?: string[];
}

export interface CsvParseOptions {
	ccpDateFormat?: CcpDateFormat;
}

export function detectCsvFormat(input: string): CsvFormat | null {
	if (detectSumup(input)) return 'sumup';
	if (detectCcp(input)) return 'ccp';
	return null;
}

export function parseCsvStatement(
	input: string,
	format: CsvFormat,
	options: CsvParseOptions = {}
): ParsedCsvStatement {
	return {
		format,
		...(format === 'sumup'
			? parseSumupReport(input)
			: parseCcpReport(input, { dateFormat: options.ccpDateFormat }))
	};
}
