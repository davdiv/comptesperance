export type AccountSource = 'csv' | 'manual';
export type CsvFormat = 'ccp' | 'sumup';
export const CCP_DATE_FORMATS = [
	'dd/mm/yyyy',
	'mm/dd/yyyy',
	'yyyy/mm/dd',
	'dd/mm/yy',
	'mm/dd/yy',
	'yy/mm/dd'
] as const;
export type CcpDateFormat = (typeof CCP_DATE_FORMATS)[number];

export function isCcpDateFormat(value: unknown): value is CcpDateFormat {
	return typeof value === 'string' && (CCP_DATE_FORMATS as readonly string[]).includes(value);
}

export interface CsvAccountSettings {
	csv_format?: CsvFormat;
	ccp_account_number?: string;
	sumup_emails?: string[];
	upload_groups?: string[];
}

export interface Account extends CsvAccountSettings {
	id: string;
	name: string;
	source: AccountSource;
	notes?: string;
	created_at: string;
	updated_at: string;
}

export interface ManualTransaction {
	id: string;
	date: string;
	value_date?: string;
	amount_cents: number;
	label: string;
	description?: string;
	record_type?: string;
	status?: string;
	third_party_id?: string | null;
	category_id?: string;
	notes?: string;
	transfer_id?: string | null;
	evidence?: string[];
	payment_mode_id?: string;
	allocations?: ProjectAllocation[];
	excluded?: boolean;
	created_at?: string;
	updated_at?: string;
}

export interface TransactionAnnotation {
	notes?: string;
	category_id?: string;
	third_party_id?: string | null;
	transfer_id?: string | null;
	evidence?: string[];
	payment_mode_id?: string;
	allocations?: ProjectAllocation[];
	excluded?: boolean;
}

export interface ManualCheckpoint {
	id: string;
	date: string;
	balance_cents: number;
	note?: string;
}

export interface BalanceCheckpoint extends ManualCheckpoint {
	source: 'statement' | 'manual';
	statement_file?: string;
	ignored?: boolean;
}

export interface AccountFile {
	account: Account;
	checkpoints?: ManualCheckpoint[];
	reference_checkpoint?: string;
	ignored_statement_checkpoints?: string[];
	statement_date_formats?: Record<string, CcpDateFormat>;
	transactions?: ManualTransaction[];
	annotations?: Record<string, TransactionAnnotation>;
}

export interface ProjectAllocation {
	project_id: string;
	amount_cents: number;
	note?: string;
}

export interface Project {
	id: string;
	name: string;
	description?: string;
	budgets?: Record<string, number>;
	created_at: string;
	updated_at: string;
}

export interface ThirdParty {
	id: string;
	name: string;
	aliases: string[];
	created_at: string;
	updated_at: string;
}

export interface ParsedTransaction {
	id: string;
	raw: string[];
	date: string;
	value_date?: string;
	amount_cents: number;
	label: string;
	description?: string;
	record_type: string;
	status?: string;
	attributes?: Record<string, string>;
	excluded: boolean;
}

export interface CachedTransaction extends ParsedTransaction {
	account_id: string;
	source: AccountSource;
	source_files: string[];
	third_party_id: string | null;
	notes: string;
	category_id: string;
	payment_mode_id: string;
	allocations: ProjectAllocation[];
	transfer_id: string | null;
	evidence: string[];
	excluded: boolean;
}

export interface AccountTotals {
	account_id: string;
	incoming_cents: number;
	outgoing_cents: number;
	transaction_count: number;
	current_balance_cents: number;
}

export interface AppConfig {
	name: string;
}
export interface PaymentMode {
	id: string;
	name: string;
	archived?: boolean;
}
export interface Category extends PaymentMode {
	kind: 'income' | 'expense';
}
export interface DataConfig {
	app: AppConfig;
	categories: Category[];
	paymentModes: PaymentMode[];
}
