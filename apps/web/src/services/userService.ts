import { buildQuery, createApiClient } from '@rexezuge/web';
import type { ApiClient } from '@rexezuge/web';
import type { CurrentUser } from '../types';

const kitClient: ApiClient = createApiClient((input, init) => fetch(input, init));

// Deduplicates concurrent reads (e.g. StrictMode double-effects) so the
// shell issues a single `GET /user/me`. Keyed by URL and cleared on settle,
// so a later explicit reload refetches.
const inflightReads = new Map<string, Promise<unknown>>();

/**
The client the kit's `useCurrentUser` reads `/user/me` through.

Its rejections are `ServiceError`s, so the shell can tell a 401/403 from a 5xx.
`get` shares one in-flight request, because the kit hook re-issues on the
StrictMode remount and the profile call sits in front of every view.
*/
export const currentUserClient: ApiClient = {
  ...kitClient,
  get: async <T>(path: string, params?: Parameters<ApiClient['get']>[1]): Promise<T> => {
    const key = `${path}${params === undefined ? '' : buildQuery(params)}`;
    let inflight = inflightReads.get(key);
    if (!inflight) {
      inflight = kitClient.get<T>(path, params).finally(() => inflightReads.delete(key));
      inflightReads.set(key, inflight);
    }
    return inflight as Promise<T>;
  },
};

export async function loadCurrentUser(): Promise<CurrentUser> {
  return currentUserClient.get<CurrentUser>('/user/me');
}
