/**
What the shell knows about the caller's session.

- `loading` — `/user/me` is in flight.
- `signedIn` — it answered with an account.
- `signedOut` — it answered 401/403: render the landing page and sign-in.
- `error` — anything else (5xx, a dropped connection): we could not find
  out, so render a retry, never the sign-in prompt. Treating every failure
  as signed-out sent a signed-in caller to Cloudflare Access for nothing.
*/
type SessionStatus = 'loading' | 'signedIn' | 'signedOut' | 'error';

interface SessionSnapshot {
  hasUser: boolean;
  loading: boolean;
  error: { status: number } | null;
}

function isUnauthorizedStatus(status: number): boolean {
  return status === 401 || status === 403;
}

function resolveSessionStatus({ hasUser, loading, error }: Readonly<SessionSnapshot>): SessionStatus {
  if (hasUser) return 'signedIn';
  if (loading || error === null) return 'loading';
  return isUnauthorizedStatus(error.status) ? 'signedOut' : 'error';
}

export { isUnauthorizedStatus, resolveSessionStatus };
export type { SessionSnapshot, SessionStatus };
