import fetch from 'node-fetch';

const API_ORIGIN = 'https://api.smartthings.com';
const API_BASE = `${API_ORIGIN}/v1`;

/** Public API content negotiation (matches SmartThings SDK defaults). */
const ACCEPT = 'application/vnd.smartthings+json;v=20200501, application/json;q=0.9';

export interface Scene {
  sceneId: string;
  sceneName: string;
}

function authHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: ACCEPT,
  };
}

function normalizeScene(raw: Record<string, unknown>): Scene | null {
  const sceneId = (raw.sceneId ?? raw.id) as string | undefined;
  if (!sceneId || typeof sceneId !== 'string') {
    return null;
  }
  const sceneName = String(raw.sceneName ?? raw.name ?? '').trim();
  return { sceneId, sceneName };
}

function normalizeScenes(rawItems: unknown[]): Scene[] {
  const out: Scene[] = [];
  for (const raw of rawItems) {
    if (raw && typeof raw === 'object') {
      const s = normalizeScene(raw as Record<string, unknown>);
      if (s) {
        out.push(s);
      }
    }
  }
  return out;
}

function resolveNextUrl(href: string): string {
  if (href.startsWith('https://')) {
    return href;
  }
  if (href.startsWith('/')) {
    return `${API_ORIGIN}${href}`;
  }
  return `${API_BASE}/${href}`;
}

interface PageBody {
  items?: unknown[];
  _links?: { next?: { href?: string } };
}

export type SceneListRawPageCallback = (info: { url: string; body: unknown }) => void;

async function fetchAllScenePages(
  accessToken: string,
  initialUrl: string,
  onRawPage?: SceneListRawPageCallback,
): Promise<Scene[]> {
  const merged: Scene[] = [];
  const seen = new Set<string>();
  let url: string | null = initialUrl;

  while (url) {
    const pageUrl = url;
    const res = await fetch(pageUrl, { headers: authHeaders(accessToken) });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`SmartThings API error (${res.status}): ${text}`);
    }

    const data = (await res.json()) as PageBody | unknown[];
    onRawPage?.({ url: pageUrl, body: data });
    const rawItems = Array.isArray(data) ? data : (data.items ?? []);
    for (const s of normalizeScenes(rawItems)) {
      if (!seen.has(s.sceneId)) {
        seen.add(s.sceneId);
        merged.push(s);
      }
    }

    const nextHref = Array.isArray(data) ? undefined : data._links?.next?.href;
    url = nextHref ? resolveNextUrl(nextHref) : null;
  }

  return merged;
}

export async function listLocationIds(accessToken: string): Promise<string[]> {
  const res = await fetch(`${API_BASE}/locations`, {
    headers: authHeaders(accessToken),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`SmartThings API error (${res.status}): ${text}`);
  }
  const data = (await res.json()) as { items?: Array<{ locationId?: string }> };
  const ids = (data.items ?? [])
    .map((l) => l.locationId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  return ids;
}

export interface ListScenesOptions {
  /** Called with each parsed JSON page (global and per-location) for debugging. */
  onRawPage?: SceneListRawPageCallback;
}

/**
 * List scenes: merge paginated global `GET /v1/scenes` with per-location
 * `GET /v1/scenes?locationId=…` for every location.
 *
 * SmartThings sometimes returns only a subset from the global list; scenes can
 * appear only when `locationId` is set—so we always merge and dedupe by sceneId.
 */
export async function listScenes(accessToken: string, options?: ListScenesOptions): Promise<Scene[]> {
  const onRawPage = options?.onRawPage;
  const merged: Scene[] = [];
  const seen = new Set<string>();

  const add = (scenes: Scene[]) => {
    for (const s of scenes) {
      if (!seen.has(s.sceneId)) {
        seen.add(s.sceneId);
        merged.push(s);
      }
    }
  };

  add(await fetchAllScenePages(accessToken, `${API_BASE}/scenes`, onRawPage));

  const locationIds = await listLocationIds(accessToken);
  for (const locationId of locationIds) {
    const query = new URLSearchParams({ locationId });
    add(
      await fetchAllScenePages(
        accessToken,
        `${API_BASE}/scenes?${query.toString()}`,
        onRawPage,
      ),
    );
  }

  return merged;
}

export async function executeScene(accessToken: string, sceneId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/scenes/${encodeURIComponent(sceneId)}/execute`, {
    method: 'POST',
    headers: {
      ...authHeaders(accessToken),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`SmartThings API error (${res.status}): ${text}`);
  }
}

export function getSceneIdByName(name: string, scenes: Scene[]): string | undefined {
  const normalized = name.trim().toLowerCase();
  const match = scenes.find((s) => (s.sceneName ?? '').trim().toLowerCase() === normalized);
  return match?.sceneId;
}
