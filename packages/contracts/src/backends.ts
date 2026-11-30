import { defineContract, defineEndpoint } from '@rexezuge/contracts';
import { z } from 'zod';

/**
 * A registered backend, as the API reports it (camelCase: the database row is snake_case and the router translates
 * in exactly one place).
 */
const backendSchema = z.object({
  slug: z.string(),
  baseUrl: z.string(),
  displayName: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastSeenAt: z.number().nullable(),
  lastStatus: z.number().nullable(),
  backendUsername: z.string().nullable(),
  /**
  The live backend this one mirrors, or `null` when it is itself live. Presentation only: no route branches on it.
  */
  replicaOf: z.string().nullable(),
});

const slugParams = z.object({ slug: z.string() });

// The field values are validated by `BackendService` (a slug alphabet, an origin-only `baseUrl`, the replica
// relationship), so the wire schema only fixes shape and type: a non-string is a 400 here, a bad value a 400 there.
const createBackendBody = z.object({
  slug: z.string(),
  baseUrl: z.string(),
  displayName: z.string().nullable().optional(),
  replicaOf: z.string().nullable().optional(),
});

const updateBackendBody = z.object({
  baseUrl: z.string().optional(),
  displayName: z.string().nullable().optional(),
  replicaOf: z.string().nullable().optional(),
});

const originProbeSchema = z.object({ status: z.number().nullable(), error: z.string().nullable() });

const backendProbeSchema = z.object({
  slug: z.string(),
  baseUrl: z.string(),
  health: originProbeSchema,
  volumes: originProbeSchema,
});

const backendIdentitySchema = z.object({ slug: z.string(), username: z.string().nullable() });

const backendsContract = defineContract({
  listBackends: defineEndpoint({
    method: 'GET',
    path: '/user/backends',
    summary: 'List the registered backends',
    tags: ['backends'],
    auth: 'access',
    response: z.object({ backends: z.array(backendSchema) }),
  }),
  createBackend: defineEndpoint({
    method: 'POST',
    path: '/user/backends',
    summary: 'Register a backend',
    tags: ['backends'],
    auth: 'access',
    body: createBackendBody,
    status: 201,
    response: backendSchema,
    errors: { 409: 'The slug is already registered, or the quota is reached' },
  }),
  getBackend: defineEndpoint({
    method: 'GET',
    path: '/user/backends/:slug',
    summary: 'Read one backend',
    tags: ['backends'],
    auth: 'access',
    params: slugParams,
    response: backendSchema,
    errors: { 404: 'No such backend' },
  }),
  updateBackend: defineEndpoint({
    method: 'PATCH',
    path: '/user/backends/:slug',
    summary: 'Edit a backend',
    tags: ['backends'],
    auth: 'access',
    params: slugParams,
    body: updateBackendBody,
    response: backendSchema,
    errors: { 404: 'No such backend' },
  }),
  deleteBackend: defineEndpoint({
    method: 'DELETE',
    path: '/user/backends/:slug',
    summary: 'Remove a backend',
    tags: ['backends'],
    auth: 'access',
    params: slugParams,
    response: z.object({ ok: z.boolean() }),
    errors: { 404: 'No such backend' },
  }),
  getBackendIdentity: defineEndpoint({
    method: 'GET',
    path: '/user/backends/:slug/me',
    summary: 'Read the username the caller owns on a backend',
    description: 'A failing backend answers with its own status and body, unreshaped.',
    tags: ['backends'],
    auth: 'access',
    params: slugParams,
    response: backendIdentitySchema,
    errors: { 404: 'No such backend' },
  }),
  probeBackend: defineEndpoint({
    method: 'GET',
    path: '/user/backends/:slug/probe',
    summary: 'Probe what the router sees when it fetches a backend',
    tags: ['backends'],
    auth: 'access',
    params: slugParams,
    response: backendProbeSchema,
    errors: { 404: 'No such backend' },
  }),
});

export { backendIdentitySchema, backendProbeSchema, backendSchema, backendsContract };
export type BackendJson = z.infer<typeof backendSchema>;
export type BackendProbeJson = z.infer<typeof backendProbeSchema>;
export type BackendIdentityJson = z.infer<typeof backendIdentitySchema>;
