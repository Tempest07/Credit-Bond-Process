import test from 'node:test';
import assert from 'node:assert/strict';
import { validateValuationOutput, buildCalculationEvidence, hydrateValuationOutput } from '../valuation-model.js';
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
  assert.equal(ib1Aid.marketOptions?.length, 2);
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
