import test from 'node:test';
import assert from 'node:assert/strict';
import { createFallbackClient, mergeRows, withDataSources } from '../functions/api/qb/fallback.js';
import { makeDmClient, validateDmConfig } from '../functions/api/dm/lookup.js';
import { createValuationService } from '../tools/local-valuation-service.mjs';

const root = '/dm-quant-func-service/api/v1/';
const basic = root + 'bond/basic-info/info';
const market = root + 'bond/market-data/date';
const request = () => new Request('https://local.test/api');
const code = '012682405.IB';
const qbRow = (values = {}) => ({ securityId: code, secShortName: '26测试SCP001', ...values,
  _qb: { apiNames: ['test'], date: '2026-10-22', fieldMap: {} } });
function qb(query) {
  return { today: '2026-10-22', fetchedAt: '2026-10-22T01:00:00Z', query,
    scope: { codes: new Set(), names: new Set(), basicByCode: new Map(), issuerNameBySocietyCode: new Map() } };
}
function dimension(api) {
  return api === 'bondDimInfo' ? [{ ss_sec_code: code, sec_shrt_nm: '26测试SCP001', issuer_nm: '测试有限公司', coupon_rt_cur: 1.38, opt_typ_code: 'NON', trade_dt: '2026-10-22' }] : [];
}

test('no QB configuration preserves legacy DM client and configuration errors', () => {
  const raw = { post() {} };
  assert.equal(createFallbackClient({}, request(), raw), raw);
  assert.equal(withDataSources({ source: 'DM' }, raw).source, 'DM');
  assert.equal(validateDmConfig({ QB_ACCESS_KEY: 'server-only' }), null);
  assert.equal(validateDmConfig({}).status, 503);
});

test('successful complete DM response bypasses QB and stays byte-compatible', async () => {
  const original = [{ securityId: code, newCoupRate: 0 }];
  const c = createFallbackClient({}, request(), { post: async () => original }, { qbClient: qb(() => { throw Error('must not call'); }) });
  assert.equal(await c.post(basic, { securityIdList: [code], fieldNames: ['securityId', 'newCoupRate'] }), original);
  const payload = { source: 'DM', values: original };
  assert.equal(withDataSources(payload, c), payload);
});

test('DM error automatically switches to bounded QB adapter with truthful provenance', async () => {
  const c = createFallbackClient({}, request(), { post: async () => { throw Error('DM HTTP 429'); } }, { qbClient: qb(dimension) });
  const result = await c.post(basic, { securityIdList: [code], fieldNames: ['newCoupRate'] });
  assert.equal(result[0]._provider, 'QB');
  assert.equal(result[0].securityId, code);
  assert.ok(!JSON.stringify(c.sourceInfo()).includes('DM HTTP 429'));
  assert.equal(withDataSources({ source: 'DM', sourcePath: basic }, c).source, 'QB');
});

test('partial fields supplement missing only; zero, false and snake-case DM values survive', () => {
  const result = mergeRows(basic, [{ security_id: code, sec_short_name: '26测试SCP001', new_coup_rate: 0, active: false }],
    [qbRow({ newCoupRate: 2, active: true, issuerName: '测试有限公司' })]);
  assert.equal(result[0].new_coup_rate, 0);
  assert.equal(result[0].newCoupRate, undefined);
  assert.equal(result[0].active, false);
  assert.equal(result[0].issuerName, '测试有限公司');
  assert.equal(result[0]._provider, 'DM+QB');
  assert.equal(result[0]._fieldSources.new_coup_rate, 'DM');
  assert.equal(result[0]._fieldSources.issuerName, 'QB');
});

test('cross-date values never override DM nor create orphan price observations', () => {
  const original = { securityId: code, issueDate: '2026-10-21', cbYtm: 1.4 };
  const result = mergeRows(market, [original], [qbRow({ issueDate: '2026-10-22', cbYtm: 1.5, cbNptm: 100 })]);
  assert.deepEqual(result, [original]);
});

test('same-day mismatched yield-price pair cannot be combined from providers', () => {
  const original = { securityId: code, issueDate: '2026-10-22', cbYtm: 1.4 };
  const result = mergeRows(market, [original], [qbRow({ issueDate: '2026-10-22', cbYtm: 1.5, cbNptm: 100 })]);
  assert.equal(result[0].cbNptm, undefined);
  assert.equal(result[0].cbYtm, 1.4);
});

test('same-day matching pair can supplement missing price, preserves DM yield attribution', () => {
  const result = mergeRows(market, [{ securityId: code, issueDate: '2026-10-22', cbYtm: 1.5 }],
    [qbRow({ issueDate: '2026-10-22', cbYtm: 1.5, cbNptm: 100 })]);
  assert.equal(result[0].cbNptm, 100);
  assert.equal(result[0]._fieldSources.cbYtm, 'DM');
  assert.equal(result[0]._fieldSources.cbNptm, 'QB');
});

test('conflicting QB issuance statuses do not populate a fabricated active bond', () => {
  assert.deepEqual(mergeRows(basic, [], [qbRow({ issueStatusDesc: '正常发行' }), qbRow({ issueStatusDesc: '取消发行' })]), []);
  assert.deepEqual(mergeRows(basic, [], [qbRow({ issueStatusDesc: '正常发行' }), qbRow({ issueStatusDesc: null }), qbRow({ issueStatusDesc: '取消发行' })]), []);
});

test('blank or invalid numeric DM fields are missing, including invalid snake-case aliases', async () => {
  for (const missing of [' ', 'N/A', 'not a number']) {
    const c = createFallbackClient({}, request(), { post: async () => [{ securityId: code, new_coup_rate: missing }] },
      { qbClient: qb(api => api === 'bondDimInfo' ? [{ ss_sec_code: code, sec_shrt_nm: '26测试SCP001', coupon_rt_cur: 1.38 }] : []) });
    const result = await c.post(basic, { securityIdList: [code], fieldNames: ['newCoupRate'] });
    assert.ok(c.sourceInfo().fallbackUsed);
    const merged = mergeRows(basic, [{ securityId: code, new_coup_rate: missing }], [qbRow({ newCoupRate: 1.38 })]);
    assert.equal(merged[0].newCoupRate, 1.38);
    assert.equal(merged[0].new_coup_rate, 1.38);
  }
});

test('QB supplements preserve DM pagination envelopes and remaining DM pages', async () => {
  const c = createFallbackClient({}, request(), { post: async () => ({ list: [{ securityId: code }], maxOffset: 50 }) },
    { qbClient: qb(api => api === 'issuerInfo' ? [{ issuer_name: '测试有限公司', institution_code: 'one' }]
      : api === 'activeBondInfoByIssuer' ? [{ ss_sec_code: code, issuer_code: 'one', issuer_nm: '测试有限公司', coupon_rt_cur: 1.38 }] : []) });
  const result = await c.post(root + 'bond/basic-info/outstanding-bonds', { issuerFullName: '测试有限公司' });
  assert.equal(result.maxOffset, 50);
  assert.equal(result.list[0].newCoupRate, 1.38);
  assert.equal(result.list[0]._provider, 'DM+QB');
});

test('codes on different exchanges are never merged by their short name', () => {
  const dm = { securityId: '246018.SH', secShortName: '26同名01', newCoupRate: 1.5 };
  const result = mergeRows(basic, [dm], [qbRow({ securityId: '246018.IB', secShortName: '26同名01', newCoupRate: 2 })]);
  assert.equal(result.length, 2);
  assert.equal(result[0].newCoupRate, 1.5);
});

test('incomplete DM rating observations do not strip a complete independent QB rating', () => {
  const path = root + 'bond/rating/data';
  for (const missing of ['ratingInstitutionShortName','ratingDate']) {
    const original = { securityId: code, rating: 'AAA', ratingDate: '2026-10-22', ratingInstitutionShortName: '联合资信', [missing]: '' };
    const result = mergeRows(path, [original], [qbRow({ rating:'AAA', ratingDate:'2026-10-22', ratingInstitutionShortName:'联合资信' })]);
    assert.deepEqual(result[0], original);
    assert.equal(result[1].rating, 'AAA');
    assert.equal(result[1].ratingDate, '2026-10-22');
    assert.equal(result[1].ratingInstitutionShortName, '联合资信');
    assert.equal(result[1]._provider, 'QB');
  }
});

test('complete DM ratings keep their observation when QB has another agency or date', () => {
  const original = { securityId: code, rating:'AAA', ratingDate:'2026-10-21', ratingInstitutionShortName:'联合资信' };
  assert.deepEqual(mergeRows(root+'bond/rating/data', [original], [qbRow({ rating:'AA+',ratingDate:'2026-10-22',ratingInstitutionShortName:'中诚信国际',ratingOutlook:'稳定' })]), [original]);
});

test('cancelled request never attempts QB and per-request caches are independent', async () => {
  const controller = new AbortController(); controller.abort();
  let calls = 0;
  const c = createFallbackClient({}, request(), { post: async () => [] }, { qbClient: qb(() => { calls++; return []; }) });
  await assert.rejects(c.post(basic, {}, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 0);
  const other = createFallbackClient({}, request(), { post: async () => [] }, { qbClient: qb(() => []) });
  assert.deepEqual(other.sourceInfo().used, []);
});

test('known failed DM path is not repeatedly sent during the same request', async () => {
  let count = 0;
  const c = createFallbackClient({}, request(), { post: async () => { count++; throw Error('DM HTTP 429'); } }, { qbClient: qb(dimension) });
  await c.post(basic, { securityIdList: [code] });
  await c.post(basic, { securityIdList: [code] });
  assert.equal(count, 1);
});

test('unsupported endpoint preserves a good DM response and reports safe missing data on failure', async () => {
  const original = [{ securityId: code, price: 1.5 }];
  const c = createFallbackClient({}, request(), { post: async () => original }, { qbClient: qb(() => []) });
  assert.equal(await c.post(root + 'bond/realtime/quotes', {}), original);
  const failing = createFallbackClient({}, request(), { post: async () => { throw Error('sensitive upstream detail'); } }, { qbClient: qb(() => []) });
  await assert.rejects(failing.post(root + 'bond/realtime/quotes', {}), error => !error.message.includes('sensitive'));
});

test('QB fallback preserves structured rate limits and original abort / timeout errors',async()=>{
  for(const failure of [Object.assign(new Error('QB 请求过于频繁'),{status:429,code:'qb_rate_limited',retryAfter:12}),
    new DOMException('cancelled','AbortError'),new DOMException('deadline','TimeoutError')]){
    for(const mode of ['auto','qb']){
      const req=new Request('https://local.test/api',{headers:{'X-Bond-Data-Source':mode}});
      const c=createFallbackClient({},req,{post:async()=>{throw new Error('DM unavailable');}},
        {qbClient:qb(()=>{throw failure;})});
      await assert.rejects(c.post(basic,{securityIdList:[code],fieldNames:['newCoupRate']}),error=>error===failure);
    }
  }
});

test('QB rate limit during optional basic enrichment cannot turn into successful or missing data',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async url=>{
    calls++;
    return Response.json(String(url).includes('bondDimInfo')?dimension('bondDimInfo'):{code:429,message:'rate limit exceeded',data:null});
  });
  const c=makeDmClient({QB_ACCESS_KEY:'test-server-secret'},request());
  await assert.rejects(c.post(basic,{securityIdList:[code],fieldNames:['newCoupRate','bondTypeDesc']}),error=>error.status===429&&error.code==='qb_rate_limited');
  assert.equal(calls,2);
});

test('QB-only runtime routes missing DM credentials without encrypting invalid secrets', async t => {
  t.mock.method(globalThis, 'fetch', async url => new Response(JSON.stringify(String(url).includes('bondDimInfo') ? dimension('bondDimInfo') : [])));
  const c = makeDmClient({ QB_ACCESS_KEY: 'test-server-secret' }, request());
  const result = await c.post(basic, { securityIdList: [code] });
  assert.equal(result[0].securityId, code);
  assert.equal(c.sourceInfo().used[0], 'QB');
});

test('local valuation service recognizes a QB-only server configuration', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [] }));
  const service = createValuationService({env:{QB_ACCESS_KEY:'server-only'},store:{mutate:async()=>{}}});
  const result = await service('/bond-centre/api/valuation/status','GET');
  assert.equal(result.dmConfigured,true);
});

test('optional DM fields do not trigger redundant QB calls and auto mode degrades to valid DM rows on QB 429', async () => {
  const dmRows = [{ securityId: code, cbYtm: 1.85, cbNptm: 99.9 }];
  const noQb = createFallbackClient({}, request('auto'), { post: async () => dmRows }, { qbClient: qb(() => { throw new Error('must not call QB'); }) });
  assert.equal(await noQb.post(root + 'bond/market-data/date', { securityIdList: [code], fieldNames: ['cbYtm', 'cbYte', 'cbNptm', 'cbNpte'] }), dmRows);

  const partialDm = [{ securityId: code, newCoupRate: 1.5 }];
  const rateLimited = createFallbackClient({}, request('auto'), { post: async () => partialDm }, {
    qbClient: qb(() => { throw Object.assign(new Error('QB 限流'), { status: 429, code: 'qb_rate_limited' }); }),
  });
  assert.equal(await rateLimited.post(basic, { securityIdList: [code], fieldNames: ['newCoupRate', 'bondTypeDesc'] }), partialDm);
});

test('dedicated bond/valuation/data skips redundant QB calls, preserves multi-row bases, guards yield-price pairs and isolates per-source errors', async () => {
  const valuationPath = root + 'bond/valuation/data';
  const completeDm = [{ securityId: code, valuationDate: '2026-10-22', valuationYield: 1.85, valuationNetPrice: 99.9, reliability: '', secShortName: '' }];
  const noQb = createFallbackClient({}, request(), { post: async () => completeDm }, { qbClient: qb(() => { throw new Error('must not call QB'); }) });
  assert.equal(await noQb.post(valuationPath, {
    securityIdList: [code], valuationSource: 1,
    fieldNames: ['securityId', 'secShortName', 'valuationSource', 'valuationDate', 'valuationType', 'reliability', 'valuationYield', 'valuationNetPrice'],
  }), completeDm);

  // Optioned bond: DM 到期 row and QB 行权 row keep distinct merge keys without colliding.
  const dmMaturity = { securityId: code, valuationSource: '1', valuationDate: '2026-10-22', valuationType: '到期', valuationYield: 1.9, valuationNetPrice: 98.8 };
  const qbExercise = qbRow({ valuationSource: '1', valuationDate: '2026-10-22', valuationType: '行权', valuationYield: 1.5, valuationNetPrice: 100.2 });
  const splitRows = mergeRows(valuationPath, [dmMaturity], [qbExercise]);
  assert.equal(splitRows.length, 2);
  assert.equal(splitRows[0].valuationType, '到期');
  assert.equal(splitRows[1].valuationType, '行权');
  assert.equal(splitRows[1]._provider, 'QB');

  // Cross-date guard: QB newer date never overrides DM earlier date for same basis.
  const olderDm = { securityId: code, valuationSource: '1', valuationDate: '2026-10-21', valuationType: '到期', valuationYield: 1.4 };
  assert.deepEqual(mergeRows(valuationPath, [olderDm], [qbRow({ valuationSource: '1', valuationDate: '2026-10-22', valuationType: '到期', valuationYield: 1.5, valuationNetPrice: 100 })]), [olderDm]);

  // Same-day mismatched yield rejects QB price; matching yield supplements missing price with truthful attribution.
  const mismatched = mergeRows(valuationPath, [{ ...dmMaturity, valuationYield: 1.4, valuationNetPrice: undefined }], [qbRow({ valuationSource: '1', valuationDate: '2026-10-22', valuationType: '到期', valuationYield: 1.5, valuationNetPrice: 100 })]);
  assert.equal(mismatched[0].valuationNetPrice, undefined);
  const matched = mergeRows(valuationPath, [{ ...dmMaturity, valuationYield: 1.5, valuationNetPrice: undefined }], [qbRow({ valuationSource: '1', valuationDate: '2026-10-22', valuationType: '到期', valuationYield: 1.5, valuationNetPrice: 100 })]);
  assert.equal(matched[0].valuationNetPrice, 100);
  assert.equal(matched[0]._fieldSources.valuationYield, 'DM');
  assert.equal(matched[0]._fieldSources.valuationNetPrice, 'QB');

  // Per-source unavailable isolation: GW-000-4006 on source 3 (SHCH) must not disable source 1 (CDC).
  let cdcCalls = 0;
  const isolated = createFallbackClient({}, request(), {
    post: async (path, input) => {
      if (input.valuationSource === 3) throw new Error('DM HTTP 429: {"code":"GW-000-4006","message":"无订阅套餐"}');
      cdcCalls += 1;
      return [{ securityId: code, valuationSource: '1', valuationDate: '2026-10-22', valuationType: '到期', valuationYield: 1.8 }];
    },
  }, { qbClient: qb(() => []) });
  await assert.rejects(isolated.post(valuationPath, { securityIdList: [code], valuationSource: 3, startDate: '2026-10-22', endDate: '2026-10-22' }));
  const cdcResult = await isolated.post(valuationPath, { securityIdList: [code], valuationSource: 1, startDate: '2026-10-22', endDate: '2026-10-22' });
  assert.equal(cdcCalls, 1);
  assert.equal(cdcResult[0].valuationYield, 1.8);
});

test('auto mode checks full secShortNameList coverage before skipping QB for missing dual tranches', async () => {
  const dmRows = [{ securityId: '102684999.IB', secShortName: '26华远陆港MTN004A', issuerName: '华远国际陆港集团有限公司', newCoupRate: 0 }];
  let qbCalled = 0;
  const client = createFallbackClient({}, new Request('https://local.test/api', { headers: { 'X-Bond-Data-Source': 'auto' } }),
    { post: async () => dmRows },
    {
      qbClient: qb((api, params) => {
        qbCalled += 1;
        if (api === 'creditBondIssueInfo' && params.sec_shrt_nm === '26华远陆港MTN004B') {
          return [{
            sec_shrt_nm: '26华远陆港MTN004B',
            sec_full_nm: '华远国际陆港集团有限公司2026年度第四期中期票据(品种二)',
            ss_sec_code: 'S67619.IB',
            inst_nm: '华远国际陆港集团有限公司',
            iss_strt_dt: 20261209,
            sec_trm: '7Y',
            sts: '发行中',
          }];
        }
        return [];
      }),
    });
  const result = await client.post(basic, { secShortNameList: ['26华远陆港MTN004A', '26华远陆港MTN004B'] });
  assert.ok(qbCalled > 0);
  assert.deepEqual(result.map(row => row.secShortName), ['26华远陆港MTN004A', '26华远陆港MTN004B']);
});

test('per-request DM transport circuit-breaker skips DM on remaining paths after timeout or 5xx without breaking per-path 429 isolation', async () => {
  const companyPath = root + 'company/basic-info/info';
  for (const transportErr of [new DOMException('timed out', 'TimeoutError'), new Error('DM HTTP 502: bad gateway')]) {
    let dmCalls = 0;
    const client = createFallbackClient({}, request(), {
      post: async () => { dmCalls += 1; throw transportErr; },
    }, {
      qbClient: qb((api) => api === 'bondDimInfo'
        ? dimension('bondDimInfo')
        : api === 'issuerInfo'
          ? [{ issuer_name: '测试有限公司', province: '北京', city: '北京' }]
          : []),
    });
    const first = await client.post(basic, { securityIdList: [code] });
    const second = await client.post(companyPath, { comFullNameList: ['测试有限公司'] });
    assert.equal(dmCalls, 1, `DM should only be attempted once on ${transportErr.message}`);
    assert.equal(first[0].securityId, code);
    assert.equal(second[0].comFullName, '测试有限公司');
  }

  // Per-path entitlement / 429 errors must NOT trip the request-wide transport breaker.
  let dmCalls = 0;
  const isolated = createFallbackClient({}, request(), {
    post: async (path) => {
      dmCalls += 1;
      if (path === basic) throw new Error('DM HTTP 429: 无订阅套餐');
      return [{ comFullName: '测试有限公司' }];
    },
  }, { qbClient: qb(dimension) });
  await isolated.post(basic, { securityIdList: [code] });
  const companyRes = await isolated.post(companyPath, { comFullNameList: ['测试有限公司'] });
  assert.equal(dmCalls, 2);
  assert.equal(companyRes[0].comFullName, '测试有限公司');
});

test('mergeRows aligns DM epoch-ms primary/data dates with QB ISO dates and merges secFullName onto the DM row', () => {
  const primaryPath = root + 'bond/primary/data';
  const startMs = Date.parse('2026-12-15T00:00:00+08:00');
  const dmRow = {
    security_id: '246498.SH',
    sec_short_name: '26华新K2',
    issuer_full_name: '华新建材集团股份有限公司',
    issue_start_date: startMs,
    subscribe_date: Date.parse('2026-12-14T00:00:00+08:00'),
    bond_issue_tenor: '5Y',
    plan_issue_amount: 75000,
    subscribe_rate: '1.5-2.5',
  };
  const qbRow = {
    securityId: '246498.SH',
    secShortName: '26华新K2',
    secFullName: '华新建材集团股份有限公司2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种二)',
    issuerFullName: '华新建材集团股份有限公司',
    issueStartDate: '2026-12-15',
    bondIssueTenor: '5Y',
    planIssueAmount: 75000,
    subscribeRate: '1.5-2.5',
    _qb: { apiNames: ['creditBondIssueInfo'], date: '2026-12-15', fieldMap: { secFullName: 'sec_full_nm' }, units: {} },
  };
  const merged = mergeRows(primaryPath, [dmRow], [qbRow]);
  assert.equal(merged.length, 1, 'DM epoch-ms row and QB ISO-date row must merge into one row');
  assert.equal(merged[0].security_id, '246498.SH');
  assert.equal(merged[0].secFullName, qbRow.secFullName);
  assert.equal(merged[0].plan_issue_amount, 75000);
  assert.equal(merged[0].subscribe_rate, '1.5-2.5');
  assert.equal(merged[0]._fieldSources.secFullName, 'QB');
  assert.equal(merged[0]._fieldSources.plan_issue_amount, 'DM');
});
