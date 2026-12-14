import test from "node:test";
import assert from "node:assert/strict";

import {
  ABS_CREDIT_CODE,
  ABS_CREDIT_SCOPE_PROJECT,
  ABS_CREDIT_SCOPE_SHELF,
  ORDINARY_CREDIT_CODE,
  absCreditApprovalAppliesToProject,
  applicableAbsCreditApprovals,
  applyAbsCreditApproval,
  applyIssuerCommonFields,
  buildBondFullName,
  calculateAbsTrancheSharePct,
  calculateSuggestion,
  compactSelectedAbsShortNames,
  detectIssuerRenameCandidate,
  determineApprover,
  durationParts,
  durationToDays,
  expandCombinedShortNames,
  findIssuer,
  findIssuerByIdentity,
  findIssuerBySocietyCode,
  floorAbsInvestmentAmount,
  floorInvestmentAmount,
  generateOpinion,
  inferAbsClassNameFromShortName,
  inferAbsExpectedMaturityDate,
  inferAbsExpectedTermFromDates,
  isSubordinateAbsTranche,
  issuerSearchTerms,
  linkAbsCreditApprovalToProject,
  matchProjectIssuer,
  formatProjectValuationSummary,
  mergeImportedIssuers,
  normalizeGuaranteeInfo,
  normalizeIssuer,
  normalizeRatingAgency,
  normalizeSocietyCode,
  parseProjectBrief,
  projectSearchHaystack,
  renameIssuerPreservingAliases,
  replaceProjectWithDmLookup,
  splitProjectBriefs,
  upsertAbsCreditApproval,
  upsertIssuer,
} from "../core.js";

test("investment amounts floor to 1000万元 without losing exact floating-point boundaries", () => {
  for (const [amount, expected] of [[0.54, 0.5], [0.59, 0.5], [0.5, 0.5], [0.09, 0], [0, 0], [0.3 - Number.EPSILON / 4, 0.3], [1.9999999, 1.9]]) {
    assert.equal(floorInvestmentAmount(amount), expected, String(amount));
  }
  for (const amount of [null, undefined, NaN, Infinity]) assert.equal(floorInvestmentAmount(amount), null);
});

test("ABS investment amounts floor to 100万元 without losing exact floating-point boundaries", () => {
  for (const [amount, expected] of [
    [0.486, 0.48],
    [0.64, 0.64],
    [0.549, 0.54],
    [0.59, 0.59],
    [0.29, 0.29],
    [0.009, 0],
    [0.01, 0.01],
    [0, 0],
    [1.9999999, 1.99],
  ]) {
    assert.equal(floorAbsInvestmentAmount(amount), expected, String(amount));
  }
  for (const amount of [null, undefined, NaN, Infinity]) assert.equal(floorAbsInvestmentAmount(amount), null);
});

test("ordinary flow opinion floors both application and recommendation while retaining scale and term rules", () => {
  const project = parseProjectBrief(`26测试01A
26测试01B 非我行主承 武汉分行
3+2/7年期 规模2.7亿 AA+(中诚信国际)/隐含AA 私募
询价区间1.6-2.6/2-3 银行间 中信银行`);
  const before = structuredClone(project);
  const generated = generateOpinion(project, { ...issuer, credit: { ...issuer.credit, privateRatio: 20 } });
  assert.equal(generated.suggestion.investmentAmount, 0.5);
  assert.deepEqual(generated.suggestion.trancheSuggestions.map(t => t.suggestedRatio), [20, 0]);
  assert.match(generated.opinion, /拟申请投资金额合计不超过0\.5亿元/);
  assert.match(generated.opinion, /建议限投资3\+2年期金额不超过0\.5亿元/);
  assert.match(generated.opinion, /2\.7亿元/);
  assert.doesNotMatch(generated.opinion, /0\.54亿元|本笔业务期限不覆盖/);
  assert.deepEqual(project, before);
});

test("ABS automatic and explicit investment suggestions floor to 100万元 without changing source scales or approvals", () => {
  const project = { instrumentType: "ABS", issueScale: 2.7, absInfo: { approvalRatio: 20,
    tranches: [{ className: "优先A1级", scale: 2.7, selected: true }] } };
  for (const [fields, expectedApp, expectedRec] of [
    [{}, 0.54, 0.54],
    [{ approvalAmount: 0.549 }, 0.54, 0.54],
    [{ applicationAmount: 0.599, recommendedAmount: 0.549 }, 0.59, 0.54],
  ]) {
    const input = { ...project, absInfo: { ...project.absInfo, ...fields } };
    const before = structuredClone(input);
    const suggestion = calculateSuggestion(input, null);
    assert.equal(suggestion.applicationAmount, expectedApp);
    assert.equal(suggestion.recommendedAmount, expectedRec);
    assert.equal(suggestion.trancheSuggestions[0].investmentAmount, 0.54);
    assert.deepEqual(input, before);
  }
});

test("derives ABS tranche shares, explicit priority classes, and selected project name", () => {
  const tranches = [
    { shortName: "G蔚能3A1", scale: 1.27, selected: true },
    { shortName: "G蔚能3A2", scale: 2.72, selected: true },
    { shortName: "G蔚能3A3", scale: 3.08, selected: true },
    { shortName: "G蔚能3A4", scale: 0.86, selected: true },
  ];

  assert.deepEqual(
    tranches.map((tranche) => calculateAbsTrancheSharePct(tranche.scale, 7.93)),
    [16.02, 34.3, 38.84, 10.84],
  );
  assert.deepEqual(
    tranches.map((tranche) => inferAbsClassNameFromShortName(tranche.shortName)),
    ["优先A1级", "优先A2级", "优先A3级", "优先A4级"],
  );
  assert.equal(compactSelectedAbsShortNames(tranches), "G蔚能3A1/2/3/4");
  assert.equal(compactSelectedAbsShortNames(tranches.map((tranche, index) => ({ ...tranche, selected: index < 2 }))), "G蔚能3A1/2");
});

test("normalizes rating agency names to desk display conventions", () => {
  assert.equal(normalizeRatingAgency("中诚信评级"), "中诚信国际");
  assert.equal(normalizeRatingAgency("中诚信国际信用评级有限责任公司"), "中诚信国际");
  assert.equal(normalizeRatingAgency("联合资信评估股份有限公司"), "联合资信");
  assert.equal(normalizeRatingAgency("大公国际资信评估有限公司"), "大公国际");
  assert.equal(normalizeRatingAgency("其他评级机构"), "其他评级机构");
});

test("defaults guarantor arrangements to irrevocable joint-liability guarantee", () => {
  const defaulted = normalizeGuaranteeInfo({ guarantors: [{ name: "测试担保人", ratingAgency: "大公国际资信评估有限公司" }] });
  assert.equal(defaulted.method, "不可撤销连带责任保证担保");
  assert.equal(defaulted.guarantors[0].ratingAgency, "大公国际");
  assert.equal(normalizeGuaranteeInfo({ method: "差额补足", guarantors: [{ name: "测试担保人" }] }).method, "差额补足");
  assert.equal(normalizeGuaranteeInfo().method, "");
});

test("formats stored project valuations for compact ledger cards", () => {
  assert.equal(
    formatProjectValuationSummary({ tranches: [{ marketValuation: 1.46 }] }),
    "估值 1.46%",
  );
  assert.equal(
    formatProjectValuationSummary({
      tranches: [
        { marketValuation: 1.46 },
        { marketValuation: null },
        { marketValuation: 1.73 },
      ],
    }),
    "估值 1.46% / 1.73%",
  );
  assert.equal(
    formatProjectValuationSummary({ valuations: [1.51, 1.68] }),
    "估值 1.51% / 1.68%",
  );
  assert.equal(formatProjectValuationSummary({ tranches: [{ marketValuation: null }] }), "");
});

test("preserves supported enterprise types in issuer records", () => {
  assert.equal(normalizeIssuer({ legalName: "测试民企有限公司", enterpriseType: "民营企业" }).enterpriseType, "民营企业");
  assert.equal(normalizeIssuer({ legalName: "测试未知有限公司", enterpriseType: "未知类型" }).enterpriseType, "");
});

test("preserves common issuer fields in issuer records", () => {
  const normalized = normalizeIssuer({
    legalName: "测试主体有限公司",
    linkedBranch: "苏州分行",
    subjectRating: "aa+",
    ratingAgency: "联合资信",
    hiddenRating: "aa(2)",
  });
  assert.equal(normalized.linkedBranch, "苏州分行");
  assert.equal(normalized.defaultBranch, "苏州分行");
  assert.equal(normalized.subjectRating, "AA+");
  assert.equal(normalized.ratingAgency, "联合资信");
  assert.equal(normalized.hiddenRating, "AA(2)");
});

test("fresh DM lookup drops stale varieties and preserves pricing only by exact short name", () => {
  const current = {
    ...parseProjectBrief(""),
    shortName: "26广越07/08/09/10",
    shortNames: ["26广越07", "26广越08", "26广越09", "26广越10"],
    durationText: "10Y/10Y/2Y/10Y",
    durationParts: ["10Y", "10Y", "2Y", "10Y"],
    inquiryRanges: [
      { low: 1.2, high: 2.2 },
      { low: 1.7, high: 2.7 },
      { low: 1.2, high: 2.2 },
      { low: 1.9, high: 2.9 },
    ],
    tranchePricing: [
      { shortName: "26广越07", marketValuation: 2.1, guidancePrice: 2.2 },
      { shortName: "26广越08", marketValuation: 2.3, guidancePrice: 2.4 },
      { shortName: "26广越09", marketValuation: 1.7, guidancePrice: 1.8 },
      { shortName: "26广越10", marketValuation: 2.5, guidancePrice: 2.6 },
    ],
  };
  const next = replaceProjectWithDmLookup(current, {
    shortName: "26广越09/10",
    shortNames: ["26广越09", "26广越10"],
    durationText: "2Y/10Y",
    durationParts: ["2Y", "10Y"],
    issueScale: 15,
    inquiryRanges: [{ low: 1.2, high: 2.2 }, { low: 1.9, high: 2.9 }],
    warnings: [],
  });

  assert.deepEqual(next.shortNames, ["26广越09", "26广越10"]);
  assert.deepEqual(next.durationParts, ["2Y", "10Y"]);
  assert.deepEqual(next.inquiryRanges, [{ low: 1.2, high: 2.2 }, { low: 1.9, high: 2.9 }]);
  assert.deepEqual(next.tranchePricing, [
    { shortName: "26广越09", durationText: "2Y", marketValuation: 1.7, guidancePrice: 1.8 },
    { shortName: "26广越10", durationText: "10Y", marketValuation: 2.5, guidancePrice: 2.6 },
  ]);
  assert.deepEqual(next.valuations, [1.7, 2.5]);
  assert.deepEqual(next.guidancePrices, [1.8, 2.6]);
});

test("migrates legacy issuer branch fields into linked branch", () => {
  assert.equal(normalizeIssuer({ legalName: "测试主体有限公司", defaultBranch: "广州" }).linkedBranch, "广州分行");
  assert.equal(normalizeIssuer({ legalName: "测试主体有限公司", branch: "南京分行" }).defaultBranch, "南京分行");
});

const issuer = {
  legalName: "广州交通投资集团有限公司",
  aliases: ["粤交投"],
  defaultBranch: "广州分行",
  isRealEstate: false,
  credit: {
    approvalLevel: "总行",
    approvedAmount: 20,
    offeringType: "公募",
    approvedRatio: 30,
    investmentTermText: "3年",
    investmentTermDays: 1095,
    rawText: "总行批20亿，公募，30%，3年",
  },
};

const sample = `26粤交投SCP002 非我行主承 广州分行
270D 规模7亿 AAA(中诚信国际)/隐含AAA
询价区间1.25-1.45 银行间 中信银行

26粤交投SCP002 市场估值约1.46
如需综合定价，指导价约1.48`;

test("ignores generic issuer aliases when matching unrelated issuer text", () => {
  const issuers = [
    { id: "sd", legalName: "山东发展投资控股集团有限公司", aliases: ["发展", "山东发展"] },
    { id: "wx", legalName: "无锡城建发展集团有限公司", aliases: ["锡城", "无锡城建"] },
  ];

  assert.equal(findIssuer("无锡城建发展集团有限公司2026年面向专业投资者非公开发行公司债券(第三期)", [issuers[0]]), null);
  assert.equal(findIssuer("26锡城03", [issuers[0]]), null);
  assert.equal(findIssuer("26锡城03", issuers)?.id, "wx");
  assert.equal(findIssuer("无锡城建发展集团有限公司", issuers)?.id, "wx");
  assert.equal(findIssuer("山东发展投资控股集团有限公司", issuers)?.id, "sd");
});

test("parses the sample project brief", () => {
  const parsed = parseProjectBrief(sample);
  assert.equal(parsed.shortName, "26粤交投SCP002");
  assert.equal(parsed.durationDays, 270);
  assert.equal(parsed.issueScale, 7);
  assert.equal(parsed.subjectRating, "AAA");
  assert.equal(parsed.ratingAgency, "中诚信国际");
  assert.equal(parsed.hiddenRating, "AAA");
  assert.equal(parsed.leadUnderwriter, "中信银行");
  assert.deepEqual(parsed.guidancePrices, [1.48]);
  assert.equal(parsed.guidancePrice, 1.48);
});

test("treats no comprehensive pricing guidance as unpriced", () => {
  const noGuidance = parseProjectBrief(`26粤交投SCP002 非我行主承 广州分行
270D 规模7亿 AAA(中诚信国际)/隐含AAA
询价区间1.25-1.45 银行间 中信银行

26粤交投SCP002 市场估值约1.46
不执行综合定价`);

  assert.deepEqual(noGuidance.guidancePrices, []);
  assert.equal(noGuidance.guidancePrice, null);
});

test("parses blank-template style branch suffix and percent inquiry", () => {
  const parsed = parseProjectBrief(`26苏州测试MTN001 非我行主承 苏州分行
3年期 规模5亿 AA+(联合资信)/隐含AA+
询价区间1.50%-2.10% 银行间 中信银行

26苏州测试MTN001 市场估值约1.85
如需综合定价，指导价约1.90`);

  assert.equal(parsed.branch, "苏州分行");
  assert.equal(parsed.inquiryLow, 1.5);
  assert.equal(parsed.inquiryHigh, 2.1);
  assert.equal(parsed.venue, "银行间");
  assert.equal(parsed.leadUnderwriter, "中信银行");
});

test("parses structured project advertisements", () => {
  const parsed = parseProjectBrief(`【26陕西建工CP005】
债券名称：陕西建工控股集团有限公司2026年度第五期短期融资券
发行人：陕西建工控股集团有限公司
债券类型： CP
主体评级：AAA
发行场所：银行间
发行规模：不超过7亿
发行期限：1年
询价区间：2.95%-3.95%
簿记管理人：兴业银行
发行日：2026年6月17日`);

  assert.equal(parsed.shortName, "26陕西建工CP005");
  assert.equal(parsed.fullName, "陕西建工控股集团有限公司2026年度第五期短期融资券");
  assert.equal(parsed.issuerName, "陕西建工控股集团有限公司");
  assert.equal(parsed.durationDays, 365);
  assert.equal(parsed.issueScale, 7);
  assert.equal(parsed.subjectRating, "AAA");
  assert.equal(parsed.venue, "银行间");
  assert.equal(parsed.leadUnderwriter, "兴业银行");
  assert.equal(parsed.sponsorStatus, "牵头");
  assert.equal(parsed.inquiryLow, 2.95);
  assert.equal(parsed.inquiryHigh, 3.95);
  assert.match(generateOpinion(parsed, null).opinion, /陕西建工控股集团有限公司2026年度第五期短期融资券/);
});

test("separates ordinary 50206 credit from reusable ABS 50217 approvals", () => {
  const enhancer = normalizeIssuer({
    id: "enhancer-1",
    legalName: "蔚能电池资产有限公司",
    credit: { approvedAmount: 20, approvedRatio: 35, investmentTermText: "3年" },
  });
  assert.equal(enhancer.credit.businessCode, ORDINARY_CREDIT_CODE);

  let state = { version: 3, issuers: [enhancer], absCreditApprovals: [] };
  state = upsertAbsCreditApproval(state, {
    id: "approval-project",
    enhancerIssuerId: enhancer.id,
    enhancerName: enhancer.legalName,
    approvalNo: "ABS-P-001",
    scopeType: ABS_CREDIT_SCOPE_PROJECT,
    projectName: "蔚能电池第3期绿色科技创新资产支持专项计划",
    approvedAmount: 0.7,
    approvedRatio: 20,
    investmentTermText: "1年",
    rawText: "总行批0.7亿，每期投资比例不超过20%，期限不超过1年",
  });
  state = upsertAbsCreditApproval(state, {
    id: "approval-shelf",
    enhancerIssuerId: enhancer.id,
    enhancerName: enhancer.legalName,
    approvalNo: "ABS-S-001",
    scopeType: ABS_CREDIT_SCOPE_SHELF,
    shelfName: "蔚能绿色科创储架",
    approvedAmount: 2,
    approvedRatio: 25,
    investmentTermText: "2年",
    rawText: "总行储架批2亿，每期投资比例不超过25%，期限不超过2年",
  });
  assert.equal(state.absCreditApprovals.length, 2);
  assert.ok(state.absCreditApprovals.every((approval) => approval.businessCode === ABS_CREDIT_CODE));

  const project = {
    shortName: "G蔚能3A1/2/3/4",
    instrumentType: "ABS",
    absInfo: {
      planName: "蔚能电池第3期绿色科技创新资产支持专项计划",
      creditEnhancementIssuerId: enhancer.id,
      creditEnhancementParty: enhancer.legalName,
    },
  };
  const applicable = applicableAbsCreditApprovals(project, state.absCreditApprovals);
  assert.deepEqual(applicable.map((approval) => approval.id), ["approval-project", "approval-shelf"]);
  assert.equal(absCreditApprovalAppliesToProject(state.absCreditApprovals.find((item) => item.id === "approval-project"), {
    ...project,
    absInfo: { ...project.absInfo, planName: "另一专项计划" },
  }), false);
  assert.equal(absCreditApprovalAppliesToProject({
    businessCode: ORDINARY_CREDIT_CODE,
    enhancerIssuerId: enhancer.id,
    scopeType: ABS_CREDIT_SCOPE_SHELF,
    shelfName: "错误混用",
  }, project), false);
  assert.throws(
    () => applyAbsCreditApproval(project, { businessCode: ORDINARY_CREDIT_CODE, enhancerIssuerId: enhancer.id }),
    /只能关联 50217/,
  );

  const linkedShelfProject = applyAbsCreditApproval(project, state.absCreditApprovals.find((item) => item.id === "approval-shelf"));
  assert.equal(linkedShelfProject.absInfo.creditApprovalCode, ABS_CREDIT_CODE);
  assert.equal(linkedShelfProject.absInfo.creditApprovalScopeType, ABS_CREDIT_SCOPE_SHELF);
  assert.equal(linkedShelfProject.absInfo.approvalRatio, 25);
  assert.match(generateOpinion({
    ...linkedShelfProject,
    branch: "武汉分行",
    absInfo: {
      ...linkedShelfProject.absInfo,
      tranches: [{ className: "优先A1级", shortName: "G蔚能3A1", scale: 1, selected: true }],
    },
  }, enhancer).opinion, /总行储架批2亿/);

  state = linkAbsCreditApprovalToProject(state, { ...linkedShelfProject, id: "project-1" });
  state = linkAbsCreditApprovalToProject(state, {
    ...linkedShelfProject,
    id: "project-2",
    shortName: "G蔚能4A1",
    absInfo: { ...linkedShelfProject.absInfo, planName: "蔚能电池第4期绿色科技创新资产支持专项计划" },
  });
  assert.deepEqual(
    state.absCreditApprovals.find((item) => item.id === "approval-shelf").linkedProjectIds.sort(),
    ["project-1", "project-2"],
  );
});

test("never falls back from ABS to an issuer's ordinary 50206 limit", () => {
  const suggestion = calculateSuggestion({
    shortName: "G测试1A1",
    instrumentType: "ABS",
    absInfo: {
      planName: "测试资产支持专项计划",
      tranches: [{ className: "优先A1级", scale: 1, selected: true }],
    },
  }, normalizeIssuer({
    legalName: "测试增信方有限公司",
    credit: { approvedAmount: 9, approvedRatio: 35, investmentTermText: "3年" },
  }));

  assert.equal(suggestion.approvedRatio, 20);
  assert.equal(suggestion.applicationAmount, 0.2);
  assert.ok(suggestion.warnings.some((warning) => warning.includes("禁止使用普通信用债 50206")));
});

test("parses multiple guarantors and writes them into the flow opinion", () => {
  const parsed = parseProjectBrief(`【26广越G2】
债券名称：广州越秀产业投资有限公司2026年面向专业投资者公开发行公司债券(第二期)
发行人：广州越秀产业投资有限公司
主体评级：AA+(中诚信评级)
发行场所：深交所
发行规模：5亿
发行期限：5年
询价区间：1.4%-2.4%
主承销商：中信证券
联动分行：广州分行
担保人：广州越秀集团股份有限公司(AAA，联合资信评估股份有限公司)；广州越秀资本控股集团股份有限公司(AAA，大公国际资信评估有限公司)
担保方式：不可撤销连带责任保证担保`);

  assert.deepEqual(parsed.guaranteeInfo.guarantors, [
    { name: "广州越秀集团股份有限公司", subjectRating: "AAA", ratingAgency: "联合资信", source: "" },
    { name: "广州越秀资本控股集团股份有限公司", subjectRating: "AAA", ratingAgency: "大公国际", source: "" },
  ]);
  assert.equal(parsed.guaranteeInfo.method, "不可撤销连带责任保证担保");
  const sentenceParsed = parseProjectBrief("担保信息：由广州越秀集团股份有限公司(AAA，中诚信国际)和广州越秀资本控股集团股份有限公司(AAA，中诚信国际)提供不可撤销连带责任保证担保。");
  assert.deepEqual(sentenceParsed.guaranteeInfo.guarantors.map((item) => item.name), [
    "广州越秀集团股份有限公司",
    "广州越秀资本控股集团股份有限公司",
  ]);
  assert.equal(sentenceParsed.guaranteeInfo.method, "不可撤销连带责任保证担保");

  const generated = generateOpinion({
    ...parsed,
    hiddenRating: "AA+",
    valuation: 1.9,
  }, {
    legalName: "广州越秀产业投资有限公司",
    credit: {
      approvalLevel: "总行",
      approvedAmount: 3.24,
      offeringType: "公募",
      approvedRatio: 20,
      investmentTermText: "3年",
    },
  });
  assert.match(generated.opinion, /主体信用评级为AA\+\(中诚信国际\)，由广州越秀集团股份有限公司\(AAA，联合资信\)和广州越秀资本控股集团股份有限公司\(AAA，大公国际\)提供不可撤销连带责任保证担保，主承销商为中信证券，预计利率区间为1\.4%-2\.4%。/);
  assert.equal(generated.warnings.some((warning) => warning.includes("担保方式")), false);
});

test("generates ABS-specific flow opinion with tranches and credit support", () => {
  const generated = generateOpinion({
    shortName: "26创格2A",
    instrumentType: "ABS",
    branch: "武汉分行",
    venue: "深交所",
    leadUnderwriter: "兴业银行",
    sponsorStatus: "牵头",
    issueScale: 5,
    absInfo: {
      planName: "创格租赁悦升2025年第2期资产支持专项计划(普惠金融)",
      totalScale: 5,
      bookDate: "2026-07-01",
      underlyingAsset: "租金请求权、附属担保权益及租赁车辆的尾付款",
      creditEnhancementType: "差额支付承诺人",
      creditEnhancementParty: "创格融资租赁有限公司",
      creditApprovalText: "总行储架批0.7亿，A1，每期投资金额不超过该期优先A1级发行规模的20%，投资期限不超过1年且不超过优先A1级预期到期日",
      approvalAmount: 0.7,
      approvalRatio: 20,
      applicationAmount: 0.7,
      tranches: [
        { className: "优先A1级", scale: 3.4535, sharePct: 69.07, expectedMaturityDate: "2027-04-16", debtRating: "AAA", debtRatingAgency: "联合资信", inquiryLow: 1.5, inquiryHigh: 2, selected: true },
        { className: "优先A2级", scale: 0.6, sharePct: 11.84, expectedMaturityDate: "2027-10-25", debtRating: "AAA", debtRatingAgency: "联合资信", inquiryLow: 1.8, inquiryHigh: 2.3 },
      ],
    },
  }, null);

  assert.match(generated.opinion, /【20260701簿记】武汉分行拟与资金营运中心联动投资“创格租赁悦升2025年第2期资产支持专项计划/);
  assert.match(generated.opinion, /优先A1级3\.4535亿元，占比69\.07%，预期到期日为2027\/04\/16/);
  assert.match(generated.opinion, /优先A1级、优先A2级之债项评级均为AAA（联合资信）/);
  assert.match(generated.opinion, /基础资产为：租金请求权、附属担保权益及租赁车辆的尾付款，差额支付承诺人为创格融资租赁有限公司/);
  assert.match(generated.opinion, /武汉分行拟申请投标优先A1级金额不超过0\.7亿元/);
  assert.match(generated.opinion, /优先A1级投标利率区间为1\.5%-2%/);
  assert.match(generated.opinion, /本笔业务由处室终批/);
});

test("ABS opinion uses tranche class names and maturity dates instead of short names and terms", () => {
  const generated = generateOpinion({
    shortName: "26创格2A",
    instrumentType: "ABS",
    branch: "武汉分行",
    issueScale: 5,
    absInfo: {
      planName: "创格租赁悦升2025年第2期资产支持专项计划(普惠金融)",
      totalScale: 5,
      bookDate: "2026-06-21",
      underlyingAsset: "租金请求权、附属担保权益及租赁车辆的尾付款",
      creditEnhancementType: "差额支付承诺人",
      creditEnhancementParty: "创格融资租赁有限公司",
      approvalAmount: 0.7,
      approvalRatio: 20,
      applicationAmount: 0.7,
      tranches: [
        { shortName: "26创格2A", scale: 3.5, sharePct: 70, expectedTerm: "374D", debtRating: "AAA", debtRatingAgency: "联合资信", inquiryLow: 1.5, inquiryHigh: 2 },
        { shortName: "26创格2B", scale: 0.6, sharePct: 12, expectedTerm: "475D", debtRating: "AAA", debtRatingAgency: "联合资信", inquiryLow: 1.8, inquiryHigh: 2.3 },
        { shortName: "26创格2C", scale: 0.9, sharePct: 18, expectedTerm: "475D" },
      ],
    },
  }, null);

  assert.match(generated.opinion, /其中优先A1级3\.5亿元，占比70%，预期到期日为2027\/06\/30；优先A2级0\.6亿元，占比12%，预期到期日为2027\/10\/09/);
  assert.doesNotMatch(generated.opinion, /其中26创格2A/);
  assert.doesNotMatch(generated.opinion, /26创格2C0\.9亿元/);
  assert.doesNotMatch(generated.opinion, /预期期限374D/);
});

test("parses three-variety inquiry ranges", () => {
  const parsed = parseProjectBrief(`26测试MTN001A
26测试MTN001B
26测试MTN001C 非我行主承 广州分行
1/2/3年期 规模10亿 AAA(中诚信国际)/隐含AAA
询价区间1.1-1.6/1.2-1.7/1.3-1.8 银行间 中信银行`);

  assert.equal(parsed.shortName, "26测试MTN001A/B/C");
  assert.deepEqual(parsed.shortNames, ["26测试MTN001A", "26测试MTN001B", "26测试MTN001C"]);
  assert.deepEqual(parsed.inquiryRanges, [
    { low: 1.1, high: 1.6 },
    { low: 1.2, high: 1.7 },
    { low: 1.3, high: 1.8 },
  ]);
});

test("uses stored common issuer fields and warns on mismatches", () => {
  const parsed = parseProjectBrief(`26测试MTN001 非我行主承 上海分行
3年期 规模5亿 AA+(联合资信)/隐含AA+
询价区间1.5-2.5 银行间 中信银行

26测试MTN001 市场估值约1.8`);
  const applied = applyIssuerCommonFields(parsed, {
    legalName: "测试集团有限公司",
    linkedBranch: "苏州分行",
    subjectRating: "AAA",
    ratingAgency: "中诚信国际",
    hiddenRating: "AAA-",
  });

  assert.equal(applied.branch, "苏州分行");
  assert.equal(applied.subjectRating, "AAA");
  assert.equal(applied.ratingAgency, "中诚信国际");
  assert.equal(applied.hiddenRating, "AAA-");
  assert.match(applied.warnings.join("；"), /主体库要素联动分行为“苏州分行”，输入简表为“上海分行”/);
  assert.match(applied.warnings.join("；"), /主体库要素主体评级为“AAA”，输入简表为“AA\+”/);
  assert.match(applied.warnings.join("；"), /主体库要素评级机构为“中诚信国际”，输入简表为“联合资信”/);
  assert.match(applied.warnings.join("；"), /主体库要素市场隐含评级为“AAA-”，输入简表为“AA\+”/);
});

test("keeps a Wind ChinaBond implied rating ahead of a stale issuer-database value", () => {
  const applied = applyIssuerCommonFields({
    hiddenRating: "AA",
    hiddenRatingSource: "wind-analytics",
    hiddenRatingAsOf: "2026-07-13",
    warnings: [],
  }, {
    legalName: "武商集团股份有限公司",
    hiddenRating: "AA+",
  });

  assert.equal(applied.hiddenRating, "AA");
  assert.equal(applied.hiddenRatingSource, "wind-analytics");
  assert.equal(applied.hiddenRatingAsOf, "2026-07-13");
  assert.match(applied.warnings.join("；"), /Wind 中债隐含评级为“AA”，已优先使用 Wind/);
});

test("builds standard interbank bond full name", () => {
  assert.equal(
    buildBondFullName("26粤交投SCP002", issuer.legalName),
    "广州交通投资集团有限公司2026年度第二期超短期融资券",
  );
});

test("builds exchange bond full names when offering type is known", () => {
  assert.equal(
    buildBondFullName("26国创G2", "昆山国创投资集团有限公司", { venue: "上交所", offeringType: "公募", exchangeIssueNumber: 2 }),
    "昆山国创投资集团有限公司2026年面向专业投资者公开发行公司债券(第二期)",
  );
  assert.equal(
    buildBondFullName("26吴发F2", "江苏省吴中经济技术发展集团有限公司", { venue: "上交所", offeringType: "私募", exchangeIssueNumber: 2 }),
    "江苏省吴中经济技术发展集团有限公司2026年面向专业投资者非公开发行公司债券(第二期)",
  );
  assert.equal(
    buildBondFullName("26苏轨04", "苏州市轨道交通集团有限公司", { venue: "上交所", offeringType: "公募", exchangeIssueNumber: 4 }),
    "苏州市轨道交通集团有限公司2026年面向专业投资者公开发行公司债券(第四期)",
  );
  assert.equal(
    buildBondFullName("26发展01", "山东发展投资控股集团有限公司", { venue: "上交所", offeringType: "公募", exchangeIssueNumber: 1 }),
    "山东发展投资控股集团有限公司2026年面向专业投资者公开发行公司债券(第一期)",
  );
  assert.equal(
    buildBondFullName("26广越05/06", "广州越秀集团股份有限公司", { venue: "上交所", offeringType: "公募", exchangeIssueNumber: 3 }),
    "广州越秀集团股份有限公司2026年面向专业投资者公开发行公司债券(第三期)",
  );
  assert.equal(
    buildBondFullName("26苏轨04", "苏州市轨道交通集团有限公司", { venue: "上交所", offeringType: "公募" }),
    "",
  );
  assert.equal(
    buildBondFullName("26示例K1", "示例有限公司", { venue: "上交所", offeringType: "公募", exchangeIssueNumber: 1 }),
    "",
  );
});

test("parses explicit exchange offering type and only weakly infers G or F series", () => {
  const explicit = parseProjectBrief("26发展01 非我行主承 济南分行\n3年期 规模10亿 AAA(联合资信)/隐含AAA 公开\n询价区间1.5-2.5 上交所 中信证券");
  assert.equal(explicit.offeringType, "公募");
  assert.equal(explicit.offeringTypeSource, "explicit");
  assert.equal(explicit.leadUnderwriter, "中信证券");

  const inferred = parseProjectBrief("26吴发F2 非我行主承 苏州分行\n3年期 规模5亿 AAA(联合资信)/隐含AA+\n询价区间1.8-2.8 上交所 东吴证券");
  assert.equal(inferred.offeringType, "私募");
  assert.equal(inferred.offeringTypeSource, "short-name");
  assert.match(inferred.warnings.join(""), /请确认/);

  const unknown = parseProjectBrief("26苏轨04 非我行主承 苏州分行\n3年期 规模5亿 AAA(联合资信)/隐含AAA\n询价区间1.8-2.8 上交所 中信证券");
  assert.equal(unknown.offeringType, "");
  assert.match(unknown.warnings.join(""), /无法仅凭简称可靠判断/);
  assert.equal(calculateSuggestion(unknown, issuer).suggestedRatio, null);

  const privateExchange = parseProjectBrief("26吴发F2 非我行主承 苏州分行\n3年期 规模5亿 AAA(联合资信)/隐含AA+ 非公开\n询价区间1.8-2.8 上交所 东吴证券");
  assert.equal(calculateSuggestion(privateExchange, {
    ...issuer,
    credit: { ...issuer.credit, approvedRatio: 30, privateRatio: 20 },
  }).suggestedRatio, 20);
});

test("uses approved ratio for non-bank-led sample", () => {
  const suggestion = calculateSuggestion(parseProjectBrief(sample), issuer);
  assert.equal(suggestion.suggestedRatio, 30);
  assert.equal(suggestion.investmentAmount, 2.1);
});

test("caps Xingye-led investments at 20 percent", () => {
  const project = { ...parseProjectBrief(sample), sponsorStatus: "牵头" };
  const suggestion = calculateSuggestion(project, issuer);
  assert.equal(suggestion.suggestedRatio, 20);
  assert.equal(suggestion.investmentAmount, 1.4);
});

test("keeps lead bank in joint Xingye underwriter opinions", () => {
  const project = parseProjectBrief(`26广州地铁SCP006 联席 广州分行
270D 规模21亿 AAA(中诚信国际)/隐含AAA
询价区间1.3-1.6 银行间 平安银行股份有限公司,兴业银行股份有限公司`);
  const generated = generateOpinion(project, {
    ...issuer,
    legalName: "广州地铁集团有限公司",
  });

  assert.equal(project.sponsorStatus, "联席");
  assert.match(generated.opinion, /主承销商为平安银行、兴业银行/);
  assert.doesNotMatch(generated.opinion, /主承销商为兴业银行，/);
});

test("shortens China International Capital Corporation to CICC nickname", () => {
  const project = parseProjectBrief(`26中金测试MTN001 非我行主承 广州分行
3年期 规模10亿 AAA(联合资信)/隐含AAA
询价区间1.5-2.5 银行间 中国国际金融股份有限公司`);
  const generated = generateOpinion(project, {
    ...issuer,
    legalName: "测试集团有限公司",
  });

  assert.equal(project.leadUnderwriter, "中国国际金融股份有限公司");
  assert.match(generated.opinion, /主承销商为中金公司/);
  assert.doesNotMatch(generated.opinion, /主承销商为中国国际金融/);
});

test("states when project tenor is outside credit approval term", () => {
  const project = parseProjectBrief(`26测试MTN001 非我行主承 广州分行
5年期 规模10亿 AAA(联合资信)/隐含AAA
询价区间1.5-2.5 银行间 中信银行`);
  const generated = generateOpinion(project, {
    ...issuer,
    legalName: "测试集团有限公司",
    credit: { ...issuer.credit, approvedRatio: 30, investmentTermDays: 1095, rawText: "总行批20亿，公募，30%，3年" },
  });

  assert.match(generated.opinion, /本笔业务期限不覆盖，要求广州分行及时续作授信，或在授信到期前三个月通知我部，避免超期限持有。/);
  assert.equal(generated.suggestion.trancheSuggestions[0].exceedsCreditTerm, true);
});

test("caps overdue AA and AA(2) bonds", () => {
  const base = { ...parseProjectBrief(sample), durationDays: 1460 };
  assert.equal(calculateSuggestion({ ...base, hiddenRating: "AA+" }, issuer).suggestedRatio, 20);
  assert.equal(calculateSuggestion({ ...base, hiddenRating: "AA" }, issuer).suggestedRatio, 15);
  assert.equal(calculateSuggestion({ ...base, hiddenRating: "AA(2)" }, issuer).suggestedRatio, 10);

  const privateBase = { ...base, offeringType: "私募" };
  assert.equal(calculateSuggestion({ ...privateBase, hiddenRating: "AA+" }, issuer).suggestedRatio, 10);
  assert.equal(calculateSuggestion({ ...privateBase, hiddenRating: "AA" }, issuer).suggestedRatio, 0);
});

test("uses first exercise term for option and dual-tranche durations", () => {
  assert.equal(durationToDays("3+2年期"), 3 * 365);
  assert.equal(durationToDays("5+5+5年期"), 5 * 365);
  assert.equal(durationToDays("3+2/5+2年期"), 5 * 365);
  const parsed = parseProjectBrief("26广城04 非我行主承 广州分行\n3+2/5+2年期 规模19亿 AAA(中诚信国际)/隐含AAA-\n询价区间1.5-2.5 上交所 中信证券");
  assert.equal(parsed.durationDays, 5 * 365);
  assert.equal(parsed.hiddenRating, "AAA-");
});

test("does not cap callable bonds by final maturity when first exercise fits credit term", () => {
  const project = parseProjectBrief("26测试MTN001 非我行主承 广州分行\n3+2年期 规模10亿 AAA(联合资信)/隐含AA\n询价区间1.5-2.5 银行间 中信银行");
  const generated = generateOpinion(project, {
    ...issuer,
    legalName: "测试集团有限公司",
    credit: { ...issuer.credit, approvedRatio: 30, investmentTermDays: 1095, rawText: "总行批20亿，公募，30%，3年" },
  });

  assert.equal(generated.suggestion.suggestedRatio, 30);
  assert.match(generated.opinion, /发行期限3\+2年/);
  assert.doesNotMatch(generated.warnings.join(""), /超授信期限/);
});

test("parses and generates interbank dual-tranche mutual-allocation projects", () => {
  const project = parseProjectBrief(`26越秀交通MTN003A
26越秀交通MTN003B 非我行主承 广州分行
2/5年期 规模12亿 AAA(中诚信国际)/隐含AAA-
询价区间1.4-1.9/1.5-2.0 银行间 中信银行

26越秀交通MTN003A/B 市场估值约1.65/1.83
如需综合定价，指导价约1.68/1.85`);
  assert.equal(project.shortName, "26越秀交通MTN003A/B");
  assert.deepEqual(project.durationParts, ["2年", "5年"]);
  assert.deepEqual(project.inquiryRanges, [{ low: 1.4, high: 1.9 }, { low: 1.5, high: 2 }]);
  assert.deepEqual(project.valuations, [1.65, 1.83]);
  assert.equal(buildBondFullName(project.shortName, "广州越秀集团股份有限公司", project), "广州越秀集团股份有限公司2026年度第三期中期票据");

  const generated = generateOpinion(project, {
    ...issuer,
    legalName: "广州越秀集团股份有限公司",
    credit: { ...issuer.credit, approvedRatio: 30, investmentTermDays: 1825, rawText: "总行批40亿，公募，30%，5年" },
  });
  assert.match(generated.opinion, /预计发行规模合计12亿元，发行期限2年\/5年（双向互拨）/);
  assert.match(generated.opinion, /预计利率区间为2年期1.4%-1.9%\/5年期1.5%-2%/);
  assert.match(generated.opinion, /拟申请投资金额合计不超过3.6亿元/);
  assert.match(generated.opinion, /2年期一级投标利率不低于1.65%、5年期一级投标利率不低于1.83%/);

  const missingSecondValuation = generateOpinion({
    ...project,
    valuations: [1.65, null],
    tranchePricing: [
      { shortName: "26越秀交通MTN003A", durationText: "2年", marketValuation: 1.65 },
      { shortName: "26越秀交通MTN003B", durationText: "5年", marketValuation: null },
    ],
  }, {
    ...issuer,
    legalName: "广州越秀集团股份有限公司",
    credit: { ...issuer.credit, approvedRatio: 30, investmentTermDays: 1825, rawText: "总行批40亿，公募，30%，5年" },
  });
  assert.match(missingSecondValuation.opinion, /2年期一级投标利率不低于1.65%、5年期一级投标利率不低于【待填写】%/);
  assert.doesNotMatch(missingSecondValuation.opinion, /5年期一级投标利率不低于1.65%/);
});

test("strips DM variety suffix from dual-tranche project full names", () => {
  const project = {
    ...parseProjectBrief(`26越秀集团MTN003 非我行主承 广州分行
3/10年期 规模15亿 AAA(中诚信国际)/隐含AAA
询价区间1.2-2.2/1.7-2.7 银行间 兴业银行股份有限公司,广发银行股份有限公司`),
    fullName: "广州越秀集团股份有限公司2026年度第三期中期票据(品种一)",
  };
  const generated = generateOpinion(project, {
    ...issuer,
    legalName: "广州越秀集团股份有限公司",
    credit: { ...issuer.credit, approvedRatio: 30, investmentTermDays: 1825, rawText: "总行批40亿，公募，30%，5年" },
  });

  assert.equal(generated.fullName, "广州越秀集团股份有限公司2026年度第三期中期票据");
  assert.doesNotMatch(generated.opinion, /品种一/);
  assert.match(generated.opinion, /发行期限3年\/10年（双向互拨）/);
});

test("requires explicit exchange issue number and generates dual-tranche exchange opinion", () => {
  const withoutIssue = parseProjectBrief("26广越05\n26广越06 非我行主承 广州分行\n3/5年期 规模20亿 AAA(中诚信国际)/隐含AAA 公开\n询价区间1.3-2.3/1.5-2.5 上交所 中信证券");
  assert.equal(withoutIssue.exchangeIssueNumber, null);
  assert.match(withoutIssue.warnings.join(""), /简称尾号不等于发行期次/);

  const project = parseProjectBrief("26广越05\n26广越06 非我行主承 广州分行\n3/5年期 规模20亿 AAA(中诚信国际)/隐含AAA 公开 第3期\n询价区间1.3-2.3/1.5-2.5 上交所 中信证券");
  assert.equal(project.shortName, "26广越05/06");
  assert.equal(project.exchangeIssueNumber, 3);
  assert.equal(parseProjectBrief("26广越05 非我行主承 广州分行\n3年期 规模10亿 AAA(中诚信国际)/隐含AAA 公开 第三期\n询价区间1.3-2.3 上交所 中信证券").exchangeIssueNumber, 3);
  const generated = generateOpinion(project, {
    ...issuer,
    legalName: "广州越秀集团股份有限公司",
    credit: { ...issuer.credit, approvedRatio: 30, investmentTermDays: 1825, rawText: "总行批40亿，公募，30%，5年" },
  });
  assert.match(generated.opinion, /广州越秀集团股份有限公司2026年面向专业投资者公开发行公司债券\(第三期\)/);
  assert.match(generated.opinion, /建议投资金额合计不超过6亿元、投资比例不超过各期限最终发行规模的30%/);
});

test("lists different suggested ratios for dual-tranche term caps", () => {
  const project = parseProjectBrief("26测试MTN001A\n26测试MTN001B 非我行主承 广州分行\n3/5年期 规模10亿 AAA(联合资信)/隐含AA\n询价区间1.5-2.5/1.8-2.8 银行间 中信银行");
  const generated = generateOpinion(project, {
    ...issuer,
    legalName: "测试集团有限公司",
    credit: { ...issuer.credit, approvedRatio: 30, investmentTermDays: 1095 },
  });
  assert.deepEqual(generated.suggestion.trancheSuggestions.map((item) => item.suggestedRatio), [30, 15]);
  assert.match(generated.opinion, /投资比例不超过3年期最终发行规模的30%和5年期最终发行规模的15%/);
});

test("limits dual-tranche overdue private AA bonds to investable terms only", () => {
  const project = parseProjectBrief(`26湛基01
26湛基02 非我行主承 广州分行
3/5年期 规模15亿 AAA(中诚信国际)/隐含AA 非公开 第1期
询价区间1.5-2.5/1.8-2.8 上交所 华泰联合证券`);
  const generated = generateOpinion(project, {
    ...issuer,
    legalName: "湛江市基础设施建设投资集团有限公司",
    credit: {
      ...issuer.credit,
      approvedAmount: 3,
      approvedRatio: 30,
      privateRatio: 30,
      investmentTermText: "3年",
      investmentTermDays: 1095,
      rawText: "总行批3亿，公私募（私募3亿），30%，3年",
    },
  });

  assert.deepEqual(generated.suggestion.trancheSuggestions.map((item) => item.suggestedRatio), [30, 0]);
  assert.equal(generated.suggestion.investmentAmount, 4.5);
  assert.match(generated.opinion, /2026年面向专业投资者非公开发行公司债券\(第一期\)/);
  assert.match(generated.opinion, /拟申请投资金额合计不超过4.5亿元/);
  assert.match(generated.opinion, /建议限投资3年期金额不超过4.5亿元、投资比例不超过3年期最终发行规模的30%、3年期一级投标利率不低于【待填写】%/);
  assert.doesNotMatch(generated.opinion, /5年期一级投标利率/);
  assert.doesNotMatch(generated.opinion, /本笔业务期限不覆盖|及时续作授信|避免超期限持有/);
  assert.equal(generated.suggestion.trancheSuggestions[1].exceedsCreditTerm, true);
  assert.match(generated.warnings.join(""), /不可投资/);
});

test("credit-term wording follows recommended tranches and preserves overdue rating caps", () => {
  const base = parseProjectBrief(`26测试PPN001A
26测试PPN001B 非我行主承 广州分行
3/5年期 规模10亿 AAA(联合资信)/隐含AA 私募
询价区间1.5-2.5/1.8-2.8 银行间 中信银行`);
  const approvedIssuer = {
    ...issuer,
    credit: { ...issuer.credit, approvedRatio: 30, privateRatio: 25, investmentTermDays: 1095 },
  };
  const renewal = "本笔业务期限不覆盖，要求广州分行及时续作授信，或在授信到期前三个月通知我部，避免超期限持有。";
  for (const [hiddenRating, offeringType, ratios, needsRenewal] of [
    ["AA", "私募", [25, 0], false],
    ["AA(2)", "私募", [25, 0], false],
    ["AA+", "私募", [25, 10], true],
    ["AA+", "公募", [30, 20], true],
    ["AA", "公募", [30, 15], true],
    ["AA(2)", "公募", [30, 10], true],
    ["AAA", "公募", [30, 30], true],
  ]) {
    const generated = generateOpinion({ ...base, hiddenRating, offeringType }, approvedIssuer);
    const label = `${hiddenRating} ${offeringType}`;
    assert.deepEqual(generated.suggestion.trancheSuggestions.map(item => item.suggestedRatio), ratios, label);
    assert.equal(generated.opinion.includes(renewal), needsRenewal, label);
    assert.match(generated.opinion, /发行期限3年\/5年（双向互拨）/, label);
  }
});

test("one investable tranche still needs renewal when its own tenor is overdue", () => {
  const project = parseProjectBrief(`26测试PPN001 非我行主承 广州分行
5年期 规模10亿 AAA(联合资信)/隐含AA+ 私募
询价区间1.5-2.5 银行间 中信银行`);
  const generated = generateOpinion(project, {
    ...issuer,
    credit: { ...issuer.credit, privateRatio: 30, investmentTermDays: 1095 },
  });
  assert.equal(generated.suggestion.trancheSuggestions.length, 1);
  assert.equal(generated.suggestion.suggestedRatio, 10);
  assert.match(generated.opinion, /本笔业务期限不覆盖，要求广州分行及时续作授信/);
});

test("splits multiple project briefs by their project headers", () => {
  const blocks = splitProjectBriefs(`${sample}

26神木国资MTN001 非我行主承 西安分行
3+2年期 规模15亿 AAA(中证鹏元)/隐含AA(2)
询价区间1.5-2.5 银行间 广发证券

26神木国资MTN001 市场估值约1.90`);
  assert.equal(blocks.length, 2);
  assert.match(blocks[0], /26粤交投SCP002/);
  assert.match(blocks[1], /26神木国资MTN001/);
});

test("keeps the leading short name with a dual-tranche block during batch splitting", () => {
  const blocks = splitProjectBriefs(`${sample}

26越秀交通MTN003A
26越秀交通MTN003B 非我行主承 广州分行
2/5年期 规模12亿 AAA(中诚信国际)/隐含AAA-
询价区间1.4-1.9/1.5-2.0 银行间 中信银行`);
  assert.equal(blocks.length, 2);
  assert.match(blocks[1], /^26越秀交通MTN003A\n26越秀交通MTN003B/);
});

test("applies approval thresholds and real estate override", () => {
  assert.equal(determineApprover("AAA", 8, false), "本笔业务由处室终批。");
  assert.equal(determineApprover("AAA", 8.01, false), "本笔业务由金处终批。");
  assert.equal(determineApprover("AAA", 10.01, false), "本笔业务由周总终批。");
  assert.equal(determineApprover("AA+", 3.21, false), "本笔业务由金处终批。");
  assert.equal(determineApprover("AA+", 4.01, false), "本笔业务由周总终批。");
  assert.equal(determineApprover("AAA", 20, true), "本笔为房地产债业务，由林总终批。");
});

test("generates a complete opinion using valuation as bid rate", () => {
  const generated = generateOpinion(parseProjectBrief(sample), issuer);
  assert.match(generated.opinion, /广州交通投资集团有限公司2026年度第二期超短期融资券/);
  assert.match(generated.opinion, /拟申请投资金额不超过2.1亿元/);
  assert.match(generated.opinion, /一级投标利率不低于1.46%/);
  assert.match(generated.opinion, /本笔业务由处室终批。/);
});

test("keeps the newest imported credit record based on document order", () => {
  const state = mergeImportedIssuers({ version: 1, issuers: [] }, [
    { ...issuer, id: "new", credit: { ...issuer.credit, rawText: "最新授信", sourceRank: 0 } },
    { ...issuer, id: "old", credit: { ...issuer.credit, rawText: "旧授信", sourceRank: 10 } },
  ]);
  assert.equal(state.issuers.length, 1);
  assert.equal(state.issuers[0].credit.rawText, "最新授信");
});

test("AAA+ uses AAA ratio caps and approval thresholds", () => {
  for (const offeringType of ["公募", "私募"]) {
    for (const sponsorStatus of ["非我行主承", "牵头"]) {
      const project = { hiddenRating: "AAA+", offeringType, sponsorStatus, durationText: "5Y", issueScale: 20 };
      const issuer = { credit: { investmentTermDays: 365, approvedRatio: 40, privateRatio: 30 } };
      const actual = calculateSuggestion(project, issuer);
      assert.deepEqual(actual, calculateSuggestion({ ...project, hiddenRating: "AAA" }, issuer));
      assert.equal(actual.suggestedRatio, sponsorStatus === "牵头" ? 20 : offeringType === "私募" ? 30 : 40);
    }
  }
  for (const amount of [0, 3.2, 4, 8, 8.01, 10, 10.01, null]) {
    for (const realEstate of [false, true]) {
      assert.equal(determineApprover("AAA+", amount, realEstate), determineApprover("AAA", amount, realEstate));
    }
  }
});

test("opinion shows day tenor and missing inquiry rather than a zero range", () => {
  const result = generateOpinion({ warnings: [], shortName: "测试MTN004", durationText: "1820D", issueScale: 60, inquiryRanges: [{ low: null, high: null }] }, null);
  assert.match(result.opinion, /1820天/);
  assert.match(result.opinion, /60亿元/);
  assert.match(result.opinion, /待补充询价区间/);
  assert.doesNotMatch(result.opinion, /0%-0%/);
});

test("parses perpetual bond tenors (3+NY, 5+N年, dual 3+NY/5+NY) and calculates credit ratio", () => {
  assert.equal(durationToDays("3+NY"), 1095);
  assert.equal(durationToDays("5+N年"), 1825);
  assert.deepEqual(durationParts("3+NY/5+NY"), ["3+NY", "5+NY"]);
  assert.equal(durationToDays("3+NY/5+NY"), 1825);
  const issuer = normalizeIssuer({
    id: "perp-1",
    legalName: "永续测试集团有限公司",
    subjectRating: "AAA",
    hiddenRating: "AA+",
    credit: { approvedAmount: 10, approvedRatio: 25, investmentTermText: "5年" },
  });
  const suggestion = calculateSuggestion({
    shortName: "26永续MTN001",
    issuerName: issuer.legalName,
    durationText: "3+NY",
    issueScale: 10,
    venue: "银行间",
    offeringType: "公募",
    subjectRating: "AAA",
    hiddenRating: "AA+",
  }, issuer);
  assert.equal(suggestion.suggestedRatio, 25);
  assert.equal(suggestion.investmentAmount, 2.5);
});

test("expands combined slash short names when parsing project briefs without splitting non-bond slashes", () => {
  assert.deepEqual(expandCombinedShortNames("26青城15/16"), ["26青城15", "26青城16"]);
  assert.deepEqual(expandCombinedShortNames("26青岛国信MTN010A/B"), ["26青岛国信MTN010A", "26青岛国信MTN010B"]);
  assert.deepEqual(expandCombinedShortNames("26越秀租赁MTN001A/B(绿色)"), ["26越秀租赁MTN001A(绿色)", "26越秀租赁MTN001B(绿色)"]);
  assert.deepEqual(expandCombinedShortNames("26广越07/08/09/10"), ["26广越07", "26广越08", "26广越09", "26广越10"]);
  assert.deepEqual(expandCombinedShortNames("26华新K1/K2"), ["26华新K1", "26华新K2"]);
  assert.deepEqual(expandCombinedShortNames("26华新K1/2"), ["26华新K1", "26华新K2"]);
  assert.deepEqual(expandCombinedShortNames("26某司YK1/YK2"), ["26某司YK1", "26某司YK2"]);
  assert.deepEqual(expandCombinedShortNames("26广城04"), ["26广城04"]);
  assert.deepEqual(expandCombinedShortNames("3+3+3/5+5Y"), ["3+3+3/5+5Y"]);
  assert.deepEqual(expandCombinedShortNames("12/10"), ["12/10"]);
  assert.deepEqual(expandCombinedShortNames("26测试01(绿/碳)"), ["26测试01(绿/碳)"]);

  const parsed = parseProjectBrief(`26青城15/16 非我行主承 青岛分行
3+3+3/5+5Y 规模19.4亿 AAA(联合资信)/隐含AA+
询价区间1.3-2.3 上交所 中信证券股份有限公司,长江证券股份有限公司
26青城15/16 市场估值约1.88/2.07`);
  assert.equal(parsed.shortName, "26青城15/16");
  assert.deepEqual(parsed.shortNames, ["26青城15", "26青城16"]);
  assert.deepEqual(parsed.durationParts, ["3+3+3Y", "5+5Y"]);
});

test("parses per-leg unit option tenors (5Y+2Y, 5Y+2/7Y, 3Y+NY) without misparsing mixed units", () => {
  assert.equal(durationToDays("5Y+2Y"), 5 * 365);
  assert.equal(durationToDays("5Y+2Y/7Y"), 7 * 365);
  assert.equal(durationToDays("5Y+2/7Y"), 7 * 365);
  assert.deepEqual(durationParts("5Y+2Y/7Y"), ["5+2Y", "7Y"]);
  assert.deepEqual(durationParts("5Y+2/7Y"), ["5+2Y", "7Y"]);
  assert.equal(durationToDays("3Y+NY"), 3 * 365);
  assert.equal(durationToDays("1Y+6M"), null);
  assert.deepEqual(durationParts("1Y+6M"), []);

  const issuer = normalizeIssuer({
    id: "huayuan-1",
    legalName: "华远国际陆港集团有限公司",
    linkedBranch: "太原分行",
    subjectRating: "AAA",
    ratingAgency: "大公国际",
    hiddenRating: "AA",
    credit: { approvedAmount: 10, approvedRatio: 20, investmentTermText: "7年" },
  });
  const generated = generateOpinion({
    shortName: "26华远陆港MTN004A/B",
    shortNames: ["26华远陆港MTN004A", "26华远陆港MTN004B"],
    fullName: "华远国际陆港集团有限公司2026年度第四期中期票据",
    issuerName: "华远国际陆港集团有限公司",
    branch: "太原分行",
    durationText: "5+2/7Y",
    durationParts: ["5+2Y", "7Y"],
    durationDays: 7 * 365,
    issueScale: 9,
    inquiryRanges: [{ low: 1.5, high: 2.03 }, { low: 1.7, high: 2.18 }],
    inquiryLow: 1.5,
    inquiryHigh: 2.03,
    inquiryLow2: 1.7,
    inquiryHigh2: 2.18,
    venue: "银行间",
    offeringType: "公募",
    leadUnderwriter: "渤海银行",
    sponsorStatus: "非我行主承",
    subjectRating: "AAA",
    ratingAgency: "大公国际",
    hiddenRating: "AA",
    warnings: [],
  }, issuer);
  assert.equal(generated.suggestion.trancheSuggestions.length, 2);
  assert.deepEqual(generated.suggestion.trancheSuggestions.map((item) => item.durationText), ["5+2Y", "7Y"]);
  assert.equal(generated.warnings.some((warning) => warning.includes("无法解析")), false);
});

test("ABS helpers classify numbered/subordinate tranches, expand A1/A2 short names, match enhancer issuer, and infer term from dates", () => {
  assert.equal(inferAbsClassNameFromShortName("26HX2A1"), "优先A1级");
  assert.equal(inferAbsClassNameFromShortName("26HX2次"), "次级");
  assert.equal(inferAbsClassNameFromShortName("26HX2B", { hasNumberedA: true }), "优先B级");
  assert.equal(inferAbsClassNameFromShortName("26创格2B", { hasNumberedA: false }), "优先A2级");

  assert.deepEqual(expandCombinedShortNames("26HX2A1/A2"), ["26HX2A1", "26HX2A2"]);
  assert.deepEqual(expandCombinedShortNames("26HX2A1/A2/B"), ["26HX2A1", "26HX2A2", "26HX2B"]);
  assert.deepEqual(expandCombinedShortNames("26HX2A1/2"), ["26HX2A1", "26HX2A2"]);

  assert.equal(isSubordinateAbsTranche({ className: "次级", shortName: "26HX2次" }), true);
  assert.equal(isSubordinateAbsTranche({ className: "夹层", shortName: "26HX2夹层" }), true);
  assert.equal(isSubordinateAbsTranche({ className: "优先A1级", shortName: "26HX2A1" }), false);

  assert.equal(inferAbsExpectedTermFromDates("2026-12-15", "2027-12-15"), "1Y");
  assert.equal(inferAbsExpectedTermFromDates("2026-12-15", "2027-06-15"), "182D");
  assert.equal(inferAbsExpectedMaturityDate("1年", "2026-12-15"), "2027-12-15");

  const originator = normalizeIssuer({ id: "orig-1", legalName: "陕西核信融资租赁有限公司" });
  const enhancer = normalizeIssuer({ id: "enh-1", legalName: "中陕核工业集团有限公司" });
  const absProject = {
    instrumentType: "ABS",
    shortName: "26HX2A1",
    issuerName: "陕西核信融资租赁有限公司",
    absInfo: { creditEnhancementParty: "中陕核工业集团有限公司" },
  };
  assert.equal(matchProjectIssuer(absProject, [originator, enhancer])?.id, "enh-1");
  assert.equal(matchProjectIssuer(absProject, [originator])?.id, "orig-1");
});

test("ABS default suggestion caps shelf approval by selected tranche scale * ratio and warns when 50217 approvalAmount mismatches rawText", () => {
  const project = {
    instrumentType: "ABS",
    shortName: "26HX2A1",
    branch: "西安分行",
    issueScale: 6.79,
    absInfo: {
      planName: "西部-中泰-核信租赁2期资产支持专项计划",
      totalScale: 6.79,
      bookDate: "2026-12-14",
      creditApprovalId: "approval-50217",
      creditEnhancementParty: "中陕核工业集团有限公司",
      creditApprovalText: "总行储架批1.6亿，每期投资金额不超过该期优先A级发行规模的20%，投资期限不超过3年且不超过优先级A预期到期日",
      approvalAmount: 3.5,
      approvalRatio: 20,
      approvalTermText: "3年",
      tranches: [
        { className: "优先A1级", shortName: "26HX2A1", scale: 2.43, sharePct: 35.79, expectedMaturityDate: "2027-08-26", debtRating: "AAA", debtRatingAgency: "东方金诚", selected: true },
        { className: "优先A2级", shortName: "26HX2A2", scale: 3.2, sharePct: 47.13, expectedMaturityDate: "2028-11-24", debtRating: "AAA", debtRatingAgency: "东方金诚", selected: false },
        { className: "优先B级", shortName: "26HX2B", scale: 0.82, sharePct: 12.08, expectedMaturityDate: "2029-05-25", debtRating: "AA+", debtRatingAgency: "东方金诚", selected: false },
      ],
    },
  };
  const generated = generateOpinion(project, null);
  assert.equal(generated.suggestion.applicationAmount, 0.48);
  assert.equal(generated.suggestion.recommendedAmount, 0.48);
  assert.equal(generated.suggestion.amountRatioConflict, false);
  assert.match(generated.opinion, /差额支付承诺人为中陕核工业集团有限公司/);
  assert.match(generated.opinion, /拟申请投标优先A1级金额不超过0\.48亿元/);
  assert.match(generated.opinion, /拟建议投标优先A1级金额不超过0\.48亿元/);
  assert.doesNotMatch(generated.opinion, /3\.5亿元/);
  assert.ok(generated.warnings.some((w) => w.includes("3.5亿元") && w.includes("1.6亿元")));

  const customEnhancer = generateOpinion({ ...project, absInfo: { ...project.absInfo, creditEnhancementType: "流动性支持承诺人" } }, null);
  assert.match(customEnhancer.opinion, /流动性支持承诺人为中陕核工业集团有限公司/);

  // When 50217 approvalAmount is tighter than scale * ratio, approvalAmount still caps it.
  const tighter = generateOpinion({ ...project, absInfo: { ...project.absInfo, approvalAmount: 0.3 } }, null);
  assert.equal(tighter.suggestion.applicationAmount, 0.3);
  assert.equal(tighter.suggestion.recommendedAmount, 0.3);
});

test("multi-tranche ABS writes per-tranche application and recommendation amounts with 100万元 flooring", () => {
  const baseProject = {
    instrumentType: "ABS",
    shortName: "26HX2A1/A2",
    branch: "西安分行",
    issueScale: 6.79,
    absInfo: {
      planName: "西部-中泰-核信租赁2期资产支持专项计划",
      totalScale: 6.79,
      bookDate: "2026-12-14",
      creditApprovalId: "approval-50217",
      creditEnhancementParty: "中陕核工业集团有限公司",
      creditApprovalText: "总行储架批1.6亿，每期投资金额不超过该期优先A级发行规模的20%，投资期限不超过3年且不超过优先级A预期到期日",
      approvalAmount: 1.6,
      approvalRatio: 20,
      approvalTermText: "3年",
      tranches: [
        { className: "优先A1级", shortName: "26HX2A1", scale: 2.43, sharePct: 35.79, expectedMaturityDate: "2027-08-26", debtRating: "AAA", debtRatingAgency: "东方金诚", inquiryLow: 1.4, inquiryHigh: 2.5, selected: true },
        { className: "优先A2级", shortName: "26HX2A2", scale: 3.2, sharePct: 47.13, expectedMaturityDate: "2028-11-24", debtRating: "AAA", debtRatingAgency: "东方金诚", inquiryLow: 1.7, inquiryHigh: 2.8, selected: true },
        { className: "优先B级", shortName: "26HX2B", scale: 0.82, sharePct: 12.08, expectedMaturityDate: "2029-05-25", debtRating: "AA+", debtRatingAgency: "东方金诚", selected: false },
      ],
    },
  };

  // (a) Auto per-tranche calculation within 50217 shelf cap (0.48 + 0.64 = 1.12 <= 1.6)
  const generated = generateOpinion(baseProject, null);
  assert.equal(generated.suggestion.applicationAmount, 1.12);
  assert.equal(generated.suggestion.recommendedAmount, 1.12);
  assert.equal(generated.suggestion.amountRatioConflict, false);
  assert.deepEqual(
    generated.suggestion.trancheSuggestions.map((t) => [t.className, t.applicationAmount, t.recommendedAmount]),
    [["优先A1级", 0.48, 0.48], ["优先A2级", 0.64, 0.64]],
  );
  assert.match(generated.opinion, /西安分行拟申请投标优先A1级金额不超过0\.48亿元、优先A2级金额不超过0\.64亿元。/);
  assert.match(generated.opinion, /拟建议投标优先A1级金额不超过0\.48亿元、优先A2级金额不超过0\.64亿元，投资比例不超过优先A1级、优先A2级各档发行规模的20%。/);
  assert.doesNotMatch(generated.opinion, /合计不超过/);

  // (b) Tighter 50217 approvalAmount caps aggregate and warns that ABS does not support cross-tranche reallocation
  const tight = generateOpinion({
    ...baseProject,
    absInfo: { ...baseProject.absInfo, approvalAmount: 0.7 },
  }, null);
  assert.equal(tight.suggestion.applicationAmount, 0.7);
  assert.equal(tight.suggestion.recommendedAmount, 0.7);
  assert.match(tight.opinion, /西安分行拟申请投标优先A1级金额不超过0\.48亿元、优先A2级金额不超过0\.64亿元。/);
  assert.ok(tight.warnings.some((w) => w.includes("ABS不支持跨档互拨")));

  // (c) Explicit per-tranche overrides within both ratio caps and 50217 cap produce clean opinion with no warnings
  const explicit = generateOpinion({
    ...baseProject,
    absInfo: {
      ...baseProject.absInfo,
      approvalAmount: 0.7,
      tranches: [
        { ...baseProject.absInfo.tranches[0], applicationAmount: 0.3 },
        { ...baseProject.absInfo.tranches[1], applicationAmount: 0.4 },
        baseProject.absInfo.tranches[2],
      ],
    },
  }, null);
  assert.equal(explicit.suggestion.applicationAmount, 0.7);
  assert.equal(explicit.suggestion.recommendedAmount, 0.7);
  assert.equal(explicit.suggestion.amountRatioConflict, false);
  assert.match(explicit.opinion, /西安分行拟申请投标优先A1级金额不超过0\.3亿元、优先A2级金额不超过0\.4亿元。/);
  assert.equal(explicit.warnings.some((w) => w.includes("ABS不支持跨档互拨")), false);

  // (d) Single-tranche ratio breach flags conflict even if aggregate sum is below total calculated cap
  const breached = generateOpinion({
    ...baseProject,
    absInfo: {
      ...baseProject.absInfo,
      tranches: [
        { ...baseProject.absInfo.tranches[0], applicationAmount: 0.6 },
        { ...baseProject.absInfo.tranches[1], applicationAmount: 0.4 },
        baseProject.absInfo.tranches[2],
      ],
    },
  }, null);
  assert.equal(breached.suggestion.applicationAmount, 1);
  assert.equal(breached.suggestion.amountRatioConflict, true);
  assert.ok(breached.warnings.some((w) => w.startsWith("ABS申请或建议金额") && w.includes("优先A1级上限0.48亿元")));
});

test("normalizeSocietyCode validates 18-char USCC and rejects QB institution codes or placeholders", () => {
  assert.equal(normalizeSocietyCode(" 91420000 706806882x "), "91420000706806882X");
  assert.equal(normalizeSocietyCode("914200001234567890"), "914200001234567890");
  assert.equal(normalizeSocietyCode("H000168"), "");
  assert.equal(normalizeSocietyCode("待补"), "");
  assert.equal(normalizeSocietyCode(""), "");
  assert.equal(normalizeSocietyCode("91420000-123456789"), "");
});

test("societyCode persists on issuers and matches renamed issuers without guessing on ambiguity or ABS enhancers", () => {
  const uscc = "914200007068068827";
  const oldIssuer = normalizeIssuer({
    id: "huaxin-1",
    legalName: "华新水泥股份有限公司",
    aliases: ["华新"],
    societyCode: uscc,
    linkedBranch: "武汉分行",
    credit: { approvedAmount: 6, approvedRatio: 30, investmentTermText: "3年" },
  });
  assert.equal(oldIssuer.societyCode, uscc);

  // Renamed project with completely new issuerName matches via unique societyCode
  const renamedProject = {
    shortName: "26华新K1",
    issuerName: "华新建材集团股份有限公司",
    societyCode: uscc,
  };
  assert.equal(matchProjectIssuer(renamedProject, [oldIssuer])?.id, "huaxin-1");
  assert.equal(findIssuerByIdentity("华新建材集团股份有限公司", [oldIssuer], { societyCode: uscc })?.id, "huaxin-1");

  // Duplicate societyCode must never guess
  const dup = normalizeIssuer({ id: "huaxin-2", legalName: "重复测试主体有限公司", societyCode: uscc });
  assert.equal(findIssuerBySocietyCode(uscc, [oldIssuer, dup]), null);
  assert.equal(findIssuerByIdentity("完全无关名称有限公司", [oldIssuer, dup], { societyCode: uscc }), null);

  // ABS project societyCode belongs to originator, never mis-matches enhancer
  const absOriginator = normalizeIssuer({ id: "abs-orig", legalName: "甲租赁有限公司", societyCode: "913100001111111111" });
  const absEnhancer = normalizeIssuer({ id: "abs-enh", legalName: "乙集团有限公司", societyCode: "913100002222222222" });
  const absProject = {
    instrumentType: "ABS",
    shortName: "26甲租A1",
    issuerName: "甲租赁有限公司",
    societyCode: "913100001111111111",
    absInfo: { creditEnhancementParty: "乙集团有限公司" },
  };
  assert.equal(matchProjectIssuer(absProject, [absOriginator, absEnhancer])?.id, "abs-enh");

  // upsertIssuer preserves existing societyCode when partial update omits societyCode
  const stateWithIssuer = { issuers: [oldIssuer] };
  const afterPartial = upsertIssuer(stateWithIssuer, { id: "huaxin-1", legalName: "华新水泥股份有限公司", linkedBranch: "武汉分行" });
  assert.equal(afterPartial.issuers[0].societyCode, uscc);
  const afterExplicitClear = upsertIssuer(stateWithIssuer, { id: "huaxin-1", legalName: "华新水泥股份有限公司", societyCode: "" });
  assert.equal(afterExplicitClear.issuers[0].societyCode, "");
});

test("renameIssuerPreservingAliases, detectIssuerRenameCandidate, and projectSearchHaystack handle issuer renames end-to-end", () => {
  const uscc = "914200007068068827";
  const issuer = normalizeIssuer({
    id: "huaxin-1",
    legalName: "华新水泥股份有限公司",
    aliases: ["华新", "25华新K2"],
    societyCode: uscc,
    linkedBranch: "武汉分行",
    credit: { approvedAmount: 6, approvedRatio: 30, investmentTermText: "3年" },
  });

  // Detect rename when USCC matches and legalName changed
  const candidate = detectIssuerRenameCandidate({
    shortName: "26华新K1",
    issuerName: "华新建材集团股份有限公司",
    societyCode: uscc,
  }, issuer);
  assert.deepEqual(candidate, {
    issuerId: "huaxin-1",
    oldLegalName: "华新水泥股份有限公司",
    newLegalName: "华新建材集团股份有限公司",
    societyCode: uscc,
    matchedBySocietyCode: true,
  });

  // Different USCC -> never suggests rename
  assert.equal(detectIssuerRenameCandidate({
    shortName: "26其他01",
    issuerName: "其他集团有限公司",
    societyCode: "914200009999999999",
  }, issuer, { allowWithoutMatchingCode: true }), null);

  // ABS project -> never suggests rename
  assert.equal(detectIssuerRenameCandidate({
    instrumentType: "ABS",
    shortName: "26ABS1",
    issuerName: "完全不同原始权益人有限公司",
    societyCode: uscc,
  }, issuer, { allowWithoutMatchingCode: true }), null);

  // Rename preserves id, credit, societyCode, and archives old legalName into aliases
  const renamed = renameIssuerPreservingAliases(issuer, "华新建材集团股份有限公司", { societyCode: uscc });
  assert.equal(renamed.id, "huaxin-1");
  assert.equal(renamed.legalName, "华新建材集团股份有限公司");
  assert.equal(renamed.societyCode, uscc);
  assert.equal(renamed.credit.approvedAmount, 6);
  assert.deepEqual(renamed.aliases, ["华新水泥股份有限公司", "华新", "25华新K2"]);
  assert.ok(issuerSearchTerms(renamed).includes(uscc));

  // Cross-name ledger search: old project and new project both found under either old or new name or USCC
  const oldProj = { shortName: "26华新水泥MTN001", issuerName: "华新水泥股份有限公司", branch: "武汉分行" };
  const newProj = { shortName: "26华新K1/K2", issuerName: "华新建材集团股份有限公司", societyCode: uscc, branch: "武汉分行" };
  const oldHay = projectSearchHaystack(oldProj, [renamed]);
  const newHay = projectSearchHaystack(newProj, [renamed]);
  for (const term of ["华新建材", "华新水泥", "华新", uscc.toLowerCase()]) {
    assert.ok(oldHay.includes(term), `old project haystack should include ${term}`);
    assert.ok(newHay.includes(term), `new project haystack should include ${term}`);
  }
});
