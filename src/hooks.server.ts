import type { Handle, ServerInit } from '@sveltejs/kit/hooks';
import { paraglideMiddleware } from '#lib/paraglide/server.js';
import { getTextDirection } from '#lib/paraglide/runtime.js';
import { getSessionUser } from '#lib/server/auth.ts';
import { withCommitAuthor } from '#lib/server/commit-author.ts';
import { syncOutputsOnStartup } from '#lib/server/project-outputs.ts';
import { ensureDataRepo } from '#lib/server/repository.ts';

export const init: ServerInit = async () => {
	const root = await ensureDataRepo();
	await syncOutputsOnStartup(root);
};

const PUBLIC_PATHS = new Set(['/healthz', '/robots.txt', '/favicon.svg']);

const paraglideHandle: Handle = ({ event, resolve }) =>
	paraglideMiddleware(event.request, ({ request: localizedRequest, locale }) => {
		return resolve(
			{ ...event, request: localizedRequest },
			{
				transformPageChunk: ({ html }) => {
					return html.replace('%lang%', locale).replace('%dir%', getTextDirection(locale));
				}
			}
		);
	});

export const handle: Handle = ({ event, resolve }) => {
	if (PUBLIC_PATHS.has(event.url.pathname)) {
		return resolve(event);
	}
	const user = getSessionUser(event);
	if (!user) {
		if (event.request.headers.get('remote-user')?.trim())
			return new Response('Forbidden', { status: 403 });
		return new Response('Unauthorized', { status: 401 });
	}
	event.locals.user = user;
	return withCommitAuthor(user, () => paraglideHandle({ event, resolve }));
};
