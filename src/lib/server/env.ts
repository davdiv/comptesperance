import path from 'node:path';

export interface AppEnv {
	dataRepoPath: string;
	cacheDbPath: string;
	authDisabled: boolean;
	authLogoutUrl: string | null;
	authProfileUrl: string | null;
	readwriteGroup: string;
	readonlyGroup: string;
	gitAuthorName: string;
	gitAuthorEmail: string;
	maxEvidenceBytes: number;
	/** JSON file mapping account ids to Stripe API keys, kept outside the data repository. */
	stripeApiKeysFile: string | null;
}

export function getEnv(): AppEnv {
	const dataRepoPath = process.env.DATA_REPO_PATH?.trim() || './data';
	const cacheDbPath = process.env.CACHE_DB_PATH?.trim() || './.data/comptes.sqlite';
	const stripeApiKeysFile = process.env.STRIPE_API_KEYS_FILE?.trim();
	return {
		dataRepoPath: path.resolve(process.cwd(), dataRepoPath),
		cacheDbPath: path.resolve(process.cwd(), cacheDbPath),
		authDisabled: process.env.AUTH_DISABLED === 'true',
		authLogoutUrl: process.env.AUTH_LOGOUT_URL?.trim() || null,
		authProfileUrl: process.env.AUTH_PROFILE_URL?.trim() || null,
		readwriteGroup: process.env.AUTH_READWRITE_GROUP?.trim() || 'comptes-readwrite',
		readonlyGroup: process.env.AUTH_READONLY_GROUP?.trim() || 'comptes-readonly',
		gitAuthorName: process.env.GIT_AUTHOR_NAME?.trim() || 'comptes app',
		gitAuthorEmail: process.env.GIT_AUTHOR_EMAIL?.trim() || 'comptes@app.local',
		maxEvidenceBytes: Number(process.env.MAX_EVIDENCE_BYTES ?? 25 * 1024 * 1024),
		stripeApiKeysFile: stripeApiKeysFile ? path.resolve(process.cwd(), stripeApiKeysFile) : null
	};
}
