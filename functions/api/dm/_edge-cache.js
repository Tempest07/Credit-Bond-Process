const CACHE_ORIGIN = 'https://dm-edge-cache.internal';
const CACHE_VERSION = 'v1';
const MAX_INLINE_QUERY_LENGTH = 1200;

export const DM_EDGE_CACHE_POLICY = Object.freeze({
  '/bond/primary/data': { ttl: 30, cacheEmpty: false },
  '/bond/basic-info/info': { ttl: 60, cacheEmpty: false },
  '/bond/basic-info/outstanding-bonds': { ttl: 300, cacheEmpty: false },
  '/company/basic-info/info': { ttl: 600, cacheEmpty: false },
  '/company/rating/data': { ttl: 300, cacheEmpty: false },
  '/bond/rating/data': { ttl: 300, cacheEmpty: false },
  '/bond/analysis/implied-rating': { ttl: 300, cacheEmpty: false },
  '/bond/default-rate/data': { ttl: 300, cacheEmpty: false },
  '/bond/yield-curve/data': { ttl: 300, cacheEmpty: false },
});

export function defaultDmEdgeCache() {
  return globalThis.caches?.default || null;
}

export function normalizeDmCacheRoute(path = '') {
  return String(path || '').trim().replace(/^\/dm-quant-func-service\/api\/v1/, '');
}

export function dmEdgeCachePolicyFor(path = '') {
  return DM_EDGE_CACHE_POLICY[normalizeDmCacheRoute(path)] || null;
}

export function canonicalDmParamsString(params = {}) {
  if (!params || typeof params !== 'object') return '{}';
  const entries = Object.entries(params)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => [
      String(key),
      Array.isArray(value)
        ? value.map(item => String(item ?? '')).join(',')
        : typeof value === 'object'
          ? JSON.stringify(value)
          : String(value),
    ])
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

export function hasCacheableDmPayload(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value.list)) return value.list.length > 0;
  if (Array.isArray(value.rows)) return value.rows.length > 0;
  if (Array.isArray(value.records)) return value.records.length > 0;
  if (Array.isArray(value.data)) return value.data.length > 0;
  return Object.keys(value).length > 0;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value || '')));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function buildDmEdgeCacheRequest({ path = '', params = {}, today = '' } = {}) {
  const route = normalizeDmCacheRoute(path);
  if (!route || !today) return null;
  const serialized = canonicalDmParamsString(params);
  const url = new URL(`/${CACHE_VERSION}/${encodeURIComponent(String(today))}/${encodeURIComponent(route)}`, CACHE_ORIGIN);
  if (serialized.length <= MAX_INLINE_QUERY_LENGTH) {
    url.searchParams.set('p', serialized);
  } else {
    url.searchParams.set('h', await sha256Hex(serialized));
  }
  return new Request(url.toString(), { method: 'GET' });
}

export async function readDmEdgeCache(edgeCache, { path = '', params = {}, today = '' } = {}) {
  const policy = dmEdgeCachePolicyFor(path);
  if (!edgeCache || !policy) return null;
  try {
    const request = await buildDmEdgeCacheRequest({ path, params, today });
    if (!request) return null;
    const matched = await edgeCache.match(request);
    if (!matched || !matched.ok) return null;
    const data = await matched.json();
    if (!policy.cacheEmpty && !hasCacheableDmPayload(data)) return null;
    return data;
  } catch {
    return null;
  }
}

export function writeDmEdgeCache(edgeCache, { path = '', params = {}, today = '', data, waitUntil } = {}) {
  const policy = dmEdgeCachePolicyFor(path);
  if (!edgeCache || !policy) return;
  if (!policy.cacheEmpty && !hasCacheableDmPayload(data)) return;
  const task = (async () => {
    try {
      const request = await buildDmEdgeCacheRequest({ path, params, today });
      if (!request) return;
      const response = new Response(JSON.stringify(data), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${policy.ttl}`,
        },
      });
      await edgeCache.put(request, response);
    } catch {
      // Edge cache writes are best-effort and must never fail a query.
    }
  })();
  if (typeof waitUntil === 'function') {
    try {
      waitUntil(task);
    } catch {
      // Ignore waitUntil scheduling errors outside Workers runtime.
    }
  }
}
