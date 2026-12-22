import type { DateFormat, CsvFormat, ParsedTransaction } from '#lib/types.ts';
import { detectCcp, parseCcpReport, type CcpAccountMeta } from './ccp';
import { detectHelloasso, parseHelloassoReport } from './helloasso';
import { detectStripe, parseStripeReport } from './stripe';
import { detectStripePayouts, parseStripePayouts } from './stripe-payouts';
import { detectStripeSnapshot, parseStripeSnapshot } from './stripe-snapshot';
import { detectSumup, parseSumupReport } from './sumup';

export type { DateFormat, CsvFormat } from '#lib/types.ts';

export interface ParsedCsvStatement {
	format: CsvFormat;
	transactions: ParsedTransaction[];
	errors: string[];
	account?: CcpAccountMeta | null;
	/** Set when the format has a configurable date format. */
	dateFormat?: DateFormat;
	/** Account identifiers found in list-identified formats (SumUp emails, Stripe descriptors). */
	identifiers?: string[];
	/** Statement file date, when it is not the date of the latest row. */
	statementDate?: string;
}

export interface CsvParseOptions {
	dateFormat?: DateFormat;
}

export function detectCsvFormat(input: string): CsvFormat | null {
	if (detectSumup(input)) return 'sumup';
	if (detectStripe(input) || detectStripePayouts(input) || detectStripeSnapshot(input))
		return 'stripe';
	if (detectHelloasso(input)) return 'helloasso';
	if (detectCcp(input)) return 'ccp';
	return null;
}

export function parseCsvStatement(
	input: string,
	format: CsvFormat,
	options: CsvParseOptions = {}
): ParsedCsvStatement {
	const parsers = {
		ccp: () => parseCcpReport(input, options),
		sumup: () => parseSumupReport(input),
		stripe: () =>
			detectStripeSnapshot(input)
				? parseStripeSnapshot(input)
				: detectStripePayouts(input)
					? parseStripePayouts(input, options)
					: parseStripeReport(input, options),
		helloasso: () => parseHelloassoReport(input)
	} satisfies Record<CsvFormat, () => Omit<ParsedCsvStatement, 'format'>>;
	return { format, ...parsers[format]() };
}
