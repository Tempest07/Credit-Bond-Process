import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { findIssuer, findIssuerByIdentity, matchProjectIssuer, replaceProjectWithDmLookup, applyIssuerCommonFields } from "../core.js";

// Synthetic aliases reproduce the collision; these are not production records.
const qingdao = { id: "qingdao", legalName: "青岛西海岸新区海洋控股集团有限公司", aliases: ["海控", "左海"], linkedBranch: "青岛分行", subjectRating: "AA+" };
const zuohai = { id: "zuohai", legalName: "福州左海控股集团有限公司", aliases: ["左海"], linkedBranch: "福州分行", subjectRating: "AAA" };
const bond = { issuerName: zuohai.legalName, shortName: "26左海02", securityId: "123456.SH" };

test("explicit DM identity cannot match a substring alias or fall back to bond nickname", () => {
  assert.equal(findIssuer(bond.issuerName, [qingdao]), qingdao);
  assert.equal(matchProjectIssuer(bond, [qingdao]), null);
  for (const issuers of [[qingdao, zuohai], [zuohai, qingdao]]) {
    assert.equal(matchProjectIssuer(bond, issuers), zuohai);
  }
  assert.equal(matchProjectIssuer({ shortName: "26左海02" }, [zuohai]), zuohai);
});

test("identity accepts normalized complete names and registered former names, rejects ambiguous identity", () => {
  assert.equal(findIssuerByIdentity(" 福州 左海控股集团有限公司 ", [zuohai]), zuohai);
  const renamed = { ...zuohai, aliases: ["福州市左海（集团）有限公司"] };
  assert.equal(findIssuerByIdentity("福州市左海(集团)有限公司", [renamed]), renamed);
  assert.equal(findIssuerByIdentity(zuohai.legalName, [zuohai, { ...zuohai, id: "duplicate" }]), null);
  assert.equal(findIssuerByIdentity("左海", [zuohai, qingdao]), null);
  assert.equal(findIssuerByIdentity("", [zuohai]), null);
});

const source = await readFile(new URL("../app.js", import.meta.url), "utf8");
function loadFunctions(context, names) {
  for (const name of names) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    vm.runInContext(source.slice(start, source.indexOf("\nfunction ", start + 1)), context);
  }
}

test("DM apply replaces a previous Qingdao selection without retaining its branch or ratings", () => {
  for (const issuers of [[qingdao], [qingdao, zuohai]]) {
    const context = vm.createContext({
      state: { issuers }, selectedIssuerId: qingdao.id,
      project: { shortName: "旧项目", issuerName: qingdao.legalName, branch: "青岛分行", subjectRating: "AA+" },
      projectRecognitionMarks: {}, matchProjectIssuer, replaceProjectWithDmLookup, applyIssuerCommonFields,
      checkedDmLookupPayload: payload => ({ ok: true, ...payload }),
      projectPatchFromDmLookup: payload => payload.normalized,
      resetOpinionForDifferentProject() {}, isAbsProject: () => false,
      buildDmProjectSourceText: () => "", $: () => ({}),
      buildProjectRecognitionMarks: () => ({}), buildProjectDmRecognitionMarks: () => ({}),
      buildIssuerCloudRecognitionMarks: () => ({}), fillProjectFields() {}, renderIssuerOptions() {}, regenerate() {},
    });
    loadFunctions(context, ["findIssuerForProject", "applyDmLookupToCurrentProject"]);
    context.applyDmLookupToCurrentProject({ ok: true, normalized: bond });
    assert.equal(context.project.issuerName, zuohai.legalName);
    assert.equal(context.selectedIssuerId, issuers.length === 1 ? "" : zuohai.id);
    assert.equal(context.project.branch, issuers.length === 1 ? "" : "福州分行");
    assert.equal(context.project.subjectRating, issuers.length === 1 ? "" : "AAA");
  }
});

test("browser local/cloud rating fallback rejects same-code history with different or missing issuer", () => {
  const context = vm.createContext({ findIssuerByIdentity, findIssuer });
  loadFunctions(context, ["findLocalRatingForDmNormalized", "findProjectRatingForDmNormalized", "findIssuerForDmNormalized",
    "projectDmRatingFields", "parseProjectDmRatingText", "normalizeDmSecurityId", "projectDmSecurityIds", "projectDmShortNames",
    "normalizeDmIssuerMatchText", "dmIssuerCoreMatchText", "dmIssuerMatchScore"]);
  for (const issuerName of [qingdao.legalName, ""]) {
    const state = { issuers: [qingdao], projects: [{ ...bond, issuerName, subjectRating: "AA+" }] };
    assert.equal(context.findLocalRatingForDmNormalized(bond, state), null);
  }
  const state = { issuers: [qingdao], projects: [{ ...bond, subjectRating: "AAA" }] };
  assert.equal(context.findLocalRatingForDmNormalized(bond, state).subjectRating, "AAA");
  assert.equal(context.findLocalRatingForDmNormalized(bond, { issuers: [qingdao, zuohai], projects: [] }), zuohai);
});
