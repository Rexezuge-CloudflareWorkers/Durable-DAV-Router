import { createApiClient, createContractClient } from '@rexezuge/web';
import type { ApiClient } from '@rexezuge/web';
import { routerContract } from '@durable-dav-router/contracts';

/**
 * The SPA's transport: the kit's `createApiClient` over the global `fetch`, same-origin, with the family's error
 * decoding (every rejection is a `ServiceError` carrying the server's `Exception.Type` and the HTTP status).
 */
const apiClient: ApiClient = createApiClient((input, init) => fetch(input, init));

/**
 * One typed call per endpoint of the router's own contract (account, backend registry, bucket listing and the per-bucket
 * proxies): the same definitions the worker registers, so a renamed field breaks the build instead of a browser.
 */
const routerApi = createContractClient(routerContract, { apiClient });

export { apiClient, routerApi };
