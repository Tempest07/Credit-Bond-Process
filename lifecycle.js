import {
  compactSelectedAbsShortNames,
  expandCombinedShortNames,
  floorAbsInvestmentAmount,
  floorInvestmentAmount,
  normalizeGuaranteeInfo,
  normalizeRatingAgency,
  parseUnderwriterNames,
} from "./core.js?v=20261211v5543";
import { isBondSettlementDay, shiftBondBusinessDays } from "./bond-settlement-calendar.js?v=20261211v5543";

const PROJECT_STATUSES = new Set([
  "未投标",
  "已投标",
  "已投标结束",
  "部分中标",
  "已中标",
  "未中标",
  "待缴款",
  "已缴款",
  "已结束",
]);

export const PROJECT_STATUS_OPTIONS = [...PROJECT_STATUSES];
const RESULT_STATUSES = new Set(["部分中标", "已中标", "未中标", "待缴款", "已缴款"]);
const EXCHANGE_VENUES = new Set(["上交所", "深交所", "北交所"]);
const RATE_EPSILON = 0.00001;
const BID_ACTIONS = new Set(["投标", "改标", "参团+投标"]);
export const FTP_TENORS = [
  { key: "m3", label: "3个月", years: 0.25 },
  { key: "m4", label: "4个月", years: 4 / 12 },
  { key: "m6", label: "6个月", years: 0.5 },
  { key: "m9", label: "9个月", years: 0.75 },
  { key: "y1", label: "1年", years: 1 },
  { key: "y2", label: "2年", years: 2 },
  { key: "y3", label: "3年", years: 3 },
  { key: "y4", label: "4年", years: 4 },
  { key: "y5", label: "5年", years: 5 },
  { key: "y7", label: "7年", years: 7 },
  { key: "y10", label: "10年", years: 10 },
];

export function createProjectRecord(project, issuer, generated, input = {}) {
  const now = new Date().toISOString();
  const tranches = buildTranches(project).map(tranche => ({
    ...tranche,
    initialMarketValuation: tranche.marketValuation,
    initialMarketValuationAt: now,
  }));
  const cutoff = input.cutoffAt
    ? {
        cutoffAt: input.cutoffAt,
        cutoffTimeConfirmed: input.cutoffTimeConfirmed,
        cutoffSource: input.cutoffSource,
      }
    : suggestProjectCutoff(project, issuer, input.referenceDate || new Date(), {
        dayMode: input.cutoffDayMode,
      });
  return normalizeProjectRecord({
    id: input.id || crypto.randomUUID(),
    status: input.status || "未投标",
    shortName: project.shortName,
    instrumentType: normalizeInstrumentType(project.instrumentType),
    issuerId: issuer?.id || "",
    issuerName: issuer?.legalName || project.issuerName || "",
    subjectRating: project.subjectRating || issuer?.subjectRating || "",
    ratingAgency: normalizeRatingAgency(project.ratingAgency || issuer?.ratingAgency),
    hiddenRating: project.hiddenRating || issuer?.hiddenRating || "",
    hiddenRatingSource: project.hiddenRatingSource || "",
    hiddenRatingAsOf: project.hiddenRatingAsOf || "",
    branch: project.branch || issuer?.defaultBranch || "",
    venue: project.venue || "",
    offeringType: project.offeringType || "",
    leadUnderwriter: project.leadUnderwriter || "",
    sponsorStatus: project.sponsorStatus || "",
    guaranteeInfo: normalizeGuaranteeInfo(project.guaranteeInfo),
    cutoffAt: cutoff.cutoffAt,
    cutoffTimeConfirmed: cutoff.cutoffTimeConfirmed,
    cutoffSource: cutoff.cutoffSource,
    cutoffHistory: input.cutoffHistory || [],
    opinion: generated?.opinion || "",
    sourceText: project.sourceText || "",
    issueScale: project.issueScale,
    absInfo: normalizeAbsInfo(project.absInfo),
    notes: input.notes || "",
    targetQuoteNote: input.targetQuoteNote ?? "",
    syndicateJoined: input.syndicateJoined,
    paymentReceiptRequired: input.paymentReceiptRequired,
    tranches,
    resultAdvertisement: "",
    comprehensivePricing: false,
    pricingUnit: "万元",
    afterTaxRevenue: null,
    ftpCost: null,
    createdAt: now,
    updatedAt: now,
  });
}

export function normalizeProjectRecord(input = {}) {
  const migratedStatus = input.status === "待投标" ? "未投标"
    : input.status === "已投标待结果" ? "已投标" : input.status;
  const status = PROJECT_STATUSES.has(migratedStatus) ? migratedStatus : "未投标";
  const afterTaxRevenue = numberOrNull(input.afterTaxRevenue);
  const ftpCost = numberOrNull(input.ftpCost);
  const normalized = {
    id: input.id || crypto.randomUUID(),
    status,
    shortName: String(input.shortName || "").trim(),
    instrumentType: normalizeInstrumentType(input.instrumentType),
    issuerId: String(input.issuerId || "").trim(),
    issuerName: String(input.issuerName || "").trim(),
    subjectRating: String(input.subjectRating || "").trim().toUpperCase(),
    ratingAgency: normalizeRatingAgency(input.ratingAgency),
    hiddenRating: String(input.hiddenRating || "").trim().toUpperCase(),
    hiddenRatingSource: String(input.hiddenRatingSource || "").trim(),
    hiddenRatingAsOf: String(input.hiddenRatingAsOf || "").trim(),
    branch: String(input.branch || "").trim(),
    venue: String(input.venue || "").trim(),
    offeringType: ["公募", "私募"].includes(input.offeringType) ? input.offeringType : "",
    leadUnderwriter: String(input.leadUnderwriter || "").trim(),
    sponsorStatus: String(input.sponsorStatus || "").trim(),
    guaranteeInfo: normalizeGuaranteeInfo(input.guaranteeInfo),
    cutoffAt: String(input.cutoffAt || "").trim(),
    cutoffTimeConfirmed: input.cutoffTimeConfirmed === undefined ? Boolean(input.cutoffAt) : Boolean(input.cutoffTimeConfirmed),
    cutoffSource: String(input.cutoffSource || "").trim(),
    cutoffHistory: Array.isArray(input.cutoffHistory) ? input.cutoffHistory.map(normalizeCutoffHistoryItem) : [],
    opinion: String(input.opinion || "").trim(),
    sourceText: String(input.sourceText || "").trim(),
    issueScale: numberOrNull(input.issueScale),
    absInfo: normalizeAbsInfo(input.absInfo),
    notes: String(input.notes || "").trim(),
    targetQuoteNote: String(input.targetQuoteNote ?? "").replace(/\r\n?/g, "\n").trim(),
    tranches: Array.isArray(input.tranches) && input.tranches.length
      ? input.tranches.map(normalizeTranche)
      : [normalizeTranche({ shortName: input.shortName })],
    bidSubmissions: Array.isArray(input.bidSubmissions)
      ? input.bidSubmissions.map(normalizeBidSubmission)
      : [],
    finalBidSubmissionId: String(input.finalBidSubmissionId || "").trim(),
    resultAdvertisement: String(input.resultAdvertisement || "").trim(),
    resultConfirmed: Boolean(input.resultConfirmed || ["部分中标", "已中标", "未中标", "待缴款", "已缴款"].includes(status)),
    comprehensivePricing: Boolean(input.comprehensivePricing),
    pricingUnit: ["万元", "亿元", "元"].includes(input.pricingUnit) ? input.pricingUnit : "万元",
    afterTaxRevenue,
    ftpCost,
    netIncome: Number.isFinite(afterTaxRevenue) && Number.isFinite(ftpCost)
      ? round(afterTaxRevenue - ftpCost, 6)
      : null,
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: input.updatedAt || new Date().toISOString(),
  };
  // Keep this optional so loading legacy projects does not invent participation.
  if (typeof input.syndicateJoined === "boolean") normalized.syndicateJoined = input.syndicateJoined;
  if (typeof input.paymentReceiptRequired === "boolean") normalized.paymentReceiptRequired = input.paymentReceiptRequired;
  if (normalized.instrumentType) {
    normalized.shortName = compactSelectedAbsShortNames(normalized.absInfo.tranches, normalized.shortName);
  }
  if (!normalized.bidSubmissions.length && status === "已投标") {
    const legacyTranches = snapshotBidSubmissionTranches(normalized, false);
    if (legacyTranches.length) {
      normalized.bidSubmissions = [normalizeBidSubmission({
        id: `legacy-${normalized.id}`,
        sequence: 1,
        submittedAt: input.updatedAt || input.createdAt || "",
        tranches: legacyTranches,
      })];
    }
  }
  if (!normalized.resultConfirmed) {
    if (status === "已投标结束" && (
      !normalized.finalBidSubmissionId
      || normalized.finalBidSubmissionId !== normalized.bidSubmissions.at(-1)?.id
      || hasUnsubmittedBidChanges(normalized)
    )) normalized.status = "已投标";
    if (normalized.status !== "已投标结束") normalized.finalBidSubmissionId = "";
  }
  return fillMissingDefaultPaymentDates(normalized);
}

export function isExternalInterbankProject(project) {
  return project?.venue === "银行间" && project?.sponsorStatus === "非我行主承";
}

export function upsertProject(state, input) {
  const project = normalizeProjectRecord({ ...input, updatedAt: new Date().toISOString() });
  const projects = [...(state.projects || [])];
  const index = projects.findIndex((item) => item.id === project.id);
  if (index >= 0) projects[index] = project;
  else projects.unshift(project);
  return { ...state, projects, updatedAt: new Date().toISOString() };
}

export function removeProject(state, id) {
  return {
    ...state,
    projects: (state.projects || []).filter((project) => project.id !== id),
    updatedAt: new Date().toISOString(),
  };
}

export function applyGuidancePricing(project, guidancePrices = []) {
  const prices = (Array.isArray(guidancePrices) ? guidancePrices : [guidancePrices])
    .map(numberOrNull);
  if (!prices.some(Number.isFinite)) return project;

  const normalized = normalizeProjectRecord(project);
  let changed = false;
  const tranches = normalized.tranches.map((tranche, index) => {
    const pricingRate = numberOrNull(prices[index]);
    if (!Number.isFinite(pricingRate) || Number.isFinite(numberOrNull(tranche.pricingRate))) return tranche;
    changed = true;
    return {
      ...tranche,
      pricingMode: "综合定价",
      pricingRate,
    };
  });

  return changed ? normalizeProjectRecord({ ...normalized, tranches }) : project;
}

export function deriveProjectStatus(project, referenceDate = new Date()) {
  const tranches = project.tranches || [];
  const date = referenceDateKey(referenceDate);
  if (project.status === "已结束") return "已结束";
  if (!project.resultConfirmed) {
    if (project.status === "已投标结束") return "已投标结束";
    return ["已投标", "已投标待结果"].includes(project.status) ? "已投标" : "未投标";
  }
  if (!tranches.length) return project.status || "已投标";
  const results = tranches.map((tranche) => tranche.resultStatus);
  const notWonCount = results.filter((status) => status === "未中标").length;
  const winningTranches = tranches.filter(isWinningTranche);
  if (winningTranches.length && winningTranches.every((tranche) => tranche.paymentCompleted)) return "已缴款";
  if (winningTranches.some((tranche) => trancheNeedsPayment(tranche, date))) return "待缴款";
  if (winningTranches.length && notWonCount && winningTranches.length < tranches.length) return "部分中标";
  if (winningTranches.length === tranches.length) return "已中标";
  if (notWonCount && notWonCount === tranches.length) return "未中标";
  return project.status === "已投标结束" ? "已投标结束" : "已投标";
}

export function projectMatchesStatusFilter(project, filter) {
  const status = project.status === "已投标待结果" ? "已投标"
    : project.status === "待投标" ? "未投标" : project.status;
  const hasResult = project.resultConfirmed || RESULT_STATUSES.has(status);
  if (!filter || filter === "all") return true;
  if (filter === "toBid") return status === "未投标" && !hasResult;
  if (filter === "bidding") return status === "已投标" && !hasResult;
  if (filter === "bidFinal") return status === "已投标结束" && !hasResult;
  if (filter === "resulted") return status !== "已结束" && Boolean(hasResult);
  return status === filter;
}

export function trancheNeedsPayment(tranche, referenceDate = new Date()) {
  return isWinningTranche(tranche)
    && Boolean(tranche.paymentDate)
    && !tranche.paymentCompleted;
}

export function projectMatchesDateFilter(project, date) {
  if (!date) return true;
  if (project.cutoffAt?.slice(0, 10) === date) return true;
  if (!project.resultConfirmed || project.status === "未中标") return false;
  return (project.tranches || []).some((tranche) =>
    tranche.paymentDate === date && trancheNeedsPayment(tranche, date),
  );
}

export function buildPrepaymentNumber(suffix, referenceDate = new Date()) {
  const digits = String(suffix ?? "").trim();
  if (!/^\d{3}$/.test(digits)) return "";
  const date = referenceDateKey(referenceDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "";
  return `W${date.replace(/-/g, "")}00${digits}`;
}

export function dashboardCounts(projects = [], now = new Date()) {
  const date = localDate(now);
  const duePaymentProjects = projects.filter((project) =>
    project.resultConfirmed && project.tranches?.some((tranche) => trancheNeedsPayment(tranche, date)),
  );
  return {
    all: projects.length,
    dueToday: projects.filter((project) => ["未投标", "待投标"].includes(project.status) && project.cutoffAt?.slice(0, 10) === date).length,
    toBid: projects.filter((project) => ["未投标", "待投标"].includes(project.status)).length,
    awaitingResult: projects.filter((project) => projectMatchesStatusFilter(project, "bidding") || projectMatchesStatusFilter(project, "bidFinal")).length,
    bidding: projects.filter((project) => projectMatchesStatusFilter(project, "bidding")).length,
    bidFinal: projects.filter((project) => projectMatchesStatusFilter(project, "bidFinal")).length,
    resulted: projects.filter((project) => projectMatchesStatusFilter(project, "resulted")).length,
    won: projects.filter((project) => ["部分中标", "已中标", "待缴款", "已缴款"].includes(project.status)).length,
    notWon: projects.filter((project) => project.status === "未中标").length,
    duePayment: duePaymentProjects.length,
    paymentToday: projects.filter((project) =>
      project.resultConfirmed
      && project.tranches?.some((tranche) => tranche.paymentDate === date && trancheNeedsPayment(tranche)),
    ).length,
  };
}

function isWinningTranche(tranche = {}) {
  return tranche.resultStatus === "中标"
    || positiveNumber(tranche.winningAmountWan)
    || tranche.outsourcedBids?.some((bid) => positiveNumber(bid.winningAmountWan));
}

function fillMissingDefaultPaymentDates(project) {
  if (!project.cutoffAt) return project;
  const paymentDate = inferDefaultPaymentDate(project, project.cutoffAt);
  if (!paymentDate) return project;
  let changed = false;
  const tranches = project.tranches.map((tranche) => {
    if (!isWinningTranche(tranche) || tranche.paymentDate || tranche.paymentCompleted || tranche.paymentDateUnconfirmed) return tranche;
    changed = true;
    return { ...tranche, paymentDate };
  });
  return changed ? { ...project, tranches } : project;
}

export function suggestProjectCutoff(project = {}, issuer = null, referenceDate = new Date(), options = {}) {
  const venue = String(project.venue || "");
  const defaultTime = EXCHANGE_VENUES.has(venue) ? "19:00" : "18:00";
  const dayMode = ["today", "next-business-day"].includes(options.dayMode) ? options.dayMode : "auto";
  if (dayMode === "auto") {
    const explicit = parseExplicitCutoff(project.sourceText || "", referenceDate, defaultTime);
    if (explicit) {
      return {
        cutoffAt: explicit,
        cutoffTimeConfirmed: true,
        cutoffSource: "项目简表",
      };
    }

    const structuredDate = normalizeCutoffDate(
      project.subscribeDate || project.bookDate || project.absInfo?.bookDate,
    );
    if (structuredDate) {
      return {
        cutoffAt: `${structuredDate}T${defaultTime}`,
        cutoffTimeConfirmed: true,
        cutoffSource: "簿记日期",
      };
    }
  }

  const date = smartCutoffDate(referenceDate, defaultTime, dayMode);
  const isPrivateInterbank = venue === "银行间" && issuer?.enterpriseType === "民营企业";
  const venueKnown = venue === "银行间" || EXCHANGE_VENUES.has(venue);
  return {
    cutoffAt: `${localDate(date)}T${defaultTime}`,
    cutoffTimeConfirmed: venueKnown && !isPrivateInterbank,
    cutoffSource: dayMode === "today"
      ? "新增时选择今天"
      : dayMode === "next-business-day"
        ? "新增时选择下一工作日"
        : EXCHANGE_VENUES.has(venue)
          ? "交易所默认19:00"
          : venue === "银行间"
            ? "银行间默认18:00"
            : "默认18:00，场所待确认",
  };
}

export function resolveNewProjectCutoff(project = {}, issuer = null, referenceDate = new Date(), options = {}) {
  const existing = options.existingProject;
  const dayMode = ["today", "next-business-day"].includes(options.dayMode) ? options.dayMode : "auto";
  // Updating a known project must preview its saved deadline, not a new-project default.
  if (dayMode === "auto" && existing?.cutoffAt) {
    return {
      cutoffAt: existing.cutoffAt,
      cutoffTimeConfirmed: existing.cutoffTimeConfirmed,
      cutoffSource: existing.cutoffSource,
      cutoffHistory: existing.cutoffHistory || [],
    };
  }
  const suggestion = suggestProjectCutoff(project, issuer, referenceDate, { dayMode });
  const cutoffHistory = existing
    ? updateProjectCutoff(existing, suggestion.cutoffAt, suggestion.cutoffSource, suggestion.cutoffTimeConfirmed).cutoffHistory
    : [];
  return { ...suggestion, cutoffHistory };
}

export function updateProjectCutoff(project, cutoffAt, reason = "手工调整", confirmed = true) {
  const previous = String(project.cutoffAt || "").trim();
  const next = String(cutoffAt || "").trim();
  const history = [...(project.cutoffHistory || [])];
  if (previous && next && previous !== next) {
    history.push({
      from: previous,
      to: next,
      reason,
      changedAt: new Date().toISOString(),
    });
  }
  return normalizeProjectRecord({
    ...project,
    cutoffAt: next,
    cutoffTimeConfirmed: confirmed,
    cutoffSource: reason,
    cutoffHistory: history,
  });
}

export function buildBidResultSummary(project) {
  return buildAwardResultText(project);
}

export function buildBidPositionText(project) {
  const dual = (project.tranches || []).length > 1;
  const lines = [];
  for (const tranche of project.tranches || []) {
    lines.push(formatBidLine(project, tranche, null, dual));
    for (const outsourced of tranche.outsourcedBids || []) {
      lines.push(formatBidLine(project, tranche, outsourced, dual));
    }
  }
  return lines.filter(Boolean).join("\n");
}

export function resolveBidAction(project = {}, tranche = {}, hasPreviousSubmission = false) {
  if (BID_ACTIONS.has(tranche.bidAction)) return tranche.bidAction;
  if (hasPreviousSubmission) return "改标";
  const hasOutsourcedBid = (tranche.outsourcedBids || []).some(hasCompleteOutsourcedBid);
  if (hasOutsourcedBid || (project.venue === "银行间" && project.sponsorStatus === "非我行主承")) {
    return "参团+投标";
  }
  return "投标";
}

export function validateBidSubmission(input = {}) {
  return validateNormalizedBidSubmission(normalizeProjectRecord(input));
}

function validateNormalizedBidSubmission(project) {
  const issues = [];
  let completePositionCount = 0;

  project.tranches.forEach((tranche, trancheIndex) => {
    const name = tranche.shortName || `品种${trancheIndex + 1}`;
    (tranche.bidLevels || []).forEach((level, levelIndex) => {
      const hasRate = Number.isFinite(numberOrNull(level.bidRate));
      const amount = numberOrNull(level.bidAmount);
      const hasAmount = Number.isFinite(amount) && amount > 0;
      if (hasRate && hasAmount) completePositionCount += 1;
      else if (hasRate || Number.isFinite(amount)) issues.push(`${name}表内标位${levelIndex + 1}的利率或金额未填完整。`);
    });
    (tranche.outsourcedBids || []).forEach((bid, bidIndex) => {
      const managerName = String(bid.managerName || "").trim();
      const hasRate = Number.isFinite(numberOrNull(bid.bidRate));
      const amount = numberOrNull(bid.bidAmount);
      const hasAmount = Number.isFinite(amount) && amount > 0;
      const hasAnyValue = Boolean(managerName) || hasRate || Number.isFinite(amount);
      if (managerName && hasRate && hasAmount) completePositionCount += 1;
      else if (hasAnyValue) issues.push(`${name}委外标位${bidIndex + 1}的机构、利率或金额未填完整。`);
    });
  });

  if (!completePositionCount && !issues.length) issues.push("请先填写至少一个完整标位。");
  return { valid: issues.length === 0, issues, completePositionCount };
}

export function appendBidSubmission(input = {}, submittedAt = new Date().toISOString()) {
  const project = normalizeProjectRecord(input);
  if (project.status === "已结束") {
    return { project, submission: null, issues: ["已终止的项目不能继续提交标位。"] };
  }
  const validation = validateBidSubmission(project);
  if (!validation.valid) return { project, submission: null, issues: validation.issues };

  const previousSubmissions = project.bidSubmissions || [];
  const hasPreviousSubmission = previousSubmissions.length > 0;
  const tranches = snapshotBidSubmissionTranches(project, hasPreviousSubmission);
  const submission = normalizeBidSubmission({
    id: crypto.randomUUID(),
    sequence: previousSubmissions.length + 1,
    submittedAt,
    tranches,
  });
  return {
    project: normalizeProjectRecord({
      ...project,
      status: project.resultConfirmed ? project.status : "已投标",
      finalBidSubmissionId: project.resultConfirmed ? submission.id : "",
      resultConfirmed: project.resultConfirmed,
      bidSubmissions: [...previousSubmissions, submission],
    }),
    submission,
    issues: [],
  };
}

export function hasUnsubmittedBidChanges(project = {}) {
  const latest = project.bidSubmissions?.at(-1);
  if (!latest) return true;
  // Compare submitted business terms, not result fields or newly generated IDs.
  // Resolve AUTO as it was for the latest round, not as a prospective next round.
  const current = snapshotBidSubmissionTranches(project, latest.sequence > 1);
  const terms = (tranches) => tranches.map((tranche) => ({
    trancheId: tranche.trancheId,
    shortName: tranche.shortName,
    durationText: tranche.durationText,
    suggestedRatio: tranche.suggestedRatio,
    bidAction: tranche.bidAction,
    bidLevels: (tranche.bidLevels || []).map(({ bidRate, bidAmount }) => ({ bidRate, bidAmount })),
    outsourcedBids: (tranche.outsourcedBids || []).map(({ managerName, bidRate, bidAmount }) => ({ managerName, bidRate, bidAmount })),
  }));
  return !validateNormalizedBidSubmission(project).valid || JSON.stringify(terms(current)) !== JSON.stringify(terms(latest.tranches));
}

export function finalizeProjectBid(input = {}) {
  const project = normalizeProjectRecord(input);
  if (project.status !== "已投标" || project.resultConfirmed) {
    return { project, issues: ["只有尚未出结果的已投标项目可以确认最终标位。"] };
  }
  const latest = project.bidSubmissions.at(-1);
  if (!latest || hasUnsubmittedBidChanges(project)) {
    return { project, issues: ["当前标位尚未提交，请先提交本次标位，再确认最终标位。"] };
  }
  return {
    project: normalizeProjectRecord({ ...project, status: "已投标结束", finalBidSubmissionId: latest.id }),
    issues: [],
  };
}

export function reopenProjectBid(input = {}) {
  const project = normalizeProjectRecord(input);
  if (project.status !== "已投标结束" || project.resultConfirmed) {
    return { project, issues: ["只有尚未出结果的已投标结束项目可以恢复改标。"] };
  }
  return { project: normalizeProjectRecord({ ...project, status: "已投标", finalBidSubmissionId: "" }), issues: [] };
}

export function projectCardBidSummary(project = {}) {
  if (["未投标", "待投标", "已结束", "已缴款"].includes(project.status)) return null;
  if (project.resultConfirmed && deriveProjectStatus(project) === "已缴款") return null;
  const latest = project.bidSubmissions?.at(-1);
  // Older resulted projects can predate submission history; label these as records,
  // never as a particular submitted round or as newly confirmed final bids.
  const recordedTranches = latest?.tranches
    || (project.resultConfirmed ? snapshotBidSubmissionTranches(project) : []);
  const tranches = recordedTranches.flatMap((tranche) => {
    const positions = [
      ...(tranche.bidLevels || []).filter(hasCompleteBidLevel).map(bid => ({ ...bid, label: "表内" })),
      ...(tranche.outsourcedBids || []).filter(hasCompleteOutsourcedBid).map(bid => ({ ...bid, label: `委外 · ${bid.managerName}` })),
    ].map(({ label, bidRate, bidAmount }) => ({ label, rate: `${formatNumber(bidRate)}%`, amount: `${formatNumber(bidAmount)}亿` }));
    return positions.length ? [{ shortName: tranche.shortName || project.shortName || "未命名品种", duration: formatDuration(tranche.durationText), positions }] : [];
  });
  if (!tranches.length) return null;
  return {
    sequence: latest?.sequence || null,
    isFinal: Boolean(latest && latest.id === project.finalBidSubmissionId),
    hasDraftChanges: Boolean(latest && !project.resultConfirmed && hasUnsubmittedBidChanges(project)),
    tranches,
  };
}

export function buildAwardResultText(project) {
  const lines = [];
  const tranches = project.tranches || [];
  for (const tranche of tranches) {
    const variety = formatAwardVarietyLabel(tranche, tranches);
    if (positiveNumber(tranche.winningAmountWan)) {
      lines.push(`表内中标${variety}${formatWanAmount(tranche.winningAmountWan)}，${formatPricing(tranche.pricingMode, tranche.pricingRate)}，营收${formatBp(tranche.revenueBp)}`);
    }
    for (const outsourced of tranche.outsourcedBids || []) {
      if (positiveNumber(outsourced.winningAmountWan)) {
        const prefix = outsourced.managerName ? `${outsourced.managerName}委外` : "委外";
        lines.push(`${prefix}中标${variety}${formatWanAmount(outsourced.winningAmountWan)}，${formatPricing(outsourced.pricingMode, outsourced.pricingRate)}`);
      }
    }
  }
  const report = lines.join("\n");
  return project.resultAdvertisement
    ? `${project.resultAdvertisement.trim()}${report ? `\n\n${report}` : ""}`
    : report;
}

function formatAwardVarietyLabel(tranche, tranches = []) {
  const populated = tranches.filter((item) => String(item?.shortName || item?.durationText || "").trim());
  if (populated.length <= 1) return "";
  const label = extractAwardVarietyLabel(tranche?.shortName, populated);
  return label ? `${label} ` : "";
}

function extractAwardVarietyLabel(shortName, tranches = []) {
  const value = normalizeAwardShortName(shortName);
  if (!value) return "";
  const scienceTech = value.match(/K\d+$/);
  if (scienceTech) return scienceTech[0];

  const serialLetter = value.match(/(\d{2,}[A-Z])$/)?.[1];
  if (serialLetter) return serialLetter;

  const serial = value.match(/(\d{2,})$/)?.[1];
  if (serial) {
    const hasLetterVariant = tranches.some((item) => {
      const sibling = normalizeAwardShortName(item?.shortName);
      return sibling !== value && new RegExp(`${serial}[A-Z]$`).test(sibling);
    });
    return hasLetterVariant ? "" : serial;
  }

  const letter = value.match(/[A-Z]$/);
  return letter ? letter[0] : "";
}

function normalizeAwardShortName(shortName = "") {
  return String(shortName || "")
    .trim()
    .replace(/[（(][^）)]{1,30}[）)]$/, "")
    .replace(/\s+/g, "")
    .toUpperCase();
}

export function applyIssuanceAdvertisement(project, advertisement, referenceDate = new Date()) {
  const parsed = parseIssuanceAdvertisement(advertisement, referenceDate);
  return applyParsedIssuanceResult(project, parsed, advertisement, referenceDate, false);
}

export function applySemanticIssuanceResult(project, recognition, advertisement) {
  if (!recognition?.canApply || recognition.errors?.length || !recognition.items?.length) throw new Error("识别结果尚未通过校验。");
  const ids = recognition.items.map((item) => item.trancheId);
  if (new Set(ids).size !== ids.length || ids.some((id) => !project.tranches.some((t) => t.id === id))) throw new Error("项目品种已变化，请重新识别。");
  return applyParsedIssuanceResult(project, recognition, advertisement, new Date(), true);
}

function applyParsedIssuanceResult(project, parsed, advertisement, referenceDate, strict) {
  const next = {
    ...normalizeProjectRecord({ ...project, resultAdvertisement: advertisement }),
    ftpCurve: project.ftpCurve,
  };
  if (!next.issuerName && parsed.issuerName) next.issuerName = parsed.issuerName;
  next.tranches = next.tranches.map((tranche, index) => {
    const match = strict ? (parsed.items.find((item) => item.trancheId === tranche.id) || {})
      : findAdvertisementMatch(next.tranches, tranche, index, parsed.items);
    const matched = Object.keys(match).length > 0;
    if (strict && !matched) return tranche;
    const fullyReallocated = /全部回拨|^取消发行(?:[：:]|$)/.test(match.allocationNote || "");
    const allocationNote = matched
      ? (match.allocationNote || (/全部回拨|^取消发行(?:[：:]|$)/.test(tranche.allocationNote) ? "" : tranche.allocationNote))
      : tranche.allocationNote;
    const resolvedShortName = strict && match.shortName && (
      expandCombinedShortNames(tranche.shortName).some((name) => name.toUpperCase() === match.shortName.toUpperCase())
      || (expandCombinedShortNames(next.shortName).length === next.tranches.length
        && next.tranches.every((item) => item.shortName === next.tranches[0]?.shortName))
    ) ? match.shortName : tranche.shortName;
    const awarded = applyAutoAward(normalizeTranche({
      ...tranche,
      shortName: resolvedShortName,
      securityCode: match.securityCode || tranche.securityCode,
      durationText: match.durationText || tranche.durationText,
      issueScale: fullyReallocated ? null : match.issueScale ?? tranche.issueScale,
      fullMarketMultiple: fullyReallocated ? null : match.fullMarketMultiple ?? tranche.fullMarketMultiple,
      marginalMultiple: fullyReallocated ? null : match.marginalMultiple ?? tranche.marginalMultiple,
      winningRate: fullyReallocated ? null : match.couponRate ?? tranche.winningRate,
      winningAmountWan: fullyReallocated ? 0 : tranche.winningAmountWan,
      revenueBp: fullyReallocated ? null : tranche.revenueBp,
      paymentDate: fullyReallocated ? "" : match.paymentDate || tranche.paymentDate,
      paymentDateUnconfirmed: fullyReallocated
        ? false
        : match.paymentDate
          ? false
          : strict
            ? !tranche.paymentDate
            : Boolean(tranche.paymentDateUnconfirmed),
      startDate: fullyReallocated ? "" : match.startDate || tranche.startDate,
      prepaymentNumber: fullyReallocated ? "" : tranche.prepaymentNumber,
      prepaymentRecordedAt: fullyReallocated ? "" : tranche.prepaymentRecordedAt,
      paymentCompleted: fullyReallocated ? false : tranche.paymentCompleted,
      allocationNote,
    }), next);
    if (!strict && !awarded.paymentDate && isWinningTranche(awarded)) {
      awarded.paymentDate = inferDefaultPaymentDate(next, referenceDate);
    }
    return awarded;
  });
  return next;
}

export function parseIssuanceAdvertisement(text, referenceDate = new Date()) {
  // Canonicalize metric-first rows before splitting; keep the original notice in the project.
  const normalized = String(text || "").replace(/\r\n?/g, "\n").trim()
    .replace(
      /(【(?:边际(?:利率|倍数)?|票面(?:利率)?|全场(?:倍数)?)[^】\n]+】)\s*((?!20\d{2}年)\d{2}[^\s，,；;：:【】\n]{2,64})\s*([，,：:])/g,
      "$2$3$1，",
    );
  const headers = [...normalized.matchAll(/【([^】]+)】/g)]
    .filter((header) => isAdvertisementBlockHeader(header[1]));
  const items = [];
  if (headers.length) {
    headers.forEach((header, index) => {
      const block = normalized.slice(header.index, headers[index + 1]?.index ?? normalized.length);
      items.push(...parseAdvertisementBlockItems(block, header[1], referenceDate));
    });
  } else if (normalized) {
    items.push(...parseAdvertisementBlockItems(normalized, "", referenceDate));
  }
  return { issuerName: parseIssuerName(normalized), items };
}

function parseAdvertisementBlockItems(block, headerText, referenceDate) {
  const numberedRows = splitNumberedAdvertisementRows(block);
  if (numberedRows.length > 1) {
    return numberedRows.map((itemBlock) => parseAdvertisementBlock(itemBlock, headerText, referenceDate));
  }
  const { rows: unnumberedRows, sharedDateText } = splitUnnumberedAdvertisementRows(block);
  if (unnumberedRows.length > 1) {
    const paymentDate = parseLabeledDate(sharedDateText, "缴款", referenceDate);
    const startDate = parseLabeledDate(sharedDateText, "起息", referenceDate);
    return unnumberedRows.map((itemBlock) => {
      const item = parseAdvertisementBlock(itemBlock, headerText, referenceDate);
      return { ...item, paymentDate: item.paymentDate || paymentDate, startDate: item.startDate || startDate };
    });
  }
  return [parseAdvertisementBlock(block, headerText, referenceDate)];
}

function splitNumberedAdvertisementRows(block) {
  const lines = String(block || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const rowIndexes = [];
  lines.forEach((line, index) => {
    if (/^(?:\d+[.、．)]|[（(]\d+[）)])\s*[0-9]{2}\S+/.test(line)) {
      rowIndexes.push(index);
    }
  });
  if (rowIndexes.length <= 1) return [];

  const leadingSharedLines = lines.slice(0, rowIndexes[0]);
  const trailingSharedStart = rowIndexes.at(-1) + 1;
  const trailingSharedLines = lines.slice(trailingSharedStart);
  return rowIndexes.map((lineIndex, index) => {
    const nextIndex = rowIndexes[index + 1] ?? trailingSharedStart;
    const rowLines = lines.slice(lineIndex, nextIndex);
    const rowText = rowLines.join("\n").replace(/^(?:\d+[.、．)]|[（(]\d+[）)])\s*/, "");
    return [rowText, ...leadingSharedLines, ...trailingSharedLines].join("\n");
  });
}

function splitUnnumberedAdvertisementRows(block) {
  const lines = String(block || "")
    .replace(/[；;]\s*(?=(?!20\d{2}年)\d{2}[^\n，,；;：:]{2,64}\s*[，,：:])/g, (separator) => `${separator}\n`)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const rowIndexes = [];
  lines.forEach((line, index) => {
    if (isUnnumberedAdvertisementRowStart(line)) rowIndexes.push(index);
  });
  if (rowIndexes.length <= 1) return { rows: [], sharedDateText: "" };

  // Share standalone closing date clauses, not the last tranche's other fields.
  const sharedDateClauses = [];
  for (let index = rowIndexes.at(-1) + 1; index < lines.length; index += 1) {
    lines[index] = lines[index].replace(
      /(^|[。；;])\s*((?:今天|今日|明天|明日)(?:配售)?(?:缴款|起息))(?=[，,。；;！!\s]|$)/g,
      (_, boundary, clause) => {
        sharedDateClauses.push(clause);
        return boundary;
      },
    );
  }

  const rows = rowIndexes.map((lineIndex, index) => {
    const nextIndex = rowIndexes[index + 1] ?? lines.length;
    return lines.slice(lineIndex, nextIndex).join("\n");
  });
  return { rows, sharedDateText: sharedDateClauses.join("\n") };
}

function isUnnumberedAdvertisementRowStart(line = "") {
  const text = String(line || "").trim();
  if (!/^(?!20\d{2}年)\d{2}[^\s，,；;：:\n]{2,64}\s*[，,：:]/.test(text)) return false;
  return /(?:最终结果|发行结果|发行规模|票面(?:利率)?|全场(?:倍数)?|边际(?:倍数)?|全部回拨|[，,]\s*[A-Z]?\d{6,9}(?:\.[A-Z]{2})?)/i.test(text);
}

function isAdvertisementBlockHeader(value = "") {
  const text = String(value || "").trim();
  if (!text) return false;
  if (/^(?:规模|发行规模|期限|债券期限|利率|票面|票面利率|全场|全场倍数|边际|边际倍数|起息|起息日期|缴款|缴款日期|代码|简称|简称代码)$/i.test(text)) {
    return false;
  }
  return /^(?:发行结果|结果|截标通知|簿记结果)/.test(text)
    || /^\d{2}\S+/.test(text);
}

function normalizeInstrumentType(value = "") {
  const text = String(value || "").trim().toUpperCase();
  if (text === "ABS" || text === "ABN") return text;
  return "";
}

function normalizeAbsInfo(input = {}) {
  const creditApprovalId = String(input.creditApprovalId || "").trim();
  const hasLegacyCreditSnapshot = !creditApprovalId && Boolean(
    String(input.creditApprovalText || "").trim()
    || Number.isFinite(numberOrNull(input.approvalAmount))
    || Number.isFinite(numberOrNull(input.approvalRatio))
    || String(input.approvalTermText || "").trim()
  );
  return {
    planName: String(input.planName || "").trim(),
    totalScale: numberOrNull(input.totalScale),
    bookDate: String(input.bookDate || "").trim(),
    selectedClass: String(input.selectedClass || "").trim(),
    underlyingAsset: String(input.underlyingAsset || "").trim(),
    creditEnhancementType: String(input.creditEnhancementType || "").trim(),
    creditEnhancementParty: String(input.creditEnhancementParty || "").trim(),
    creditEnhancementIssuerId: String(input.creditEnhancementIssuerId || "").trim(),
    creditApprovalId,
    creditApprovalCode: String(input.creditApprovalCode || "").trim(),
    creditApprovalScopeType: String(input.creditApprovalScopeType || "").trim(),
    creditApprovalScopeName: String(input.creditApprovalScopeName || "").trim(),
    creditApprovalNo: String(input.creditApprovalNo || "").trim(),
    creditApprovalLevel: String(input.creditApprovalLevel || "").trim(),
    creditApprovalSource: String(input.creditApprovalSource || (hasLegacyCreditSnapshot ? "legacy-snapshot" : "")).trim(),
    creditApprovalText: String(input.creditApprovalText || "").trim(),
    approvalAmount: numberOrNull(input.approvalAmount),
    approvalRatio: numberOrNull(input.approvalRatio),
    approvalTermText: String(input.approvalTermText || "").trim(),
    applicationAmount: numberOrNull(input.applicationAmount),
    recommendedAmount: numberOrNull(input.recommendedAmount),
    source: String(input.source || "").trim(),
    tranches: Array.isArray(input.tranches) ? input.tranches.map(normalizeAbsLayer) : [],
  };
}

function normalizeAbsLayer(input = {}) {
  return {
    id: input.id || crypto.randomUUID(),
    className: String(input.className || input.trancheLevel || input.absClassName || "").trim(),
    shortName: String(input.shortName || "").trim(),
    securityId: String(input.securityId || input.securityCode || "").trim(),
    scale: numberOrNull(input.scale ?? input.actualScale ?? input.issueScale ?? input.planScale),
    sharePct: numberOrNull(input.sharePct),
    expectedMaturityDate: String(input.expectedMaturityDate || "").trim(),
    expectedTerm: String(input.expectedTerm || input.tenor || input.durationText || "").trim(),
    debtRating: String(input.debtRating || "").trim().toUpperCase(),
    debtRatingAgency: normalizeRatingAgency(input.debtRatingAgency),
    inquiryLow: numberOrNull(input.inquiryLow),
    inquiryHigh: numberOrNull(input.inquiryHigh),
    applicationAmount: numberOrNull(input.applicationAmount),
    recommendedAmount: numberOrNull(input.recommendedAmount),
    selected: Boolean(input.selected),
  };
}

function buildTranches(project) {
  if (normalizeInstrumentType(project.instrumentType)) {
    const absInfo = normalizeAbsInfo(project.absInfo);
    const selectedLayers = absInfo.tranches.filter((layer) => layer.selected);
    const layers = selectedLayers.length
      ? selectedLayers
      : absInfo.tranches.filter((layer) => !/(次级|劣后|夹层)/.test(`${layer.className} ${layer.shortName}`));
    const uniqueLayers = uniqueAbsLayers(layers.length ? layers : absInfo.tranches);
    if (uniqueLayers.length) {
      return uniqueLayers.map((layer, index) => normalizeTranche({
        shortName: layer.shortName || layer.className || project.shortName,
        durationText: layer.expectedTerm || layer.expectedMaturityDate || "",
        inquiryLow: layer.inquiryLow,
        inquiryHigh: layer.inquiryHigh,
        suggestedRatio: project.suggestedRatios?.[index] ?? project.suggestedRatio ?? absInfo.approvalRatio,
        issueScale: layer.scale,
        securityCode: layer.securityId,
        absClassName: layer.className,
        sharePct: layer.sharePct,
        expectedMaturityDate: layer.expectedMaturityDate,
        debtRating: layer.debtRating,
        debtRatingAgency: layer.debtRatingAgency,
      }));
    }
  }
  const rawNames = project.shortNames?.length ? project.shortNames : [project.shortName];
  const expandedNames = rawNames.flatMap((name) => expandCombinedShortNames(name)).filter(Boolean);
  const fallbackCombined = expandCombinedShortNames(project.shortName);
  const names = expandedNames.length > 1
    ? expandedNames
    : fallbackCombined.length > 1
      ? fallbackCombined
      : rawNames;
  const durations = project.durationParts?.length ? project.durationParts : [project.durationText];
  const ranges = project.inquiryRanges?.length
    ? project.inquiryRanges
    : [{ low: project.inquiryLow, high: project.inquiryHigh }];
  const pricingRows = Array.isArray(project.tranchePricing) ? project.tranchePricing : [];
  const valuations = Array.isArray(project.valuations) && project.valuations.length
    ? project.valuations
    : [project.valuation];
  const guidancePrices = Array.isArray(project.guidancePrices) && project.guidancePrices.length
    ? project.guidancePrices
    : [project.guidancePrice];
  const count = Math.max(names.length, durations.length, ranges.length, pricingRows.length, valuations.length, guidancePrices.length, 1);
  return Array.from({ length: count }, (_, index) => {
    const pricingRow = pricingRows[index] || {};
    const marketValuation = Object.prototype.hasOwnProperty.call(pricingRow, "marketValuation")
      ? numberOrNull(pricingRow.marketValuation)
      : numberOrNull(valuations[index]);
    const pricingRate = Object.prototype.hasOwnProperty.call(pricingRow, "guidancePrice")
      ? numberOrNull(pricingRow.guidancePrice)
      : numberOrNull(guidancePrices[index]);
    return normalizeTranche({
      shortName: pricingRow.shortName || names[index] || names[0] || project.shortName,
      durationText: pricingRow.durationText || durations[index] || "",
      inquiryLow: ranges[index]?.low,
      inquiryHigh: ranges[index]?.high,
      suggestedRatio: project.suggestedRatios?.[index] ?? project.suggestedRatio,
      marketValuation,
      pricingMode: Number.isFinite(pricingRate) ? "综合定价" : "未综",
      pricingRate,
    });
  });
}

function uniqueAbsLayers(layers = []) {
  const seen = new Set();
  const result = [];
  for (const layer of layers) {
    const key = `${layer.className}|${layer.shortName}|${layer.securityId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(layer);
  }
  return result;
}

function normalizeTranche(input = {}) {
  const legacyWinningAmount = numberOrNull(input.winningAmount);
  const bidLevels = normalizeBidLevels(input);
  const primaryBid = bidLevels.find(hasAnyBidLevelValue) || {};
  const winningAmountWan = numberOrNull(input.winningAmountWan) ?? (Number.isFinite(legacyWinningAmount) ? legacyWinningAmount * 10000 : null);
  const inputResultStatus = ["待出结果", "中标", "未中标"].includes(input.resultStatus) ? input.resultStatus : "待出结果";
  const resultStatus = inputResultStatus === "待出结果" && positiveNumber(winningAmountWan)
    ? "中标"
    : inputResultStatus;
  const prepaymentNumber = normalizePrepaymentNumber(input.prepaymentNumber);
  return {
    id: input.id || crypto.randomUUID(),
    shortName: String(input.shortName || "").trim(),
    durationText: String(input.durationText || "").trim(),
    inquiryLow: numberOrNull(input.inquiryLow),
    inquiryHigh: numberOrNull(input.inquiryHigh),
    suggestedRatio: numberOrNull(input.suggestedRatio),
    marketValuation: numberOrNull(input.marketValuation),
    ...(Object.prototype.hasOwnProperty.call(input, "initialMarketValuation") ? {
      initialMarketValuation: numberOrNull(input.initialMarketValuation),
      initialMarketValuationAt: String(input.initialMarketValuationAt || "").trim(),
    } : {}),
    bidAction: BID_ACTIONS.has(input.bidAction) ? input.bidAction : "",
    bidLevels,
    bidRate: numberOrNull(primaryBid.bidRate),
    bidAmount: numberOrNull(primaryBid.bidAmount),
    resultStatus,
    winningRate: numberOrNull(input.winningRate),
    winningAmountWan,
    pricingMode: ["综合定价", "未综"].includes(input.pricingMode) ? input.pricingMode : "未综",
    pricingRate: numberOrNull(input.pricingRate),
    revenueBp: numberOrNull(input.revenueBp),
    outsourcedBids: Array.isArray(input.outsourcedBids) ? input.outsourcedBids.map(normalizeOutsourcedBid) : [],
    securityCode: String(input.securityCode || "").trim(),
    issueScale: numberOrNull(input.issueScale),
    absClassName: String(input.absClassName || input.className || "").trim(),
    sharePct: numberOrNull(input.sharePct),
    expectedMaturityDate: String(input.expectedMaturityDate || "").trim(),
    debtRating: String(input.debtRating || "").trim().toUpperCase(),
    debtRatingAgency: normalizeRatingAgency(input.debtRatingAgency),
    fullMarketMultiple: numberOrNull(input.fullMarketMultiple),
    marginalMultiple: numberOrNull(input.marginalMultiple),
    paymentDate: String(input.paymentDate || "").trim(),
    ...(Boolean(input.paymentDateUnconfirmed) && !String(input.paymentDate || "").trim() ? { paymentDateUnconfirmed: true } : {}),
    prepaymentNumber,
    prepaymentRecordedAt: prepaymentNumber ? String(input.prepaymentRecordedAt || "").trim() : "",
    startDate: String(input.startDate || "").trim(),
    allocationNote: String(input.allocationNote || "").trim(),
    paymentCompleted: Boolean(input.paymentCompleted),
  };
}

function normalizePrepaymentNumber(value = "") {
  const normalized = String(value || "").trim().toUpperCase().replace(/\s+/g, "");
  return /^W\d{13}$/.test(normalized) ? normalized : "";
}

function normalizeBidLevels(input = {}) {
  const source = Array.isArray(input.bidLevels) && input.bidLevels.length
    ? input.bidLevels
    : [];
  const levels = source.map(normalizeBidLevel);
  const legacyRate = numberOrNull(input.bidRate);
  const legacyAmount = numberOrNull(input.bidAmount);
  if (!levels.some(hasAnyBidLevelValue) && (Number.isFinite(legacyRate) || Number.isFinite(legacyAmount))) {
    levels.push(normalizeBidLevel({ bidRate: legacyRate, bidAmount: legacyAmount }));
  }
  return levels.length ? levels : [normalizeBidLevel({})];
}

function normalizeBidLevel(input = {}) {
  return {
    id: input.id || crypto.randomUUID(),
    bidRate: numberOrNull(input.bidRate),
    bidAmount: numberOrNull(input.bidAmount),
  };
}

function normalizeCutoffHistoryItem(input = {}) {
  return {
    from: String(input.from || "").trim(),
    to: String(input.to || "").trim(),
    reason: String(input.reason || "").trim(),
    changedAt: input.changedAt || new Date().toISOString(),
  };
}

function normalizeOutsourcedBid(input = {}) {
  return {
    id: input.id || crypto.randomUUID(),
    managerName: String(input.managerName || "").trim(),
    bidRate: numberOrNull(input.bidRate),
    bidAmount: numberOrNull(input.bidAmount),
    winningAmountWan: numberOrNull(input.winningAmountWan),
    pricingMode: ["综合定价", "未综"].includes(input.pricingMode) ? input.pricingMode : "未综",
    pricingRate: numberOrNull(input.pricingRate),
  };
}

function normalizeBidSubmission(input = {}, index = 0) {
  const sequence = Number.parseInt(input.sequence, 10);
  return {
    id: input.id || crypto.randomUUID(),
    sequence: Number.isInteger(sequence) && sequence > 0 ? sequence : index + 1,
    submittedAt: String(input.submittedAt || "").trim(),
    tranches: Array.isArray(input.tranches) ? input.tranches.map(normalizeBidSubmissionTranche) : [],
  };
}

function normalizeBidSubmissionTranche(input = {}) {
  return {
    trancheId: String(input.trancheId || input.id || "").trim(),
    shortName: String(input.shortName || "").trim(),
    durationText: String(input.durationText || "").trim(),
    suggestedRatio: numberOrNull(input.suggestedRatio),
    bidAction: BID_ACTIONS.has(input.bidAction) ? input.bidAction : "投标",
    bidLevels: Array.isArray(input.bidLevels)
      ? input.bidLevels.map(normalizeBidLevel).filter(hasCompleteBidLevel)
      : [],
    outsourcedBids: Array.isArray(input.outsourcedBids)
      ? input.outsourcedBids.map(normalizeOutsourcedBid).filter(hasCompleteOutsourcedBid)
      : [],
  };
}

function snapshotBidLevel(input = {}) {
  return {
    id: input.id || crypto.randomUUID(),
    bidRate: numberOrNull(input.bidRate),
    bidAmount: numberOrNull(input.bidAmount),
  };
}

function snapshotOutsourcedBid(input = {}) {
  return {
    id: input.id || crypto.randomUUID(),
    managerName: String(input.managerName || "").trim(),
    bidRate: numberOrNull(input.bidRate),
    bidAmount: numberOrNull(input.bidAmount),
  };
}

function snapshotBidSubmissionTranches(project = {}, hasPreviousSubmission = false) {
  return (project.tranches || []).flatMap((tranche) => {
    const bidLevels = ownBidLevels(tranche).map(snapshotBidLevel);
    const outsourcedBids = (tranche.outsourcedBids || [])
      .filter(hasCompleteOutsourcedBid)
      .map(snapshotOutsourcedBid);
    if (!bidLevels.length && !outsourcedBids.length) return [];
    return [{
      trancheId: tranche.id,
      shortName: tranche.shortName,
      durationText: tranche.durationText,
      suggestedRatio: tranche.suggestedRatio,
      bidAction: resolveBidAction(project, tranche, hasPreviousSubmission),
      bidLevels,
      outsourcedBids,
    }];
  });
}

function formatBidLine(project, tranche, participation, dual) {
  const isOutsourced = Boolean(participation);
  const bidLevels = isOutsourced ? [participation].filter(hasCompleteBidLevel) : ownBidLevels(tranche);
  if (!bidLevels.length) return "";
  const prefix = formatBidPrefix(project, tranche, participation);
  const duration = dual && tranche.durationText ? `，${formatDuration(tranche.durationText)}期` : "";
  const bids = bidLevels
    .map((bid) => `${formatPercent(bid.bidRate)}投${formatNumber(bid.bidAmount)}亿`)
    .join("，");
  const ratio = formatBidRatio(tranche, dual, !isOutsourced && bidLevels.length > 1);
  const underwriter = shouldShowUnderwriter(project, tranche, isOutsourced)
    ? `，主承${formatBidUnderwriter(project.leadUnderwriter)}`
    : "";
  return `${prefix}${tranche.shortName || project.shortName}${duration}，${bids}${ratio}${underwriter}`;
}

function formatBidUnderwriter(value = "") {
  const names = parseUnderwriterNames(value);
  return names[0] || "【待补主承】";
}

function formatBidPrefix(project, tranche, participation) {
  if (participation) {
    return `【委外投标${participation.managerName ? `：${participation.managerName}` : ""}】`;
  }
  const action = resolveBidAction(project, tranche, Boolean(project.bidSubmissions?.length));
  return `【${action}】`;
}

function formatBidRatio(tranche, dual, aggregate) {
  const prefix = aggregate ? "合计不超" : "不超";
  const duration = dual && tranche.durationText ? `${formatDuration(tranche.durationText)}期的` : "";
  const ratio = Number.isFinite(numberOrNull(tranche.suggestedRatio))
    ? `${formatNumber(tranche.suggestedRatio)}%`
    : "【待补比例】";
  return `，${prefix}${duration}${ratio}`;
}

function shouldShowUnderwriter(project, tranche, isOutsourced) {
  return !isOutsourced
    && project.venue === "银行间"
    && project.sponsorStatus === "非我行主承";
}

function ownBidLevels(tranche = {}) {
  const source = Array.isArray(tranche.bidLevels) && tranche.bidLevels.length
    ? tranche.bidLevels
    : [{ bidRate: tranche.bidRate, bidAmount: tranche.bidAmount }];
  const levels = source.map(normalizeBidLevel).filter(hasCompleteBidLevel);
  if (levels.length) return levels;
  const legacyLevel = normalizeBidLevel({ bidRate: tranche.bidRate, bidAmount: tranche.bidAmount });
  return hasCompleteBidLevel(legacyLevel) ? [legacyLevel] : [];
}

function hasCompleteBidLevel(level = {}) {
  const rate = numberOrNull(level.bidRate);
  const amount = numberOrNull(level.bidAmount);
  return Number.isFinite(rate) && Number.isFinite(amount) && amount > 0;
}

function hasCompleteOutsourcedBid(bid = {}) {
  return Boolean(String(bid.managerName || "").trim()) && hasCompleteBidLevel(bid);
}

function hasAnyBidLevelValue(level = {}) {
  return Number.isFinite(numberOrNull(level.bidRate)) || Number.isFinite(numberOrNull(level.bidAmount));
}

function findAdvertisementMatch(tranches, tranche, index, items = []) {
  const trancheShortName = advertisementShortNameKey(tranche.shortName);
  const exact = items.find((item) => item.shortName && advertisementShortNameKey(item.shortName) === trancheShortName);
  if (exact) return exact;

  const trancheSecurityCode = String(tranche.securityCode || "").trim().toUpperCase();
  const codeMatch = trancheSecurityCode
    ? items.find((item) => String(item.securityCode || "").trim().toUpperCase() === trancheSecurityCode)
    : null;
  if (codeMatch) return codeMatch;

  const single = items.length === 1 ? items[0] : null;
  if (single) {
    const singleShortName = advertisementShortNameKey(single.shortName);
    const shortNameMatches = !singleShortName || singleShortName === advertisementShortNameKey(stripVarietySuffix(tranche.shortName));
    const singleDuration = durationMatchKey(single.durationText);
    if (singleDuration) {
      if (shortNameMatches && singleDuration === durationMatchKey(tranche.durationText)) return single;
      if (tranches.length > 1 && shortNameMatches) return {};
    }
    if (tranches.length === 1 && shortNameMatches) return single;
  }

  const positional = items[index];
  if (!positional) return {};
  const positionalShortName = advertisementShortNameKey(positional.shortName);
  return !positionalShortName || positionalShortName === trancheShortName ? positional : {};
}

function advertisementShortNameKey(value = "") {
  return String(value || "")
    .trim()
    .replace(/[，,；;].*$/, "")
    .replace(/[（(][^）)]{1,30}[）)]$/, "")
    .replace(/\s+/g, "")
    .toUpperCase();
}

function stripVarietySuffix(shortName) {
  return String(shortName || "").trim().replace(/((?:SCP|CP|MTN|PPN)\d{3})[A-Z]$/i, "$1");
}

function durationMatchKey(value) {
  return String(value || "").replace(/\s+/g, "").replace(/期$/, "").toUpperCase();
}

function parseAdvertisementBlock(block, headerText, referenceDate) {
  const headerParts = headerText.trim().split(/[／/|，,；;\s]+/).filter(Boolean);
  const labeledShortName = block.match(/简称(?:代码)?[：:\s]*([^\s（(，,]+)/)?.[1] || "";
  const bodyShortName = extractAdvertisementShortName(headerText, block);
  const shortName = headerParts.find((part) => /^\d{2}\S+/.test(part) && !isAdvertisementSecurityCode(part)) || labeledShortName || bodyShortName;
  const securityCode = headerParts.find((part) => /^[A-Z]?\d{6,9}(?:\.[A-Z]{2})?$/.test(part))
    || extractAdvertisementSecurityCode(headerText)
    || block.match(/简称(?:代码)?[：:][^\n（(]*[（(]\s*([0-9]{6,9}(?:\.[A-Z]{2})?)/i)?.[1]
    || block.match(/代码[：:\s]*([A-Z]?\d{6,9}(?:\.[A-Z]{2})?)(?!\d)/i)?.[1]
    || block.match(/(?:^|\n)\s*(?!20\d{2}年)\d{2}[^\n，,；;：:]{2,64}[，,]\s*([A-Z]?\d{6,9}(?:\.[A-Z]{2})?)(?=\s*[，,；;\n]|$)/i)?.[1]
    || "";
  const issueScale = numberFrom(block, /(?:发行)?规模(?:调整为|调整至|为|[】：:，,\s])*(?:不超过|约|合计)?\s*(\d+(?:\.\d+)?)\s*亿/)
    ?? numberFrom(block, /(?:^|[，,\s])(\d+(?:\.\d+)?)\s*亿(?:元)?(?=[，,\s]|$)/);
  const fullMarketMultiple = numberFrom(block, /全场倍数[：:，,\s]*(\d+(?:\.\d+)?)\s*倍/)
    ?? numberFrom(block, /全场[：:，,\s]*(\d+(?:\.\d+)?)\s*倍/);
  const marginalMultiple = numberFrom(block, /(?:边际倍数|边际)[：:，,\s]*(\d+(?:\.\d+)?)\s*(?:倍|(?=[，,；;。\n]|$))/);
  const couponRate = numberFrom(block, /(?:票面利率|票面)[】：:，,\s]*(\d+(?:\.\d+)?)\s*%/)
    ?? numberFrom(block, /(?:边际利率|边际)[】：:，,\s]*(\d+(?:\.\d+)?)\s*%/)
    ?? numberFrom(block, /(?:^|[\n【\s])利率[】：:，,\s]*(\d+(?:\.\d+)?)\s*%/)
    ?? inferUnlabeledCouponRate(block);
  const durationText = block.match(/(?:债券)?期限[】：:，,\s]*([^，,\n]+?)(?=\s*[，,]?\s*(?:【|规模|发行规模|票面|利率|全场倍数|缴款|$))/)?.[1]?.trim()
    || block.match(/(?:^|[，,\s])(\d+(?:\.\d+)?\s*(?:D|天|日|M|月|Y|年)(?:期)?)(?=[，,；;。\s]|$)/i)?.[1]?.replace(/\s+/g, "").trim()
    || "";
  const allocationNote = extractAllocationNote(block);
  return {
    shortName,
    securityCode,
    issueScale,
    fullMarketMultiple,
    marginalMultiple,
    couponRate,
    durationText,
    paymentDate: parseLabeledDate(block, "缴款", referenceDate),
    startDate: parseLabeledDate(block, "起息", referenceDate),
    allocationNote,
  };
}

function extractAllocationNote(block = "") {
  if (!String(block).includes("全部回拨")) return "";
  const note = String(block).match(/全部回拨(?:至[^\n，,]*)?/)?.[0] || "全部回拨";
  return note.replace(/[-—–_=\s]+$/g, "").trim();
}

function isAdvertisementSecurityCode(value = "") {
  return /^[A-Z]?\d{6,9}(?:\.[A-Z]{2})?$/i.test(String(value || "").trim());
}

function extractAdvertisementShortName(headerText, block) {
  const source = `${headerText}\n${block}`;
  const explicit = source.match(/(?:简称(?:代码)?|债券简称)[：:\s]*([0-9]{2}[A-Za-z0-9\u4e00-\u9fa5]+(?:SCP|CP|MTN|PPN)?\d*[A-Z]?)/i)?.[1];
  if (explicit) return explicit;
  const resultHeader = headerText.match(/(?:结果|发行结果|截标通知)[-_：:\s]*([0-9]{2}[A-Za-z0-9\u4e00-\u9fa5]+(?:SCP|CP|MTN|PPN)?\d*[A-Z]?)/i)?.[1];
  if (resultHeader) return resultHeader;
  return source.match(/([0-9]{2}[A-Za-z0-9\u4e00-\u9fa5]+(?:SCP|CP|MTN|PPN)?\d*[A-Z]?)/i)?.[1] || "";
}

function inferUnlabeledCouponRate(block = "") {
  const text = String(block || "");
  if (!/(?:发行结果|结果|截标通知|簿记结果|缴款|边际|全场|感谢支持)/.test(text)) return null;

  for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*%/g)) {
    const value = Number(match[1]);
    const index = match.index || 0;
    const before = text.slice(Math.max(0, index - 12), index);
    const after = text.slice(index + match[0].length, index + match[0].length + 12);
    if (!Number.isFinite(value) || value <= 0 || value > 15) continue;
    if (/[-~至—–]\s*$/.test(before) || /^\s*[-~至—–]/.test(after)) continue;
    if (/(?:区间|询价|下限|上限|不超|不超过|比例|占比|建议|投资比例)$/.test(before.trim())) continue;
    if (/^\s*(?:投|不超|不超过|比例|占比)/.test(after)) continue;
    return value;
  }

  return null;
}

function extractAdvertisementSecurityCode(headerText) {
  return headerText.match(/(?:^|[-_／/|，,；;\s])([A-Z]?\d{6,9}(?:\.[A-Z]{2})?)(?=$|[-_／/|，,；;\s])/i)?.[1] || "";
}

function applyAutoAward(tranche, project = {}) {
  const next = { ...tranche };
  const forcedNoIssue = /全部回拨|^取消发行(?:[：:]|$)/.test(next.allocationNote);
  const estimatedOwn = forcedNoIssue
    ? 0
    : estimateOwnWinningAmountWan(next);

  if (estimatedOwn !== null) {
    next.winningAmountWan = estimatedOwn;
    next.resultStatus = estimatedOwn > 0 ? "中标" : "未中标";
    const ftpCost = resolveFtpCost(project, next);
    if (estimatedOwn > 0 && Number.isFinite(numberOrNull(next.winningRate)) && Number.isFinite(ftpCost)) {
      next.revenueBp = calculateRevenueBp(next.winningRate, ftpCost);
    }
  }

  next.outsourcedBids = (next.outsourcedBids || []).map((outsourced) => {
    const estimatedOutsourced = forcedNoIssue
      ? 0
      : estimateWinningAmountWan(outsourced.bidRate, outsourced.bidAmount, next.winningRate, next.marginalMultiple);
    if (estimatedOutsourced === null) return outsourced;
    return {
      ...outsourced,
      winningAmountWan: estimatedOutsourced,
      pricingMode: next.pricingMode,
      pricingRate: next.pricingRate,
    };
  });

  return next;
}

function estimateOwnWinningAmountWan(tranche) {
  const levels = ownBidLevels(tranche);
  if (!levels.length) {
    return tranche.resultStatus === "待出结果" && Number.isFinite(numberOrNull(tranche.winningRate)) ? 0 : null;
  }
  const estimated = estimateWinningLevelsWan(levels, tranche.winningRate, tranche.marginalMultiple, trancheAwardCapWan(tranche));
  return estimated === null ? null : roundToNearest(estimated, 1000);
}

function estimateWinningAmountWan(bidRate, bidAmountYi, couponRate, marginalMultiple) {
  const rate = numberOrNull(bidRate);
  const amountYi = numberOrNull(bidAmountYi);
  const coupon = numberOrNull(couponRate);
  if (!Number.isFinite(rate) || !Number.isFinite(amountYi) || amountYi <= 0 || !Number.isFinite(coupon)) return null;
  if (rate - coupon > RATE_EPSILON) return 0;
  const isMarginal = Math.abs(rate - coupon) <= RATE_EPSILON;
  const marginal = numberOrNull(marginalMultiple);
  const divisor = isMarginal && Number.isFinite(marginal) && marginal > 0
    ? marginal
    : 1;
  return round((amountYi / divisor) * 10000, 2);
}

function estimateWinningLevelsWan(levels = [], couponRate, marginalMultiple, capWan = null) {
  const coupon = numberOrNull(couponRate);
  if (!Number.isFinite(coupon)) return null;
  const parsed = [];
  for (const level of levels) {
    const rate = numberOrNull(level.bidRate);
    const amountYi = numberOrNull(level.bidAmount);
    if (!Number.isFinite(rate) || !Number.isFinite(amountYi) || amountYi <= 0) return null;
    parsed.push({ rate, amountYi });
  }
  parsed.sort((left, right) => left.rate - right.rate);
  const cap = numberOrNull(capWan);
  let remainingCap = Number.isFinite(cap) && cap > 0 ? cap : Infinity;
  let total = 0;
  for (const { rate, amountYi } of parsed) {
    if (rate - coupon > RATE_EPSILON) continue;
    if (remainingCap <= 0) continue;

    const requestedWan = amountYi * 10000;
    const cappedWan = Math.min(requestedWan, remainingCap);
    const isMarginal = Math.abs(rate - coupon) <= RATE_EPSILON;
    const marginal = numberOrNull(marginalMultiple);
    const divisor = isMarginal && Number.isFinite(marginal) && marginal > 0
      ? marginal
      : 1;
    total += cappedWan / divisor;
    remainingCap -= cappedWan;
  }
  return round(total, 2);
}

function trancheAwardCapWan(tranche = {}) {
  const issueScale = numberOrNull(tranche.issueScale);
  const ratio = numberOrNull(tranche.suggestedRatio);
  if (!Number.isFinite(issueScale) || issueScale <= 0 || !Number.isFinite(ratio) || ratio <= 0) return null;
  return round(issueScale * 10000 * ratio / 100, 2);
}

export function calculateFtpForDuration(durationText, ftpCurve = {}) {
  const years = durationYearsForFtp(durationText);
  if (!Number.isFinite(years)) return null;
  const target = Math.min(Math.max(years, FTP_TENORS[0].years), FTP_TENORS.at(-1).years);
  const exact = FTP_TENORS.find((tenor) => Math.abs(tenor.years - target) < 0.000001);
  if (exact) return normalizeFtpRatePercent(ftpCurve[exact.key]);

  const upperIndex = FTP_TENORS.findIndex((tenor) => tenor.years > target);
  if (upperIndex <= 0) return null;
  const lower = FTP_TENORS[upperIndex - 1];
  const upper = FTP_TENORS[upperIndex];
  const lowerValue = normalizeFtpRatePercent(ftpCurve[lower.key]);
  const upperValue = normalizeFtpRatePercent(ftpCurve[upper.key]);
  if (!Number.isFinite(lowerValue) || !Number.isFinite(upperValue)) return null;
  const weight = (target - lower.years) / (upper.years - lower.years);
  return round(lowerValue + (upperValue - lowerValue) * weight, 4);
}

function resolveFtpCost(project, tranche) {
  const curveFtp = calculateFtpForDuration(tranche.durationText, project.ftpCurve);
  return Number.isFinite(curveFtp) ? curveFtp : normalizeFtpRatePercent(project.ftpCost);
}

function calculateRevenueBp(winningRate, ftpCost) {
  return round(numberOrNull(winningRate) * 100 * 0.9366 - numberOrNull(ftpCost) * 100, 2);
}

function durationYearsForFtp(durationText) {
  const text = String(durationText || "").trim().toUpperCase().replace(/期$/, "");
  if (!text) return null;
  const firstPart = text.split("/")[0].trim();
  const unit = firstPart.match(/(D|天|日|M|月|Y|年)/i)?.[1];
  if (!unit) return null;
  const firstSegment = firstPart.split("+")[0];
  const value = Number(firstSegment.match(/\d+(?:\.\d+)?/)?.[0]);
  if (!Number.isFinite(value)) return null;
  if (/^(D|天|日)$/i.test(unit)) return value / 365;
  if (/^(M|月)$/i.test(unit)) return value / 12;
  return value;
}

function parseIssuerName(text) {
  const normalized = String(text || "")
    .replace(/【[^】]+】/g, " ")
    .replace(/(?:发行成功|发行失败|取消发行)[，,：:\s]*/g, " ");
  return normalized.match(/([A-Za-z0-9\u4e00-\u9fa5（）()·]{2,80}(?:有限责任公司|股份有限公司|有限公司|集团|公司))(?=20\d{2})/)?.[1]?.trim() || "";
}

function parseLabeledDate(text, label, referenceDate) {
  const otherLabel = label === "缴款" ? "起息" : label === "起息" ? "(?:配售)?(?:缴款|缴付|付款|到账)" : "";
  const connector = "(?:并|及|与|和|[、/／,，])?";
  const pairedLabel = otherLabel
    ? `(?:${otherLabel}${connector})?(?:配售)?${label}(?:${connector}${otherLabel})?`
    : `(?:配售)?${label}`;
  const relativeToken = "(今天|今日|明天|明日|次日|后天|后日|(?:(?:本|这|下)?周|星期)[一二三四五六日天])";
  const line = text.match(new RegExp(`${pairedLabel}(?:日期|日|时间)?[：:\\s]*([^\\n，,]+)`))?.[1] || "";
  const relative = line.match(new RegExp(relativeToken))?.[1]
    || text.match(new RegExp(`${relativeToken}${pairedLabel}`))?.[1]
    || text.match(new RegExp(`${pairedLabel}(?:日期|日|时间)?[：:\\s]*${relativeToken}`))?.[1];
  if (relative) return inferRelativeDate(relative, referenceDate);
  const iso = line.match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/)
    || text.match(new RegExp(`(20\\d{2})[-/.年](\\d{1,2})[-/.月](\\d{1,2})日?${pairedLabel}`));
  if (iso) return `${iso[1]}-${String(iso[2]).padStart(2, "0")}-${String(iso[3]).padStart(2, "0")}`;
  const monthDay = line.match(/(?:(\d{1,2})月)?(\d{1,2})日/)
    || text.match(new RegExp(`(?:(\\d{1,2})月)?(\\d{1,2})日${pairedLabel}`));
  return monthDay
    ? inferPaymentDate(Number(monthDay[2]), monthDay[1] ? Number(monthDay[1]) : null, referenceDate)
    : "";
}

function inferRelativeDate(value, referenceDate) {
  const date = new Date(referenceDate);
  if (Number.isNaN(date.getTime())) return "";
  const offsets = { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 次日: 1, 后天: 2, 后日: 2 };
  if (Object.hasOwn(offsets, value)) {
    date.setDate(date.getDate() + offsets[value]);
    return localDate(date);
  }
  const weekday = String(value || "").match(/^((?:本|这|下)?周|星期)([一二三四五六日天])$/);
  if (weekday) {
    const targetIsoDay = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }[weekday[2]];
    const currentIsoDay = date.getDay() || 7;
    const prefix = weekday[1];
    const dayOffset = prefix === "下周"
      ? 7 - currentIsoDay + targetIsoDay
      : ["本周", "这周"].includes(prefix)
        ? targetIsoDay - currentIsoDay
        : (targetIsoDay - currentIsoDay + 7) % 7;
    date.setDate(date.getDate() + dayOffset);
  }
  return localDate(date);
}

function nearestCalendarDate(month, day, referenceDate) {
  const reference = new Date(referenceDate);
  if (Number.isNaN(reference.getTime())) return "";
  const refYear = reference.getFullYear();
  const candidates = [refYear, refYear + 1, refYear - 1]
    .map((year) => {
      const date = new Date(year, month - 1, day);
      return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
    })
    .filter(Boolean);
  if (!candidates.length) return "";
  candidates.sort((left, right) => Math.abs(left - reference) - Math.abs(right - reference));
  return localDate(candidates[0]);
}

function inferPaymentDate(day, month, referenceDate) {
  const reference = new Date(referenceDate);
  if (Number.isNaN(reference.getTime())) return "";
  if (month) return nearestCalendarDate(month, day, reference);
  let year = reference.getFullYear();
  let targetMonth = day < reference.getDate() ? reference.getMonth() + 2 : reference.getMonth() + 1;
  if (targetMonth > 12) {
    targetMonth -= 12;
    year += 1;
  }
  const date = new Date(year, targetMonth - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== targetMonth - 1 || date.getDate() !== day) return "";
  return `${year}-${String(targetMonth).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function marketForVenue(venue = "") {
  if (venue === "上交所") return "SH";
  if (venue === "深交所") return "SZ";
  return "IB";
}

function isLifecycleBusinessDay(date, market = "IB") {
  const iso = localDate(date);
  const verified = isBondSettlementDay(iso, market);
  return verified !== null ? verified : ![0, 6].includes(date.getDay());
}

function inferDefaultPaymentDate(project, referenceDate) {
  const base = new Date(project.cutoffAt || referenceDate);
  if (Number.isNaN(base.getTime())) return "";
  const days = EXCHANGE_VENUES.has(project.venue) ? 2 : 1;
  return shiftBondBusinessDays(localDate(base), days, marketForVenue(project.venue));
}

function addBusinessDays(value, days, market = "IB") {
  const base = new Date(value);
  const shifted = shiftBondBusinessDays(localDate(base), days, market);
  if (!shifted) return base;
  const [y, m, d] = shifted.split("-").map(Number);
  const out = new Date(base);
  out.setFullYear(y, m - 1, d);
  return out;
}

function parseExplicitCutoff(text, referenceDate, defaultTime) {
  const normalized = String(text || "");
  const lines = normalized.split(/\r?\n/);
  const relevantLine = lines.find((line) =>
    /(截标|簿记)/.test(line)
    && (!/簿记管理人/.test(line) || /(截标|簿记(?:建档)?(?:时间|截止)|([01]?\d|2[0-3])[:：]\d{2})/.test(line)),
  ) || "";
  if (!relevantLine) return "";
  const rangeMatch = relevantLine.match(/([01]?\d|2[0-3])[:：](\d{2})\s*[-~～至—–]+\s*([01]?\d|2[0-3])[:：](\d{2})/);
  const timeMatch = rangeMatch
    ? [rangeMatch[0], rangeMatch[3], rangeMatch[4]]
    : relevantLine.match(/([01]?\d|2[0-3])[:：](\d{2})/);
  const time = timeMatch ? `${String(timeMatch[1]).padStart(2, "0")}:${timeMatch[2]}` : defaultTime;
  const iso = relevantLine.match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/);
  if (iso) {
    const isoDate = normalizeCutoffDate(`${iso[1]}-${iso[2]}-${iso[3]}`);
    return isoDate ? `${isoDate}T${time}` : "";
  }
  const monthDay = relevantLine.match(/(\d{1,2})月(\d{1,2})日/);
  if (monthDay) {
    const resolved = nearestCalendarDate(Number(monthDay[1]), Number(monthDay[2]), referenceDate);
    return resolved ? `${resolved}T${time}` : "";
  }
  const relative = relevantLine.match(/(今天|今日|明天|明日)/)?.[1];
  if (relative) {
    const date = new Date(referenceDate);
    if (["明天", "明日"].includes(relative)) date.setDate(date.getDate() + 1);
    return `${localDate(date)}T${time}`;
  }
  return timeMatch ? `${localDate(smartCutoffDate(referenceDate, time))}T${time}` : "";
}

function smartCutoffDate(referenceDate, cutoffTime, dayMode = "auto", market = "IB") {
  const reference = new Date(referenceDate);
  if (dayMode === "today") return reference;
  if (dayMode === "next-business-day") return nextBusinessDay(reference, market);
  if (!isLifecycleBusinessDay(reference, market)) return nextBusinessDay(reference, market);

  const [hours, minutes] = String(cutoffTime || "18:00").split(":").map(Number);
  const cutoff = new Date(reference);
  cutoff.setHours(Number.isFinite(hours) ? hours : 18, Number.isFinite(minutes) ? minutes : 0, 0, 0);
  return reference < cutoff ? reference : nextBusinessDay(reference, market);
}

function normalizeCutoffDate(value = "") {
  const match = String(value || "").trim().match(/^(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return "";
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function nextBusinessDay(referenceDate, market = "IB") {
  return addBusinessDays(referenceDate, 1, market);
}

function numberFrom(text, pattern) {
  const value = text.match(pattern)?.[1];
  return value === undefined ? null : Number(value);
}

function formatPricing(mode, rate) {
  return mode === "综合定价" && Number.isFinite(numberOrNull(rate))
    ? `综合定价至${formatPercent(rate)}`
    : "未综";
}

function formatBp(value) {
  const bp = numberOrNull(value);
  if (!Number.isFinite(bp)) return "【待补】BP";
  const rounded = bp < 0 ? -Math.round(Math.abs(bp)) : Math.round(bp);
  return `${rounded}BP`;
}

function formatWanAmount(value) {
  const amountWan = numberOrNull(value);
  if (!Number.isFinite(amountWan)) return "【待补】";
  return amountWan >= 10000
    ? `${formatNumber(amountWan / 10000)}亿`
    : `${formatNumber(amountWan)}万`;
}

function formatPercent(value) {
  return `${Number(value).toFixed(2)}%`;
}

function formatDuration(value) {
  return String(value || "")
    .trim()
    .replace(/期$/, "")
    .replace(/(\d+(?:\.\d+)?|N)\s*Y\b/gi, (_, number) => `${formatTenorNumber(number)}年`)
    .replace(/(\d+(?:\.\d+)?|N)\s*M\b/gi, (_, number) => `${formatTenorNumber(number)}个月`)
    .replace(/(\d+(?:\.\d+)?|N)\s*D\b/gi, (_, number) => `${formatTenorNumber(number)}天`);
}

function formatTenorNumber(value) {
  if (String(value).toUpperCase() === "N") return "N";
  return formatNumber(value);
}

function formatNumber(value) {
  return Number(value).toFixed(4).replace(/\.?0+$/, "");
}

function numberOrNull(value) {
  if (value === "" || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function positiveNumber(value) {
  const number = numberOrNull(value);
  return Number.isFinite(number) && number > 0;
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function roundToNearest(value, unit) {
  return Math.round(value / unit) * unit;
}

function normalizeFtpRatePercent(value) {
  const number = numberOrNull(value);
  if (!Number.isFinite(number)) return null;
  return Math.abs(number) > 20 ? round(number / 100, 6) : number;
}

function localDate(value) {
  const date = new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function referenceDateKey(value) {
  if (typeof value === "string") return value.slice(0, 10);
  return localDate(value);
}

export function fillDualBidsAtUpperLimit(project) {
  if (project.tranches?.length !== 2) return { issue: "此操作仅适用于双品种项目。" };
  let draft = project;
  for (let index = 0; index < 2; index += 1) {
    const result = fillBidAtUpperLimit(draft, index);
    // Keep the operation atomic: a failed second tranche must not leave the
    // first tranche changed or copy an incomplete pair to the clipboard.
    if (result.issue) return { issue: `品种${index + 1}：${result.issue}` };
    draft = result.project;
  }
  return { project: draft, issue: "" };
}

export function fillBidAtUpperLimit(project, index) {
  const tranche = project.tranches?.[index];
  if (!tranche) return { issue: "未找到品种。" };
  const rate = numberOrNull(tranche.inquiryHigh);
  const ratio = numberOrNull(tranche.suggestedRatio);
  // Ordinary multi-tranche issues share the total scale until reallocation is
  // fixed. This is a bidding basis only: never duplicate it into issueScale.
  // ABS/ABN layers must continue to use their own layer scale.
  const scale = numberOrNull(tranche.issueScale)
    ?? (project.tranches.length === 1 || !normalizeInstrumentType(project.instrumentType) ? numberOrNull(project.issueScale) : null);
  if (/全部回拨|^取消发行(?:[：:]|$)/.test(tranche.allocationNote || "")) {
    return { issue: "该品种已取消发行或全部回拨，不能按上限投资。" };
  }
  if (!Number.isFinite(rate)) return { issue: "请先补充该品种的询价上限。" };
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 100) return { issue: "该品种缺少有效投资比例或不可投资。" };
  if (!Number.isFinite(scale) || scale <= 0) return { issue: "请先补充该品种的发行规模。" };
  const levels = tranche.bidLevels || [];
  const target = levels.findIndex(level => numberOrNull(level.bidRate) === rate || (numberOrNull(level.bidRate) === null && numberOrNull(level.bidAmount) === null));
  const other = [...levels.filter((_, i) => i !== target), ...(tranche.outsourcedBids || [])];
  if (other.some(level => numberOrNull(level.bidAmount) !== null && numberOrNull(level.bidAmount) < 0)) return { issue: "请先修正负数投标量。" };
  const isAbs = Boolean(normalizeInstrumentType(project.instrumentType));
  const floorAmount = isAbs ? floorAbsInvestmentAmount : floorInvestmentAmount;
  const unitText = isAbs ? "100万元" : "1000万元";
  const unitLabel = isAbs ? "百万整数" : "千万整数";
  const used = other.reduce((sum, level) => sum + (numberOrNull(level.bidAmount) || 0), 0);
  const limit = floorAmount(scale * ratio / 100);
  if (limit <= 0) return { issue: `可投金额不足${unitText}，向下取整后为0，无法填入标位。` };
  const amount = floorAmount(limit - used);
  if (amount <= 0) return { issue: limit > used
    ? `剩余可投额度不足${unitText}，无法按${unitLabel}填入标位。`
    : "其他标位已占满允许投资量，无剩余额度。" };
  const bid = { ...(levels[target] || {}), id: levels[target]?.id || crypto.randomUUID(), bidRate: rate, bidAmount: amount };
  const bidLevels = target < 0 ? [...levels, bid] : levels.map((level, i) => i === target ? bid : level);
  return { project: { ...project, tranches: project.tranches.map((item, i) => i === index ? { ...item, bidLevels } : item) }, issue: "" };
}
