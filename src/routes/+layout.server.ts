import { readConfig } from '#lib/server/config.ts';
import { latestCommitDate } from '#lib/server/git.ts';
import { ensureDataRepo, listStoredAccounts } from '#lib/server/repository.ts';
import type { LayoutServerLoad } from './$types';
import { getEnv } from '#lib/server/env.ts';
import { authRedirectUrl, canUploadCsv } from '#lib/server/auth.ts';

export const load: LayoutServerLoad = async ({ locals, url }) => {
	const env = getEnv();
	const repo = await ensureDataRepo();
	const [config, accounts, lastCommitDate] = await Promise.all([
		readConfig(repo),
		listStoredAccounts(repo),
		latestCommitDate(repo)
	]);
	return {
		user: locals.user,
		profileUrl: env.authDisabled ? null : env.authProfileUrl,
		logoutUrl:
			env.authDisabled || !env.authLogoutUrl
				? null
				: authRedirectUrl(env.authLogoutUrl, url.origin),
		config,
		canUploadStatements: accounts.some(({ account }) => canUploadCsv(locals.user, account)),
		lastCommitDate
	};
};
