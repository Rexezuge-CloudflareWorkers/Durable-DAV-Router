import type { RouterBackend } from '../types';
import type { BackendProbeJson } from '@durable-dav-router/contracts';
import { routerApi } from './apiClient';

export async function listBackends(): Promise<RouterBackend[]> {
  const data = await routerApi.listBackends();
  return data.backends;
}

export async function createBackend(input: {
  slug: string;
  baseUrl: string;
  displayName?: string | null;
  replicaOf?: string | null;
}): Promise<RouterBackend> {
  return routerApi.createBackend({ body: input });
}

export async function updateBackend(
  slug: string,
  patch: { baseUrl?: string; displayName?: string | null; replicaOf?: string | null },
): Promise<RouterBackend> {
  return routerApi.updateBackend({ params: { slug }, body: patch });
}

export async function deleteBackend(slug: string): Promise<{ ok: boolean }> {
  return routerApi.deleteBackend({ params: { slug } });
}

export type BackendProbe = BackendProbeJson;

export async function probeBackend(slug: string): Promise<BackendProbe> {
  return routerApi.probeBackend({ params: { slug } });
}

export async function getBackendIdentity(slug: string): Promise<{ slug: string; username: string | null }> {
  return routerApi.getBackendIdentity({ params: { slug } });
}
