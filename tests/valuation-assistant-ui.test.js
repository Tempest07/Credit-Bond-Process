import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  replaceProjectWithDmLookup,
  formatNumber,
  roundValuationThreeFour,
  computeDefaultGuidancePrice,
} from '../core.js';
import { dataProviderLabel } from '../market-data-source.js';
import { hydrateValuationOutput, validateValuationOutput } from '../valuation-model.js';
import { valuationSample } from '../tools/valuation-sample.mjs';

const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const assistantSource = readFileSync(new URL('../valuation-assistant.js', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../app.js', import.meta.url), 'utf8');

function loadAssistantVm(overrides = {}) {
  const context = vm.createContext({
    document: { getElementById: () => null, activeElement: null },
    setTimeout,
    clearTimeout,
    AbortController,
    dataProviderLabel,
    ...overrides,
  });
  const stripped = assistantSource
    .replace(/^import .*;\r?\n/gm, '')
    .replaceAll('export function ', 'function ');
  vm.runInContext(stripped, context);
  return context;
}

function loadAppFunctions(context, names) {
  for (const name of names) {
    const start = appSource.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.ok(start >= 0, `missing function ${name}`);
    const tail = appSource.slice(start);
    const end = tail.slice(1).search(/\n(?:async )?function /);
    vm.runInContext(end < 0 ? tail : tail.slice(0, end + 1), context);
  }
}

test('official DeepSeek AI valuation UI removes Beta branding and keeps #valuationAssist before #projectDmAssist', () => {
  assert.doesNotMatch(indexHtml, /openExperimentalValuation|experimentalValuationAssist/);
  const generatorMarkup = indexHtml.slice(indexHtml.indexOf('data-view="generator"'), indexHtml.indexOf('id="projectDmAssist"'));
  assert.doesNotMatch(generatorMarkup, /AI Beta/);
  assert.ok(indexHtml.indexOf('id="valuationAssist"') > 0);
  assert.ok(indexHtml.indexOf('id="valuationAssist"') < indexHtml.indexOf('id="projectDmAssist"'));
  assert.doesNotMatch(assistantSource, /AI Beta|va-beta-label/);
  assert.match(assistantSource, /<span class="va-ai-badge">AI<\/span>/);
});

test('roundValuationThreeFour applies exact 三舍四入 to 2 decimal places and computeDefaultGuidancePrice adds +1/+2bp', () => {
  assert.equal(roundValuationThreeFour(1.9300), 1.93);
  assert.equal(roundValuationThreeFour(1.9339), 1.93);
  assert.equal(roundValuationThreeFour(1.9340), 1.94);
  assert.equal(roundValuationThreeFour(1.9348), 1.94);
  assert.equal(roundValuationThreeFour(1.8620), 1.86);
  assert.equal(roundValuationThreeFour(2.0485), 2.05);
  assert.equal(roundValuationThreeFour(1.9940), 2);
  assert.equal(roundValuationThreeFour(null), null);

  assert.equal(computeDefaultGuidancePrice(1.94, 1), 1.95);
  assert.equal(computeDefaultGuidancePrice(1.94, 2), 1.96);
  assert.equal(computeDefaultGuidancePrice(1.86, 1), 1.87);
  assert.equal(computeDefaultGuidancePrice(2.05, 2), 2.07);
  assert.equal(computeDefaultGuidancePrice(1.94, 3), null);
});

test('hydrateValuationOutput and validateValuationOutput support AI guidanceSpreadBp (1bp/2bp) and reject invalid spreads', () => {
  const e = valuationSample();
  e.candidates = [e.candidates[0]];
  Object.assign(e.candidates[0], { years: 4.77, rate: 2.0147 });
  e.curve = { date: '2026-09-08', impliedRating: 'AA+', nodes: [{ years: 4.77, rate: 1.860112 }, { years: 5, rate: 1.8683 }] };
  e.target.hiddenRating = 'AA+';

  const decision = {
    results: [{
      targetIndex: 0,
      analysis: 'AA+优质主体，取曲线折算，综合定价加1bp。',
      abstain: false,
      guidanceSpreadBp: 1,
      comparables: [{ securityId: 'SAMPLE1', weight: 1, tenorBasis: { method: 'curve', securityIds: [] }, marketBasis: { method: 'none', securityIds: [] }, rationale: '按曲线折算' }],
      excluded: [],
      reasons: ['按同日曲线折算'],
      limitations: [],
    }],
  };
  const hydrated = hydrateValuationOutput(decision, e);
  assert.equal(hydrated.results[0].guidanceSpreadBp, 1);
  assert.equal(validateValuationOutput(hydrated, e).ok, true);

  // Fallback inference when omitted: AA+ with ~15.46bp spread <= 25bp -> 1; AA -> 2
  const omitted = structuredClone(decision);
  delete omitted.results[0].guidanceSpreadBp;
  assert.equal(hydrateValuationOutput(omitted, e).results[0].guidanceSpreadBp, 1);
  const weaker = structuredClone(e);
  weaker.target.hiddenRating = 'AA';
  weaker.curve.impliedRating = 'AA';
  assert.equal(hydrateValuationOutput(omitted, weaker).results[0].guidanceSpreadBp, 2);

  // Explicit invalid spread (3bp) rejected by validator
  const invalid = structuredClone(decision);
  invalid.results[0].guidanceSpreadBp = 3;
  const badHydrated = hydrateValuationOutput(invalid, e);
  assert.match(validateValuationOutput(badHydrated, e).errors.join(), /综合定价加点仅允许为1bp或2bp/);
});

test('comparable table hides per-bond conversion rationales by default and supports row and bulk toggle', () => {
  const evidence = valuationSample();
  const c0 = evidence.candidates[0];
  const c1 = evidence.candidates[1];
  const result = {
    targetIndex: 0,
    center: 1.9348,
    low: 1.902,
    high: 1.946,
    guidanceSpreadBp: 2,
    reasons: ['以中端券为主锚按同日曲线折算'],
    limitations: [],
    comparables: [{
      securityId: c0.securityId,
      weight: 1,
      tenorAdjustmentBp: 6.47,
      marketAdjustmentBp: 0,
      adjustedYield: 1.946,
      rationale: '2.28Y最近中端锚点，按同日AA曲线折算',
      tenorBasis: { method: 'curve', securityIds: [] },
    }],
    excluded: [{ securityId: c1.securityId, reason: '剩余期限过短，不作为3Y主锚' }],
  };
  const ctx = loadAssistantVm({
    fixture: { id: 'run-1', status: 'complete', model: 'deepseek-flash', evidence, result: { promptVersion: 'valuation-evidence-2', output: { results: [result] } }, learning: { experiences: [] } },
    r: result,
  });
  const html = vm.runInContext('run=fixture; resultCard(r)', ctx);

  assert.doesNotMatch(html, /<details\s+open/);
  const reasonRows = [...html.matchAll(/<tr class="va-reason"[^>]*>/g)].map(m => m[0]);
  assert.equal(reasonRows.length, 2);
  for (const rowTag of reasonRows) {
    assert.match(rowTag, /\bhidden\b/, `expected hidden on ${rowTag}`);
  }
  assert.match(html, /data-reason-toggle="va-r-0-0"[^>]*aria-expanded="false"/);
  assert.match(html, /data-reason-for="va-r-0-0" hidden/);
  assert.match(html, /data-action="toggle-all-reasons"[^>]*>展开全部折算理由<\/button>/);
  assert.match(html, /<span class="va-adjusted">折算 1\.946%<\/span>/);
});

test('AI auto-fills 三舍四入 valuation & +1/+2bp guidance, links guidance on valuation edit, and guards manual overrides', () => {
  let regenerateCalls = 0;
  let historyCalls = 0;
  let refreshCalls = 0;
  const project = {
    shortName: '26测试MTN001/MTN002',
    shortNames: ['26测试MTN001', '26测试MTN002'],
    durationText: '3Y/5Y',
    durationParts: ['3Y', '5Y'],
    hiddenRating: 'AA',
    tranchePricing: [
      { shortName: '26测试MTN001', durationText: '3Y', marketValuation: null, marketValuationSource: '', aiValuation: null, guidancePrice: null, guidancePriceSource: '', aiGuidanceSpreadBp: null, aiGuidancePrice: null },
      { shortName: '26测试MTN002', durationText: '5Y', marketValuation: 2.1, marketValuationSource: 'manual', aiValuation: null, guidancePrice: 2.13, guidancePriceSource: 'manual', aiGuidanceSpreadBp: null, aiGuidancePrice: null },
    ],
  };
  const context = vm.createContext({
    project,
    formatNumber,
    roundValuationThreeFour,
    computeDefaultGuidancePrice,
    isAbsProject: () => false,
    findIssuerForProject: () => null,
    buildDmProjectSourceText: () => 'source',
    $: () => null,
    regenerate: () => { regenerateCalls++; },
    scheduleProjectDmHistorySave: () => { historyCalls++; },
    refreshModelValuationUi: () => { refreshCalls++; },
  });
  loadAppFunctions(context, [
    'numberOrNull', 'round', 'escapeHtml', 'formatValuationRate',
    'inquiryVarietyCount', 'pricingVarietyCount', 'ensureProjectPricingCapacity', 'syncProjectPricingMirrors',
    'renderMarketValuationLabelMeta', 'renderGuidancePriceLabelMeta', 'syncSinglePricingRowMeta',
    'inferFallbackGuidanceSpreadBp', 'getTrancheValuationState',
    'applyAiValuationResultsToProject', 'forceApplyAiValuationToTranche', 'forceApplyAiGuidanceToTranche',
    'updateDynamicPricingField',
  ]);

  // 1. Auto-fill: 1.9348 -> 1.94 (三舍四入), +2bp -> 1.96; pre-existing manual tranche 1 preserved untouched
  context.applyAiValuationResultsToProject([
    { targetIndex: 0, center: 1.9348, guidanceSpreadBp: 2 },
    { targetIndex: 1, center: 2.0485, guidanceSpreadBp: 1 },
  ]);
  assert.equal(project.tranchePricing[0].marketValuation, 1.94);
  assert.equal(project.tranchePricing[0].marketValuationSource, 'ai');
  assert.equal(project.tranchePricing[0].aiValuation, 1.94);
  assert.equal(project.tranchePricing[0].guidancePrice, 1.96);
  assert.equal(project.tranchePricing[0].guidancePriceSource, 'ai');
  assert.equal(project.tranchePricing[0].aiGuidanceSpreadBp, 2);
  assert.equal(project.tranchePricing[0].aiGuidancePrice, 1.96);

  // Pre-existing manual tranche 1 untouched, but AI target recorded (2.0485 -> 2.05, +1bp -> 2.06)
  assert.equal(project.tranchePricing[1].marketValuation, 2.1);
  assert.equal(project.tranchePricing[1].marketValuationSource, 'manual');
  assert.equal(project.tranchePricing[1].aiValuation, 2.05);
  assert.equal(project.tranchePricing[1].guidancePrice, 2.13);
  assert.equal(project.tranchePricing[1].guidancePriceSource, 'manual');
  assert.equal(project.tranchePricing[1].aiGuidancePrice, 2.06);
  assert.equal(regenerateCalls, 1);
  assert.equal(historyCalls, 1);

  assert.match(context.renderMarketValuationLabelMeta(project.tranchePricing[0], 0), /pricing-ai-badge/);
  assert.match(context.renderGuidancePriceLabelMeta(project.tranchePricing[0], 0), /AI \+2bp/);
  assert.match(context.renderMarketValuationLabelMeta(project.tranchePricing[1], 1), /恢复 AI 2\.05%/);
  assert.match(context.renderGuidancePriceLabelMeta(project.tranchePricing[1], 1), /恢复 AI 2\.11%/);

  // 2. Manual edit of marketValuation (1.92) links guidancePrice automatically to 1.94 while guidance is still AI
  context.updateDynamicPricingField({ dataset: { pricingIndex: '0', pricingField: 'marketValuation' }, value: '1.92' });
  assert.equal(project.tranchePricing[0].marketValuation, 1.92);
  assert.equal(project.tranchePricing[0].marketValuationSource, 'manual');
  assert.equal(project.tranchePricing[0].guidancePrice, 1.94);
  assert.equal(project.tranchePricing[0].guidancePriceSource, 'ai');
  assert.equal(refreshCalls, 1);

  // 3. Manual edit of guidancePrice (1.95) locks guidancePrice against future valuation edits & AI re-runs
  context.updateDynamicPricingField({ dataset: { pricingIndex: '0', pricingField: 'guidancePrice' }, value: '1.95' });
  assert.equal(project.tranchePricing[0].guidancePrice, 1.95);
  assert.equal(project.tranchePricing[0].guidancePriceSource, 'manual');

  context.updateDynamicPricingField({ dataset: { pricingIndex: '0', pricingField: 'marketValuation' }, value: '1.91' });
  assert.equal(project.tranchePricing[0].guidancePrice, 1.95, 'manual guidancePrice must stay locked');

  context.applyAiValuationResultsToProject([{ targetIndex: 0, center: 1.964, guidanceSpreadBp: 1 }]);
  assert.equal(project.tranchePricing[0].marketValuation, 1.91, 'manual marketValuation must not be overwritten');
  assert.equal(project.tranchePricing[0].guidancePrice, 1.95, 'manual guidancePrice must not be overwritten');

  // 4. Explicit restore buttons restore AI values cleanly
  context.forceApplyAiGuidanceToTranche(0);
  assert.equal(project.tranchePricing[0].guidancePrice, 1.92, 'guidance restore uses current valuation 1.91 + 1bp');
  assert.equal(project.tranchePricing[0].guidancePriceSource, 'ai');

  context.forceApplyAiValuationToTranche({ targetIndex: 0, center: 1.964, guidanceSpreadBp: 1, includeGuidance: true });
  assert.equal(project.tranchePricing[0].marketValuation, 1.97);
  assert.equal(project.tranchePricing[0].marketValuationSource, 'ai');
  assert.equal(project.tranchePricing[0].guidancePrice, 1.98);
  assert.equal(project.tranchePricing[0].guidancePriceSource, 'ai');
});

test('replaceProjectWithDmLookup preserves valuation and guidance provenance on same bond and resets on different bond', () => {
  const current = {
    shortName: '26国发创业MTN001(科创债)',
    shortNames: ['26国发创业MTN001(科创债)'],
    durationParts: ['3Y'],
    tranchePricing: [{
      shortName: '26国发创业MTN001(科创债)',
      durationText: '3Y',
      marketValuation: 1.92,
      marketValuationSource: 'manual',
      aiValuation: 1.94,
      guidancePrice: 1.95,
      guidancePriceSource: 'manual',
      aiGuidanceSpreadBp: 2,
      aiGuidancePrice: 1.96,
    }],
  };
  const sameBond = replaceProjectWithDmLookup(current, {
    shortName: '26国发创业MTN001(科创债)',
    shortNames: ['26国发创业MTN001(科创债)'],
    durationText: '3Y',
  });
  assert.equal(sameBond.tranchePricing[0].marketValuation, 1.92);
  assert.equal(sameBond.tranchePricing[0].marketValuationSource, 'manual');
  assert.equal(sameBond.tranchePricing[0].aiValuation, 1.94);
  assert.equal(sameBond.tranchePricing[0].guidancePrice, 1.95);
  assert.equal(sameBond.tranchePricing[0].guidancePriceSource, 'manual');
  assert.equal(sameBond.tranchePricing[0].aiGuidanceSpreadBp, 2);

  const differentBond = replaceProjectWithDmLookup(current, {
    shortName: '26新债MTN001',
    shortNames: ['26新债MTN001'],
    durationText: '3Y',
  });
  assert.equal(differentBond.tranchePricing[0].marketValuation, null);
  assert.equal(differentBond.tranchePricing[0].marketValuationSource ?? '', '');
  assert.equal(differentBond.tranchePricing[0].guidancePrice, null);
  assert.equal(differentBond.tranchePricing[0].guidancePriceSource ?? '', '');
});
