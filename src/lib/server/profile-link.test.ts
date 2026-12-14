import { afterEach, expect, it, vi } from 'vitest';
import { load } from '../../routes/+layout.server';

vi.mock('./repository', () => ({
	ensureDataRepo: vi.fn().mockResolvedValue('/data'),
	listStoredAccounts: vi.fn().mockResolvedValue([])
}));
vi.mock('./config', () => ({ readConfig: vi.fn().mockResolvedValue({}) }));
vi.mock('./git', () => ({
	latestCommitDate: vi.fn().mockResolvedValue('2026-12-14T12:20:00+01:00')
}));
afterEach(() => vi.unstubAllEnvs());

it('exposes the configured Authelia settings link and latest commit date for readers and writers independently of edit mode', async () => {
	vi.stubEnv('AUTH_DISABLED', 'false');
	vi.stubEnv('AUTH_PROFILE_URL', ' https://auth.example.org/settings/security ');
	for (const canWrite of [false, true]) {
		const data = await load({
			locals: { user: { canWrite } },
			url: new URL('https://example.org')
		} as never);
		expect(data).toMatchObject({
			profileUrl: 'https://auth.example.org/settings/security',
			lastCommitDate: '2026-12-14T12:20:00+01:00',
			user: { canWrite }
		});
	}
});

it('hides the profile link without a configured URL or when authentication is disabled', async () => {
	for (const [disabled, url] of [
		['false', ''],
		['true', 'https://auth.example.org/settings/security']
	]) {
		vi.stubEnv('AUTH_DISABLED', disabled);
		vi.stubEnv('AUTH_PROFILE_URL', url);
		expect(
			await load({ locals: { user: {} }, url: new URL('https://example.org') } as never)
		).toMatchObject({ profileUrl: null });
	}
});
