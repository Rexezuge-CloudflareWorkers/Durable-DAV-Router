import { defineContract, defineEndpoint } from '@rexezuge/contracts';
import { z } from 'zod';

/**
 * A bucket as the owning backend reports it. The router relays the backend's JSON unreshaped, so every schema here
 * is loose: the fields the SPA reads are typed, and anything else the backend adds rides through untouched.
 * `hrefPrefixMode` is optional because a backend predating the setting omits it, which reads as `base`.
 */
const volumeSchema = z.looseObject({
  owner: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  isPrivate: z.boolean(),
  hrefPrefixMode: z.enum(['base', 'root']).optional(),
  href: z.string(),
});

/**
A bucket in the aggregated listing: the backend's volume plus the router's own `backend` / `backendBaseUrl` stamps.
*/
const aggregatedVolumeSchema = volumeSchema.extend({
  fullName: z.string(),
  backend: z.string(),
  backendBaseUrl: z.string().optional(),
});

/**
 * One backend's outcome in the fan-out. A backend being down is the normal state of a self-hosted deployment, so a
 * failure is an entry here with the upstream status, not an error response.
 */
const backendHealthSchema = z.object({
  slug: z.string(),
  ok: z.boolean(),
  status: z.number().optional(),
  error: z.string().optional(),
  replicaOf: z.string().nullable(),
});

const selectorQuery = z.object({ backend: z.string().optional() });
const volumeParams = z.object({ owner: z.string(), volume: z.string() });

// Backend-owned: the router validates neither field set nor values, because the backend does and its answer is
// relayed verbatim. The body is forwarded as parsed JSON, so an unknown field is never dropped.
const volumeBody = z.record(z.string(), z.unknown());

const volumesContract = defineContract({
  listVolumes: defineEndpoint({
    method: 'GET',
    path: '/user/volumes',
    summary: 'List the buckets across every registered backend',
    description: 'Fail-soft per backend: an unreachable backend is reported in `backends`, never as an error.',
    tags: ['volumes'],
    auth: 'access',
    query: selectorQuery,
    response: z.object({ volumes: z.array(aggregatedVolumeSchema), backends: z.array(backendHealthSchema) }),
    errors: { 404: 'No backend matches' },
  }),
  createVolume: defineEndpoint({
    method: 'POST',
    path: '/user/volumes',
    summary: 'Create a bucket on a backend',
    description: "The backend's own answer (status and body) is relayed verbatim.",
    tags: ['volumes'],
    auth: 'access',
    query: selectorQuery,
    body: volumeBody,
    status: 201,
    response: volumeSchema,
    errors: { 404: 'No backend matches', 409: 'Several backends match; name one with ?backend=' },
  }),
  getVolume: defineEndpoint({
    method: 'GET',
    path: '/user/volumes/:owner/:volume',
    summary: 'Read one bucket from its backend',
    tags: ['volumes'],
    auth: 'access',
    params: volumeParams,
    query: selectorQuery,
    response: volumeSchema,
    errors: { 404: 'No backend matches', 409: 'Several backends match; name one with ?backend=' },
  }),
  updateVolume: defineEndpoint({
    method: 'PATCH',
    path: '/user/volumes/:owner/:volume',
    summary: 'Edit a bucket on its backend',
    tags: ['volumes'],
    auth: 'access',
    params: volumeParams,
    query: selectorQuery,
    body: volumeBody,
    response: volumeSchema,
    errors: { 404: 'No backend matches', 409: 'Several backends match; name one with ?backend=' },
  }),
  deleteVolume: defineEndpoint({
    method: 'DELETE',
    path: '/user/volumes/:owner/:volume',
    summary: 'Delete a bucket on its backend',
    tags: ['volumes'],
    auth: 'access',
    params: volumeParams,
    query: selectorQuery,
    response: z.object({ ok: z.boolean() }),
    errors: { 404: 'No backend matches', 409: 'Several backends match; name one with ?backend=' },
  }),
});

export { aggregatedVolumeSchema, backendHealthSchema, volumeSchema, volumesContract };
export type VolumeJson = z.infer<typeof volumeSchema>;
export type AggregatedVolumeJson = z.infer<typeof aggregatedVolumeSchema>;
export type BackendHealthJson = z.infer<typeof backendHealthSchema>;
