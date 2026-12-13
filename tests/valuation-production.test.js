import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { onRequest } from '../functions/api/valuation/[[path]].js';
import { DEEPSEEK_VALUATION_ENDPOINT } from '../functions/api/_valuation-deepseek.js';
import { createValuationGatewayHandler } from '../tools/valuation-gateway.mjs';
import { createLocalIssuanceGateway } from '../tools/serve-local-issuance-ai.mjs';
import { VALUATION_PROMPT_VERSION } from '../valuation-model.js';
import { valuationSample } from '../tools/valuation-sample.mjs';

const secret = 'valuation-test-gateway-signing-key';
const deepseekKey = 'sk-test-valuation-prod-key-0123456789';
const bearer = 'valuation-test-local-token-0123456789';

function createTestD1(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  return {
    sql,
    prepare(query) {
      const make = bindings => ({
        bind: (...values) => make(values),
        execute() {
          const statement = sql.prepare(query);
          if (statement.columns().length) {
            return { results: statement.all(...bindings).map(row => ({ ...row })), meta: { changes: 0 } };
          }
          return { results: [], meta: { changes: Number(statement.run(...bindings).changes) } };
        },
        async run() { return this.execute(); },
        async all() { return this.execute(); },
        async first() { return this.execute().results[0] || null; },
      });
      return make([]);
    },
  };
}

function token(sub = 'admin') {
  const payload = Buffer.from(JSON.stringify({ sub, username: 'admin', exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

function context(action, { db, body, authenticated = true, origin = 'https://tempest07.com', user = 'admin', extraEnv = {} } = {}) {
  const env = {
    GATEWAY_AUTH_SECRET: secret,
    DEEPSEEK_API_KEY: deepseekKey,
    ...(db ? { DB: db } : {}),
    ...extraEnv,
  };
  return {
    env,
    params: { path: action.split('/') },
    request: new Request(`https://credit-bond-process.pages.dev/api/valuation/${action}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(authenticated ? { 'X-Tempest-Auth': token(user) } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  };
}

function validOutputFor(evidence) {
  return {
    results: evidence.targets.map((target, targetIndex) => {
      const candidate = evidence.candidates.find(c => target.candidateSecurityIds?.includes(c.securityId)) || evidence.candidates[0];
      return {
        targetIndex,
        center: candidate.rate,
        low: null,
        high: null,
        reasons: ['采用同主体最近期限可比券'],
        limitations: Math.abs(candidate.years - target.years) > 1e-8 ? ['未做期限调整，仅作未调整参考'] : [],
        comparables: [{
          securityId: candidate.securityId,
          weight: 1,
          tenorAdjustmentBp: 0,
          marketAdjustmentBp: 0,
          adjustedYield: candidate.rate,
          rationale: '同主体同口径可比券',
          tenorBasis: { method: 'none', securityIds: [] },
        }],
        excluded: [],
      };
    }),
  };
}

test('valuation production refuses anonymous requests and foreign origins before any model or DB call', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('unexpected network'); });
  assert.equal((await onRequest(context('status', { authenticated: false }))).status, 401);
  assert.equal((await onRequest(context('status', { origin: 'https://evil.example' }))).status, 403);
  assert.equal(calls, 0);
});

test('production status uses DeepSeek + D1 directly without local gateway config and works with QB or DM', async t => {
  const db = createTestD1(t);
  const qbCtx = context('status', { db, user: 'signed-user', extraEnv: { QB_ACCESS_KEY: 'qb-test-key' } });
  const qbResponse = await onRequest(qbCtx);
  assert.equal(qbResponse.status, 200);
  const qbText = await qbResponse.text();
  assert.ok(!qbText.includes(deepseekKey));
  const qbPayload = JSON.parse(qbText);
  assert.equal(qbPayload.provider, 'deepseek');
  assert.equal(qbPayload.defaultModel, 'deepseek-flash');
  assert.deepEqual(qbPayload.models, [{ name: 'deepseek-flash' }]);
  assert.equal(qbPayload.dmConfigured, true);
  assert.equal(qbPayload.storage, 'd1');

  const dmCtx = context('status', { db, extraEnv: { INNO_APP_KEY: 'test-key', INNO_APP_SECRET: 'test-secret', VALUATION_DEEPSEEK_MODEL: 'deepseek-v4-pro' } });
  const dmPayload = await (await onRequest(dmCtx)).json();
  assert.equal(dmPayload.defaultModel, 'deepseek-v4-pro');
  assert.equal(dmPayload.dmConfigured, true);

  const unconfiguredCtx = context('status', { db, extraEnv: { DEEPSEEK_API_KEY: '', QB_ACCESS_KEY: 'qb-test-key' } });
  const unconfiguredPayload = await (await onRequest(unconfiguredCtx)).json();
  assert.deepEqual(unconfiguredPayload.models, []);
  assert.ok(unconfiguredPayload.modelError);
});

test('production analyze strips forged identity/evidence/model, calls DeepSeek directly, and isolates D1 history per user', async t => {
  const db = createTestD1(t);
  const evidence = { ...valuationSample(), sample: false };
  const expectedOutput = validOutputFor(evidence);

  let collections = 0;
  let deepseekCalls = 0;
  const analyzeCtx = context('analyze', {
    db,
    user: 'user-a',
    extraEnv: { QB_ACCESS_KEY: 'qb-test-key' },
    body: {
      target: { issuerName: evidence.target.issuerName, shortName: evidence.target.shortName, durationText: '3Y' },
      userId: 'attacker',
      sample: true,
      evidence: { poison: true },
      model: 'gpt-oss:20b',
    },
  });
  analyzeCtx.collectEvidence = async (_dm, target) => {
    collections++;
    assert.equal(target.issuerName, evidence.target.issuerName);
    assert.equal(target.evidence, undefined);
    return evidence;
  };
  analyzeCtx.fetchImpl = async (url, init) => {
    deepseekCalls++;
    assert.equal(String(url), DEEPSEEK_VALUATION_ENDPOINT);
    assert.equal(init.headers.Authorization, `Bearer ${deepseekKey}`);
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'deepseek-flash');
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(expectedOutput) } }],
      usage: { prompt_tokens: 900, completion_tokens: 300 },
    });
  };

  const response = await onRequest(analyzeCtx);
  assert.equal(response.status, 200);
  const { run } = await response.json();
  assert.equal(collections, 1);
  assert.equal(deepseekCalls, 1);
  assert.equal(run.status, 'complete');
  assert.equal(run.model, 'deepseek-flash');
  assert.equal(run.result.provider, 'deepseek');
  assert.equal(run.result.promptVersion, VALUATION_PROMPT_VERSION);

  // User A sees the run; User B is strictly isolated (empty history and 404 on run lookup)
  const historyA = await (await onRequest(context('history', { db, user: 'user-a' }))).json();
  assert.equal(historyA.runs.length, 1);
  assert.equal(historyA.runs[0].id, run.id);
  const loadedA = await (await onRequest(context(`runs/${run.id}`, { db, user: 'user-a' }))).json();
  assert.equal(loadedA.run.id, run.id);

  const historyB = await (await onRequest(context('history', { db, user: 'user-b' }))).json();
  assert.equal(historyB.runs.length, 0);
  const loadedB = await onRequest(context(`runs/${run.id}`, { db, user: 'user-b' }));
  assert.equal(loadedB.status, 404);
});

test('production feedback and experience confirmation use DeepSeek verbatim proposal, enforce 409 revisions, and feed next analyze', async t => {
  const db = createTestD1(t);
  const evidence = { ...valuationSample(), sample: false };
  const expectedOutput = validOutputFor(evidence);

  // 1. Run initial analysis
  const firstCtx = context('analyze', {
    db,
    user: 'user-a',
    extraEnv: { QB_ACCESS_KEY: 'qb-test-key' },
    body: { target: { issuerName: evidence.target.issuerName, shortName: evidence.target.shortName, durationText: '3Y' } },
  });
  firstCtx.collectEvidence = async () => evidence;
  firstCtx.fetchImpl = async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(expectedOutput) } }],
  });
  const firstRun = (await (await onRequest(firstCtx)).json()).run;

  // 2. Submit feedback (forged userId/evidence stripped) -> DeepSeek proposes verbatim experience
  const reason = '优先采用同市场中债推荐估值，避免用孤立高偏离报价。';
  const fbCtx = context('feedback', {
    db,
    user: 'user-a',
    body: { runId: firstRun.id, targetIndex: 0, finalYield: 1.85, reason, userId: 'other-user', evidence: { poison: true } },
  });
  fbCtx.fetchImpl = async (url, init) => {
    assert.equal(String(url), DEEPSEEK_VALUATION_ENDPOINT);
    const body = JSON.parse(init.body);
    assert.deepEqual(body.thinking, { type: 'disabled' });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ proposal: reason }) } }] });
  };
  const fbRes = await onRequest(fbCtx);
  assert.equal(fbRes.status, 200);
  const fbPayload = await fbRes.json();
  assert.equal(fbPayload.feedback.finalYield, 1.85);
  assert.equal(fbPayload.experience.status, 'pending');
  assert.equal(fbPayload.experience.text, reason);

  // 3. Stale revision returns 409; valid revision confirms experience
  const staleRes = await onRequest(context('experience', {
    db,
    user: 'user-a',
    body: { id: fbPayload.experience.id, revision: 99, text: reason, status: 'confirmed' },
  }));
  assert.equal(staleRes.status, 409);

  const confirmRes = await onRequest(context('experience', {
    db,
    user: 'user-a',
    body: { id: fbPayload.experience.id, revision: 1, text: reason, status: 'confirmed' },
  }));
  assert.equal(confirmRes.status, 200);
  assert.equal((await confirmRes.json()).experience.status, 'confirmed');

  // 4. Subsequent analyze passes the confirmed experience to DeepSeek
  let receivedMaterial;
  const secondCtx = context('analyze', {
    db,
    user: 'user-a',
    extraEnv: { QB_ACCESS_KEY: 'qb-test-key' },
    body: { target: { issuerName: evidence.target.issuerName, shortName: evidence.target.shortName, durationText: '3Y' } },
  });
  secondCtx.collectEvidence = async () => evidence;
  secondCtx.fetchImpl = async (_url, init) => {
    receivedMaterial = JSON.parse(JSON.parse(init.body).messages[1].content);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(expectedOutput) } }] });
  };
  const secondRes = await onRequest(secondCtx);
  assert.equal(secondRes.status, 200);
  assert.equal(receivedMaterial.learning.experiences.length, 1);
  assert.equal(receivedMaterial.learning.experiences[0].text, reason);
});

test('production reports DeepSeek upstream failure safely without exposing upstream body or key', async t => {
  const db = createTestD1(t);
  const evidence = { ...valuationSample(), sample: false };
  const ctx = context('analyze', {
    db,
    extraEnv: { QB_ACCESS_KEY: 'qb-test-key' },
    body: { target: { issuerName: evidence.target.issuerName, shortName: evidence.target.shortName, durationText: '3Y' } },
  });
  ctx.collectEvidence = async () => evidence;
  ctx.fetchImpl = async () => new Response(`private upstream diagnostics ${deepseekKey}`, { status: 502 });
  const response = await onRequest(ctx);
  assert.equal(response.status, 503);
  const text = await response.text();
  assert.ok(!text.includes('private upstream diagnostics'));
  assert.ok(!text.includes(deepseekKey));
});

test('valuation gateway isolates histories and run lookup by server-authenticated identity', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'valuation-production-'));
  t.after(() => { assert.ok(directory.startsWith(join(tmpdir(), 'valuation-production-'))); return rm(directory, { recursive: true, force: true }); });
  const handler = createValuationGatewayHandler({ directory });
  const evidence = { sample: false, source: 'test DM', target: { issuerName: '测试主体', shortName: '测试债', offeringType: 'public', profile: {} }, targets: [{ years: 3, hasExercise: false, durationText: '3Y' }], candidates: [], excluded: [] };
  const a = await handler({ userId: 'user-a', action: 'analyze', method: 'POST', body: { evidence } });
  assert.equal(a.run.status, 'complete');
  assert.equal(a.run.result.attempts, 0, 'empty evidence must not invoke a model');
  assert.equal((await handler({ userId: 'user-a', action: 'history', method: 'GET' })).runs.length, 1);
  assert.equal((await handler({ userId: 'user-b', action: 'history', method: 'GET' })).runs.length, 0);
  await assert.rejects(handler({ userId: 'user-b', action: `runs/${a.run.id}`, method: 'GET' }), /记录不存在/);
  await assert.rejects(handler({ userId: '', action: 'history', method: 'GET' }), /identity/);
  await assert.rejects(handler({ userId: 'user-a', action: 'analyze', method: 'POST', body: { evidence: { ...evidence, sample: true } } }), /evidence/);
});

test('valuation and issuance share an inference lock while status remains readable', async t => {
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const server = createLocalIssuanceGateway({
    token: bearer,
    logger: { log() {}, warn() {} },
    valuation: async envelope => {
      if (envelope.action === 'analyze') { entered(); await blocked; }
      return { ok: true };
    },
    extract: async () => ({ attempts: 1 }),
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { release(); server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, authorized = true) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorized ? { Authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post('/v1/valuation', { action: 'status' }, false)).status, 401);
  const running = post('/v1/valuation', { action: 'analyze' });
  await started;
  assert.equal((await post('/v1/issuance-recognition', { request: {} })).status, 429);
  assert.equal((await post('/v1/valuation', { action: 'feedback' })).status, 429);
  assert.equal((await post('/v1/valuation', { action: 'status' })).status, 200);
  assert.equal((await post('/v1/issuance-recognition', { request: {} })).status, 429, 'status must not release another request lock');
  release(); assert.equal((await running).status, 200);
  assert.equal((await post('/v1/issuance-recognition', { request: {} })).status, 200);
});
