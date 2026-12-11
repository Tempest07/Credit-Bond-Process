import test from "node:test";
import assert from "node:assert/strict";

import {
  appendBidSubmission,
  fillBidAtUpperLimit,
  fillDualBidsAtUpperLimit,
  hasUnsubmittedBidChanges,
  applyGuidancePricing,
  applyIssuanceAdvertisement,
  applySemanticIssuanceResult,
  buildAwardResultText,
  buildBidPositionText,
  buildPrepaymentNumber,
  calculateFtpForDuration,
  createProjectRecord,
  dashboardCounts,
  deriveProjectStatus,
  normalizeProjectRecord,
  parseIssuanceAdvertisement,
  projectMatchesDateFilter,
  suggestProjectCutoff,
  trancheNeedsPayment,
  updateProjectCutoff,
  upsertProject,
  validateBidSubmission,
} from "../lifecycle.js";

test("creates a project ledger record with one tranche per bond variety", () => {
  const record = createProjectRecord({
    shortName: "26广越05/06",
    shortNames: ["26广越05", "26广越06"],
    durationText: "3/5年期",
    durationParts: ["3年", "5年"],
    inquiryRanges: [{ low: 1.3, high: 2.3 }, { low: 1.5, high: 2.5 }],
    issueScale: 20,
    valuations: [1.64, 1.82],
    guidancePrices: [1.7, 1.91],
    suggestedRatios: [20, 15],
    branch: "广州分行",
    venue: "上交所",
    offeringType: "公募",
    leadUnderwriter: "中信证券",
    sourceText: "source",
  }, { id: "issuer-1", legalName: "广州越秀集团股份有限公司" }, { opinion: "流程意见" });

  assert.equal(record.status, "未投标");
  assert.equal(record.issueScale, 20);
  assert.equal(record.offeringType, "公募");
  assert.equal(record.tranches.length, 2);
  assert.deepEqual(record.tranches.map((item) => item.shortName), ["26广越05", "26广越06"]);
  assert.deepEqual(record.tranches.map((item) => item.durationText), ["3年", "5年"]);
  assert.deepEqual(record.tranches.map((item) => item.suggestedRatio), [20, 15]);
  assert.deepEqual(record.tranches.map((item) => item.marketValuation), [1.64, 1.82]);
  assert.deepEqual(record.tranches.map((item) => item.pricingMode), ["综合定价", "综合定价"]);
  assert.deepEqual(record.tranches.map((item) => item.pricingRate), [1.7, 1.91]);
});

test("keeps blank second-tranche valuation and pricing independent from the first tranche", () => {
  const record = createProjectRecord({
    shortName: "26广州产投MTN003A/B",
    shortNames: ["26广州产投MTN003A", "26广州产投MTN003B"],
    durationParts: ["3Y", "5Y"],
    inquiryRanges: [{ low: 1.4, high: 2.4 }, { low: 1.6, high: 2.6 }],
    tranchePricing: [
      { shortName: "26广州产投MTN003A", durationText: "3Y", marketValuation: 1.64, guidancePrice: 1.66 },
      { shortName: "26广州产投MTN003B", durationText: "5Y", marketValuation: null, guidancePrice: null },
    ],
  }, null, { opinion: "流程意见" });

  assert.deepEqual(record.tranches.map((item) => item.marketValuation), [1.64, null]);
  assert.deepEqual(record.tranches.map((item) => item.pricingRate), [1.66, null]);
  assert.deepEqual(record.tranches.map((item) => item.pricingMode), ["综合定价", "未综"]);
});

test("preserves rating fields on project ledger records", () => {
  const record = createProjectRecord({
    shortName: "26TESTCP001",
    issuerName: "Test Issuer",
    subjectRating: "aa+",
    ratingAgency: "Agency One",
    hiddenRating: "aa",
    hiddenRatingSource: "wind-analytics",
    hiddenRatingAsOf: "2026-07-13",
  }, null, { opinion: "ok" });

  assert.equal(record.subjectRating, "AA+");
  assert.equal(record.ratingAgency, "Agency One");
  assert.equal(record.hiddenRating, "AA");
  assert.equal(record.hiddenRatingSource, "wind-analytics");
  assert.equal(record.hiddenRatingAsOf, "2026-07-13");
});

test("preserves project-level guarantors through ledger normalization", () => {
  const record = createProjectRecord({
    shortName: "26广越G2",
    guaranteeInfo: {
      method: "不可撤销连带责任保证担保",
      source: "dm-primary",
      guarantors: [
        { name: "广州越秀集团股份有限公司", subjectRating: "aaa", ratingAgency: "中诚信国际", source: "dm-primary" },
        { name: "广州越秀资本控股集团股份有限公司", subjectRating: "aaa", ratingAgency: "中诚信国际", source: "dm-primary" },
      ],
    },
  }, null, { opinion: "含担保流程意见" });

  assert.equal(record.guaranteeInfo.method, "不可撤销连带责任保证担保");
  assert.equal(record.guaranteeInfo.guarantors.length, 2);
  assert.deepEqual(record.guaranteeInfo.guarantors.map((item) => item.subjectRating), ["AAA", "AAA"]);
  const restored = normalizeProjectRecord(JSON.parse(JSON.stringify(record)));
  assert.deepEqual(restored.guaranteeInfo, record.guaranteeInfo);
});

test("preserves ABS structured fields on project ledger records", () => {
  const record = createProjectRecord({
    shortName: "26创格2A",
    instrumentType: "ABS",
    branch: "武汉分行",
    venue: "深交所",
    issueScale: 5,
    absInfo: {
      planName: "创格租赁悦升2025年第2期资产支持专项计划(普惠金融)",
      totalScale: 5,
      underlyingAsset: "租金请求权",
      creditEnhancementType: "差额支付承诺人",
      creditEnhancementParty: "创格融资租赁有限公司",
      creditEnhancementIssuerId: "enhancer-1",
      creditApprovalId: "approval-1",
      creditApprovalCode: "50217",
      creditApprovalScopeType: "SHELF",
      creditApprovalScopeName: "创格租赁储架",
      creditApprovalNo: "ABS-S-001",
      creditApprovalSource: "50217",
      approvalAmount: 0.7,
      approvalRatio: 20,
      tranches: [
        { className: "优先A1级", shortName: "26创格2A", scale: 3.4535, sharePct: 69.07, expectedMaturityDate: "2027-04-16", debtRating: "AAA", debtRatingAgency: "联合资信", inquiryLow: 1.5, inquiryHigh: 2, selected: true },
        { className: "次级", shortName: "26创格2C", scale: 0.9545 },
      ],
    },
  }, null, { opinion: "ABS流程意见" });

  assert.equal(record.instrumentType, "ABS");
  assert.equal(record.absInfo.planName, "创格租赁悦升2025年第2期资产支持专项计划(普惠金融)");
  assert.equal(record.absInfo.tranches.length, 2);
  assert.equal(record.absInfo.creditApprovalId, "approval-1");
  assert.equal(record.absInfo.creditApprovalCode, "50217");
  assert.equal(record.absInfo.creditApprovalScopeType, "SHELF");
  assert.equal(record.tranches.length, 1);
  assert.equal(record.tranches[0].shortName, "26创格2A");
  assert.equal(record.tranches[0].absClassName, "优先A1级");
  assert.equal(record.tranches[0].debtRating, "AAA");
  assert.equal(record.tranches[0].expectedMaturityDate, "2027-04-16");
});

test("normalizes a stored ABS project title from its selected investment tranches", () => {
  const record = normalizeProjectRecord({
    shortName: "G蔚能3A1",
    instrumentType: "ABS",
    absInfo: {
      planName: "蔚能电池第3期绿色科技创新资产支持专项计划",
      tranches: [
        { className: "优先A1级", shortName: "G蔚能3A1", selected: true },
        { className: "优先A2级", shortName: "G蔚能3A2", selected: true },
        { className: "优先A3级", shortName: "G蔚能3A3", selected: false },
        { className: "优先A4级", shortName: "G蔚能3A4", selected: false },
      ],
    },
    tranches: [
      { shortName: "G蔚能3A1" },
      { shortName: "G蔚能3A2" },
    ],
  });

  assert.equal(record.shortName, "G蔚能3A1/2");
});

test("fills missing comprehensive pricing from project brief guidance prices", () => {
  const project = normalizeProjectRecord({
    shortName: "26测试MTN001A/B",
    tranches: [
      { shortName: "26测试MTN001A", pricingMode: "未综", pricingRate: null },
      { shortName: "26测试MTN001B", pricingMode: "未综", pricingRate: 1.99 },
    ],
  });
  const updated = applyGuidancePricing(project, [1.68, 1.85]);

  assert.equal(updated.tranches[0].pricingMode, "综合定价");
  assert.equal(updated.tranches[0].pricingRate, 1.68);
  assert.equal(updated.tranches[1].pricingMode, "未综");
  assert.equal(updated.tranches[1].pricingRate, 1.99);
});

test("matches and interpolates FTP curve by bond duration", () => {
  const curve = {
    m3: 0.8,
    m4: 0.9,
    m6: 1,
    m9: 1.3,
    y1: 1.5,
    y2: 1.8,
    y3: 2.1,
    y4: 2.4,
    y5: 2.6,
    y7: 3,
    y10: 3.6,
  };

  assert.equal(calculateFtpForDuration("2M", curve), 0.8);
  assert.equal(calculateFtpForDuration("8M", curve), 1.2);
  assert.equal(calculateFtpForDuration("3+2年", curve), 2.1);
  assert.equal(calculateFtpForDuration("11年", curve), 3.6);
  assert.equal(calculateFtpForDuration("3年", { y3: 210 }), 2.1);
});

test("derives bidding, award and payment statuses from tranche records", () => {
  const base = normalizeProjectRecord({
    shortName: "26测试MTN001A/B",
    tranches: [{ shortName: "A", bidRate: 1.8, bidAmount: 1 }, { shortName: "B", bidRate: 2, bidAmount: 1 }],
  });
  assert.equal(deriveProjectStatus(base), "未投标");
  assert.equal(deriveProjectStatus({ ...base, status: "已投标待结果" }), "已投标");
  assert.equal(deriveProjectStatus({
    ...base,
    resultConfirmed: true,
    tranches: [{ ...base.tranches[0], resultStatus: "中标" }, { ...base.tranches[1], resultStatus: "未中标" }],
  }), "部分中标");
  assert.equal(deriveProjectStatus({
    ...base,
    resultConfirmed: true,
    tranches: base.tranches.map((item) => ({ ...item, resultStatus: "未中标" })),
  }), "未中标");
  assert.equal(deriveProjectStatus({
    ...base,
    resultConfirmed: true,
    tranches: [{ ...base.tranches[0], resultStatus: "中标", paymentDate: "2026-06-12" }],
  }, new Date("2026-06-11T09:00:00")), "待缴款");
  assert.equal(deriveProjectStatus({
    ...base,
    resultConfirmed: true,
    tranches: [{ ...base.tranches[0], resultStatus: "中标", paymentDate: "2026-06-12" }],
  }, new Date("2026-06-12T09:00:00")), "待缴款");
  assert.equal(trancheNeedsPayment({
    resultStatus: "中标",
    paymentDate: "2026-06-12",
  }, new Date("2026-06-11T09:00:00")), true);
  assert.equal(trancheNeedsPayment({
    resultStatus: "中标",
    paymentDate: "2026-06-12",
  }, new Date("2026-06-12T09:00:00")), true);
  assert.equal(trancheNeedsPayment({
    resultStatus: "待出结果",
    winningAmountWan: 3000,
    paymentDate: "2026-06-12",
  }, new Date("2026-06-11T09:00:00")), true);
  const migratedWinning = normalizeProjectRecord({
    shortName: "26测试MTN001",
    venue: "银行间",
    cutoffAt: "2026-06-11T18:00",
    resultConfirmed: true,
    tranches: [{ shortName: "26测试MTN001", resultStatus: "中标", winningAmountWan: 3000 }],
  });
  assert.equal(migratedWinning.tranches[0].paymentDate, "2026-06-12");
  assert.equal(deriveProjectStatus(migratedWinning, new Date("2026-06-11T09:00:00")), "待缴款");
  assert.equal(deriveProjectStatus({
    ...base,
    resultConfirmed: true,
    tranches: [{ ...base.tranches[0], resultStatus: "中标", paymentDate: "2026-06-12", paymentCompleted: true }],
  }), "已缴款");
  assert.equal(deriveProjectStatus(normalizeProjectRecord({
    shortName: "委外中标项目",
    resultConfirmed: true,
    tranches: [{
      shortName: "委外中标项目",
      resultStatus: "未中标",
      paymentDate: "2026-06-12",
      outsourcedBids: [{ managerName: "委外一号", winningAmountWan: 5000 }],
    }],
  }), new Date("2026-06-12T09:00:00")), "待缴款");
});

test("calculates dashboard counts including payment reminders", () => {
  const today = new Date("2026-06-10T09:00:00");
  const projects = [
    normalizeProjectRecord({ shortName: "A", status: "未投标", cutoffAt: "2026-06-10T15:00" }),
    normalizeProjectRecord({ shortName: "B", status: "已投标待结果" }),
    normalizeProjectRecord({ shortName: "C", status: "待缴款", resultConfirmed: true, tranches: [{ shortName: "C", resultStatus: "中标", paymentDate: "2026-06-10" }] }),
    normalizeProjectRecord({ shortName: "D", status: "已缴款" }),
    normalizeProjectRecord({ shortName: "E", status: "已中标", resultConfirmed: true, tranches: [{ shortName: "E", resultStatus: "中标", paymentDate: "2026-06-11" }] }),
  ];
  assert.deepEqual(dashboardCounts(projects, today), {
    all: 5,
    dueToday: 1,
    toBid: 1,
    awaitingResult: 1,
    bidding: 1,
    bidFinal: 0,
    resulted: 3,
    won: 3,
    notWon: 0,
    duePayment: 2,
    paymentToday: 1,
  });
});

test("suggests cutoff times by venue and flags private interbank issuers", () => {
  const reference = new Date("2026-06-11T09:00:00");
  assert.deepEqual(suggestProjectCutoff({ venue: "银行间", sourceText: "" }, { enterpriseType: "地方国企" }, reference), {
    cutoffAt: "2026-06-11T18:00",
    cutoffTimeConfirmed: true,
    cutoffSource: "银行间默认18:00",
  });
  assert.deepEqual(suggestProjectCutoff({ venue: "上交所", sourceText: "" }, null, reference), {
    cutoffAt: "2026-06-11T19:00",
    cutoffTimeConfirmed: true,
    cutoffSource: "交易所默认19:00",
  });
  assert.equal(
    suggestProjectCutoff({ venue: "银行间", sourceText: "" }, { enterpriseType: "民营企业" }, reference).cutoffTimeConfirmed,
    false,
  );
  assert.equal(
    suggestProjectCutoff({ venue: "银行间", sourceText: "6月15日18:30截标" }, null, reference).cutoffAt,
    "2026-06-15T18:30",
  );
  assert.deepEqual(
    suggestProjectCutoff({ venue: "银行间", sourceText: "", subscribeDate: "2026-06-16" }, null, reference),
    {
      cutoffAt: "2026-06-16T18:00",
      cutoffTimeConfirmed: true,
      cutoffSource: "簿记日期",
    },
  );
  assert.equal(
    suggestProjectCutoff({ venue: "银行间", sourceText: "" }, null, new Date("2026-06-12T09:00:00")).cutoffAt,
    "2026-06-12T18:00",
  );
  assert.equal(
    suggestProjectCutoff({ venue: "银行间", sourceText: "" }, null, new Date("2026-06-12T18:01:00")).cutoffAt,
    "2026-06-15T18:00",
  );
  assert.equal(
    suggestProjectCutoff({ venue: "上交所", sourceText: "" }, null, new Date("2026-06-12T18:01:00")).cutoffAt,
    "2026-06-12T19:00",
  );
  assert.equal(
    suggestProjectCutoff({ venue: "银行间", sourceText: "18:30截标" }, null, new Date("2026-06-12T09:00:00")).cutoffAt,
    "2026-06-12T18:30",
  );
  assert.equal(
    suggestProjectCutoff({ venue: "银行间", sourceText: "" }, null, reference, { dayMode: "next-business-day" }).cutoffAt,
    "2026-06-12T18:00",
  );
  assert.equal(
    suggestProjectCutoff({ venue: "银行间", sourceText: "6月15日18:30截标" }, null, reference, { dayMode: "today" }).cutoffAt,
    "2026-06-11T18:00",
  );
  assert.equal(
    suggestProjectCutoff({ venue: "银行间", sourceText: "" }, null, new Date("2026-06-11T20:00:00"), { dayMode: "today" }).cutoffAt,
    "2026-06-11T18:00",
  );
  assert.equal(
    suggestProjectCutoff({ venue: "银行间", sourceText: "" }, null, new Date("2026-06-13T09:00:00")).cutoffAt,
    "2026-06-15T18:00",
  );
});

test("only repeats awarded projects on their payment date", () => {
  const paymentDate = "2026-08-26";
  const cutoffDate = "2026-08-25";
  const lost = normalizeProjectRecord({
    shortName: "26未中标MTN001",
    status: "未中标",
    resultConfirmed: true,
    cutoffAt: `${cutoffDate}T18:00`,
    tranches: [{ shortName: "26未中标MTN001", resultStatus: "未中标", paymentDate }],
  });
  const won = normalizeProjectRecord({
    shortName: "26中标MTN001",
    status: "待缴款",
    resultConfirmed: true,
    cutoffAt: `${cutoffDate}T18:00`,
    tranches: [{ shortName: "26中标MTN001", resultStatus: "中标", paymentDate }],
  });
  const awaitingResult = normalizeProjectRecord({
    shortName: "26待结果MTN001",
    status: "已投标待结果",
    resultConfirmed: false,
    cutoffAt: `${cutoffDate}T18:00`,
    tranches: [{ shortName: "26待结果MTN001", paymentDate }],
  });
  const paid = normalizeProjectRecord({
    shortName: "26已缴款MTN001",
    status: "已缴款",
    resultConfirmed: true,
    cutoffAt: `${cutoffDate}T18:00`,
    tranches: [{ shortName: "26已缴款MTN001", resultStatus: "中标", paymentDate, paymentCompleted: true }],
  });

  assert.equal(projectMatchesDateFilter(lost, paymentDate), false);
  assert.equal(projectMatchesDateFilter(awaitingResult, paymentDate), false);
  assert.equal(projectMatchesDateFilter(paid, paymentDate), false);
  assert.equal(projectMatchesDateFilter(won, paymentDate), true);
  assert.equal(projectMatchesDateFilter(lost, cutoffDate), true);
});

test("records cutoff changes and confirmation state", () => {
  const project = normalizeProjectRecord({
    shortName: "26测试01",
    cutoffAt: "2026-06-12T18:00",
    cutoffTimeConfirmed: false,
  });
  const updated = updateProjectCutoff(project, "2026-06-12T19:00", "延期60分钟", true);
  assert.equal(updated.cutoffTimeConfirmed, true);
  assert.equal(updated.cutoffSource, "延期60分钟");
  assert.deepEqual(updated.cutoffHistory[0], {
    from: "2026-06-12T18:00",
    to: "2026-06-12T19:00",
    reason: "延期60分钟",
    changedAt: updated.cutoffHistory[0].changedAt,
  });
});

test("applies the selected cutoff day when creating a new project", () => {
  const record = createProjectRecord({
    shortName: "26测试SCP001",
    venue: "银行间",
    sourceText: "",
  }, null, { opinion: "ok" }, {
    referenceDate: new Date("2026-06-11T09:00:00"),
    cutoffDayMode: "next-business-day",
  });

  assert.equal(record.cutoffAt, "2026-06-12T18:00");
  assert.equal(record.cutoffSource, "新增时选择下一工作日");
});

test("builds own and outsourced bid positions for interbank, exchange and dual projects", () => {
  const nonLead = normalizeProjectRecord({
    shortName: "26测试MTN001",
    venue: "银行间",
    sponsorStatus: "非我行主承",
    leadUnderwriter: "中信银行",
    tranches: [{
      shortName: "26测试MTN001",
      suggestedRatio: 30,
      bidRate: 1.6,
      bidAmount: 3,
      outsourcedBids: [{ managerName: "委外一号", bidRate: 1.62, bidAmount: 1 }],
    }],
  });
  assert.equal(
    buildBidPositionText(nonLead),
    "【参团+投标】26测试MTN001，1.60%投3亿，不超30%，主承中信银行\n【委外投标：委外一号】26测试MTN001，1.62%投1亿，不超30%",
  );

  const revised = normalizeProjectRecord({
    shortName: "26越秀交通MTN003",
    venue: "银行间",
    sponsorStatus: "非我行主承",
    leadUnderwriter: "中信银行股份有限公司,江苏银行股份有限公司",
    tranches: [{
      shortName: "26越秀交通MTN003",
      suggestedRatio: 30,
      bidAction: "改标",
      bidLevels: [
        { bidRate: 1.76, bidAmount: 1.2 },
        { bidRate: 1.8, bidAmount: 0.4 },
      ],
    }],
  });
  assert.equal(
    buildBidPositionText(revised),
    "【改标】26越秀交通MTN003，1.76%投1.2亿，1.80%投0.4亿，合计不超30%，主承中信银行",
  );

  const lead = normalizeProjectRecord({
    shortName: "26测试SCP001",
    venue: "银行间",
    sponsorStatus: "牵头",
    leadUnderwriter: "兴业银行",
    tranches: [{ shortName: "26测试SCP001", suggestedRatio: 20, bidAction: "投标", bidRate: 1.5, bidAmount: 2 }],
  });
  assert.equal(buildBidPositionText(lead), "【投标】26测试SCP001，1.50%投2亿，不超20%");

  const exchange = normalizeProjectRecord({
    shortName: "26测试01",
    venue: "上交所",
    sponsorStatus: "非我行主承",
    tranches: [{ shortName: "26测试01", suggestedRatio: 30, bidRate: 1.7, bidAmount: 2 }],
  });
  assert.equal(buildBidPositionText(exchange), "【投标】26测试01，1.70%投2亿，不超30%");

  const dual = normalizeProjectRecord({
    shortName: "26测试MTN002A/B",
    venue: "银行间",
    sponsorStatus: "联席",
    leadUnderwriter: "兴业银行",
    tranches: [
      { shortName: "26测试MTN002A", durationText: "2年", suggestedRatio: 20, bidAction: "投标", bidRate: 1.6, bidAmount: 2 },
      { shortName: "26测试MTN002B", durationText: "5年", suggestedRatio: 15, bidAction: "投标", bidRate: 1.8, bidAmount: 1 },
    ],
  });
  assert.equal(
    buildBidPositionText(dual),
    "【投标】26测试MTN002A，2年期，1.60%投2亿，不超2年期的20%\n【投标】26测试MTN002B，5年期，1.80%投1亿，不超5年期的15%",
  );

  const dualWithDmTenor = normalizeProjectRecord({
    shortName: "26工投K4/5",
    venue: "上交所",
    sponsorStatus: "非我行主承",
    tranches: [
      { shortName: "26工投K4", durationText: "5Y", suggestedRatio: 20, bidAction: "投标", bidRate: 2.25, bidAmount: 2 },
      { shortName: "26工投K5", durationText: "10Y", suggestedRatio: 20, bidAction: "投标", bidRate: 2.75, bidAmount: 2 },
    ],
  });
  assert.equal(
    buildBidPositionText(dualWithDmTenor),
    "【投标】26工投K4，5年期，2.25%投2亿，不超5年期的20%\n【投标】26工投K5，10年期，2.75%投2亿，不超10年期的20%",
  );
});

test("records repeated bid submissions and makes the latest round effective", () => {
  const draft = normalizeProjectRecord({
    shortName: "26测试MTN001",
    venue: "银行间",
    sponsorStatus: "牵头",
    tranches: [{
      shortName: "26测试MTN001",
      suggestedRatio: 20,
      bidLevels: [{ bidRate: 1.65, bidAmount: 2 }],
    }],
  });

  const first = appendBidSubmission(draft, "2026-08-03T09:30:00.000Z");
  assert.equal(first.issues.length, 0);
  assert.equal(first.submission.sequence, 1);
  assert.equal(first.submission.tranches[0].bidAction, "投标");
  assert.equal(first.project.status, "已投标");
  assert.equal(first.project.bidSubmissions.length, 1);

  const revisedDraft = normalizeProjectRecord({
    ...first.project,
    tranches: [{
      ...first.project.tranches[0],
      bidLevels: [{ bidRate: 1.68, bidAmount: 2.5 }],
    }],
  });
  const second = appendBidSubmission(revisedDraft, "2026-08-03T09:42:00.000Z");

  assert.equal(second.submission.sequence, 2);
  assert.equal(second.submission.tranches[0].bidAction, "改标");
  assert.equal(second.project.bidSubmissions.length, 2);
  assert.equal(second.project.bidSubmissions[0].tranches[0].bidLevels[0].bidRate, 1.65);
  assert.equal(second.project.bidSubmissions[1].tranches[0].bidLevels[0].bidRate, 1.68);
  assert.equal(second.project.bidSubmissions[1].id, second.submission.id);
});

test("respects manual bid actions and rejects incomplete bid rounds", () => {
  const explicit = appendBidSubmission(normalizeProjectRecord({
    shortName: "26测试01",
    tranches: [{
      shortName: "26测试01",
      bidAction: "改标",
      bidLevels: [{ bidRate: 1.72, bidAmount: 1 }],
    }],
  }));
  assert.equal(explicit.submission.tranches[0].bidAction, "改标");

  const incomplete = normalizeProjectRecord({
    shortName: "26测试02",
    tranches: [{ shortName: "26测试02", bidLevels: [{ bidRate: 1.8, bidAmount: null }] }],
  });
  assert.equal(validateBidSubmission(incomplete).valid, false);
  const rejected = appendBidSubmission(incomplete);
  assert.equal(rejected.submission, null);
  assert.equal(rejected.project.bidSubmissions.length, 0);
  assert.ok(rejected.issues.some((issue) => /利率或金额未填完整/.test(issue)));
});

test("migrates a legacy awaiting-result position before recording its next revision", () => {
  const legacy = normalizeProjectRecord({
    id: "legacy-project",
    shortName: "26存量MTN001",
    status: "已投标待结果",
    updatedAt: "2026-08-02T08:00:00.000Z",
    tranches: [{ shortName: "26存量MTN001", bidRate: 1.7, bidAmount: 2 }],
  });

  assert.equal(legacy.bidSubmissions.length, 1);
  assert.equal(legacy.bidSubmissions[0].id, "legacy-legacy-project");
  assert.equal(legacy.bidSubmissions[0].sequence, 1);
  const revised = appendBidSubmission({
    ...legacy,
    tranches: [{ ...legacy.tranches[0], bidLevels: [{ bidRate: 1.72, bidAmount: 2 }] }],
  }, "2026-08-03T09:00:00.000Z");
  assert.equal(revised.submission.sequence, 2);
  assert.equal(revised.submission.tranches[0].bidAction, "改标");
});

test("builds and preserves tranche prepayment numbers without completing payment", () => {
  assert.equal(buildPrepaymentNumber("003", "2026-07-15"), "W2026071500003");
  assert.equal(buildPrepaymentNumber("03", "2026-07-15"), "");
  assert.equal(buildPrepaymentNumber("A03", "2026-07-15"), "");

  const project = normalizeProjectRecord({
    shortName: "26测试MTN001",
    resultConfirmed: true,
    tranches: [{
      shortName: "26测试MTN001",
      resultStatus: "中标",
      paymentDate: "2026-07-16",
      prepaymentNumber: "w2026071500003",
      prepaymentRecordedAt: "2026-07-15T09:30:00.000Z",
    }],
  });

  assert.equal(project.tranches[0].prepaymentNumber, "W2026071500003");
  assert.equal(project.tranches[0].prepaymentRecordedAt, "2026-07-15T09:30:00.000Z");
  assert.equal(trancheNeedsPayment(project.tranches[0]), true);
  assert.equal(deriveProjectStatus(project, new Date("2026-07-15T10:00:00+08:00")), "待缴款");
});

test("parses issuance advertisements and infers payment month", () => {
  const exchangeAd = `【26常通01  245383.SH】簿记结果
发行规模：7亿元
债券期限：5年
全场倍数：4.7倍
票面利率：1.84%
缴款日期：6月12日
---------------------
【26常通02  245384.SH】全部回拨至品种一`;
  const parsedExchange = parseIssuanceAdvertisement(exchangeAd, new Date("2026-06-11T09:00:00"));
  assert.equal(parsedExchange.items[0].shortName, "26常通01");
  assert.equal(parsedExchange.items[0].securityCode, "245383.SH");
  assert.equal(parsedExchange.items[0].durationText, "5年");
  assert.equal(parsedExchange.items[0].issueScale, 7);
  assert.equal(parsedExchange.items[0].fullMarketMultiple, 4.7);
  assert.equal(parsedExchange.items[0].couponRate, 1.84);
  assert.equal(parsedExchange.items[0].paymentDate, "2026-06-12");
  assert.equal(parsedExchange.items[1].allocationNote, "全部回拨至品种一");

  const interbankAd = "【发行结果】26远东租赁SCP005，代码：012681422，期限179天，规模10亿，票面1.45%，11日缴款，感谢各位金主支持！";
  const currentMonth = parseIssuanceAdvertisement(interbankAd, new Date("2026-06-11T09:00:00")).items[0];
  const nextMonth = parseIssuanceAdvertisement(interbankAd, new Date("2026-06-12T09:00:00")).items[0];
  assert.equal(currentMonth.shortName, "26远东租赁SCP005");
  assert.equal(currentMonth.securityCode, "012681422");
  assert.equal(currentMonth.durationText, "179天");
  assert.equal(currentMonth.paymentDate, "2026-06-11");
  assert.equal(nextMonth.paymentDate, "2026-07-11");

  const detailedAd = `珠海正方集团有限公司2026年度第一期中期票据
......................................
简称代码：26珠海正方MTN001（102682132.IB）
主体/债项评级：AA+/-
债券期限：3年
发行规模：6.2亿元
票面利率：2.27%
全场倍数：1.50倍
......................................
起息日期：2026-06-11
缴款日期：2026-06-11
......................................
感谢大家的支持！`;
  const detailed = parseIssuanceAdvertisement(detailedAd, new Date("2026-06-11T09:00:00"));
  assert.equal(detailed.issuerName, "珠海正方集团有限公司");
  assert.equal(detailed.items[0].shortName, "26珠海正方MTN001");
  assert.equal(detailed.items[0].securityCode, "102682132.IB");
  assert.equal(detailed.items[0].durationText, "3年");
  assert.equal(detailed.items[0].issueScale, 6.2);
  assert.equal(detailed.items[0].couponRate, 2.27);
  assert.equal(detailed.items[0].fullMarketMultiple, 1.5);
  assert.equal(detailed.items[0].startDate, "2026-06-11");
  assert.equal(detailed.items[0].paymentDate, "2026-06-11");

  const notice = parseIssuanceAdvertisement(`【截标通知】
26广州产投SCP004：AAA国企，9.5亿，270天，区间1.30%-1.47%，票面利率1.43%，明日缴款，感谢支持！`, new Date("2026-06-11T09:00:00"));
  assert.equal(notice.items[0].shortName, "26广州产投SCP004");
  assert.equal(notice.items[0].issueScale, 9.5);
  assert.equal(notice.items[0].durationText, "270天");
  assert.equal(notice.items[0].couponRate, 1.43);
  assert.equal(notice.items[0].paymentDate, "2026-06-12");

  const terse = parseIssuanceAdvertisement("【发行结果】26越秀交通MTN003，12亿，5年，边际1.76%，边际1.05倍，全场1.75倍，感谢支持！", new Date("2026-06-11T09:00:00"));
  assert.equal(terse.items[0].shortName, "26越秀交通MTN003");
  assert.equal(terse.items[0].issueScale, 12);
  assert.equal(terse.items[0].durationText, "5年");
  assert.equal(terse.items[0].couponRate, 1.76);
  assert.equal(terse.items[0].marginalMultiple, 1.05);
  assert.equal(terse.items[0].fullMarketMultiple, 1.75);

  const numberedDual = parseIssuanceAdvertisement(`【结果】
1.26越秀交通MTN003A：规模调整为12亿，票面1.64%，全场2.39倍，边际1.18倍
2.26越秀交通MTN003B：规模调整为3亿，票面2.29%，全场2.87倍，边际1倍
感谢各位投资人大力支持！`, new Date("2026-06-11T09:00:00"));
  assert.equal(numberedDual.items.length, 2);
  assert.equal(numberedDual.items[0].shortName, "26越秀交通MTN003A");
  assert.equal(numberedDual.items[0].issueScale, 12);
  assert.equal(numberedDual.items[1].shortName, "26越秀交通MTN003B");
  assert.equal(numberedDual.items[1].issueScale, 3);

  const unnumberedDual = parseIssuanceAdvertisement(`26越秀租赁MTN001A(绿色)，102682949，最终结果1.7%，全场3.1倍，边际倍数1；
26越秀租赁MTN001B(绿色)，102682950，最终结果2.46%，全场1.47倍，边际倍数1.4，
明日配售缴款，感谢金主们的支持！`, new Date("2026-08-04T09:00:00+08:00"));
  assert.equal(unnumberedDual.items.length, 2);
  assert.deepEqual(unnumberedDual.items[0], {
    shortName: "26越秀租赁MTN001A",
    securityCode: "102682949",
    issueScale: null,
    fullMarketMultiple: 3.1,
    marginalMultiple: 1,
    couponRate: 1.7,
    durationText: "",
    paymentDate: "2026-08-05",
    startDate: "",
    allocationNote: "",
  });
  assert.deepEqual(unnumberedDual.items[1], {
    shortName: "26越秀租赁MTN001B",
    securityCode: "102682950",
    issueScale: null,
    fullMarketMultiple: 1.47,
    marginalMultiple: 1.4,
    couponRate: 2.46,
    durationText: "",
    paymentDate: "2026-08-05",
    startDate: "",
    allocationNote: "",
  });

  const compactDual = parseIssuanceAdvertisement(
    "26越秀租赁MTN001A(绿色),102682949,最终结果1.7%,全场3.1倍,边际倍数1; 26越秀租赁MTN001B(绿色),102682950,最终结果2.46%,全场1.47倍,边际倍数1.4",
    new Date("2026-08-04T09:00:00+08:00"),
  );
  assert.equal(compactDual.items.length, 2);
  assert.equal(compactDual.items[0].securityCode, "102682949");
  assert.equal(compactDual.items[1].securityCode, "102682950");
  assert.equal(compactDual.items[1].couponRate, 2.46);

  const bracketed = parseIssuanceAdvertisement(`【结果-26珠城轨MTN002-F102682259-万一团费】
【规模】5亿元
【期限】10年
【利率】2.24%
明日缴款，感谢支持~`, new Date("2026-06-17T09:00:00"));
  assert.equal(bracketed.items.length, 1);
  assert.equal(bracketed.items[0].shortName, "26珠城轨MTN002");
  assert.equal(bracketed.items[0].securityCode, "F102682259");
  assert.equal(bracketed.items[0].issueScale, 5);
  assert.equal(bracketed.items[0].durationText, "10年");
  assert.equal(bracketed.items[0].couponRate, 2.24);
  assert.equal(bracketed.items[0].paymentDate, "2026-06-18");
});

const metricFirstAdvertisement = `【截标通知】
【边际1.59%，边际2.86倍，全场3.86倍】26苏元禾MTN002A(科创债) ，代码102683475，5.00亿，国企AAA，3年；
【边际1.70%，边际1倍，全场3.26倍】26苏元禾MTN002B(科创债) ，代码102683476，5.00亿，国企AAA，5年；
项目负责人：测试联系人，QT号：1234567890。明天缴款，感谢！`;

test("parses metric-first notices into isolated tranche results and shared payment dates", () => {
  const referenceDate = new Date("2026-09-02T18:00:00+08:00");
  for (const advertisement of [
    metricFirstAdvertisement,
    metricFirstAdvertisement.replace("【截标通知】\n", ""),
    metricFirstAdvertisement.replace("；\n【边际1.70", "; 【边际1.70"),
  ]) {
    const parsed = parseIssuanceAdvertisement(advertisement, referenceDate);
    assert.deepEqual(parsed.items, [
      {
        shortName: "26苏元禾MTN002A", securityCode: "102683475",
        issueScale: 5, durationText: "3年", couponRate: 1.59,
        marginalMultiple: 2.86, fullMarketMultiple: 3.86,
        paymentDate: "2026-09-03", startDate: "", allocationNote: "",
      },
      {
        shortName: "26苏元禾MTN002B", securityCode: "102683476",
        issueScale: 5, durationText: "5年", couponRate: 1.7,
        marginalMultiple: 1, fullMarketMultiple: 3.26,
        paymentDate: "2026-09-03", startDate: "", allocationNote: "",
      },
    ]);
  }
});

test("applies metric-first results by tranche identity even when project order differs", () => {
  const project = normalizeProjectRecord({
    shortName: "26苏元禾MTN002A/B(科创债)",
    venue: "银行间",
    cutoffAt: "2026-09-02T18:00",
    tranches: [
      { shortName: "26苏元禾MTN002B(科创债)", durationText: "5Y", ratioLimit: 10,
        bidLevels: [{ bidRate: 1.68, bidAmount: 0.5 }], valuation: 1.9, pricingRate: 1.91 },
      { shortName: "26苏元禾MTN002A(科创债)", durationText: "3Y", ratioLimit: 10,
        bidLevels: [{ bidRate: 1.56, bidAmount: 0.5 }], valuation: 1.75, pricingRate: 1.76 },
    ],
  });
  const applied = applyIssuanceAdvertisement(project, metricFirstAdvertisement, new Date("2026-09-02T18:00:00+08:00"));
  assert.equal(applied.resultAdvertisement, metricFirstAdvertisement);
  assert.deepEqual(applied.tranches.map((tranche) => ({
    code: tranche.securityCode, rate: tranche.winningRate, scale: tranche.issueScale,
    marginal: tranche.marginalMultiple, full: tranche.fullMarketMultiple,
    amount: tranche.winningAmountWan, status: tranche.resultStatus, paymentDate: tranche.paymentDate,
  })), [
    { code: "102683476", rate: 1.7, scale: 5, marginal: 1, full: 3.26, amount: 5000, status: "中标", paymentDate: "2026-09-03" },
    { code: "102683475", rate: 1.59, scale: 5, marginal: 2.86, full: 3.86, amount: 5000, status: "中标", paymentDate: "2026-09-03" },
  ]);
  assert.equal(applied.tranches[0].pricingRate, project.tranches[0].pricingRate);
  assert.equal(applied.tranches[1].pricingRate, project.tranches[1].pricingRate);
  assert.equal(project.tranches[0].winningRate, null);
});

test("parses a single metric-first result without mistaking multiples for the bond name", () => {
  const parsed = parseIssuanceAdvertisement(
    "【票面1.59%，全场3.86倍，边际2.86倍】26苏元禾MTN002A(科创债)，代码 102683475，5亿，3年；",
  );
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].shortName, "26苏元禾MTN002A");
  assert.equal(parsed.items[0].securityCode, "102683475");
  assert.equal(parsed.items[0].durationText, "3年");
  assert.equal(parsed.items[0].couponRate, 1.59);
  assert.equal(parsed.items[0].marginalMultiple, 2.86);
});

test("shared result footer dates do not override explicit dates or copy tranche-specific fields", () => {
  const parsed = parseIssuanceAdvertisement(`【边际1.59%，全场3.86倍】26苏元禾MTN002A，代码102683475，5亿，3年，缴款日期：9月4日；
【边际1.70%，全场3.26倍】26苏元禾MTN002B，代码102683476，5亿，5年；
边际倍数：1.2倍
明天缴款，感谢！`, new Date("2026-09-02T18:00:00+08:00"));
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].paymentDate, "2026-09-04");
  assert.equal(parsed.items[0].marginalMultiple, null);
  assert.equal(parsed.items[1].paymentDate, "2026-09-03");
  assert.equal(parsed.items[1].marginalMultiple, 1.2);

  const explicitLastDate = parseIssuanceAdvertisement(
    metricFirstAdvertisement.replace("5年；", "5年，缴款日期：9月5日；"),
    new Date("2026-09-02T18:00:00+08:00"),
  );
  assert.equal(explicitLastDate.items[0].paymentDate, "2026-09-03");
  assert.equal(explicitLastDate.items[1].paymentDate, "2026-09-05");

  const trancheSpecificDate = parseIssuanceAdvertisement(
    metricFirstAdvertisement.replace("项目负责人：测试联系人，QT号：1234567890。明天缴款，感谢！", "B品种明天缴款"),
    new Date("2026-09-02T18:00:00+08:00"),
  );
  assert.equal(trancheSpecificDate.items[0].paymentDate, "");
  assert.equal(trancheSpecificDate.items[1].paymentDate, "2026-09-03");
});

test("parses slash-delimited exchange result headers and applies every result field", () => {
  const advertisement = "【26粤海水务01/524962.SZ】发行成功，广东粤海水务投资有限公司2026年面向专业投资者公开发行公司债券（第一期），5亿元，3年期，中证鹏元AAA/AAA，深交所，票面利率1.49%，全场倍数7.42倍，缴款/起息日：8月27日。";
  const referenceDate = new Date("2026-08-23T09:00:00+08:00");
  const parsed = parseIssuanceAdvertisement(advertisement, referenceDate);

  assert.equal(parsed.issuerName, "广东粤海水务投资有限公司");
  assert.deepEqual(parsed.items[0], {
    shortName: "26粤海水务01",
    securityCode: "524962.SZ",
    issueScale: 5,
    fullMarketMultiple: 7.42,
    marginalMultiple: null,
    couponRate: 1.49,
    durationText: "3年期",
    paymentDate: "2026-08-27",
    startDate: "2026-08-27",
    allocationNote: "",
  });

  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26粤海水务01",
    tranches: [{
      shortName: "26粤海水务01",
      durationText: "3年",
      bidLevels: [{ bidRate: 1.75, bidAmount: 1.5 }],
      pricingMode: "综合定价",
      pricingRate: 1.75,
    }],
  }), advertisement, referenceDate);

  assert.equal(project.tranches[0].securityCode, "524962.SZ");
  assert.equal(project.tranches[0].issueScale, 5);
  assert.equal(project.tranches[0].winningRate, 1.49);
  assert.equal(project.tranches[0].fullMarketMultiple, 7.42);
  assert.equal(project.tranches[0].paymentDate, "2026-08-27");
  assert.equal(project.tranches[0].startDate, "2026-08-27");
  assert.equal(project.tranches[0].resultStatus, "未中标");
  assert.equal(project.tranches[0].winningAmountWan, 0);
});

test("applies bracketed result advertisements to update award status", () => {
  const ad = `【结果-26珠城轨MTN002-F102682259-万一团费】
【规模】5亿元
【期限】10年
【利率】2.24%
明日缴款，感谢支持~`;
  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26珠城轨MTN002",
    tranches: [{
      shortName: "26珠城轨MTN002",
      durationText: "10Y",
      bidLevels: [{ bidRate: 2.24, bidAmount: 1 }],
      pricingMode: "综合定价",
      pricingRate: 2.33,
    }],
  }), ad, new Date("2026-06-17T09:00:00"));
  assert.equal(project.tranches[0].resultStatus, "中标");
  assert.equal(project.tranches[0].winningRate, 2.24);
  assert.equal(project.tranches[0].winningAmountWan, 10000);
  assert.equal(project.tranches[0].securityCode, "F102682259");
  assert.equal(project.tranches[0].issueScale, 5);
  assert.equal(project.tranches[0].paymentDate, "2026-06-18");
});

test("applies unnumbered dual-tranche results with display labels to both varieties", () => {
  const ad = `26越秀租赁MTN001A(绿色)，102682949，最终结果1.7%，全场3.1倍，边际倍数1；
26越秀租赁MTN001B(绿色)，102682950，最终结果2.46%，全场1.47倍，边际倍数1.4，
明日配售缴款，感谢金主们的支持！`;
  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26越秀租赁MTN001A/B(绿色)",
    venue: "银行间",
    cutoffAt: "2026-08-04T18:00",
    tranches: [
      {
        shortName: "26越秀租赁MTN001A(绿色)",
        bidRate: 1.7,
        bidAmount: 0.7,
        pricingMode: "综合定价",
        pricingRate: 1.82,
        revenueBp: -5,
      },
      {
        shortName: "26越秀租赁MTN001B(绿色)",
        bidRate: 2.42,
        bidAmount: 1.2,
        pricingMode: "综合定价",
        pricingRate: 2.52,
        revenueBp: 50,
      },
    ],
  }), ad, new Date("2026-08-04T09:00:00+08:00"));

  assert.equal(project.tranches[0].securityCode, "102682949");
  assert.equal(project.tranches[0].winningRate, 1.7);
  assert.equal(project.tranches[0].fullMarketMultiple, 3.1);
  assert.equal(project.tranches[0].marginalMultiple, 1);
  assert.equal(project.tranches[0].resultStatus, "中标");
  assert.equal(project.tranches[1].securityCode, "102682950");
  assert.equal(project.tranches[1].winningRate, 2.46);
  assert.equal(project.tranches[1].fullMarketMultiple, 1.47);
  assert.equal(project.tranches[1].marginalMultiple, 1.4);
  assert.equal(project.tranches[1].paymentDate, "2026-08-05");
  assert.equal(project.tranches[1].resultStatus, "中标");
  assert.equal(
    buildAwardResultText(project),
    `${ad}\n\n表内中标001A 7000万，综合定价至1.82%，营收-5BP\n表内中标001B 1.2亿，综合定价至2.52%，营收50BP`,
  );
});

test("parses comma-separated dual-tranche headers and cleans reallocation separators", () => {
  const ad = `【26越租G1，524935.SZ】
---全部回拨至26越租G2---

【26越租G2，524936.SZ】
发行规模：10亿元
债券期限：5年期
票面利率：1.99%
全场倍数：2.16倍
缴款日期：8月5日`;
  const parsed = parseIssuanceAdvertisement(ad, new Date("2026-08-03T09:00:00+08:00"));

  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].shortName, "26越租G1");
  assert.equal(parsed.items[0].securityCode, "524935.SZ");
  assert.equal(parsed.items[0].allocationNote, "全部回拨至26越租G2");
  assert.equal(parsed.items[1].shortName, "26越租G2");
  assert.equal(parsed.items[1].securityCode, "524936.SZ");
  assert.equal(parsed.items[1].issueScale, 10);
  assert.equal(parsed.items[1].durationText, "5年期");
  assert.equal(parsed.items[1].couponRate, 1.99);
  assert.equal(parsed.items[1].fullMarketMultiple, 2.16);
  assert.equal(parsed.items[1].paymentDate, "2026-08-05");
  assert.equal(parsed.items[1].allocationNote, "");
});

test("reapplying dual-tranche results clears stale reallocation and issue fields", () => {
  const ad = `【26越租G1，524935.SZ】
---全部回拨至26越租G2---

【26越租G2，524936.SZ】
发行规模：10亿元
债券期限：5年期
票面利率：1.99%
全场倍数：2.16倍
缴款日期：8月5日`;
  const staleAllocationNote = "全部回拨至26越租G2---";
  const polluted = normalizeProjectRecord({
    shortName: "26越租G1/G2",
    tranches: [
      {
        shortName: "26越租G1",
        durationText: "3年期",
        securityCode: "524936.SZ",
        issueScale: 10,
        fullMarketMultiple: 2.16,
        marginalMultiple: 1.1,
        winningRate: 1.99,
        winningAmountWan: 1000,
        revenueBp: 4,
        paymentDate: "2026-08-05",
        startDate: "2026-08-04",
        prepaymentNumber: "W2026080300001",
        prepaymentRecordedAt: "2026-08-03T09:00:00.000Z",
        paymentCompleted: true,
        allocationNote: staleAllocationNote,
      },
      {
        shortName: "26越租G2",
        durationText: "5年期",
        allocationNote: staleAllocationNote,
      },
    ],
  });
  const repaired = applyIssuanceAdvertisement(polluted, ad, new Date("2026-08-03T09:00:00+08:00"));

  assert.equal(repaired.tranches[0].securityCode, "524935.SZ");
  assert.equal(repaired.tranches[0].resultStatus, "未中标");
  assert.equal(repaired.tranches[0].issueScale, null);
  assert.equal(repaired.tranches[0].fullMarketMultiple, null);
  assert.equal(repaired.tranches[0].marginalMultiple, null);
  assert.equal(repaired.tranches[0].winningRate, null);
  assert.equal(repaired.tranches[0].winningAmountWan, 0);
  assert.equal(repaired.tranches[0].revenueBp, null);
  assert.equal(repaired.tranches[0].paymentDate, "");
  assert.equal(repaired.tranches[0].startDate, "");
  assert.equal(repaired.tranches[0].prepaymentNumber, "");
  assert.equal(repaired.tranches[0].prepaymentRecordedAt, "");
  assert.equal(repaired.tranches[0].paymentCompleted, false);
  assert.equal(repaired.tranches[0].allocationNote, "全部回拨至26越租G2");

  assert.equal(repaired.tranches[1].securityCode, "524936.SZ");
  assert.equal(repaired.tranches[1].durationText, "5年期");
  assert.equal(repaired.tranches[1].issueScale, 10);
  assert.equal(repaired.tranches[1].winningRate, 1.99);
  assert.equal(repaired.tranches[1].fullMarketMultiple, 2.16);
  assert.equal(repaired.tranches[1].paymentDate, "2026-08-05");
  assert.equal(repaired.tranches[1].allocationNote, "");

  const reapplied = applyIssuanceAdvertisement(repaired, ad, new Date("2026-08-03T09:00:00+08:00"));
  assert.equal(reapplied.tranches[0].allocationNote, "全部回拨至26越租G2");
  assert.equal(reapplied.tranches[1].allocationNote, "");
});

test("applies advertisements and builds own and outsourced award report", () => {
  const ad = "【发行结果】26测试SCP001，代码：012681422，期限179天，规模10亿，票面1.45%，11日缴款";
  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26测试SCP001",
    tranches: [{
      shortName: "26测试SCP001",
      resultStatus: "中标",
      winningAmountWan: 12000,
      pricingMode: "综合定价",
      pricingRate: 1.48,
      revenueBp: 3.5,
      outsourcedBids: [{ managerName: "委外一号", winningAmountWan: 5000, pricingMode: "未综", revenueBp: 99 }],
    }],
  }), ad, new Date("2026-06-11T09:00:00"));

  assert.equal(project.tranches[0].winningRate, 1.45);
  assert.equal(project.tranches[0].paymentDate, "2026-06-11");
  assert.equal(
    buildAwardResultText(project),
    `${ad}\n\n表内中标1.2亿，综合定价至1.48%，营收4BP\n委外一号委外中标5000万，未综`,
  );
});

test("auto-calculates winning amounts from bid positions and marginal multiple", () => {
  const ad = `珠海正方集团有限公司2026年度第一期中期票据
......................................
简称代码：26珠海正方MTN001（102682132.IB）
债券期限：3年
发行规模：6.2亿元
票面利率：2.27%
全场倍数：1.50倍
边际倍数：2倍
起息日期：2026-06-11
缴款日期：2026-06-11
感谢大家的支持！`;
  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26珠海正方MTN001",
    ftpCost: 122.25,
    tranches: [{
      shortName: "26珠海正方MTN001",
      bidRate: 2.27,
      bidAmount: 2.4,
      pricingMode: "未综",
      outsourcedBids: [
        { managerName: "委外一号", bidRate: 2.26, bidAmount: 1 },
        { managerName: "委外二号", bidRate: 2.3, bidAmount: 1 },
      ],
    }],
  }), ad, new Date("2026-06-11T09:00:00"));

  assert.equal(project.tranches[0].marginalMultiple, 2);
  assert.equal(project.tranches[0].resultStatus, "中标");
  assert.equal(project.tranches[0].winningAmountWan, 12000);
  assert.equal(project.tranches[0].revenueBp, 90.36);
  assert.equal(project.tranches[0].outsourcedBids[0].winningAmountWan, 10000);
  assert.equal(project.tranches[0].outsourcedBids[1].winningAmountWan, 0);
  assert.equal(
    buildAwardResultText(project),
    `${ad}\n\n表内中标1.2亿，未综，营收90BP\n委外一号委外中标1亿，未综`,
  );
});

test("sums multiple own bid levels when auto-calculating winning amounts", () => {
  const ad = "【发行结果】26越秀交通MTN003，代码：102681111，期限3年，规模10亿，票面1.80%，边际倍数2倍，11日缴款";
  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26越秀交通MTN003",
    ftpCost: 87,
    tranches: [{
      shortName: "26越秀交通MTN003",
      bidAction: "改标",
      bidLevels: [
        { bidRate: 1.76, bidAmount: 1.2 },
        { bidRate: 1.8, bidAmount: 0.4 },
        { bidRate: 1.82, bidAmount: 0.3 },
      ],
    }],
  }), ad, new Date("2026-06-11T09:00:00"));

  assert.equal(project.tranches[0].winningRate, 1.8);
  assert.equal(project.tranches[0].winningAmountWan, 14000);
  assert.equal(project.tranches[0].resultStatus, "中标");
  assert.equal(project.tranches[0].revenueBp, 81.59);
});

test("maps single base-name result to dual-tranche duration and infers payment date", () => {
  const ad = "【发行结果】26越秀交通MTN003，12亿，5年，边际1.76%，边际1.05倍，全场1.75倍，感谢支持！";
  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26越秀交通MTN003A/B",
    venue: "银行间",
    cutoffAt: "2026-06-11T18:00",
    ftpCost: 172,
    tranches: [
      { shortName: "26越秀交通MTN003A", durationText: "2年", bidRate: 1.6, bidAmount: 1 },
      {
        shortName: "26越秀交通MTN003B",
        durationText: "5年",
        bidRate: 1.76,
        bidAmount: 1.6,
        pricingMode: "综合定价",
        pricingRate: 1.85,
      },
    ],
  }), ad, new Date("2026-06-11T09:00:00"));

  assert.equal(project.tranches[0].winningAmountWan, null);
  assert.equal(project.tranches[0].paymentDate, "");
  assert.equal(project.tranches[1].winningRate, 1.76);
  assert.equal(project.tranches[1].marginalMultiple, 1.05);
  assert.equal(project.tranches[1].winningAmountWan, 15000);
  assert.equal(project.tranches[1].paymentDate, "2026-06-12");
  assert.equal(project.tranches[1].revenueBp, -7.16);
  assert.equal(deriveProjectStatus({ ...project, resultConfirmed: true }, new Date("2026-06-11T09:00:00")), "待缴款");
  assert.equal(
    buildAwardResultText(project),
    `${ad}\n\n表内中标003B 1.5亿，综合定价至1.85%，营收-7BP`,
  );
});

test("omits losing varieties and labels winning exchange K tranche in award report", () => {
  const ad = "广州工业投资控股集团有限公司2026年面向专业投资者公开发行科技创新公司债券（第四期）";
  const project = normalizeProjectRecord({
    shortName: "26工投K4/5",
    resultAdvertisement: ad,
    tranches: [
      {
        shortName: "26工投K4",
        resultStatus: "未中标",
        winningAmountWan: 0,
      },
      {
        shortName: "26工投K5",
        resultStatus: "中标",
        winningAmountWan: 8000,
        pricingMode: "未综",
        revenueBp: 30,
      },
    ],
  });

  assert.equal(
    buildAwardResultText(project),
    `${ad}\n\n表内中标K5 8000万，未综，营收30BP`,
  );
});

test("uses numeric variety suffix for dual award report", () => {
  const project = normalizeProjectRecord({
    shortName: "26测试04/05",
    tranches: [
      {
        shortName: "26测试04",
        resultStatus: "未中标",
        winningAmountWan: 0,
      },
      {
        shortName: "26测试05",
        resultStatus: "中标",
        winningAmountWan: 10000,
        pricingMode: "综合定价",
        pricingRate: 2.01,
        revenueBp: 12,
      },
    ],
  });

  assert.equal(
    buildAwardResultText(project),
    "表内中标05 1亿，综合定价至2.01%，营收12BP",
  );
});

test("caps dual-tranche marginal awards by each tranche scale and ratio", () => {
  const ad = `【结果】
1.26越秀交通MTN003A：规模调整为12亿，票面1.64%，全场2.39倍，边际1倍
2.26越秀交通MTN003B：规模调整为3亿，票面2.29%，全场2.87倍，边际2倍
缴款日期：6月24日`;
  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26越秀交通MTN003A/B",
    tranches: [
      {
        shortName: "26越秀交通MTN003A",
        durationText: "3年",
        suggestedRatio: 20,
        bidRate: 1.64,
        bidAmount: 3,
      },
      {
        shortName: "26越秀交通MTN003B",
        durationText: "10年",
        suggestedRatio: 20,
        bidRate: 2.29,
        bidAmount: 3,
      },
    ],
  }), ad, new Date("2026-06-24T09:00:00"));

  assert.equal(project.tranches[0].issueScale, 12);
  assert.equal(project.tranches[0].winningAmountWan, 24000);
  assert.equal(project.tranches[1].issueScale, 3);
  assert.equal(project.tranches[1].marginalMultiple, 2);
  assert.equal(project.tranches[1].winningAmountWan, 3000);
});

test("uses FTP curve to calculate revenue from tranche duration", () => {
  const ad = "【发行结果】26测试MTN001，代码：102681111，期限3年，规模10亿，票面2.00%，11日缴款";
  const project = applyIssuanceAdvertisement({
    ...normalizeProjectRecord({
    shortName: "26测试MTN001",
    tranches: [{
      shortName: "26测试MTN001",
      durationText: "3年",
      bidRate: 2,
      bidAmount: 1,
    }],
    }),
    ftpCurve: { y3: 1.2 },
  }, ad, new Date("2026-06-11T09:00:00"));

  assert.equal(project.tranches[0].winningAmountWan, 10000);
  assert.equal(project.tranches[0].revenueBp, 67.32);
});

test("defaults same-rate bids to full allocation when no marginal multiple is disclosed", () => {
  const ad = "【截标通知】26南航股SCP012，25亿，210天，票面利率1.43%，明日缴款，感谢支持！";
  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26南航股SCP012",
    tranches: [{
      shortName: "26南航股SCP012",
      durationText: "210天",
      bidRate: 1.43,
      bidAmount: 5,
      resultStatus: "待出结果",
    }],
  }), ad, new Date("2026-06-16T09:00:00"));

  assert.equal(project.tranches[0].winningRate, 1.43);
  assert.equal(project.tranches[0].marginalMultiple, null);
  assert.equal(project.tranches[0].winningAmountWan, 50000);
  assert.equal(project.tranches[0].resultStatus, "中标");
});

test("parses unlabeled result coupon before marginal multiple", () => {
  const ad = "26广州产投SCP006，012681665，1.47%，边际9.5倍，同一档数，感谢支持";
  const parsed = parseIssuanceAdvertisement(ad, new Date("2026-07-06T09:00:00"));
  assert.equal(parsed.items[0].couponRate, 1.47);
  assert.equal(parsed.items[0].marginalMultiple, 9.5);

  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26广州产投SCP006",
    tranches: [{
      shortName: "26广州产投SCP006",
      durationText: "270D",
      bidLevels: [{ bidRate: 1.46, bidAmount: 2.1 }],
      resultStatus: "待出结果",
      pricingMode: "综合定价",
      pricingRate: 1.53,
    }],
  }), ad, new Date("2026-07-06T09:00:00"));

  assert.equal(project.tranches[0].winningRate, 1.47);
  assert.equal(project.tranches[0].winningAmountWan, 21000);
  assert.equal(project.tranches[0].resultStatus, "中标");
});

test("treats empty own bid levels as zero allocation after results arrive", () => {
  const ad = `【结果-26晋经01-282977.SH】
【规模】2.5亿元
【期限】3+2年
【利率】1.98%
【缴款】6月22日`;
  const project = applyIssuanceAdvertisement(normalizeProjectRecord({
    shortName: "26晋经01",
    resultConfirmed: true,
    tranches: [{
      shortName: "26晋经01",
      durationText: "3+2年",
      bidLevels: [{ bidRate: null, bidAmount: null }],
      outsourcedBids: [{ managerName: "华耀证券资管", bidRate: 1.9, bidAmount: 0.2 }],
      pricingMode: "综合定价",
      pricingRate: 2,
    }],
  }), ad, new Date("2026-06-17T09:00:00"));

  assert.equal(project.tranches[0].resultStatus, "未中标");
  assert.equal(project.tranches[0].winningAmountWan, 0);
  assert.equal(project.tranches[0].outsourcedBids[0].winningAmountWan, 2000);
  assert.equal(project.tranches[0].paymentDate, "2026-06-22");
  assert.equal(deriveProjectStatus(project, new Date("2026-06-17T09:00:00")), "待缴款");
});

test("normalizes positive winning amount as won when result status is still pending", () => {
  const project = normalizeProjectRecord({
    shortName: "26测试SCP001",
    tranches: [{
      shortName: "26测试SCP001",
      resultStatus: "待出结果",
      winningRate: 1.43,
      winningAmountWan: 50000,
    }],
  });

  assert.equal(project.tranches[0].resultStatus, "中标");
});

test("keeps manually edited winning amounts during normal saves", () => {
  const project = normalizeProjectRecord({
    shortName: "26测试MTN001",
    tranches: [{
      shortName: "26测试MTN001",
      bidRate: 2.27,
      bidAmount: 1.2,
      winningRate: 2.27,
      winningAmountWan: 8000,
      resultStatus: "中标",
      revenueBp: 45,
    }],
  });

  assert.equal(project.tranches[0].winningAmountWan, 8000);
  assert.equal(project.tranches[0].revenueBp, 45);
});

test("upserts project records without affecting issuers", () => {
  const state = upsertProject({ version: 2, issuers: [{ id: "issuer" }], projects: [] }, { shortName: "项目A" });
  assert.equal(state.issuers.length, 1);
  assert.equal(state.projects.length, 1);
});


test("allows post-result bid corrections while preserving results and payment records", () => {
  for (const status of ["待缴款", "已缴款", "未中标"]) {
    const first = appendBidSubmission({
      shortName: "测试补录",
      tranches: [{ shortName: "测试补录", bidLevels: [{ bidRate: 2.4, bidAmount: 0.5 }] }],
    });
    const draft = normalizeProjectRecord({
      ...first.project, status, resultConfirmed: true,
      finalBidSubmissionId: first.submission.id,
      tranches: [{ ...first.project.tranches[0], resultStatus: status === "未中标" ? "未中标" : "中标",
        winningAmount: 0.3, paymentStatus: status === "已缴款" ? "已缴款" : "待缴款",
        prepaymentNumber: "W2026090800003",
        bidLevels: [{ bidRate: 2.4, bidAmount: 0.5 }, { bidRate: 2.45, bidAmount: 0.2 }] }],
    });
    const corrected = appendBidSubmission(draft);
    assert.deepEqual(corrected.issues, []);
    assert.equal(corrected.submission.sequence, 2);
    assert.equal(corrected.project.resultConfirmed, true);
    assert.equal(corrected.project.status, draft.status);
    assert.deepEqual(corrected.project.tranches, draft.tranches);
    assert.deepEqual(corrected.project.bidSubmissions[0], draft.bidSubmissions[0]);
    assert.equal(corrected.project.finalBidSubmissionId, corrected.submission.id);
    assert.equal(hasUnsubmittedBidChanges(corrected.project), false);
  }
  assert.equal(appendBidSubmission({ status: "已结束" }).submission, null);
});

test("dual upper-limit fill is atomic, repeatable and preserves each tranche's limits", () => {
  const project = normalizeProjectRecord({ issueScale: 20, tranches: [
    { shortName: "26测试A", inquiryHigh: 1.9, suggestedRatio: 20, bidLevels: [{ bidRate: 1.8, bidAmount: 1 }] },
    { shortName: "26测试B", inquiryHigh: 2.2, suggestedRatio: 10, outsourcedBids: [{ managerName: "测试机构", bidRate: 2, bidAmount: 0.5 }] },
  ] });
  const before = structuredClone(project);
  const filled = fillDualBidsAtUpperLimit(project);
  assert.equal(filled.issue, "");
  assert.equal(filled.project.tranches[0].bidLevels.at(-1).bidAmount, 3);
  assert.equal(filled.project.tranches[1].bidLevels.at(-1).bidAmount, 1.5);
  assert.equal(filled.project.tranches[0].bidLevels.at(-1).bidRate, 1.9);
  assert.equal(filled.project.tranches[1].bidLevels.at(-1).bidRate, 2.2);
  assert.deepEqual(fillDualBidsAtUpperLimit(filled.project).project, filled.project);
  assert.deepEqual(project, before);
  assert.deepEqual(appendBidSubmission(filled.project).issues, []);
  for (const patch of [{ inquiryHigh: null }, { suggestedRatio: 0 }, { issueScale: 0 }, { allocationNote: "全部回拨至品种一" }]) {
    const invalid = { ...project, tranches: [project.tranches[0], { ...project.tranches[1], ...patch }] };
    const snapshot = structuredClone(invalid);
    const failed = fillDualBidsAtUpperLimit(invalid);
    assert.match(failed.issue, /品种2/);
    assert.equal(failed.project, undefined);
    assert.deepEqual(invalid, snapshot);
  }
  assert.ok(fillDualBidsAtUpperLimit({ tranches: [project.tranches[0]] }).issue);
});

test("upper-limit fills floor shared and individual scales and retain existing odd-size positions", () => {
  const project = normalizeProjectRecord({ issueScale: 2.7, tranches: [
    { shortName: "测试A", inquiryHigh: 1.9, suggestedRatio: 20 },
    { shortName: "测试B", inquiryHigh: 2.2, suggestedRatio: 20 },
  ] });
  const filled = fillDualBidsAtUpperLimit(project).project;
  assert.deepEqual(filled.tranches.map(t => t.bidLevels[0].bidAmount), [0.5, 0.5]);
  assert.deepEqual(fillDualBidsAtUpperLimit(filled).project, filled);
  const known = { ...project, tranches: [{ ...project.tranches[0], issueScale: 1.8 }, project.tranches[1]] };
  assert.equal(fillBidAtUpperLimit(known, 0).project.tranches[0].bidLevels[0].bidAmount, 0.3);
  const existing = { ...project, tranches: [{ ...project.tranches[0],
    bidLevels: [{ bidRate: 1.8, bidAmount: 0.12 }], outsourcedBids: [{ bidRate: 1.7, bidAmount: 0.04 }],
  }, project.tranches[1]] };
  const result = fillBidAtUpperLimit(existing, 0).project;
  assert.equal(result.tranches[0].bidLevels.at(-1).bidAmount, 0.3);
  assert.equal(result.tranches[0].bidLevels[0].bidAmount, 0.12);
  assert.deepEqual(result.tranches[0].outsourcedBids, existing.tranches[0].outsourcedBids);
  for (const patch of [{ issueScale: 0.4 }, { outsourcedBids: [{ bidAmount: 0.44 }] }]) {
    const invalid = { ...project, tranches: [project.tranches[0], { ...project.tranches[1], ...patch }] };
    const before = structuredClone(invalid);
    const failed = fillDualBidsAtUpperLimit(invalid);
    assert.match(failed.issue, /品种2.*不足1000万元/);
    assert.equal(failed.project, undefined);
    assert.deepEqual(invalid, before);
  }
});

test("upper-limit draft respects existing positions and uses the shared issue scale", () => {
  const project = { issueScale: 10, tranches: [{ inquiryHigh: 1.9, suggestedRatio: 20, bidLevels: [{ bidRate: 1.8, bidAmount: .5 }], outsourcedBids: [{ bidAmount: .3 }] }] };
  const result = fillBidAtUpperLimit(project, 0);
  assert.equal(result.project.tranches[0].bidLevels[1].bidAmount, 1.2);
  assert.equal(result.project.tranches[0].bidLevels[1].bidRate, 1.9);
  assert.deepEqual(fillBidAtUpperLimit(result.project, 0).project, result.project);
  assert.equal(project.tranches[0].bidLevels.length, 1);
  assert.equal(fillBidAtUpperLimit({ ...project, tranches: [project.tranches[0], project.tranches[0]] }, 0).project.tranches[0].bidLevels[1].bidAmount, 1.2);
  assert.ok(fillBidAtUpperLimit({ ...project, tranches: [{ ...project.tranches[0], inquiryHigh: null }] }, 0).issue);
});

test("mutual-allocation bids independently use total scale without inventing actual tranche sizes", () => {
  const project = normalizeProjectRecord({ issueScale: 20, tranches: [
    { shortName: "26测试MTN001A", durationText: "3Y", inquiryHigh: 1.9, suggestedRatio: 20 },
    { shortName: "26测试MTN001B", durationText: "5Y", inquiryHigh: 2.2, suggestedRatio: 20 },
  ] });
  const first = fillBidAtUpperLimit(project, 0);
  const second = fillBidAtUpperLimit(first.project, 1);
  assert.equal(second.issue, "");
  assert.deepEqual(second.project.tranches.map(t => t.bidLevels[0].bidAmount), [4, 4]);
  assert.deepEqual(second.project.tranches.map(t => t.issueScale), [null, null]);
  assert.equal(second.project.issueScale, 20);
  assert.deepEqual(appendBidSubmission(second.project).issues, []);
  const awarded = applyIssuanceAdvertisement(second.project, `【结果】
1.26测试MTN001A：规模调整为8亿，票面1.9%，边际1倍
2.26测试MTN001B：规模调整为12亿，票面2.2%，边际1倍
缴款日期：9月16日`, new Date("2026-09-15T09:00:00"));
  assert.deepEqual(awarded.tranches.map(t => t.winningAmountWan), [16000, 24000]);
  assert.equal(awarded.tranches.reduce((sum, t) => sum + t.winningAmountWan, 0), 40000);
  const known = { ...second.project, tranches: second.project.tranches.map((t, i) => ({ ...t, issueScale: i ? 12 : 8 })) };
  const refilled = fillBidAtUpperLimit(fillBidAtUpperLimit(known, 0).project, 1).project;
  assert.deepEqual(refilled.tranches.map(t => t.bidLevels[0].bidAmount), [1.6, 2.4]);
  assert.deepEqual(refilled.tranches.map(t => t.issueScale), [8, 12]);
  for (const issueScale of [null, 0, -1]) {
    assert.ok(fillBidAtUpperLimit({ ...project, issueScale }, 0).issue);
  }
  for (const issueScale of [0, -1]) {
    assert.ok(fillBidAtUpperLimit({ ...project, tranches: [{ ...project.tranches[0], issueScale }, project.tranches[1]] }, 0).issue);
  }
  for (const instrumentType of ["ABS", "ABN"]) {
    assert.ok(fillBidAtUpperLimit({ ...project, instrumentType }, 0).issue);
  }
  for (const allocationNote of ["全部回拨至品种二", "取消发行"]) {
    assert.ok(fillBidAtUpperLimit({ ...project, tranches: [{ ...project.tranches[0], allocationNote }, project.tranches[1]] }, 0).issue);
  }
  assert.ok(fillBidAtUpperLimit({ ...project, tranches: [{ ...project.tranches[0], suggestedRatio: 0 }, project.tranches[1]] }, 0).issue);
});

test("sorts unsorted bid levels ascending when estimating winning awards and preserves unconfirmed payment dates on strict semantic apply", () => {
  const ad = "【发行结果】26测试MTN009，代码：102689001，期限3年，规模10亿，票面1.80%，边际倍数2倍";
  const baseProject = normalizeProjectRecord({
    shortName: "26测试MTN009",
    venue: "银行间",
    cutoffAt: "2026-06-11T18:00",
    tranches: [{
      shortName: "26测试MTN009",
      durationText: "3年",
      suggestedRatio: 20,
      bidLevels: [
        { bidRate: 1.85, bidAmount: 0.8 },
        { bidRate: 1.80, bidAmount: 1.0 },
        { bidRate: 1.75, bidAmount: 1.5 },
      ],
    }],
  });
  const project = applyIssuanceAdvertisement(baseProject, ad, new Date("2026-06-11T18:30:00+08:00"));
  assert.equal(project.tranches[0].winningAmountWan, 18000);
  assert.equal(project.tranches[0].paymentDate, "2026-06-12");

  const semanticApplied = applySemanticIssuanceResult(baseProject, {
    canApply: true,
    errors: [],
    items: [{
      trancheId: baseProject.tranches[0].id,
      securityCode: "102689001",
      issueScale: 10,
      couponRate: 1.80,
      marginalMultiple: 2,
      paymentDate: "",
    }],
  }, ad);
  assert.equal(semanticApplied.tranches[0].paymentDate, "2026-06-12");
  assert.equal(semanticApplied.tranches[0].paymentDateUnconfirmed, undefined);
  assert.equal(deriveProjectStatus({ ...semanticApplied, resultConfirmed: true }), "待缴款");
  assert.equal(trancheNeedsPayment(semanticApplied.tranches[0]), true);

  const exchangeProject = normalizeProjectRecord({
    ...baseProject,
    venue: "上交所",
    cutoffAt: "2026-06-11T19:00",
  });
  const exchangeApplied = applySemanticIssuanceResult(exchangeProject, {
    canApply: true,
    errors: [],
    items: [{
      trancheId: exchangeProject.tranches[0].id,
      securityCode: "246890.SH",
      issueScale: 10,
      couponRate: 1.80,
      marginalMultiple: 2,
      paymentDate: "",
    }],
  }, ad);
  assert.equal(exchangeApplied.tranches[0].paymentDate, "2026-06-15");
  assert.equal(deriveProjectStatus({ ...exchangeApplied, resultConfirmed: true }), "待缴款");

  const legacyWon = normalizeProjectRecord({
    shortName: "26武创投MTN002(科创债)",
    venue: "银行间",
    cutoffAt: "2026-12-10T18:00",
    status: "已中标",
    resultConfirmed: true,
    tranches: [{ shortName: "26武创投MTN002(科创债)", resultStatus: "中标", winningAmountWan: 17000, paymentDate: "", paymentDateUnconfirmed: true }],
  });
  assert.equal(legacyWon.status, "待缴款");
  assert.equal(legacyWon.tranches[0].paymentDate, "2026-12-11");
  assert.equal(legacyWon.tranches[0].paymentDateUnconfirmed, undefined);
  assert.equal(trancheNeedsPayment(legacyWon.tranches[0]), true);
  assert.equal(deriveProjectStatus(legacyWon), "待缴款");

  const confirmed = applyIssuanceAdvertisement(semanticApplied, `${ad}，缴款日：6月15日`, new Date("2026-06-11T18:30:00+08:00"));
  assert.equal(confirmed.tranches[0].paymentDate, "2026-06-15");
  assert.equal(confirmed.tranches[0].paymentDateUnconfirmed, undefined);
});

test("suggestProjectCutoff skips 簿记管理人 text, picks end time in range, and resolves cross-year nearest date", () => {
  const suggestion = suggestProjectCutoff(
    {
      venue: "银行间",
      sourceText: "簿记管理人：中信证券，簿记时间：1月5日 9:00-17:30，感谢支持！",
    },
    new Date("2026-12-28T10:00:00+08:00"),
  );
  assert.equal(suggestion.cutoffAt, "2027-01-05T17:30");

  const earlyJan = parseIssuanceAdvertisement(
    "【发行结果】26跨年MTN001，代码：102689999，期限3年，规模5亿，票面1.90%，缴款日期：12月31日",
    new Date("2027-01-02T10:00:00+08:00"),
  );
  assert.equal(earlyJan.items[0].paymentDate, "2026-12-31");
});

test("parseIssuanceAdvertisement resolves weekday compound 起息缴款 dates", () => {
  const parsed = parseIssuanceAdvertisement(
    "【截标通知】26粤高速MTN001(并购)，代码102684824.IB，全场3.83倍，最终票面1.65%，下周一起息缴款，感谢支持！",
    new Date("2026-12-04T12:00:00+08:00"),
  );
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].securityCode, "102684824.IB");
  assert.equal(parsed.items[0].fullMarketMultiple, 3.83);
  assert.equal(parsed.items[0].couponRate, 1.65);
  assert.equal(parsed.items[0].paymentDate, "2026-12-07");
  assert.equal(parsed.items[0].startDate, "2026-12-07");
});

test("createProjectRecord expands combined shortName into distinct tranche names", () => {
  const record = createProjectRecord({
    shortName: "26青城15/16",
    shortNames: ["26青城15/16"],
    durationText: "3+3+3/5+5Y",
    durationParts: ["3+3+3Y", "5+5Y"],
    inquiryRanges: [{ low: 1.3, high: 2.3 }],
    venue: "上交所",
  }, null, { opinion: "", suggestion: { trancheSuggestions: [] } });
  assert.deepEqual(record.tranches.map((t) => t.shortName), ["26青城15", "26青城16"]);
  assert.deepEqual(record.tranches.map((t) => t.durationText), ["3+3+3Y", "5+5Y"]);
});

test("fillBidAtUpperLimit floors ABS tranches to 100万元 while preserving ordinary bond 1000万元 precision", () => {
  const absProject = normalizeProjectRecord({
    instrumentType: "ABS",
    issueScale: 6.79,
    tranches: [
      { shortName: "26HX2A1", issueScale: 2.43, inquiryHigh: 2.5, suggestedRatio: 20 },
      { shortName: "26HX2A2", issueScale: 3.2, inquiryHigh: 2.8, suggestedRatio: 20 },
    ],
  });
  assert.equal(fillBidAtUpperLimit(absProject, 0).project.tranches[0].bidLevels[0].bidAmount, 0.48);
  assert.equal(fillBidAtUpperLimit(absProject, 1).project.tranches[1].bidLevels[0].bidAmount, 0.64);

  const tinyAbs = normalizeProjectRecord({
    instrumentType: "ABS",
    tranches: [{ shortName: "26微小A1", issueScale: 0.04, inquiryHigh: 2.5, suggestedRatio: 20 }],
  });
  assert.match(fillBidAtUpperLimit(tinyAbs, 0).issue, /不足100万元/);
});
