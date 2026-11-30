import type { AggregatedVolume, BackendHealth, DavHrefPrefixMode, VolumeDetail } from '../types';
import { routerApi } from './apiClient';

/**
 * The backend's volume JSON, verbatim.
 *
 * The router proxies `/user/volumes*` without reshaping it, so every field is
 * the backend's own. `hrefPrefixMode` is optional because a backend predating
 * the setting omits it — coercing here rather than at each read keeps the
 * "unknown means the conforming default" rule in one place.
 */
type VolumeJson = {
  owner: string;
  name: string;
  description: string | null;
  isPrivate: boolean;
  hrefPrefixMode?: DavHrefPrefixMode;
  href: string;
};

function toVolumeDetail(data: VolumeJson): VolumeDetail {
  return {
    owner: data.owner,
    name: data.name,
    fullName: `${data.owner}/${data.name}`,
    description: data.description,
    isPrivate: data.isPrivate,
    hrefPrefixMode: data.hrefPrefixMode === 'root' ? 'root' : 'base',
    href: data.href,
  };
}

export async function listMyVolumes(backend?: string | null): Promise<{ volumes: AggregatedVolume[]; backends: BackendHealth[] }> {
  const data = await routerApi.listVolumes({ query: backend ? { backend } : {} });
  return { volumes: data.volumes, backends: data.backends };
}

export async function loadVolume(owner: string, volume: string, backend?: string | null): Promise<VolumeDetail> {
  const data = await routerApi.getVolume({ params: { owner, volume }, query: backend ? { backend } : {} });
  return toVolumeDetail(data as VolumeJson);
}

export async function updateVolume(
  owner: string,
  volume: string,
  patch: { description?: string | null; isPrivate?: boolean; hrefPrefixMode?: DavHrefPrefixMode },
  backend?: string | null,
): Promise<VolumeDetail> {
  return toVolumeDetail(
    (await routerApi.updateVolume({ params: { owner, volume }, query: backend ? { backend } : {}, body: patch })) as VolumeJson,
  );
}

export async function deleteVolume(owner: string, volume: string, backend?: string | null): Promise<{ ok: boolean }> {
  return routerApi.deleteVolume({ params: { owner, volume }, query: backend ? { backend } : {} });
}

/**
 * Create a bucket on a backend. The backend's own answer is relayed, so its fields (`owner`, `name`, ...) are the
 * backend's; the caller reads the ones it needs.
 */
export async function createVolume(
  backend: string,
  input: { owner: string; name: string; isPrivate: boolean },
): Promise<{ owner: string; name: string }> {
  const created = await routerApi.createVolume({ query: { backend }, body: input });
  return { owner: created.owner, name: created.name };
}
