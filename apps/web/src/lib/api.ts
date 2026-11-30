import { ServiceError } from '@rexezuge/errors';
import { serviceErrorFromResponse } from '@rexezuge/web';

/**
 * The server's `Exception.Type` a failure carried, or `null` for anything that is not an API failure. The kit's client,
 * the contract client and `readDav` all reject with a `ServiceError`, so one reader answers for every call.
 */
function getBackendErrorType(error: unknown): string | null {
  return error instanceof ServiceError ? error.type || null : null;
}

/**
The upstream HTTP status a failure carried, or null for anything else.

Separate from `getBackendErrorType` because the two answer different questions and only one of them can distinguish *what
went wrong* from *what was asked*. A replication read against a backend predating the feature and a read against a bucket
that is not yours are both `404`; the type is the same `NotFound` in each case too. Only the status separates "this backend
has no such endpoint" from "you do not have this bucket", so it has to be readable without reaching into the error's shape
at the call site.
*/
function getBackendErrorStatus(error: unknown): number | null {
  return error instanceof ServiceError ? error.status : null;
}

/**
 * Read a WebDAV response as text. A `207` is a success (and may carry per-resource failures in its body); any other
 * non-2xx rejects with the kit's `ServiceError`, decoded from the `{ Exception }` envelope, the legacy shapes, or plain text.
 */
async function readDav(response: Response): Promise<string> {
  if (!response.ok && response.status !== 207) throw await serviceErrorFromResponse(response);
  return response.text();
}

export { getBackendErrorStatus, getBackendErrorType, readDav };
