import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDmClient, __test__ } from '../functions/api/dm/lookup.js';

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

test('DM client deduplicates concurrent in-request calls and serves repeat requests from edge cache without leaking secrets', async (t) => {
  const edgeCache = createMockEdgeCache();
  const pendingWrites = [];
  const waitUntil = (promise) => pendingWrites.push(promise);
  const secret = '1234567890abcdef';
  let fetchCalls = 0;

  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({
      code: 0,
      data: [{ security_id: '102684824.IB', sec_short_name: '26粤高速MTN001(并购)' }],
    }), secret);
    return Response.json({ data: encrypted });
  });

  const env = { INNO_APP_KEY: 'top-secret-dm-app-key', INNO_APP_SECRET: secret, BOND_DATA_SOURCE_MODE: 'dm' };
  const request = new Request('http://127.0.0.1:8788/api/dm/lookup');
  const path = '/dm-quant-func-service/api/v1/bond/basic-info/info';

  // 1) In-request concurrent deduplication: 2 identical concurrent posts -> 1 upstream fetch.
  const client1 = makeDmClient(env, request, { edgeCache, waitUntil, today: '2026-12-10' });
  const [a, b] = await Promise.all([
    client1.post(path, { secShortNameList: ['26粤高速MTN001(并购)'] }),
    client1.post(path, { secShortNameList: ['26粤高速MTN001(并购)'] }),
  ]);
  await Promise.all(pendingWrites);
  assert.equal(fetchCalls, 1);
  assert.deepEqual(a, b);
  assert.equal(edgeCache.puts.length, 1);
  assert.equal(edgeCache.puts[0].cacheControl, 'public, max-age=60');
  assert.ok(!edgeCache.puts[0].url.includes('top-secret-dm-app-key'));
  assert.ok(!edgeCache.puts[0].url.includes(secret));
  const cachedText = await (await edgeCache.store.get(edgeCache.puts[0].url).clone()).text();
  assert.ok(!cachedText.includes('top-secret-dm-app-key'));
  assert.ok(!cachedText.includes(secret));

  // 2) Second request on the same China date hits edge cache directly with 0 upstream fetches.
  const client2 = makeDmClient(env, request, { edgeCache, waitUntil, today: '2026-12-10' });
  const c = await client2.post(path, { secShortNameList: ['26粤高速MTN001(并购)'] });
  assert.equal(fetchCalls, 1);
  assert.deepEqual(c, a);

  // 3) Next China date misses cache cleanly.
  const clientNextDay = makeDmClient(env, request, { edgeCache, waitUntil, today: '2026-12-11' });
  await clientNextDay.post(path, { secShortNameList: ['26粤高速MTN001(并购)'] });
  assert.equal(fetchCalls, 2);
});

test('DM edge cache never caches empty responses or upstream HTTP errors', async (t) => {
  const edgeCache = createMockEdgeCache();
  const pendingWrites = [];
  const waitUntil = (promise) => pendingWrites.push(promise);
  const secret = '1234567890abcdef';
  let calls = 0;

  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    if (calls === 1) {
      const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data: { list: [] } }), secret);
      return Response.json({ data: encrypted });
    }
    return new Response('server error', { status: 502 });
  });

  const env = { INNO_APP_KEY: 'dm-app', INNO_APP_SECRET: secret, BOND_DATA_SOURCE_MODE: 'dm' };
  const request = new Request('http://127.0.0.1:8788/api/dm/lookup');
  const client1 = makeDmClient(env, request, { edgeCache, waitUntil, today: '2026-12-10' });
  const empty = await client1.post('/dm-quant-func-service/api/v1/bond/primary/data', { startDate: '2026-12-01', endDate: '2026-12-10' });
  await Promise.all(pendingWrites);
  assert.deepEqual(empty, { list: [] });
  assert.equal(edgeCache.puts.length, 0);

  const client2 = makeDmClient(env, request, { edgeCache, waitUntil, today: '2026-12-10' });
  await assert.rejects(
    client2.post('/dm-quant-func-service/api/v1/bond/primary/data', { startDate: '2026-12-01', endDate: '2026-12-10' }),
    /DM HTTP 502/,
  );
  await Promise.all(pendingWrites);
  assert.equal(edgeCache.puts.length, 0);
});
