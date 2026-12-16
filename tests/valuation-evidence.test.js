import test from 'node:test';
import assert from 'node:assert/strict';
import { validateValuationOutput, buildCalculationEvidence, hydrateValuationOutput } from '../valuation-model.js';
import { __test__ as dmValuationTest } from '../functions/api/dm/valuation.js';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { valuationSample } from '../tools/valuation-sample.mjs';
import { dataProviderLabel } from '../market-data-source.js';

function example() {
  const evidence = valuationSample();
  evidence.candidates = [evidence.candidates[0]];
  Object.assign(evidence.candidates[0], { years: 4.77, rate: 2.0147, sourceSpreadBp: 3.7 });
  evidence.curve = { date: '2026-09-08', nodes: [{years: 4.77, rate: 1.860112}, {years: 5, rate: 1.8683}] };
  const comparable = { securityId: 'SAMPLE1', weight: 1, tenorAdjustmentBp: .8188, marketAdjustmentBp: 0, adjustedYield: 2.022888, rationale: '保留主体利差，仅取曲线期限差', tenorBasis: {method: 'curve', securityIds: []} };
  const result = {targetIndex:0,center:2.0229,low:null,high:null,reasons:['曲线期限差'],limitations:[],comparables:[comparable],excluded:[]};
  return {evidence, comparable, result, output:{results:[result]}};
}

test('curve adjustment retains issuer spread and accepts independently computed result', () => {
  const x=example(); assert.equal(validateValuationOutput(x.output,x.evidence).ok,true);
});
test('rejects historical market spread misuse even when all arithmetic balances', () => {
  for(const market of [3.7,-15.4588]) {
    const x=example(); x.comparable.marketAdjustmentBp=market;
    x.comparable.adjustedYield+=market/100; x.result.center=Math.round(x.comparable.adjustedYield*10000)/10000;
    assert.match(validateValuationOutput(x.output,x.evidence).errors.join(),/市场调整/);
  }
});
test('rejects reversed curve slope, absent curve, stale curve and invented basis', () => {
  for(const mutate of [x=>{x.comparable.tenorAdjustmentBp=-.8188;x.comparable.adjustedYield=2.006512;x.result.center=2.0065;},x=>x.evidence.curve=null,x=>x.evidence.curve.date='2026-09-07',x=>x.comparable.tenorBasis={method:'guess',securityIds:[]}]) {
    const x=example();mutate(x);assert.equal(validateValuationOutput(x.output,x.evidence).ok,false);
  }
});
test('two point interpolation must reproduce the cited slope for each leg', () => {
  const x=example(); x.evidence.curve=null;
  const a=x.evidence.candidates[0];Object.assign(a,{years:4.46,rate:1.8025});
  x.evidence.candidates.push({...a,securityId:'SAMPLE2',years:6.82,rate:2.0558});
  const adjusted=1.8025+(2.0558-1.8025)/(6.82-4.46)*(5-4.46);
  x.comparable.tenorBasis={method:'bondSlope',securityIds:['SAMPLE1','SAMPLE2']};
  x.comparable.tenorAdjustmentBp=(adjusted-a.rate)*100;x.comparable.adjustedYield=adjusted;x.result.center=Math.round(adjusted*10000)/10000;
  assert.equal(validateValuationOutput(x.output,x.evidence).ok,true);
  x.comparable.tenorAdjustmentBp=8.3;x.comparable.adjustedYield=1.8855;x.result.center=1.8855;
  assert.equal(validateValuationOutput(x.output,x.evidence).ok,false);
  x.evidence.candidates[1].profile={...a.profile,exercisable:true};
  assert.match(validateValuationOutput(x.output,x.evidence).errors.join(),/同属性/);
});
test('single comparable cannot manufacture a reference interval',()=>{
  const x=example();x.result.low=2.01;x.result.high=2.04;
  assert.equal(validateValuationOutput(x.output,x.evidence).ok,false);
});
test('calculation aids do not mix ordinary and tech exchange bonds',()=>{
  const e=valuationSample(); e.candidates=e.candidates.slice(0,2);
  e.candidates.forEach((c,i)=>c.profile={...c.profile,market:'exchange',exchangeTech:Boolean(i)});
  assert.equal(buildCalculationEvidence(e).some(c=>c.options.some(o=>o.method==='bondSlope')),false);
});
test('unadjusted tenor reference requires limitations and is explicitly labelled in UI',()=>{
  const x=example();Object.assign(x.comparable,{tenorAdjustmentBp:0,adjustedYield:2.0147,tenorBasis:{method:'none',securityIds:[]}});x.result.center=2.0147;
  assert.equal(validateValuationOutput(x.output,x.evidence).ok,false);
  x.result.limitations=['缺少期限调整依据，仅展示原始期限参考'];
  assert.equal(validateValuationOutput(x.output,x.evidence).ok,true);
  x.evidence.warnings=['缺少有效隐含评级'];
  const context=vm.createContext({document:{addEventListener(){}},dataProviderLabel,fixture:{evidence:x.evidence,result:{promptVersion:'valuation-evidence-1'},id:'test'},r:x.result});
  const source=readFileSync(new URL('../valuation-assistant.js',import.meta.url),'utf8');
  const html=vm.runInContext(source.replace(/^import .*;\r?\n/gm, '').replaceAll('export function ', 'function ')+';run=fixture;resultCard(r)',context);
  assert.match(html,/未调整期限参考/);assert.match(html,/缺少有效隐含评级/);assert.match(html,/期限 0.00 bp/);
});

test('empirical observedPair marketAdjustmentBp passes when backed by same-issuer cross-market pair and rejects invalid spreads', () => {
  const e = valuationSample();
  e.target.profile = { ...e.target.profile, market: 'exchange', exchangeTech: true };
  e.targets[0].profile = { ...e.target.profile };
  const base = e.candidates[0];
  e.candidates = [
    { ...base, securityId: 'IB1', shortName: '25测试MTN001', years: 4.5, rate: 2.00, profile: { ...base.profile, market: 'interbank', exchangeTech: false } },
    { ...base, securityId: 'IB2', shortName: '25测试MTN002', years: 3.0, rate: 1.90, profile: { ...base.profile, market: 'interbank', exchangeTech: false } },
    { ...base, securityId: 'EX1', shortName: '25测试K1', years: 3.2, rate: 1.88, profile: { ...base.profile, market: 'exchange', exchangeTech: true } },
  ];
  e.targets[0].candidateSecurityIds = ['IB1', 'IB2', 'EX1'];
  e.curve = {
    date: base.valuationDate,
    nodes: [
      { years: 3.0, rate: 1.70 },
      { years: 3.2, rate: 1.72 },
      { years: 4.5, rate: 1.85 },
      { years: 5.0, rate: 1.90 },
    ],
  };
  // Curve-neutralized spread: (EX1 1.88 - 1.72) - (IB2 1.90 - 1.70) = 0.16 - 0.20 = -0.04 => -4.00bp
  const aids = buildCalculationEvidence(e);
  const ib1Aid = aids.find(a => a.securityId === 'IB1');
  assert.equal(ib1Aid.curveSpreadBp, 15);
  assert.equal(ib1Aid.marketOptions?.length, 1);
  assert.equal(ib1Aid.marketOptions[0].bp, -4);
  assert.deepEqual(ib1Aid.marketOptions[0].securityIds, ['IB2', 'EX1']);

  // Valid output using curve tenor (+5bp) and observedPair market (-4bp) => 2.00 + 0.01 = 2.01
  const out = {
    results: [{
      targetIndex: 0, center: 2.01, low: null, high: null,
      reasons: ['按同日曲线和同主体跨市场券对折算'], limitations: [], excluded: [],
      comparables: [{
        securityId: 'IB1', weight: 1, tenorAdjustmentBp: 5, marketAdjustmentBp: -4, adjustedYield: 2.01,
        rationale: '同主体跨市场券对实测-4bp',
        tenorBasis: { method: 'curve', securityIds: [] },
        marketBasis: { method: 'observedPair', securityIds: ['IB2', 'EX1'] },
      }],
    }],
  };
  assert.equal(validateValuationOutput(out, e).ok, true);

  // Wrong bp rejected
  const wrongBp = structuredClone(out);
  wrongBp.results[0].comparables[0].marketAdjustmentBp = -6;
  wrongBp.results[0].comparables[0].adjustedYield = 1.99;
  wrongBp.results[0].center = 1.99;
  assert.match(validateValuationOutput(wrongBp, e).errors.join(), /市场调整/);

  // Same-bucket target bond cannot claim market adjustment
  const sameBucket = structuredClone(out);
  sameBucket.results[0].comparables[0].securityId = 'EX1';
  sameBucket.results[0].comparables[0].tenorAdjustmentBp = 18;
  sameBucket.results[0].comparables[0].adjustedYield = 2.02;
  sameBucket.results[0].center = 2.02;
  assert.match(validateValuationOutput(sameBucket, e).errors.join(), /市场调整/);
});

test('buildCalculationEvidence filters narrow-span/wild bondSlope pairs and includes opposite-side bracket partner', () => {
  const e = valuationSample();
  e.curve = null;
  const base = e.candidates[0];
  // Target is 5Y; B1=4.0Y, B2=4.05Y (span 0.05 < 0.15 -> excluded), B3=4.4Y, B4=6.0Y (opposite side of 5Y!)
  e.candidates = [
    { ...base, securityId: 'B1', years: 4.0, rate: 1.70 },
    { ...base, securityId: 'B2', years: 4.05, rate: 1.78 },
    { ...base, securityId: 'B3', years: 4.4, rate: 1.74 },
    { ...base, securityId: 'B4', years: 6.0, rate: 1.90 },
  ];
  e.targets[0].candidateSecurityIds = ['B1', 'B2', 'B3', 'B4'];
  const aids = buildCalculationEvidence(e);
  const b1 = aids.find(a => a.securityId === 'B1');
  const b1Slopes = b1.options.filter(o => o.method === 'bondSlope');
  assert.equal(b1Slopes.some(o => o.securityIds.includes('B2')), false, 'span < 0.15Y must be excluded');
  assert.equal(b1Slopes.some(o => o.securityIds.includes('B3')), true, 'nearest right peer >= 0.15Y included');
  assert.equal(b1Slopes.some(o => o.securityIds.includes('B4')), true, 'direct opposite-side bracket partner included');
  assert.equal(aids[0].securityId, 'B3', 'calculation aids sorted by absGapYears ascending');
  assert.equal(b1.years, 4);
  assert.equal(b1.targetYears, 5);
  assert.equal(b1.absGapYears, 1);
  assert.ok(b1Slopes.every(o => Number.isFinite(o.adjustedYield)));
});

test('hydrateValuationOutput computes exact arithmetic from Decision-First JSON without bypassing validation or overwriting explicit errors', () => {
  const e = valuationSample();
  e.target.profile = { ...e.target.profile, market: 'exchange', exchangeTech: true };
  e.targets[0].profile = { ...e.target.profile };
  const base = e.candidates[0];
  e.candidates = [
    { ...base, securityId: 'IB1', shortName: '25测试MTN001', years: 4.5, rate: 2.00, profile: { ...base.profile, market: 'interbank', exchangeTech: false } },
    { ...base, securityId: 'IB2', shortName: '25测试MTN002', years: 3.0, rate: 1.90, profile: { ...base.profile, market: 'interbank', exchangeTech: false } },
    { ...base, securityId: 'EX1', shortName: '25测试K1', years: 3.2, rate: 1.88, profile: { ...base.profile, market: 'exchange', exchangeTech: true } },
  ];
  e.targets[0].candidateSecurityIds = ['IB1', 'IB2', 'EX1'];
  e.curve = {
    date: base.valuationDate,
    nodes: [
      { years: 3.0, rate: 1.70 },
      { years: 3.2, rate: 1.72 },
      { years: 4.5, rate: 1.85 },
      { years: 5.0, rate: 1.90 },
    ],
  };

  // Decision-First JSON with curve + empirical observedPair
  const decision = {
    results: [{
      targetIndex: 0,
      analysis: '目标5Y交易所科创债，选EX1与IB1（带实测券对）按曲线折算。',
      abstain: false,
      comparables: [
        { securityId: 'EX1', weight: 0.6, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '同桶科创券' },
        { securityId: 'IB1', weight: 0.4, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'observedPair', securityIds: ['IB2', 'EX1'] }, rationale: '跨市场配实测券对-4bp' },
      ],
      excluded: [],
      reasons: ['按同日曲线与实测跨市场券对折算'],
      limitations: [],
    }],
  };
  const hydrated = hydrateValuationOutput(decision, e);
  assert.equal(validateValuationOutput(hydrated, e).ok, true);
  // EX1: 1.88 + 0.18 = 2.06; IB1: 2.00 + 0.05 - 0.04 = 2.01; center = 0.6*2.06 + 0.4*2.01 = 2.04
  assert.equal(hydrated.results[0].center, 2.04);
  assert.equal(hydrated.results[0].low, 2.01);
  assert.equal(hydrated.results[0].high, 2.06);
  assert.equal('analysis' in hydrated.results[0], false);

  // Invalid observedPair on same-bucket bond still fails validation with clear market error
  const badMarket = structuredClone(decision);
  badMarket.results[0].comparables[0].marketBasis = { method: 'observedPair', securityIds: ['IB2', 'EX1'] };
  const badRes = validateValuationOutput(hydrateValuationOutput(badMarket, e), e);
  assert.equal(badRes.ok, false);
  assert.match(badRes.errors.join(), /市场调整/);

  // Explicit bad adjustedYield is never overwritten
  const explicitBad = structuredClone(hydrated);
  explicitBad.results[0].comparables[0].adjustedYield = 9.99;
  assert.match(validateValuationOutput(hydrateValuationOutput(explicitBad, e), e).errors.join(), /调整算术错误/);
});

test('observedPair forbids self-referential cancellation and >0.5Y cross-tenor pairs (Suzhou Guofa case)', () => {
  const e = valuationSample();
  e.target.issuerName = '苏州国发创业投资控股有限公司';
  e.target.shortName = '26国发创业MTN001(科创债)';
  e.target.offeringType = 'public';
  e.target.profile = { bondClass: 'MTN', market: 'interbank', exchangeTech: false, perpetual: false, subordinated: false, structured: false, exercisable: false };
  e.targets = [{ years: 3, durationText: '3Y', hasExercise: false, profile: { ...e.target.profile }, candidateSecurityIds: ['244815.SH', '243762.SH', '102484213.IB', '102483878.IB'] }];
  const base = { ...e.candidates[0], offeringType: 'public', valuationDate: '2026-12-11', yieldBasis: '到期收益率' };
  e.candidates = [
    { ...base, securityId: '244815.SH', shortName: '26国创K1', years: 2.28, rate: 1.8813, profile: { bondClass: '公司债', market: 'exchange', exchangeTech: true, perpetual: false, subordinated: false, structured: false, exercisable: false } },
    { ...base, securityId: '243762.SH', shortName: '25国创G1', years: 1.86, rate: 1.8112, profile: { bondClass: '公司债', market: 'exchange', exchangeTech: false, perpetual: false, subordinated: false, structured: false, exercisable: false } },
    { ...base, securityId: '102484213.IB', shortName: '24国发创业MTN002', years: 0.78, rate: 1.5444, profile: { bondClass: 'MTN', market: 'interbank', exchangeTech: false, perpetual: false, subordinated: false, structured: false, exercisable: false } },
    { ...base, securityId: '102483878.IB', shortName: '24国发创业MTN001', years: 0.71, rate: 1.5373, profile: { bondClass: 'MTN', market: 'interbank', exchangeTech: false, perpetual: false, subordinated: false, structured: false, exercisable: false } },
  ];
  e.curve = {
    name: '中债中短期票据收益率曲线(AA)',
    date: '2026-12-11',
    nodes: [
      { years: 0.71, rate: 1.5368 },
      { years: 0.78, rate: 1.5464 },
      { years: 1.86, rate: 1.7812 },
      { years: 2.28, rate: 1.8372 },
      { years: 3, rate: 1.9019 },
    ],
  };

  const aids = buildCalculationEvidence(e);
  for (const id of ['244815.SH', '243762.SH']) {
    const aid = aids.find(a => a.securityId === id);
    assert.equal(aid.marketOptions, undefined, `${id} must not pair with 0.78Y short bond or self-cancel`);
    assert.equal(aid.shortEndForMediumTarget, undefined);
  }
  for (const id of ['102484213.IB', '102483878.IB']) {
    const aid = aids.find(a => a.securityId === id);
    assert.equal(aid.shortEndForMediumTarget, true);
  }

  // Self-cancelling pair ['244815.SH', '102484213.IB'] must be rejected
  const selfCancel = hydrateValuationOutput({
    results: [{
      targetIndex: 0, analysis: 'test', abstain: false,
      comparables: [{ securityId: '244815.SH', weight: 1, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'observedPair', securityIds: ['244815.SH', '102484213.IB'] }, rationale: 'bad' }],
      excluded: [], reasons: ['bad'], limitations: [],
    }],
  }, e);
  assert.match(validateValuationOutput(selfCancel, e).errors.join(), /市场调整/);

  // Combined <1Y short-end weight > 15% (12% + 8% = 20%) must be rejected when medium anchors exist
  const tooMuchShort = hydrateValuationOutput({
    results: [{
      targetIndex: 0, analysis: 'test', abstain: false,
      comparables: [
        { securityId: '244815.SH', weight: 0.45, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '2.28Y' },
        { securityId: '243762.SH', weight: 0.35, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '1.86Y' },
        { securityId: '102484213.IB', weight: 0.12, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '0.78Y' },
        { securityId: '102483878.IB', weight: 0.08, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '0.71Y' },
      ],
      excluded: [], reasons: ['混合'], limitations: [],
    }],
  }, e);
  assert.match(validateValuationOutput(tooMuchShort, e).errors.join(), /<1Y短端券合计权重不得超过15%/);

  // Medium-term exchange anchors with <=15% short-end weight validate cleanly around 1.94%
  const cleanMedium = hydrateValuationOutput({
    results: [{
      targetIndex: 0, analysis: '锚定2Y左右中端券，隔离<1Y短端', abstain: false,
      comparables: [
        { securityId: '244815.SH', weight: 0.55, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '2.28Y最近中端锚点' },
        { securityId: '243762.SH', weight: 0.35, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '1.86Y中端锚点' },
        { securityId: '102484213.IB', weight: 0.10, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '0.78Y低权辅助' },
      ],
      excluded: [], reasons: ['以中端交易所券为主锚按AA曲线折算至3Y'], limitations: ['主锚为交易所券，未做跨市场调整'],
    }],
  }, e);
  assert.equal(validateValuationOutput(cleanMedium, e).ok, true);
  assert.ok(cleanMedium.results[0].center >= 1.935 && cleanMedium.results[0].center <= 1.95);

  // When NO medium-end anchor exists, <1Y bonds remain allowed
  const shortOnly = structuredClone(e);
  shortOnly.candidates = shortOnly.candidates.filter(c => c.years < 1);
  shortOnly.targets[0].candidateSecurityIds = shortOnly.candidates.map(c => c.securityId);
  const shortOnlyOut = hydrateValuationOutput({
    results: [{
      targetIndex: 0, analysis: '仅剩短端', abstain: false,
      comparables: [{ securityId: '102484213.IB', weight: 1, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '仅存短端券' }],
      excluded: [], reasons: ['无中端存续债，以短端曲线外推'], limitations: ['仅存<1Y短端券'],
    }],
  }, shortOnly);
  assert.equal(validateValuationOutput(shortOnlyOut, shortOnly).ok, true);
});

test('SCP/CP targets compare across ordinary public MTN/enterprise/corporate bonds, private PPN compares with private corporate bonds, and short-end <0.25Y curve terms interpolate cleanly', () => {
  const scp = dmValuationTest.comparableProfile({ shortName: '26粤海SCP004', venue: '银行间', offeringType: '公募', durationText: '180D' });
  const mtn = dmValuationTest.comparableProfile({ secShortName: '24粤海MTN002', securityId: '102484525.IB', bondTypeDesc: '中期票据', remainingTenor: '310D' });
  const corp = dmValuationTest.comparableProfile({ secShortName: '17粤海01', securityId: '127559.SH', bondTypeDesc: '公司债', remainingTenor: '234D' });
  const ent = dmValuationTest.comparableProfile({ secShortName: '17粤海专项债01', securityId: '1780207.IB', bondTypeDesc: '企业债', remainingTenor: '234D' });
  const perp = dmValuationTest.comparableProfile({ secShortName: '25粤海MTN009', securityId: '102500099.IB', bondTypeDesc: '中期票据', remainingTenor: '2+NY' });
  const opt = dmValuationTest.comparableProfile({ secShortName: '24粤海MTN001', securityId: '102482089.IB', bondTypeDesc: '中期票据', remainingTenor: '2.45Y+5Y' });
  const ppn = dmValuationTest.comparableProfile({ shortName: '26测试PPN001', venue: '银行间', offeringType: '私募', durationText: '3Y' });
  const privCorp = dmValuationTest.comparableProfile({ secShortName: '25测试01', securityId: '250001.SH', bondTypeDesc: '私募公司债', remainingTenor: '2.5Y' });

  assert.equal(dmValuationTest.profilesAreComparable(scp, mtn), true);
  assert.equal(dmValuationTest.profilesAreComparable(scp, corp), true);
  assert.equal(dmValuationTest.profilesAreComparable(scp, ent), true);
  assert.equal(dmValuationTest.profilesAreComparable(scp, perp), false);
  assert.equal(dmValuationTest.profilesAreComparable(scp, opt), false);
  assert.equal(dmValuationTest.profilesAreComparable(scp, ppn), false);
  assert.equal(dmValuationTest.profilesAreComparable(ppn, privCorp), true);
  assert.equal(dmValuationTest.profilesAreComparable(ppn, mtn), false);
  assert.equal(dmValuationTest.inferOfferingType({ secShortName: '17粤海专项债01', bondTypeDesc: '一般企业债' }), 'public');
  assert.equal(dmValuationTest.inferOfferingType({ secShortName: '25测试非公开企业债01', bondTypeDesc: '非公开企业债' }), 'private');

  // Short-end <0.25Y curve terms (0Y, 1M, 2M) bracket 9D (0.0246Y) cleanly while keeping 155D on [0.25, 0.5]
  assert.deepEqual(dmValuationTest.normalizeCurveTerms([0, 0.08, 0.25]), ['0', '0.08', '0.25']);
  assert.deepEqual(dmValuationTest.normalizeCurveTerms([0.0246, 0.493]), ['0', '0.08', '0.25', '0.5']);
  assert.deepEqual(dmValuationTest.normalizeCurveTerms([155 / 365]), ['0.25', '0.5']);

  // bondSlope allows same-market ordinary SCP + MTN pairing while blocking cross-market / exchangeTech mixing
  const e = valuationSample();
  e.curve = null;
  e.target.offeringType = 'public';
  e.target.profile = { bondClass: 'SCP', market: 'interbank', exchangeTech: false, perpetual: false, subordinated: false, structured: false, exercisable: false };
  e.targets = [{ years: 0.4932, durationText: '180D', hasExercise: false, profile: { ...e.target.profile }, candidateSecurityIds: ['SCP1', 'MTN1', 'EX1'] }];
  const base = { ...e.candidates[0], offeringType: 'public', valuationDate: '2026-12-15', yieldBasis: '到期收益率' };
  e.candidates = [
    { ...base, securityId: 'SCP1', shortName: '26粤海SCP003', years: 0.0247, rate: 1.4, profile: { ...e.target.profile, bondClass: 'SCP' } },
    { ...base, securityId: 'MTN1', shortName: '24粤海MTN002', years: 0.8493, rate: 1.4458, profile: { ...e.target.profile, bondClass: 'MTN' } },
    { ...base, securityId: 'EX1', shortName: '17粤海01', years: 0.6411, rate: 1.44, profile: { ...e.target.profile, bondClass: '公司债', market: 'exchange' } },
  ];
  const aids = buildCalculationEvidence(e);
  const scpAid = aids.find(a => a.securityId === 'SCP1');
  assert.equal(scpAid.options.some(o => o.method === 'bondSlope' && o.securityIds.includes('MTN1')), true);
  assert.equal(scpAid.options.some(o => o.method === 'bondSlope' && o.securityIds.includes('EX1')), false);
});
