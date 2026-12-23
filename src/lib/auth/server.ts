import { env } from 'cloudflare:workers';
import type { APIContext } from 'astro';
import { createAuth } from './config';

export type UserRole = 'admin' | 'user';

type BetterAuthSession = Awaited<ReturnType<ReturnType<typeof createAuth>['api']['getSession']>>;
type SessionWithRole = NonNullable<BetterAuthSession> & {
  user: NonNullable<BetterAuthSession>['user'] & {
    role?: UserRole;
  };
};
export type AuthSession = SessionWithRole | null;

export interface GetSessionOptions {
  disableCookieCache?: boolean;
}

// The middleware, page and header of one request share a single lookup.
const requestSessions = new WeakMap<Request, AuthSession>();

/**
 * Get the current session from Better Auth.
 * Returns null only when there is no valid session. Lookup failures are thrown,
 * so an outage is never mistaken for a sign-out.
 */
export async function getSession(request: Request, db: D1Database, options: GetSessionOptions = {}): Promise<AuthSession> {
  if (!options.disableCookieCache && requestSessions.has(request)) return requestSessions.get(request)!;
  const auth = createAuth(db, { baseURL: new URL(request.url).origin });

  try {
    const session = await auth.api.getSession({
      headers: request.headers,
      query: options.disableCookieCache ? { disableCookieCache: true } : undefined,
    });

    requestSessions.set(request, session as AuthSession);
    return session as AuthSession;
  } catch (error) {
    if ((error as { statusCode?: unknown } | null)?.statusCode === 401) return null;
    throw error;
  }
}

/**
 * Get session for Astro API routes
 */
export async function getSessionFromContext(context: APIContext, options: GetSessionOptions = {}) {
  return getSession(context.request, env.DB, options);
}

/**
 * Require authentication - throws if not authenticated
 */
export async function requireAuth(context: APIContext) {
  const session = await getSessionFromContext(context);

  if (!session || !session.user) {
    throw new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return session;
}

/**
 * Check if user is admin
 */
export function isAdmin(session: { user: { email: string; role?: UserRole } } | null): boolean {
  if (!session?.user) return false;

  const ADMIN_EMAILS = import.meta.env.ADMIN_EMAILS?.split(',').map((email: string) => email.trim()).filter(Boolean) || [];
  return session.user.role === 'admin' || ADMIN_EMAILS.includes(session.user.email);
}
