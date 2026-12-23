import type { MiddlewareHandler } from 'astro';
import { getSessionFromContext } from '@/lib/auth';
import { logger } from '@/utils/logger';

const SESSION_COOKIE = 'better-auth.session_token';
const RETRY_AFTER_SECONDS = 5;

const unavailablePage = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <meta name="referrer" content="no-referrer" />
    <meta http-equiv="refresh" content="${RETRY_AFTER_SECONDS}" />
    <title>AlphaPush</title>
  </head>
  <body style="display:grid;place-items:center;min-height:90vh;font-family:system-ui,sans-serif;text-align:center">
    <main>
      <h1 style="font-size:1.25rem">AlphaPush is temporarily unavailable</h1>
      <p>You are still signed in. This page will try again in a few seconds.</p>
    </main>
  </body>
</html>`;

/**
 * Resolve the session before rendering. A database failure must be a retryable
 * error, not a signed-out page. Successful lookups are reused for the request.
 */
export const onRequest: MiddlewareHandler = async (context, next) => {
  const { pathname } = context.url;
  // These routes talk to Better Auth directly and must see the original request.
  if (context.isPrerendered || pathname.startsWith('/api/auth/') || pathname.startsWith('/api/session/') ||
      !context.request.headers.get('cookie')?.includes(SESSION_COOKIE)) {
    return next();
  }

  try {
    await getSessionFromContext(context);
  } catch (error) {
    logger.error('Session lookup is unavailable:', error);
    const isApi = pathname.startsWith('/api/') || context.request.method !== 'GET';
    return new Response(isApi ? JSON.stringify({ error: 'Service temporarily unavailable' }) : unavailablePage, {
      status: 503,
      headers: {
        'Content-Type': isApi ? 'application/json' : 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': String(RETRY_AFTER_SECONDS),
      },
    });
  }

  return next();
};
