const CACHE_ORIGIN = 'https://qb-edge-cache.internal';
const CACHE_VERSION = 'v1';
const MAX_INLINE_QUERY_LENGTH = 1200;

export const QB_EDGE_CACHE_POLICY = Object.freeze({
  issuerInfo: { ttl: 600, cacheEmpty: false },
  institutionRating: { ttl: 300, cacheEmpty: false },
  activeBondInfoByIssuer: { ttl: 300, cacheEmpty: false },
  bondRatingLatest: { ttl: 300, cacheEmpty: false },
  cdcBondValuation: { ttl: 300, cacheEmpty: false },
  cdcCurveDictNew: { ttl: 3600, cacheEmpty: false },
  bondDimInfo: { ttl: 60, cacheEmpty: false },
  creditBondIssueInfo: { ttl: 30, cacheEmpty: false },
});

export function defaultEdgeCache() {
  return globalThis.caches?.default || null;
}

export function edgeCachePolicyFor(apiName) {
  return QB_EDGE_CACHE_POLICY[String(apiName || '')] || null;
}

function canonicalParamsString(params = {}) {
  const entries = Object.entries(params)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => [String(key), Array.isArray(value) ? value.join(',') : String(value)])
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value || '')));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function buildEdgeCacheRequest({ apiName, params = {}, today = '' } = {}) {
  if (!apiName || !today) return null;
  const serialized = canonicalParamsString(params);
  const url = new URL(`/${CACHE_VERSION}/${encodeURIComponent(String(today))}/${encodeURIComponent(String(apiName))}`, CACHE_ORIGIN);
  if (serialized.length <= MAX_INLINE_QUERY_LENGTH) {
    url.searchParams.set('p', serialized);
  } else {
    url.searchParams.set('h', await sha256Hex(serialized));
  }
  return new Request(url.toString(), { method: 'GET' });
}

export async function readQbEdgeCache(edgeCache, { apiName, params = {}, today = '' } = {}) {
  const policy = edgeCachePolicyFor(apiName);
  if (!edgeCache || !policy) return null;
  try {
    const request = await buildEdgeCacheRequest({ apiName, params, today });
    if (!request) return null;
    const matched = await edgeCache.match(request);
    if (!matched || !matched.ok) return null;
    const rows = await matched.json();
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) return null;
    if (!policy.cacheEmpty && rows.length === 0) return null;
    return rows;
  } catch {
    return null;
  }
}

export function writeQbEdgeCache(edgeCache, { apiName, params = {}, today = '', rows, waitUntil } = {}) {
  const policy = edgeCachePolicyFor(apiName);
  if (!edgeCache || !policy) return;
  if (!Array.isArray(rows)) return;
  if (!policy.cacheEmpty && rows.length === 0) return;
  const task = (async () => {
    try {
      const request = await buildEdgeCacheRequest({ apiName, params, today });
      if (!request) return;
      const response = new Response(JSON.stringify(rows), {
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
