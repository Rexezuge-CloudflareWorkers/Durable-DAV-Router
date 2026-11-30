/**
The endpoints the SPA and the worker share (`@rexezuge/contracts`): one definition validates the request on the worker,
documents it at `/docs` and types the call in the SPA.

Every `/user/*` route the router owns is here (account, backend registry, bucket listing and the per-bucket proxies).
The one thing that is not a contract is the wildcard `/user/volumes/:owner/:volume/*` and the WebDAV plane
`/:owner/:volume/*`: they are protocol proxies (RFC 4918 verbs, streamed bodies, backend-owned JSON), not endpoints with a
shape the router defines.
*/
import { defineContract } from '@rexezuge/contracts';
import { backendsContract } from './backends';
import { userContract } from './user';
import { volumesContract } from './volumes';

const routerContract = defineContract({ ...userContract, ...backendsContract, ...volumesContract });

export { backendIdentitySchema, backendProbeSchema, backendSchema, backendsContract } from './backends';
export type { BackendIdentityJson, BackendJson, BackendProbeJson } from './backends';
export { currentUserSchema, userContract } from './user';
export type { CurrentUserResponse } from './user';
export { aggregatedVolumeSchema, backendHealthSchema, volumeSchema, volumesContract } from './volumes';
export type { AggregatedVolumeJson, BackendHealthJson, VolumeJson } from './volumes';
export { routerContract };
