export type AccountSource = 'csv' | 'manual';
export const CSV_FORMATS = ['ccp', 'sumup', 'stripe', 'helloasso'] as const;
export type CsvFormat = (typeof CSV_FORMATS)[number];
export const DATE_FORMATS = [
	'yyyy-mm-dd',
	'dd/mm/yyyy',
	'mm/dd/yyyy',
	'yyyy/mm/dd',
	'dd/mm/yy',
	'mm/dd/yy',
	'yy/mm/dd'
] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

export function isDateFormat(value: unknown): value is DateFormat {
	return typeof value === 'string' && (DATE_FORMATS as readonly string[]).includes(value);
}

export interface CsvAccountSettings {
	csv_format?: CsvFormat;
	ccp_account_number?: string;
	sumup_emails?: string[];
	stripe_descriptors?: string[];
	helloasso_slugs?: string[];
	/** Name of the account's API key in the `STRIPE_API_KEYS_FILE` secrets file. */
	stripe_key_name?: string;
	/** Groups whose members can run a Stripe API sync without edit mode. */
	stripe_sync_groups?: string[];
	upload_groups?: string[];
}

export interface Account extends CsvAccountSettings {
	id: string;
	name: string;
	source: AccountSource;
	notes?: string;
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
}

export interface TransactionAnnotation {
	notes?: string;
	category_id?: string;
	third_party_id?: string | null;
	transfer_id?: string | null;
	/** Keeps the row out of computed internal transfers after it was unlinked from one. */
	no_auto_transfer?: boolean;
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
	statement_date_formats?: Record<string, DateFormat>;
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
}

export interface ThirdParty {
	id: string;
	name: string;
	names?: string[];
	emails?: string[];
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
	email: string | null;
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
	rules: ImportRule[];
	app: AppConfig;
	categories: Category[];
	paymentModes: PaymentMode[];
}

export type ClassificationField =
	'third_party_id' | 'category_id' | 'payment_mode_id' | 'excluded' | 'allocations';
export interface FieldSource {
	source: 'explicit' | 'rule' | 'email' | 'name' | 'ambiguous' | 'guess' | 'transfer' | 'none';
	rule_id?: string;
	rule_name?: string;
	/** Saved third parties matched by an ambiguous e-mail or name. */
	party_ids?: string[];
}
export interface ImportRule {
	id: string;
	name: string;
	enabled?: boolean;
	conditions: import('./conditions').ConditionNode;
	set: Partial<
		Record<'third_party_id' | 'category_id' | 'payment_mode_id' | 'project_id', string>
	> & {
		excluded?: boolean;
	};
}

export type ImportRuleDraft = Omit<ImportRule, 'id'> & { id?: string };
