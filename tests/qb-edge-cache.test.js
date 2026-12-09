import test from 'node:test';
import assert from 'node:assert/strict';
import { createQbClient } from '../functions/api/qb/client.js';
import {
  buildEdgeCacheRequest,
  readQbEdgeCache,
  writeQbEdgeCache,
} from '../functions/api/qb/edge-cache.js';

function createMockEdgeCache() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    async match(request) {
      const entry = store.get(request.url);
      return entry ? entry.clone() : undefined;
    },
    async put(request, response) {
      puts.push({ url: request.url, cacheControl: response.headers.get('Cache-Control') });
      store.set(request.url, response.clone());
    },
  };
}

test('QB edge cache serves repeat daily issuer queries without upstream fetch or quota consumption', async (t) => {
  const edgeCache = createMockEdgeCache();
  let fetchCalls = 0;
  const pendingWrites = [];
  const waitUntil = (promise) => pendingWrites.push(promise);

  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1;
    return Response.json({
      code: 0,
      data: [{ issuer_name: '测试发行人有限公司', institution_code: 'INST001' }],
    });
  });

  const env = { QB_ACCESS_KEY: 'top-secret-qb-key' };
  const client1 = createQbClient(env, { edgeCache, waitUntil });
  client1.today = '2026-12-09';
  const rows1 = await client1.query('issuerInfo', { issuer_name: '测试发行人有限公司' });
  await Promise.all(pendingWrites);
  assert.equal(fetchCalls, 1);
  assert.equal(rows1[0].institution_code, 'INST001');
  assert.equal(edgeCache.puts.length, 1);
  assert.equal(edgeCache.puts[0].cacheControl, 'public, max-age=600');
  assert.ok(!edgeCache.puts[0].url.includes('top-secret-qb-key'));
  const cachedBody = await (await edgeCache.store.get(edgeCache.puts[0].url).clone()).text();
  assert.ok(!cachedBody.includes('top-secret-qb-key'));

  // Second request (new per-request client) hits edge cache directly.
  const client2 = createQbClient(env, { edgeCache, waitUntil });
  client2.today = '2026-12-09';
  const rows2 = await client2.query('issuerInfo', { issuer_name: '测试发行人有限公司' });
  assert.equal(fetchCalls, 1);
  assert.deepEqual(rows2, rows1);

  // Edge cache hits never consume the 32-call upstream rate-limit budget.
  for (let i = 0; i < 35; i += 1) {
    const clientN = createQbClient(env, { edgeCache });
    clientN.today = '2026-12-09';
    const hit = await clientN.query('issuerInfo', { issuer_name: '测试发行人有限公司' });
    assert.equal(hit.length, 1);
  }
  assert.equal(fetchCalls, 1);

  // Different China date misses cache to prevent cross-day contamination.
  const clientNextDay = createQbClient(env, { edgeCache, waitUntil });
  clientNextDay.today = '2026-12-10';
  await clientNextDay.query('issuerInfo', { issuer_name: '测试发行人有限公司' });
  assert.equal(fetchCalls, 2);
});

test('QB edge cache never caches empty responses, non-allowlisted APIs, or errors', async (t) => {
  const edgeCache = createMockEdgeCache();
  let calls = 0;
  const pendingWrites = [];
  const waitUntil = (promise) => pendingWrites.push(promise);

  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return Response.json({ code: 0, data: [] });
  });

  const env = { QB_ACCESS_KEY: 'secret' };
  const c1 = createQbClient(env, { edgeCache, waitUntil });
  c1.today = '2026-12-09';
  assert.deepEqual(await c1.query('cdcBondValuation', { bond_code_par: '102684824.IB', date: '2026-12-09' }), []);
  await Promise.all(pendingWrites);
  assert.equal(edgeCache.puts.length, 0);

  const c2 = createQbClient(env, { edgeCache, waitUntil });
  c2.today = '2026-12-09';
  assert.deepEqual(await c2.query('cdcBondValuation', { bond_code_par: '102684824.IB', date: '2026-12-09' }), []);
  assert.equal(calls, 2);

  // Non-allowlisted API (e.g. cdcYieldCurveHis) is ignored by read/write helpers.
  writeQbEdgeCache(edgeCache, {
    apiName: 'cdcYieldCurveHis',
    params: { indexDesc: 'test' },
    today: '2026-12-09',
    rows: [{ yield: 2.0 }],
    waitUntil,
  });
  await Promise.all(pendingWrites);
  assert.equal(edgeCache.puts.length, 0);
  assert.equal(await readQbEdgeCache(edgeCache, { apiName: 'cdcYieldCurveHis', params: { indexDesc: 'test' }, today: '2026-12-09' }), null);
});

test('QB edge cache hashes long parameter lists and degrades cleanly when cache is unavailable', async () => {
  const longCodes = Array.from({ length: 120 }, (_, i) => `${String(102600000 + i)}.IB`).join(',');
  const req = await buildEdgeCacheRequest({
    apiName: 'cdcBondValuation',
    params: { bond_code_par: longCodes, date: '2026-12-09' },
    today: '2026-12-09',
  });
  assert.ok(req.url.includes('?h='));
  assert.ok(req.url.length < 200);

  assert.equal(await readQbEdgeCache(null, { apiName: 'issuerInfo', params: { issuer_name: 'x' }, today: '2026-12-09' }), null);
  const brokenCache = {
    async match() { throw new Error('cache read failed'); },
    async put() { throw new Error('cache write failed'); },
  };
  assert.equal(await readQbEdgeCache(brokenCache, { apiName: 'issuerInfo', params: { issuer_name: 'x' }, today: '2026-12-09' }), null);
  writeQbEdgeCache(brokenCache, { apiName: 'issuerInfo', params: { issuer_name: 'x' }, today: '2026-12-09', rows: [{ a: 1 }] });
});
