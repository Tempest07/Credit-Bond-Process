import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { replaceProjectWithDmLookup, durationParts, durationToDays, normalizeBondFullNameForProject } from "../core.js";
import { normalizeLookupPayload } from "../bond-identity.js";

const source = await readFile(new URL("../app.js", import.meta.url), "utf8");
function harness() {
  const context = vm.createContext({
    normalizeLookupPayload,
    durationParts, durationToDays, normalizeBondFullNameForProject,
    normalizeDmTenor: value => value || "",
    parseDmInquiryRange: () => ({ low: null, high: null }),
    sumFinite: () => null,
    numberOrNull: value => value == null ? null : Number(value),
    valueHasContent: value => value != null && value !== "",
    normalizeGuaranteeInfo: () => ({ guarantors: [] }),
    escapeRegExpForPattern: value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  });
  for (const name of [
    "projectPatchFromDmLookup", "checkedDmLookupPayload", "projectDmUsableTranches",
    "sortProjectDmTranches", "compactProjectShortNames", "compactProjectDurations", "projectCompactShortNameParts",
    "compareProjectShortNameOrder", "projectShortNameSortParts", "normalizeProjectShortNameForSort",
    "projectLetterSortValue", "uniqueNonEmpty", "assignProjectDmValueWithSource", "assignProjectDmValue",
    "projectSourceFromDmIssueGroup", "normalizedProjectFieldSource", "dmProjectFullNameForProject",
  ]) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    vm.runInContext(source.slice(start, source.indexOf("\nfunction ", start + 1)), context);
  }
  return context;
}

test('verified themed A/B lookup restores the complete joint project name without an extra bare-name project', () => {
  const name = '26苏元禾MTN003';
  const context = harness();
  const patch = context.projectPatchFromDmLookup({ ok: true, query: { shortName: name },
    normalized: { shortName: `${name}A(科创债)`, issuerName: '苏州元禾控股股份有限公司' },
    issueGroup: { source: 'QB', tranches: [
      { shortName: `${name}A(科创债)`, tenor: '3Y', status: 'issued' },
      { shortName: `${name}B(科创债)`, tenor: '5Y', status: 'issued' },
    ] },
  });
  assert.equal(patch.shortName, `${name}A/B(科创债)`);
  assert.deepEqual(Array.from(patch.shortNames), [`${name}A(科创债)`, `${name}B(科创债)`]);
});

test("DM 26鄂交05 remains 05 when a stale cloud group contains only 03/04", () => {
  const context = harness();
  const patch = context.projectPatchFromDmLookup({
    query: { shortName: "26鄂交05" },
    normalized: { shortName: "26鄂交05", securityId: "525044.SZ" },
    issueGroup: { source: "cloud-db", tranches: [
      { shortName: "26鄂交03", status: "issued", isQueriedInput: false, isDmMatched: false },
      { shortName: "26鄂交04", status: "issued", isQueriedInput: false, isDmMatched: false },
    ] },
  });
  const project = replaceProjectWithDmLookup({ shortName: "26鄂交03/04", shortNames: ["26鄂交03", "26鄂交04"] }, patch);
  assert.equal(project.shortName, "26鄂交05");
  assert.deepEqual(project.shortNames, ["26鄂交05"]);
  assert.equal(project.tranchePricing.length, 1);
});

test("a direct code match keeps the target but does not admit an unproven sibling", () => {
  const context = harness();
  const group = { tranches: [{ shortName: "26鄂交05", securityId: "525044.SZ" }, { shortName: "26鄂交06" }] };
  const payload = { query: { securityId: "525044" }, normalized: { shortName: "26鄂交05", securityId: "525044.SZ" }, issueGroup: group };
  const checked = context.checkedDmLookupPayload(payload);
  assert.deepEqual(checked.issueGroup.tranches.map(row => row.shortName), ["26鄂交05"]);
  assert.equal(context.projectPatchFromDmLookup(payload).shortName, "26鄂交05");
  assert.equal(context.checkedDmLookupPayload({ query: { securityId: "525044.SH" }, issueGroup: group }).issueGroup, null);
});

test("base MTN queries retain A/B tranches without crossing issuance numbers", () => {
  const context = harness();
  const group = { tranches: [{ shortName: "26广州产投MTN003A" }, { shortName: "26广州产投MTN003B" }] };
  const payload = { normalized: { shortName: "26广州产投MTN003" }, issueGroup: group };
  assert.equal(context.projectPatchFromDmLookup(payload).shortName, "26广州产投MTN003A/B");
  assert.equal(context.checkedDmLookupPayload({ ...payload, normalized: { shortName: "26广州产投MTN005" } }).issueGroup, null);
});

test("an explicit reallocation from the queried bond retains the destination", () => {
  const context = harness();
  const group = { tranches: [
    { shortName: "26测试MTN001A", status: "reallocated", reallocationTargetShortName: "26测试MTN001B" },
    { shortName: "26测试MTN001B", status: "issued" },
  ] };
  const payload = { query: { shortName: "26测试MTN001A" }, normalized: { shortName: "26测试MTN001A" }, issueGroup: group };
  assert.equal(context.projectPatchFromDmLookup(payload).shortName, "26测试MTN001B");
  delete group.tranches[0].reallocationTargetShortName;
  assert.equal(context.projectPatchFromDmLookup(payload).shortName, "26测试MTN001A");
});

test("ABS plan and class grouping retains its existing identity rules", () => {
  const context = harness();
  const group = { instrumentType: "ABS", tranches: [{ shortName: "优先A" }, { shortName: "优先B" }] };
  assert.deepEqual(context.checkedDmLookupPayload({ query: { fullName: "测试专项计划" }, issueGroup: group }).issueGroup, group);
  const normalizedGroup = { tranches: group.tranches };
  assert.deepEqual(context.checkedDmLookupPayload({ normalized: { isAbs: true, issueGroup: normalizedGroup } }).issueGroup, normalizedGroup);
});

test('QB fills preserve per-field source when constructing a new project', () => {
  const context = harness();
  const patch = context.projectPatchFromDmLookup({ normalized: {
    shortName: '26测试MTN001', securityId: '102600001.IB', durationText: '3年', issueScaleYi: 5,
    impliedRating: 'AA+', fieldSource: { shortName: 'QB', durationText: 'QB', issueScaleYi: 'QB' },
    ratingSource: { impliedRating: 'qb-implied-rating' },
  } });
  assert.equal(patch.shortName, '26测试MTN001');
  assert.equal(patch.sourceMap.shortName, 'qb');
  assert.equal(patch.sourceMap.durationText, 'qb');
  assert.equal(patch.sourceMap.issueScale, 'qb');
  assert.equal(patch.sourceMap.hiddenRating, 'qb');
  assert.equal(patch.hiddenRatingSource, 'qb-implied-rating');
});

test('projectPatchFromDmLookup compacts 26华新K1 + 26华新K2 into 26华新K1/K2 with stripped dual-tranche full name', () => {
  const context = harness();
  const issuer = '华新建材集团股份有限公司';
  const full1 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种一)`;
  const full2 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种二)`;
  const patch = context.projectPatchFromDmLookup({
    ok: true,
    query: { shortName: '26华新K1' },
    normalized: {
      shortName: '26华新K1',
      securityId: '246497.SH',
      issuerName: issuer,
      fullName: full1,
      subscribeDate: '2026-12-15',
      durationText: '2Y',
      issueScaleYi: 7.5,
    },
    issueGroup: {
      source: 'QB',
      tranches: [
        { shortName: '26华新K1', securityId: '246497.SH', issuerName: issuer, fullName: full1, subscribeDate: '2026-12-15', tenor: '2Y', planScale: 7.5, status: 'unknown' },
        { shortName: '26华新K2', securityId: '246498.SH', issuerName: issuer, fullName: full2, subscribeDate: '2026-12-15', tenor: '5Y', planScale: 7.5, status: 'unknown' },
      ],
    },
  });
  assert.equal(patch.shortName, '26华新K1/K2');
  assert.deepEqual(Array.from(patch.shortNames), ['26华新K1', '26华新K2']);
  assert.equal(patch.durationText, '2/5Y');
  assert.equal(patch.fullName, `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)`);
});
