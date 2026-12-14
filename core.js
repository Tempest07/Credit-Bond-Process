import { normalizeMarketImpliedRating } from "./bond-ratings.js?v=20261214v555412142322";

export const DEFAULT_STATE = {
  version: 5,
  issuers: [],
  absCreditApprovals: [],
  projects: [],
  protocolTransfers: [],
  secondaryInventoryPositions: [],
  secondaryOrders: [],
  secondaryTrades: [],
  reminderState: {
    dailyMailSentDates: [],
  },
  ftpCurve: {
    m3: null,
    m4: null,
    m6: null,
    m9: null,
    y1: null,
    y2: null,
    y3: null,
    y4: null,
    y5: null,
    y7: null,
    y10: null,
  },
  updatedAt: null,
};

export const ORDINARY_CREDIT_CODE = "50206";
export const ABS_CREDIT_CODE = "50217";
export const ABS_CREDIT_SCOPE_PROJECT = "PROJECT";
export const ABS_CREDIT_SCOPE_SHELF = "SHELF";

const BOND_TYPES = {
  SCP: "超短期融资券",
  CP: "短期融资券",
  MTN: "中期票据",
  PPN: "定向债务融资工具",
};

export function normalizeText(value = "") {
  return String(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

export function normalizeRatingAgency(value = "") {
  const text = String(value || "").trim();
  const compact = text.replace(/\s+/g, "");
  if (/中诚信国际|中诚信.*评级/u.test(compact)) return "中诚信国际";
  if (/联合资信/u.test(compact)) return "联合资信";
  if (/大公国际/u.test(compact)) return "大公国际";
  return text;
}

export function normalizeGuaranteeInfo(input = {}) {
  const source = typeof input === "string" ? { guarantors: input } : (input || {});
  const guarantors = normalizeGuarantors(source.guarantors || source.guaranteeParties || source.names || []);
  return {
    method: normalizeGuaranteeMethod(source.method || source.guaranteeType || source.type || "")
      || (guarantors.length ? "不可撤销连带责任保证担保" : ""),
    guarantors,
    rawText: String(source.rawText || "").trim(),
    source: String(source.source || "").trim(),
  };
}

export function normalizeGuarantors(input = []) {
  const items = Array.isArray(input) ? input : parseGuarantorText(input);
  const result = [];
  const seen = new Set();
  for (const item of items) {
    const parsed = typeof item === "string" ? parseGuarantorEntry(item) : {
      name: String(item?.name || item?.guarantorName || item?.guaranteeParty || "").trim(),
      subjectRating: String(item?.subjectRating || item?.rating || item?.guarantorRating || "").trim().toUpperCase(),
      ratingAgency: normalizeRatingAgency(item?.ratingAgency || item?.agency || item?.guarantorRatingAgency || ""),
      source: String(item?.source || "").trim(),
      ratingSource: String(item?.ratingSource || "").trim(),
      ratingAsOf: String(item?.ratingAsOf || "").trim(),
    };
    if (!parsed.name) continue;
    const key = parsed.name.replace(/[^\p{Letter}\p{Number}]/gu, "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(parsed);
  }
  return result;
}

function parseGuarantorText(value = "") {
  return String(value || "")
    .replace(/^由\s*/, "")
    .replace(/\s*提供(?:不可撤销)?(?:连带责任)?保证担保\s*$/u, "")
    .split(/\s*(?:[；;\n、]|(?<=[）)])和(?=[\p{Script=Han}A-Za-z]))\s*/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseGuarantorEntry(value = "") {
  const text = String(value || "").trim();
  const match = text.match(/^(.+?)[（(]((?:[^（）()]|\([^)]*\))*)[）)]$/u);
  if (!match) return { name: text, subjectRating: "", ratingAgency: "", source: "" };
  const details = match[2].split(/[,，]/).map((item) => item.trim()).filter(Boolean);
  const first = details[0] || "";
  const isRating = /^(?:AAA|AA[+\-(]?\d*\)?|A[+\-]?|BBB[+\-]?|BB[+\-]?|B[+\-]?|CCC[+\-]?|CC|C|D)$/i.test(first);
  return {
    name: match[1].trim(),
    subjectRating: isRating ? first.toUpperCase() : "",
    ratingAgency: normalizeRatingAgency(isRating ? details.slice(1).join("，") : details.join("，")),
    source: "",
  };
}

function normalizeGuaranteeMethod(value = "") {
  const text = String(value || "")
    .trim()
    .replace(/^提供\s*/, "")
    .replace(/[。；;，,]+$/u, "");
  if (!text) return "";
  if (/保证$/u.test(text) && !/担保$/u.test(text)) return `${text}担保`;
  return text;
}

export function durationToDays(value = "") {
  const text = normalizeDurationText(value);
  const unit = text.match(/(D|M|Y|天|月|年)$/)?.[1];
  if (!unit) return null;
  const days = text.split("/").map(part => {
    const item = /[DMY天月年]$/.test(part) ? part : `${part}${unit}`;
    const match = item.match(/^(\d+(?:\.\d+)?)(D|天|M|月)$/);
    if (match) return Number(match[1]) * (["M", "月"].includes(match[2]) ? 30 : 1);
    if (/^\d+(?:\.\d+)?(?:\+(?:\d+(?:\.\d+)?|N))*(?:Y|年)$/.test(item)) return Number(item.split(/[+Y年]/)[0]) * 365;
    return null;
  });
  return days.every(value => Number.isFinite(value) && value > 0) ? Math.round(Math.max(...days)) : null;
}

function canonicalDurationUnit(unit = "") {
  return ({ 年: "Y", 月: "M", 天: "D" })[unit] || String(unit || "").toUpperCase();
}

function normalizeDurationSegmentUnits(segment, inheritedUnit = "") {
  if (!segment.includes("+")) return segment;
  const trailingUnit = segment.match(/(D|M|Y|天|月|年)$/)?.[1] || "";
  const legs = segment.split("+").map((part, index) => {
    if (index > 0 && /^N(?:Y|年)?$/.test(part)) {
      return { num: "N", unit: part.length > 1 ? part.slice(1) : "" };
    }
    const match = part.match(/^(\d+(?:\.\d+)?)(D|M|Y|天|月|年)?$/);
    if (!match) return null;
    return { num: match[1], unit: match[2] || "" };
  });
  if (!legs.every(Boolean)) return segment;
  const explicitUnits = [...new Set(
    legs.map((leg) => canonicalDurationUnit(leg.unit)).filter(Boolean),
  )];
  const inheritedCanonical = canonicalDurationUnit(inheritedUnit);
  if (explicitUnits.length > 1) return segment;
  if (explicitUnits.length === 1 && !trailingUnit && inheritedCanonical && explicitUnits[0] !== inheritedCanonical) {
    return segment;
  }
  return `${legs.map((leg) => leg.num).join("+")}${trailingUnit}`;
}

function normalizeDurationText(value = "") {
  const base = String(value || "").normalize("NFKC").toUpperCase().replace(/\s+/g, "").replace(/个月/g, "月").replace(/期$/, "");
  if (!base.includes("+")) return base;
  const overallUnit = base.match(/(D|M|Y|天|月|年)$/)?.[1] || "";
  return base.split("/").map((segment) => normalizeDurationSegmentUnits(segment, overallUnit)).join("/");
}

export function durationParts(value = "") {
  const text = normalizeDurationText(value);
  const unit = text.match(/(D|M|Y|天|月|年)$/i)?.[1] || "";
  if (!unit) return [];
  const parts = text.split("/").map(part => /[DMY天月年]$/.test(part) ? part : `${part}${unit}`);
  return parts.every(part => Number.isFinite(durationToDays(part))) ? parts : [];
}

export function parseProjectBrief(rawText) {
  const text = normalizeText(rawText);
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const result = {
    shortName: "",
    shortNames: [],
    instrumentType: "",
    fullName: "",
    issuerName: "",
    sponsorStatus: "",
    branch: "",
    durationText: "",
    durationDays: null,
    durationParts: [],
    issueScale: null,
    subjectRating: "",
    ratingAgency: "",
    hiddenRating: "",
    inquiryLow: null,
    inquiryHigh: null,
    inquiryLow2: null,
    inquiryHigh2: null,
    inquiryRanges: [],
    venue: "",
    leadUnderwriter: "",
    offeringType: "",
    offeringTypeSource: "",
    exchangeIssueNumber: null,
    valuation: null,
    valuations: [],
    guidancePrice: null,
    guidancePrices: [],
    guaranteeInfo: normalizeGuaranteeInfo(),
    absInfo: defaultAbsInfo(),
    sourceText: text,
    warnings: [],
  };

  if (!lines.length) {
    result.warnings.push("请先粘贴项目简表。");
    return result;
  }

  if (isStructuredProjectAdvertisement(lines)) {
    parseStructuredProjectAdvertisement(lines, result);
  } else {
    const headerIndex = lines.findIndex(isProjectHeader);
    const effectiveHeaderIndex = headerIndex >= 0 ? headerIndex : 0;
    parseFirstLine(lines[effectiveHeaderIndex], result);
    result.shortNames = collectShortNames(lines, effectiveHeaderIndex);
    result.shortName = combineShortNames(result.shortNames) || result.shortName;

    const detailLines = lines.slice(effectiveHeaderIndex + 1);
    const termsLine = detailLines.find((line) => /规模\s*/.test(line) || /隐含\s*/.test(line));
    const inquiryLine = detailLines.find((line) => /询价区间/.test(line) || /(银行间|上交所|深交所|北交所)/.test(line));
    if (termsLine) parseSecondLine(termsLine, result);
    if (inquiryLine) parseThirdLine(inquiryLine, result);
  }
  parseOfferingType(text, result);
  result.exchangeIssueNumber = parseExplicitIssueNumber(text);
  parseGuaranteeFields(lines, result);
  parseAbsProjectFields(text, result);

  for (const line of lines) {
    const valuations = parseNumberListAfter(line, /市场估值(?:约)?\s*/);
    if (valuations.length) {
      const repeatedShortName = line.split(/\s+/)[0];
      if (result.shortName && !result.shortNames.includes(repeatedShortName) && repeatedShortName !== result.shortName) {
        result.warnings.push(`估值行简称“${repeatedShortName}”与首行简称不一致。`);
      }
      result.valuations = valuations;
      result.valuation = valuations[0];
    }
    const guidancePrices = /(?:不执行综合定价|不综|未综)/.test(line)
      ? []
      : parseNumberListAfter(line, /指导价(?:约)?\s*/);
    if (guidancePrices.length) {
      result.guidancePrices = guidancePrices;
      result.guidancePrice = guidancePrices[0];
    }
  }

  if (isAbsProject(result)) {
    addAbsParseWarnings(result);
  } else {
    if (!result.shortName) result.warnings.push("未识别债券简称。");
    if (!result.sponsorStatus) result.warnings.push("未识别主承身份（非我行主承、联席或牵头）。");
    if (!result.branch) result.warnings.push("未识别联动分行。");
    if (!result.durationDays) result.warnings.push("未识别债券期限。");
    if (!Number.isFinite(result.issueScale)) result.warnings.push("未识别发行规模。");
    if (!result.hiddenRating) result.warnings.push("未识别隐含评级。");
    if (!Number.isFinite(result.inquiryLow) || !Number.isFinite(result.inquiryHigh)) {
      result.warnings.push("未完整识别询价区间。");
    }
    if (isDualTranche(result) && result.inquiryRanges.length < 2) {
      result.warnings.push("已识别为双品种互拨，但未完整识别两个询价区间。");
    }
    if (!result.leadUnderwriter && result.sponsorStatus !== "牵头") {
      result.warnings.push("未识别牵头主承销商。");
    }
    if (isExchangeVenue(result.venue) && !result.offeringType) {
      result.warnings.push("交易所债券无法仅凭简称可靠判断公开或非公开发行，请在简表中注明“公开/非公开”或手工选择发行方式。");
    }
    if (result.offeringTypeSource === "short-name") {
      result.warnings.push(`发行方式根据简称尾部“${exchangeSeriesMarker(result.shortName)}”推断为${result.offeringType}，请确认。`);
    }
    if (isExchangeVenue(result.venue) && !Number.isInteger(result.exchangeIssueNumber)) {
      result.warnings.push("交易所债券简称尾号不等于发行期次，请在简表中注明“第几期”或手工填写交易所发行期次。");
    }
  }

  return result;
}

export function replaceProjectWithDmLookup(currentProject = {}, dmPatch = {}) {
  const priorPricing = dmPricingByIssueName(currentProject);
  const next = {
    ...parseProjectBrief(""),
    ...dmPatch,
    warnings: [...(dmPatch.warnings || [])],
  };
  next.ratingAgency = normalizeRatingAgency(next.ratingAgency);
  next.guaranteeInfo = normalizeGuaranteeInfo(next.guaranteeInfo);
  const issueNames = [...new Set(
    (Array.isArray(dmPatch.shortNames) && dmPatch.shortNames.length
      ? dmPatch.shortNames
      : [dmPatch.shortName])
      .map((value) => String(value || "").trim())
      .filter(Boolean),
  )];
  next.shortNames = issueNames;
  if (!Array.isArray(next.durationParts) || !next.durationParts.length) {
    next.durationParts = durationParts(next.durationText);
  }
  next.inquiryRanges = Array.isArray(dmPatch.inquiryRanges)
    ? dmPatch.inquiryRanges.map((range) => ({
        low: numberOrNull(range?.low),
        high: numberOrNull(range?.high),
      }))
    : Number.isFinite(numberOrNull(dmPatch.inquiryLow)) || Number.isFinite(numberOrNull(dmPatch.inquiryHigh))
      ? [{ low: numberOrNull(dmPatch.inquiryLow), high: numberOrNull(dmPatch.inquiryHigh) }]
      : [];
  next.inquiryLow = next.inquiryRanges[0]?.low ?? null;
  next.inquiryHigh = next.inquiryRanges[0]?.high ?? null;
  next.inquiryLow2 = next.inquiryRanges[1]?.low ?? null;
  next.inquiryHigh2 = next.inquiryRanges[1]?.high ?? null;

  next.tranchePricing = issueNames.map((shortName, index) => {
    const preserved = priorPricing.get(normalizeDmIssueName(shortName)) || {};
    const marketValuation = numberOrNull(preserved.marketValuation);
    const aiValuation = numberOrNull(preserved.aiValuation);
    const aiGuidanceSpreadBp = [1, 2].includes(Number(preserved.aiGuidanceSpreadBp))
      ? Number(preserved.aiGuidanceSpreadBp)
      : null;
    const aiGuidancePrice = numberOrNull(preserved.aiGuidancePrice);
    return {
      shortName,
      durationText: next.durationParts?.[index] || "",
      marketValuation,
      ...(preserved.marketValuationSource ? { marketValuationSource: preserved.marketValuationSource } : {}),
      ...(aiValuation !== null ? { aiValuation } : {}),
      guidancePrice: numberOrNull(preserved.guidancePrice),
      ...(preserved.guidancePriceSource ? { guidancePriceSource: preserved.guidancePriceSource } : {}),
      ...(aiGuidanceSpreadBp !== null ? { aiGuidanceSpreadBp } : {}),
      ...(aiGuidancePrice !== null ? { aiGuidancePrice } : {}),
    };
  });
  next.valuations = next.tranchePricing.map((row) => row.marketValuation);
  next.valuation = next.valuations[0] ?? null;
  next.guidancePrices = next.tranchePricing.map((row) => row.guidancePrice);
  next.guidancePrice = next.guidancePrices[0] ?? null;
  next.sourceCommonFields = {
    branch: next.branch || "",
    subjectRating: next.subjectRating || "",
    ratingAgency: next.ratingAgency || "",
    hiddenRating: next.hiddenRating || "",
  };
  return next;
}

function dmPricingByIssueName(project = {}) {
  const names = Array.isArray(project.shortNames) ? project.shortNames : [];
  const rows = Array.isArray(project.tranchePricing) ? project.tranchePricing : [];
  const valuations = Array.isArray(project.valuations) ? project.valuations : [];
  const guidancePrices = Array.isArray(project.guidancePrices) ? project.guidancePrices : [];
  const count = Math.max(names.length, rows.length, valuations.length, guidancePrices.length, project.shortName ? 1 : 0);
  const result = new Map();
  for (let index = 0; index < count; index += 1) {
    const shortName = String(names[index] || rows[index]?.shortName || (count === 1 ? project.shortName : "") || "").trim();
    if (!shortName) continue;
    result.set(normalizeDmIssueName(shortName), {
      marketValuation: rows[index]?.marketValuation ?? valuations[index] ?? (index === 0 ? project.valuation : null),
      marketValuationSource: rows[index]?.marketValuationSource || "",
      aiValuation: numberOrNull(rows[index]?.aiValuation),
      guidancePrice: rows[index]?.guidancePrice ?? guidancePrices[index] ?? (index === 0 ? project.guidancePrice : null),
      guidancePriceSource: rows[index]?.guidancePriceSource || "",
      aiGuidanceSpreadBp: [1, 2].includes(Number(rows[index]?.aiGuidanceSpreadBp))
        ? Number(rows[index].aiGuidanceSpreadBp)
        : null,
      aiGuidancePrice: numberOrNull(rows[index]?.aiGuidancePrice),
    });
  }
  return result;
}

function normalizeDmIssueName(value = "") {
  return String(value || "").replace(/\s+/g, "").toUpperCase();
}

export function splitProjectBriefs(rawText) {
  const lines = normalizeText(rawText).split("\n");
  const blocks = [];
  let current = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const isHeader = isProjectHeader(line);
    const isStructuredHeader = isStructuredAdvertisementHeader(line);
    if ((isHeader || isStructuredHeader) && current.length) {
      const pendingShortNames = [];
      while (isHeader && current.length && isStandaloneShortName(current[current.length - 1])) {
        pendingShortNames.unshift(current.pop());
      }
      if (current.length) blocks.push(current.join("\n"));
      current = pendingShortNames;
    }
    current.push(line);
  }

  if (current.length) blocks.push(current.join("\n"));
  return blocks.filter((block) => block.trim());
}

function isProjectHeader(line) {
  return /(?:非我行主承|我行牵头、独立主承|我行牵头主承|我行主承|我行联席主承|联席主承|牵头主承|联席|牵头)/.test(line)
    && line.includes("分行")
    && /\S+\s+/.test(line);
}

function isStandaloneShortName(line) {
  return /^\d{2}\S+$/.test(String(line || "").trim());
}

function isStructuredAdvertisementHeader(line) {
  return /^[【\[]\d{2}[^】\]]+[】\]]/.test(String(line || "").trim());
}

export function expandCombinedShortNames(value = "") {
  const text = String(value || "").trim().replace(/／/g, "/");
  if (!text || !text.includes("/")) return text ? [text] : [];
  const label = text.match(/(\([^()]*\)|（[^（）]*）)$/)?.[1] || "";
  const core = label ? text.slice(0, -label.length) : text;
  if (!core.includes("/")) return [text];
  const parts = core.split("/").map((part) => part.trim()).filter(Boolean);
  if (parts.length <= 1) return [text];
  const first = parts[0];
  const absTrancheBase = first.match(/^(.*?\d)([A-Z]\d+)$/i);
  if (absTrancheBase && /[\p{Script=Han}A-Z]/iu.test(absTrancheBase[1])
    && parts.slice(1).every((part) => /^(?:[A-Z]\d*|\d+|次|次级|劣|劣后|SUB)$/iu.test(part))) {
    const letterPrefix = absTrancheBase[2][0].toUpperCase();
    return [first, ...parts.slice(1).map((part) => {
      if (/^\d+$/.test(part)) return `${absTrancheBase[1]}${letterPrefix}${part}`;
      if (/^[A-Z]\d*$/i.test(part)) return `${absTrancheBase[1]}${part.toUpperCase()}`;
      return `${absTrancheBase[1]}${part}`;
    })].map((name) => name + label);
  }
  const letterNumberBase = first.match(/^(.*?)([A-Z]{1,2})(\d{1,2})$/i);
  if (letterNumberBase && /[\p{Script=Han}]/u.test(letterNumberBase[1])
    && !/(?:MTN|SCP|CP|PPN|PRN|ABN|ABS|GN|NCD|DRN|CB|EB)$/i.test(letterNumberBase[1] + letterNumberBase[2])
    && parts.slice(1).every((part) => new RegExp(`^${escapeRegExp(letterNumberBase[2])}\\d{1,2}$`, "i").test(part))) {
    const tag = letterNumberBase[2].toUpperCase();
    const width = letterNumberBase[3].length;
    return [first, ...parts.slice(1).map((part) => `${letterNumberBase[1]}${tag}${part.slice(tag.length).padStart(width, "0")}`)]
      .map((name) => name + label);
  }
  const numberBase = first.match(/^(.*?)(\d{1,3})$/);
  if (numberBase && /[\p{Script=Han}A-Z]/iu.test(numberBase[1]) && parts.slice(1).every((part) => /^\d{1,3}$/.test(part))) {
    const width = numberBase[2].length;
    return [first, ...parts.slice(1).map((part) => `${numberBase[1]}${part.padStart(width, "0")}`)]
      .map((name) => name + label);
  }
  const letterBase = first.match(/^(.*?)([A-Z])$/i);
  if (letterBase && /[\p{Script=Han}A-Z]/iu.test(letterBase[1]) && parts.slice(1).every((part) => /^[A-Z]$/i.test(part))) {
    return [first, ...parts.slice(1).map((part) => `${letterBase[1]}${part.toUpperCase()}`)]
      .map((name) => name + label);
  }
  if (parts.every((part) => /^\d{2}[\p{Script=Han}A-Z].*\d(?:[A-Z]\d*|[A-Z]|次|劣|SUB)?$/iu.test(part))) {
    return parts.map((name) => name + label);
  }
  return [text];
}

function collectShortNames(lines, headerIndex) {
  const names = lines
    .slice(0, headerIndex)
    .filter(isStandaloneShortName)
    .map((line) => line.trim());
  const headerName = lines[headerIndex]?.match(/^(\S+)/)?.[1];
  if (headerName) names.push(headerName);
  return [...new Set(names.flatMap(expandCombinedShortNames))];
}

function combineShortNames(names) {
  if (!names.length) return "";
  if (names.length === 1) return names[0];
  const parsed = names.map((value) => {
    const label = value.match(/(\([^()]*\)|（[^（）]*）)$/)?.[1] || "";
    return { core: label ? value.slice(0, -label.length) : value, label };
  });
  const sharedLabel = parsed.every((item) => item.label === parsed[0].label) ? parsed[0].label : "";
  const cores = sharedLabel ? parsed.map((item) => item.core) : names;
  const first = cores[0];
  const letterPair = first.match(/^(.*)([A-Z])$/i);
  if (letterPair) {
    const suffixes = cores.map((name) => name.match(new RegExp(`^${escapeRegExp(letterPair[1])}([A-Z])$`, "i"))?.[1]?.toUpperCase());
    const baseCode = letterPair[2].toUpperCase().charCodeAt(0);
    if (suffixes.every((suffix, index) => suffix && suffix.charCodeAt(0) === baseCode + index)) {
      return `${first}/${suffixes.slice(1).join("/")}${sharedLabel}`;
    }
  }
  const taggedNumber = first.match(/^(\d{2}[^\dA-Z\s]{1,12})([A-Z]{1,2}\d{1,2})$/i);
  if (taggedNumber) {
    const tagLetters = taggedNumber[2].match(/^([A-Z]{1,2})/i)[1];
    if (!/^(?:CP|GN|CB|EB)$/i.test(tagLetters)) {
      const suffixes = cores.map((name) => name.match(new RegExp(`^${escapeRegExp(taggedNumber[1])}(${escapeRegExp(tagLetters)}\\d{1,2})$`, "i"))?.[1]?.toUpperCase());
      if (suffixes.every(Boolean)) {
        return `${taggedNumber[1]}${suffixes.join("/")}${sharedLabel}`;
      }
    }
  }
  const firstNumber = first.match(/^(.*?)(\d+)$/);
  if (firstNumber) {
    const suffixes = cores.map((name) => name.match(new RegExp(`^${escapeRegExp(firstNumber[1])}(\\d+)$`))?.[1]);
    if (suffixes.every(Boolean)) {
      return `${firstNumber[1]}${suffixes.join("/")}${sharedLabel}`;
    }
  }
  return names.join("/");
}

export function compactSelectedAbsShortNames(tranches = [], fallback = "") {
  const selectedNames = [...new Set(
    (Array.isArray(tranches) ? tranches : [])
      .filter((tranche) => tranche?.selected)
      .map((tranche) => String(tranche?.shortName || "").trim())
      .filter(Boolean),
  )];
  return combineShortNames(selectedNames) || String(fallback || "").trim();
}

export function calculateAbsTrancheSharePct(scale, totalScale) {
  const trancheScale = numberOrNull(scale);
  const planScale = numberOrNull(totalScale);
  if (!Number.isFinite(trancheScale) || !Number.isFinite(planScale) || trancheScale < 0 || planScale <= 0) return null;
  return round(trancheScale / planScale * 100, 2);
}

function nextLetter(value) {
  return String.fromCharCode(String(value).toUpperCase().charCodeAt(0) + 1);
}

function parseNumberListAfter(line, prefixPattern) {
  const match = String(line || "").match(prefixPattern);
  if (!match) return [];
  return [...String(line).slice(match.index + match[0].length).matchAll(/\d+(?:\.\d+)?/g)].map((item) => Number(item[0]));
}

function parseExplicitIssueNumber(text) {
  const match = String(text || "").match(/第\s*([一二三四五六七八九十百零〇\d]+)\s*期/);
  if (!match) return null;
  if (/^\d+$/.test(match[1])) return Number(match[1]);
  return chineseTextToNumber(match[1]);
}

function defaultAbsInfo(input = {}) {
  const creditApprovalId = String(input.creditApprovalId || "").trim();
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
    creditApprovalSource: String(input.creditApprovalSource || "").trim(),
    creditApprovalText: String(input.creditApprovalText || "").trim(),
    approvalAmount: numberOrNull(input.approvalAmount),
    approvalRatio: numberOrNull(input.approvalRatio),
    approvalTermText: String(input.approvalTermText || "").trim(),
    applicationAmount: numberOrNull(input.applicationAmount),
    recommendedAmount: numberOrNull(input.recommendedAmount),
    tranches: Array.isArray(input.tranches) ? input.tranches.map(normalizeAbsTranche) : [],
    source: String(input.source || "").trim(),
  };
}

function normalizeAbsTranche(input = {}) {
  const shortName = String(input.shortName || "").trim();
  const className = normalizeAbsClassName(
    input.className || input.trancheLevel || input.absClassName || inferAbsClassNameFromShortName(shortName),
  );
  return {
    id: input.id || crypto.randomUUID(),
    className,
    shortName,
    securityId: String(input.securityId || "").trim(),
    scale: numberOrNull(input.scale ?? input.actualScale ?? input.planScale),
    sharePct: numberOrNull(input.sharePct),
    expectedMaturityDate: formatAbsDate(input.expectedMaturityDate || ""),
    expectedTerm: String(input.expectedTerm || input.tenor || "").trim(),
    debtRating: String(input.debtRating || "").trim().toUpperCase(),
    debtRatingAgency: normalizeRatingAgency(input.debtRatingAgency),
    inquiryLow: numberOrNull(input.inquiryLow),
    inquiryHigh: numberOrNull(input.inquiryHigh),
    applicationAmount: numberOrNull(input.applicationAmount),
    recommendedAmount: numberOrNull(input.recommendedAmount),
    selected: Boolean(input.selected),
  };
}

function parseAbsProjectFields(text, result) {
  if (!isAbsText(text)) return;
  result.instrumentType = /ABN|资产支持票据/i.test(text) ? "ABN" : "ABS";
  const abs = defaultAbsInfo(result.absInfo);
  abs.planName ||= extractAfterLabel(text, ["专项计划", "产品名称", "计划名称", "债券全称", "债券名称"]) || result.fullName;
  abs.totalScale ??= parseScaleValue(extractAfterLabel(text, ["全专项计划发行规模合计", "发行规模", "规模"]));
  abs.bookDate ||= formatCompactBookDate(text);
  abs.underlyingAsset ||= extractAfterLabel(text, ["基础资产", "底层资产"]);
  abs.creditEnhancementParty ||= extractAfterLabel(text, ["差额支付承诺人", "流动性支持承诺人", "增信主体"]);
  if (!abs.creditEnhancementType && abs.creditEnhancementParty) {
    abs.creditEnhancementType = text.includes("流动性支持承诺人") ? "流动性支持承诺人" : text.includes("增信主体") ? "增信主体" : "差额支付承诺人";
  }
  abs.creditApprovalText ||= extractSentenceAfter(text, "授信方面");
  abs.approvalAmount ??= parseScaleValue(abs.creditApprovalText);
  const ratioMatch = abs.creditApprovalText.match(/(\d+(?:\.\d+)?)\s*%/);
  abs.approvalRatio ??= numberOrNull(ratioMatch?.[1]);
  abs.approvalTermText ||= [...abs.creditApprovalText.matchAll(/(\d+(?:\.\d+)?\s*(?:年|个月|月|天))/g)].at(-1)?.[1]?.replace(/\s+/g, "") || "";
  const parsedTranches = parseAbsTranchesFromText(text);
  if (parsedTranches.length && !abs.tranches.length) abs.tranches = parsedTranches;
  result.absInfo = abs;
  if (!result.fullName && abs.planName) result.fullName = abs.planName;
  if (!Number.isFinite(result.issueScale) && Number.isFinite(abs.totalScale)) result.issueScale = abs.totalScale;
}

function isAbsText(value = "") {
  return /(?:\bABS\b|\bABN\b|资产支持|专项计划|优先[ABC]?\d*级|优先级|次级|劣后)/i.test(String(value || ""));
}

export function isAbsProject(project = {}) {
  return /^(ABS|ABN)$/i.test(String(project.instrumentType || ""))
    || isAbsText(`${project.shortName || ""} ${project.fullName || ""} ${project.sourceText || ""} ${project.absInfo?.planName || ""}`);
}

function extractAfterLabel(text, labels = []) {
  for (const label of labels) {
    const pattern = new RegExp(`${escapeRegExp(label)}\\s*[：:]\\s*([^\\n。；;]+)`);
    const match = String(text || "").match(pattern);
    if (match?.[1]) return trimEndingPunctuation(match[1]);
  }
  return "";
}

function extractSentenceAfter(text, label) {
  const pattern = new RegExp(`${escapeRegExp(label)}[，,:：]?\\s*([^。]+)`);
  return trimEndingPunctuation(String(text || "").match(pattern)?.[1] || "");
}

function formatCompactBookDate(text) {
  const compact = String(text || "").match(/【\s*(20\d{6})\s*簿记\s*】/);
  if (compact) return `${compact[1].slice(0, 4)}-${compact[1].slice(4, 6)}-${compact[1].slice(6, 8)}`;
  const date = String(text || "").match(/20\d{2}[-/年]\d{1,2}[-/月]\d{1,2}/)?.[0];
  return date ? date.replace(/年|月/g, "-").replace(/日/g, "").replace(/\//g, "-").replace(/-(\d)(?=-|$)/g, "-0$1") : "";
}

function parseAbsTranchesFromText(text) {
  const pattern = /(优先[ABC]?\d*级?|优先级|次级|劣后级?)\s*([\d.]+)\s*亿元?(?:，占比\s*([\d.]+)\s*%)?(?:，预期(?:到期日|期限)为([^；。;]+))?/g;
  return [...String(text || "").matchAll(pattern)].map((match) => normalizeAbsTranche({
    className: normalizeAbsClassName(match[1]),
    scale: numberOrNull(match[2]),
    sharePct: numberOrNull(match[3]),
    expectedMaturityDate: /\d{4}[/-]\d{1,2}[/-]\d{1,2}/.test(match[4] || "") ? formatAbsDate(match[4]) : "",
    expectedTerm: /\d/.test(match[4] || "") && !/\d{4}[/-]\d{1,2}[/-]\d{1,2}/.test(match[4] || "") ? String(match[4] || "").trim() : "",
  }));
}

function normalizeAbsClassName(value = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/^优先A$/i.test(text) || /^优先A级$/i.test(text)) return "优先A1级";
  if (/级$/.test(text)) return text;
  return `${text}级`;
}

export function inferAbsClassNameFromShortName(shortName = "", { hasNumberedA = false } = {}) {
  const raw = String(shortName || "").trim();
  const text = raw.toUpperCase();
  if (!text) return "";
  if (/(?:次级?|劣后?|SUB)$/i.test(raw)) return "次级";
  if (/夹层级?$/i.test(raw)) return "夹层";
  const explicitPriority = text.match(/(?:优(?:先)?)?([ABC])(\d+)$/i);
  if (explicitPriority) return `优先${explicitPriority[1].toUpperCase()}${Number(explicitPriority[2])}级`;
  const suffix = text.match(/\d([ABC])$/)?.[1] || "";
  if (suffix === "A") return "优先A1级";
  if (suffix === "B") return hasNumberedA ? "优先B级" : "优先A2级";
  if (suffix === "C") return hasNumberedA ? "优先C级" : "次级";
  return "";
}

export function isSubordinateAbsTranche(tranche = {}) {
  const className = String(tranche?.className || tranche?.trancheLevel || tranche?.absClassName || "").trim();
  const shortName = String(tranche?.shortName || "").trim();
  return /(次级|劣后|夹层)/.test(className) || /(?:次级?|劣后?|夹层|SUB)$/i.test(shortName);
}

function formatAbsDate(value = "") {
  const match = String(value || "").match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (!match) return String(value || "").trim();
  return `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
}

function addAbsParseWarnings(project) {
  if (!project.shortName) project.warnings.push("未识别 ABS 简称。");
  if (!project.branch) project.warnings.push("未识别联动分行。");
  if (!project.absInfo?.planName && !project.fullName) project.warnings.push("未识别专项计划/资产支持产品名称。");
  if (!Number.isFinite(numberOrNull(project.absInfo?.totalScale ?? project.issueScale))) project.warnings.push("未识别全专项计划发行规模。");
  if (!project.absInfo?.tranches?.length) project.warnings.push("未识别 ABS 分档结构，请补充优先/次级分档。");
  if (!project.absInfo?.underlyingAsset) project.warnings.push("未识别基础资产。");
  if (!project.absInfo?.creditEnhancementParty) project.warnings.push("未识别差额支付承诺人/流动性支持承诺人。");
}

function isStructuredProjectAdvertisement(lines) {
  return lines.some((line) =>
    /^(债券名称|债券全称|发行人|发行主体|债券类型|主体评级|隐含评级|发行场所|发行规模|发行期限|债券期限|询价区间|簿记管理人|主承销商|牵头主承销商)\s*[：:]/.test(line),
  );
}

function parseStructuredProjectAdvertisement(lines, result) {
  const shortName = readStructuredField(lines, ["债券简称", "简称"])
    || parseBracketedShortName(lines[0]);
  if (shortName) {
    result.shortNames = expandCombinedShortNames(shortName);
    result.shortName = combineShortNames(result.shortNames) || shortName;
  }

  result.fullName = readStructuredField(lines, ["债券名称", "债券全称"]) || "";
  result.issuerName = readStructuredField(lines, ["发行人", "发行主体", "主体"]) || inferIssuerNameFromFullName(result.fullName);

  const sponsorStatus = parseSponsorStatus(readStructuredField(lines, ["主承身份", "承销身份"]));
  if (sponsorStatus) result.sponsorStatus = sponsorStatus;

  const branch = readStructuredField(lines, ["联动分行", "分行", "申报分行"]);
  if (branch) result.branch = normalizeBranchName(branch);

  const durationValue = readStructuredField(lines, ["发行期限", "债券期限", "期限"]);
  applyDurationValue(durationValue, result);

  const scale = parseScaleValue(readStructuredField(lines, ["发行规模", "规模"]));
  if (Number.isFinite(scale)) result.issueScale = scale;

  const rating = parseRatingValue(readStructuredField(lines, ["主体评级", "评级", "主体/债项评级"]));
  if (rating.rating) {
    result.subjectRating = rating.rating;
    result.ratingAgency = normalizeRatingAgency(rating.agency);
  }

  const hiddenRating = parseRatingValue(readStructuredField(lines, ["隐含评级", "隐含"])).rating;
  if (hiddenRating) result.hiddenRating = hiddenRating;

  const venue = readStructuredField(lines, ["发行场所", "发行市场", "场所", "市场"]);
  const venueMatch = venue.match(/(银行间|上交所|深交所|北交所)/);
  if (venueMatch) result.venue = venueMatch[1];

  const underwriter = readStructuredField(lines, ["簿记管理人", "簿记人", "牵头主承销商", "主承销商", "主承"]);
  if (underwriter) result.leadUnderwriter = underwriter.trim();

  if (!result.sponsorStatus && result.leadUnderwriter) {
    result.sponsorStatus = result.leadUnderwriter.includes("兴业银行") ? "牵头" : "非我行主承";
  }

  applyInquiryValue(readStructuredField(lines, ["询价区间", "利率区间"]), result);

  const valuation = parseNumberListAfter(readStructuredField(lines, ["市场估值", "估值"]), /^/);
  if (valuation.length) {
    result.valuations = valuation;
    result.valuation = valuation[0];
  }

  const guidanceText = readStructuredField(lines, ["指导价", "综合定价指导价"]);
  if (guidanceText && !/(?:不执行综合定价|不综|未综)/.test(guidanceText)) {
    const guidancePrices = parseNumberListAfter(guidanceText, /^/);
    if (guidancePrices.length) {
      result.guidancePrices = guidancePrices;
      result.guidancePrice = guidancePrices[0];
    }
  }
}

function parseGuaranteeFields(lines, result) {
  const text = (lines || []).join("\n");
  const namedGuarantors = readStructuredField(lines, ["担保人", "保证人", "担保方", "担保主体", "担保机构"]);
  const method = readStructuredField(lines, ["担保方式", "保证方式", "担保措施"]);
  const guaranteeText = readStructuredField(lines, ["担保信息", "保证信息"]);
  const sentenceMatch = (guaranteeText || text).match(/由\s*(.+?)\s*提供\s*([^，。；;\n]*(?:保证担保|保证|担保))/u);
  const guarantorText = namedGuarantors || sentenceMatch?.[1] || "";
  const rawText = guaranteeText || sentenceMatch?.[0] || "";
  result.guaranteeInfo = normalizeGuaranteeInfo({
    guarantors: guarantorText,
    method: method || sentenceMatch?.[2] || "",
    rawText,
    source: guarantorText ? "parsed" : "",
  });
}

function readStructuredField(lines, labels) {
  const pattern = new RegExp(`^(?:${labels.map(escapeRegExp).join("|")})\\s*[：:]\\s*(.+)$`);
  for (const line of lines) {
    const match = String(line || "").trim().match(pattern);
    if (match) return match[1].trim();
  }
  return "";
}

function parseBracketedShortName(line = "") {
  const match = String(line || "").trim().match(/^[【\[]([^】\]]+)[】\]]/);
  return match?.[1]?.trim() || "";
}

function inferIssuerNameFromFullName(fullName = "") {
  const text = String(fullName || "").trim();
  const match = text.match(/^(.+?)(?:20\d{2}年度|20\d{2}年|202\d年度|202\d年)/);
  return match?.[1]?.trim() || "";
}

function applyDurationValue(value, result) {
  const match = String(value || "").match(/(\d+(?:\.\d+)?(?:\+\d+(?:\.\d+)?)*(?:\/\d+(?:\.\d+)?(?:\+\d+(?:\.\d+)?)*)*\s*(?:D|M|Y|天|月|年)(?:期)?)/i);
  if (!match) return;
  result.durationText = match[1].replace(/\s+/g, "").toUpperCase();
  result.durationDays = durationToDays(result.durationText);
  result.durationParts = durationParts(result.durationText);
}

function parseScaleValue(value = "") {
  const text = String(value || "");
  const expression = text.match(/(\d+(?:\.\d+)?(?:\s*\+\s*\d+(?:\.\d+)?)*)\s*亿/);
  if (expression) {
    return expression[1].split("+").reduce((sum, item) => sum + Number(item.trim()), 0);
  }
  const firstNumber = text.match(/\d+(?:\.\d+)?/);
  return firstNumber ? Number(firstNumber[0]) : null;
}

function parseRatingValue(value = "") {
  const match = String(value || "").match(/([A-Z]+[+-]?(?:\(\d+\))?)(?:\(([^)]+)\))?/i);
  return {
    rating: match?.[1]?.toUpperCase() || "",
    agency: match?.[2] || "",
  };
}

function parseSponsorStatus(value = "") {
  if (/联席/.test(value)) return "联席";
  if (/牵头|我行主承|兴业银行/.test(value)) return "牵头";
  if (/非我行主承|非/.test(value)) return "非我行主承";
  return "";
}

function normalizeBranchName(value = "") {
  const branch = String(value || "").trim();
  if (!branch) return "";
  return branch.endsWith("分行") ? branch : `${branch}分行`;
}

function applyInquiryValue(value, result) {
  const inquiryRanges = parseInquiryRanges(value);
  if (!inquiryRanges.length) return;
  result.inquiryRanges = inquiryRanges;
  result.inquiryLow = inquiryRanges[0].low;
  result.inquiryHigh = inquiryRanges[0].high;
  result.inquiryLow2 = inquiryRanges[1]?.low ?? null;
  result.inquiryHigh2 = inquiryRanges[1]?.high ?? null;
}

function parseInquiryRanges(value = "") {
  return [...String(value || "").matchAll(/(\d+(?:\.\d+)?)\s*%?\s*[-—~至]\s*(\d+(?:\.\d+)?)\s*%?/g)]
    .map((match) => ({ low: Number(match[1]), high: Number(match[2]) }));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseFirstLine(line, result) {
  const shortName = line.match(/^(\S+)/);
  if (shortName) result.shortName = shortName[1];

  const status = line.match(/(我行牵头、独立主承|我行牵头主承|我行主承|非我行主承|我行联席主承|联席主承|牵头主承|联席|牵头)/);
  if (status) {
    result.sponsorStatus = status[1].includes("联席")
      ? "联席"
      : status[1] === "非我行主承"
        ? "非我行主承"
        : "牵头";
  }

  if (status) {
    const branch = line.slice(status.index + status[1].length)
      .replace(/(?:非公开|公开|公募|私募)/g, "")
      .trim();
    if (branch) result.branch = branch;
  }
}

function parseSecondLine(line, result) {
  const duration = line.match(/(?:^|\s)(\d+(?:\.\d+)?(?:\+\d+(?:\.\d+)?)*(?:\/\d+(?:\.\d+)?(?:\+\d+(?:\.\d+)?)*)*\s*(?:D|M|Y|天|月|年)(?:期)?)(?:\s|$)/i);
  if (duration) {
    result.durationText = duration[1].replace(/\s+/g, "").toUpperCase();
    result.durationDays = durationToDays(result.durationText);
    result.durationParts = durationParts(result.durationText);
  }

  const scale = line.match(/规模(?:合计)?\s*(\d+(?:\.\d+)?(?:\s*\+\s*\d+(?:\.\d+)?)*)\s*亿/);
  if (scale) {
    result.issueScale = scale[1].split("+").reduce((sum, value) => sum + Number(value.trim()), 0);
  }

  const hidden = line.match(/隐含\s*([A-Z]+[+-]?(?:\(\d+\))?)/i);
  if (hidden) result.hiddenRating = hidden[1].toUpperCase();

  const ratingSegment = line
    .replace(duration?.[0] || "", " ")
    .replace(scale?.[0] || "", " ")
    .split("/隐含")[0]
    .trim();
  const rating = ratingSegment.match(/([A-Z]+[+-]?)(?:\(([^)]+)\))?/i);
  if (rating) {
    result.subjectRating = rating[1].toUpperCase();
    result.ratingAgency = normalizeRatingAgency(rating[2] || "");
  }
}

function parseThirdLine(line, result) {
  const inquiryIndex = line.search(/询价区间/);
  const inquiryText = inquiryIndex >= 0 ? line.slice(inquiryIndex + 4) : line;
  const inquiryRanges = [...inquiryText.matchAll(/(\d+(?:\.\d+)?)\s*%?\s*[-—~至]\s*(\d+(?:\.\d+)?)\s*%?/g)]
    .map((match) => ({ low: Number(match[1]), high: Number(match[2]) }));
  if (inquiryRanges.length) {
    result.inquiryRanges = inquiryRanges;
    result.inquiryLow = inquiryRanges[0].low;
    result.inquiryHigh = inquiryRanges[0].high;
    result.inquiryLow2 = inquiryRanges[1]?.low ?? null;
    result.inquiryHigh2 = inquiryRanges[1]?.high ?? null;
  }

  const venue = line.match(/(银行间|上交所|深交所|北交所)/);
  if (venue) {
    result.venue = venue[1];
    result.leadUnderwriter = line.slice(venue.index + venue[1].length)
      .replace(/(?:非公开|公开|公募|私募)/g, "")
      .trim();
  }
}

function parseOfferingType(text, result) {
  if (/(?:非公开|私募)/.test(text)) {
    result.offeringType = "私募";
    result.offeringTypeSource = "explicit";
    return;
  }
  if (/公开发行/.test(text) || /(?:^|[\s/，,])(?:公开|公募)(?:$|[\s/，,])/.test(text)) {
    result.offeringType = "公募";
    result.offeringTypeSource = "explicit";
    return;
  }
  if (!isExchangeVenue(result.venue)) return;
  const marker = exchangeSeriesMarker(result.shortName);
  if (marker === "G") {
    result.offeringType = "公募";
    result.offeringTypeSource = "short-name";
  } else if (marker === "F") {
    result.offeringType = "私募";
    result.offeringTypeSource = "short-name";
  }
}

const GENERIC_ISSUER_ALIASES = new Set([
  "发展",
  "投资",
  "控股",
  "集团",
  "城投",
  "城建",
  "建设",
  "交通",
  "交投",
  "产投",
  "国投",
  "国资",
  "资本",
  "实业",
  "置业",
  "金控",
  "文旅",
  "水务",
  "能源",
  "开发",
  "运营",
  "管理",
  "城市",
  "市政",
  "高速",
  "铁路",
  "轨交",
  "地铁",
  "地产",
  "资产",
  "产业",
  "公司",
  "有限",
  "股份",
]);

function compactIssuerText(value = "") {
  return String(value || "").replace(/[^\p{Letter}\p{Number}]/gu, "").toLowerCase();
}

function issuerTextLength(value = "") {
  return Array.from(value).length;
}

function isSpecificIssuerAlias(alias) {
  const text = compactIssuerText(alias);
  if (!text || GENERIC_ISSUER_ALIASES.has(text)) return false;
  if (/^[a-z0-9]+$/i.test(text)) return text.length >= 4;
  return issuerTextLength(text) >= 2;
}

function issuerMatchScore(queryValue, aliasValue, isLegalName = false) {
  const query = compactIssuerText(queryValue);
  const alias = compactIssuerText(aliasValue);
  if (!query || !alias) return 0;
  const queryLength = issuerTextLength(query);
  const aliasLength = issuerTextLength(alias);
  if (query === alias) return (isLegalName ? 1000 : 900) + aliasLength;
  if (isLegalName) {
    if (query.includes(alias) && aliasLength >= 6) return 800 + aliasLength;
    if (alias.includes(query) && queryLength >= 4) return 700 + queryLength;
    return 0;
  }
  if (!isSpecificIssuerAlias(alias)) return 0;
  return query.includes(alias) ? 500 + aliasLength : 0;
}

export function findIssuer(query, issuers = []) {
  const candidates = issuers.flatMap((issuer) => {
    const legalName = String(issuer.legalName || "").trim();
    const aliases = [...new Set((issuer.aliases || []).map((alias) => String(alias || "").trim()).filter(Boolean))];
    return [
      ...(legalName ? [{ issuer, alias: legalName, isLegalName: true }] : []),
      ...aliases.map((alias) => ({ issuer, alias, isLegalName: false })),
    ];
  });
  return candidates
    .map((candidate) => ({ ...candidate, score: issuerMatchScore(query, candidate.alias, candidate.isLegalName) }))
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score || right.alias.length - left.alias.length)[0]?.issuer || null;
}

export function normalizeSocietyCode(value = "") {
  const cleaned = String(value || "").trim().replace(/\s+/g, "").toUpperCase();
  return /^[0-9A-Z]{18}$/.test(cleaned) ? cleaned : "";
}

export function findIssuerBySocietyCode(societyCode, issuers = []) {
  const code = normalizeSocietyCode(societyCode);
  if (!code) return null;
  const matches = (issuers || []).filter((issuer) => normalizeSocietyCode(issuer?.societyCode) === code);
  return matches.length === 1 ? matches[0] : null;
}

// An explicit issuer identity is stronger than a bond nickname. Only a whole
// normalized legal name, registered former-name/alias, or unique 18-char USCC
// may resolve it. Do not let short substrings (e.g. 海控 inside 左海控股)
// authorize another issuer.
export function findIssuerByIdentity(name, issuers = [], options = {}) {
  const bySocietyCode = findIssuerBySocietyCode(options?.societyCode, issuers);
  if (bySocietyCode) return bySocietyCode;
  const identity = compactIssuerText(name);
  if (!identity) return null;
  const legalMatches = issuers.filter((issuer) => compactIssuerText(issuer.legalName) === identity);
  if (legalMatches.length) return legalMatches.length === 1 ? legalMatches[0] : null;
  const aliasMatches = issuers.filter((issuer) => (issuer.aliases || []).some(
    (alias) => isSpecificIssuerAlias(alias) && compactIssuerText(alias) === identity,
  ));
  return aliasMatches.length === 1 ? aliasMatches[0] : null;
}

export function matchProjectIssuer(project = {}, issuers = []) {
  if (isAbsProject(project)) {
    const enhancer = String(project?.absInfo?.creditEnhancementParty || "").trim();
    if (enhancer) {
      const matchedEnhancer = findIssuerByIdentity(enhancer, issuers);
      if (matchedEnhancer) return matchedEnhancer;
    }
  }
  const hasExplicitIdentity = Boolean(
    normalizeSocietyCode(project?.societyCode) || String(project?.issuerName || "").trim(),
  );
  return hasExplicitIdentity
    ? findIssuerByIdentity(project?.issuerName || "", issuers, { societyCode: project?.societyCode || "" })
    : findIssuer(project?.shortName || "", issuers);
}

export function renameIssuerPreservingAliases(issuer, nextLegalName, options = {}) {
  if (!issuer || typeof issuer !== "object") throw new Error("待更名的主体不存在。");
  const trimmedNewName = String(nextLegalName || "").trim();
  if (!trimmedNewName) throw new Error("主体正式名称不能为空。");
  const oldLegalName = String(issuer.legalName || "").trim();
  const newKey = compactIssuerText(trimmedNewName);
  const oldKey = compactIssuerText(oldLegalName);
  const mergedAliases = [];
  const seen = new Set();
  const pushAlias = (value) => {
    const text = String(value || "").trim();
    const key = compactIssuerText(text);
    if (!text || !key || key === newKey || seen.has(key)) return;
    seen.add(key);
    mergedAliases.push(text);
  };
  if (oldLegalName && oldKey && oldKey !== newKey) pushAlias(oldLegalName);
  for (const alias of issuer.aliases || []) pushAlias(alias);
  const nextSocietyCode = normalizeSocietyCode(options?.societyCode) || normalizeSocietyCode(issuer.societyCode);
  return normalizeIssuer({
    ...issuer,
    legalName: trimmedNewName,
    aliases: mergedAliases,
    societyCode: nextSocietyCode,
  });
}

const FORMAL_ISSUER_NAME_PATTERN = /(公司|集团|银行|中心|局|院|社|行|协会|委员会|合伙企业)$/u;

export function detectIssuerRenameCandidate(project = {}, issuer = null, options = {}) {
  if (!issuer?.id || !issuer?.legalName) return null;
  if (isAbsProject(project)) return null;
  const newLegalName = String(project?.issuerName || "").trim();
  if (!newLegalName || issuerTextLength(compactIssuerText(newLegalName)) < 4 || !isSpecificIssuerAlias(newLegalName)) {
    return null;
  }
  const newKey = compactIssuerText(newLegalName);
  const oldKey = compactIssuerText(issuer.legalName);
  if (!newKey || !oldKey || newKey === oldKey) return null;
  const alreadyAlias = (issuer.aliases || []).some((alias) => compactIssuerText(alias) === newKey);
  if (alreadyAlias) return null;

  const projCode = normalizeSocietyCode(project?.societyCode);
  const issuerCode = normalizeSocietyCode(issuer?.societyCode);
  if (projCode && issuerCode && projCode !== issuerCode) return null;

  const matchedBySocietyCode = Boolean(projCode && issuerCode && projCode === issuerCode);
  if (!matchedBySocietyCode && !(options?.allowWithoutMatchingCode === true && FORMAL_ISSUER_NAME_PATTERN.test(newLegalName))) {
    return null;
  }
  return {
    issuerId: issuer.id,
    oldLegalName: issuer.legalName,
    newLegalName,
    societyCode: projCode || issuerCode,
    matchedBySocietyCode,
  };
}

export function issuerSearchTerms(issuer = {}) {
  if (!issuer || typeof issuer !== "object") return [];
  return [...new Set([
    issuer.legalName,
    ...(issuer.aliases || []),
    normalizeSocietyCode(issuer.societyCode),
    issuer.linkedBranch || issuer.defaultBranch,
  ].map((value) => String(value || "").trim()).filter(Boolean))];
}

export function projectSearchHaystack(project = {}, issuers = []) {
  const linkedById = isAbsProject(project) && project?.absInfo?.creditEnhancementIssuerId
    ? (issuers || []).find((item) => item.id === project.absInfo.creditEnhancementIssuerId) || null
    : null;
  const linkedIssuer = linkedById || matchProjectIssuer(project, issuers);
  const parts = [
    project?.shortName,
    ...(project?.shortNames || []),
    project?.issuerName,
    normalizeSocietyCode(project?.societyCode),
    project?.branch,
    project?.leadUnderwriter,
    ...(linkedIssuer ? [
      linkedIssuer.legalName,
      ...(linkedIssuer.aliases || []),
      normalizeSocietyCode(linkedIssuer.societyCode),
    ] : []),
  ].map((value) => String(value || "").trim()).filter(Boolean);
  return parts.join(" ").toLowerCase();
}

export function buildBondFullName(shortName, legalName, project = {}) {
  if (!shortName || !legalName) return "";
  const match = shortName.match(/^(\d{2}).*?(SCP|CP|MTN|PPN)(\d{3})(?:[A-Z](?:\/[A-Z])?)?$/i);
  if (match) {
    const year = 2000 + Number(match[1]);
    const type = BOND_TYPES[match[2].toUpperCase()];
    const issueNumber = chineseNumber(Number(match[3]));
    return `${legalName}${year}年度第${issueNumber}期${type}`;
  }

  if (!isExchangeVenue(project.venue)) return "";
  const exchangeMatch = shortName.match(/^(\d{2})/);
  const seriesMarker = exchangeSeriesMarker(shortName);
  const offeringType = inferOfferingType(project);
  const issueNumber = numberOrNull(project.exchangeIssueNumber);
  if (!exchangeMatch || (seriesMarker && !["G", "F"].includes(seriesMarker)) || !offeringType || !Number.isInteger(issueNumber) || issueNumber < 1) return "";
  const year = 2000 + Number(exchangeMatch[1]);
  const issueNumberText = chineseNumber(issueNumber);
  const issuance = offeringType === "私募" ? "非公开" : "公开";
  return `${legalName}${year}年面向专业投资者${issuance}发行公司债券(第${issueNumberText}期)`;
}

export function normalizeBondFullNameForProject(fullName, project = {}) {
  const text = String(fullName || "").trim();
  if (!text) return "";
  if (!isDualTranche(project)) return text;
  return text
    .replace(/\s*[（(]\s*品种(?:[一二三四五六七八九十]+|\d+)\s*[）)]\s*$/u, "")
    .replace(/\s*品种(?:[一二三四五六七八九十]+|\d+)\s*$/u, "")
    .trim();
}

export function calculateSuggestion(project, issuer) {
  if (isAbsProject(project)) return calculateAbsSuggestion(project, issuer);
  const warnings = [];
  const credit = issuer?.credit || {};
  const offeringType = inferOfferingType(project);
  const exchangeOfferingUnknown = isExchangeVenue(project.venue) && !offeringType;
  const approvedRatio = exchangeOfferingUnknown
    ? null
    : offeringType === "私募" && Number.isFinite(numberOrNull(credit.privateRatio))
      ? numberOrNull(credit.privateRatio)
      : numberOrNull(credit.approvedRatio);
  const commonCaps = [];
  const creditTermDays = String(credit.investmentTermText || "").trim()
    ? durationToDays(credit.investmentTermText) : numberOrNull(credit.investmentTermDays);
  if (!Number.isFinite(creditTermDays) || creditTermDays <= 0) {
    warnings.push("授信投资期限缺失或无法解析，无法确认期限覆盖，暂不计算投资比例和金额，请核对授信资料。");
  }

  if (["牵头", "联席"].includes(project.sponsorStatus)) {
    commonCaps.push({ value: 20, reason: "兴业银行参与主承，投资比例上限为20%" });
  }

  const parts = projectDurationParts(project);
  const trancheSuggestions = parts.map((durationText, index) => {
    const caps = [...commonCaps];
    const parsedDays = durationToDays(durationText);
    const durationDays = parts.length === 1 && Number.isFinite(project.durationDays)
      && (!String(durationText || "").trim() || Number.isFinite(parsedDays)) ? project.durationDays : parsedDays;
    const termCoverageKnown = Number.isFinite(durationDays) && durationDays > 0
      && Number.isFinite(creditTermDays) && creditTermDays > 0;
    const exceedsCreditTerm = termCoverageKnown && durationDays > creditTermDays;
    if (!Number.isFinite(durationDays) || durationDays <= 0) {
      warnings.push(`债券期限“${durationText || "未填写"}”无法解析，无法确认期限覆盖，暂不计算投资比例和金额。`);
    }

    caps.push(...overdueRatingCaps(project.hiddenRating, offeringType, durationText, exceedsCreditTerm));

    let ratio = termCoverageKnown ? approvedRatio : null;
    if (Number.isFinite(ratio)) {
      for (const cap of caps) ratio = Math.min(ratio, cap.value);
    }
    return { index, durationText, durationDays, suggestedRatio: ratio, caps, exceedsCreditTerm, termCoverageKnown };
  });
  const caps = uniqueCaps(trancheSuggestions.flatMap((item) => item.caps));
  const suggestedRatios = trancheSuggestions.map((item) => item.suggestedRatio).filter(Number.isFinite);
  const suggestedRatio = trancheSuggestions.every(item => item.termCoverageKnown) && suggestedRatios.length ? Math.max(...suggestedRatios) : null;

  if (!Number.isFinite(approvedRatio)) {
    warnings.push(exchangeOfferingUnknown
      ? "交易所债券发行方式未确认，暂不计算投资比例和金额。"
      : "主体资料中缺少授信投资比例，无法计算建议比例和投资金额。");
  }
  if (trancheSuggestions.some((item) => item.suggestedRatio === 0)) {
    warnings.push("部分期限因超授信期限及隐含评级规则不可投资，建议限投可投期限。");
  }

  const investmentAmount =
    Number.isFinite(project.issueScale) && Number.isFinite(suggestedRatio)
      ? floorInvestmentAmount(project.issueScale * suggestedRatio / 100)
      : null;

  return {
    offeringType,
    approvedRatio,
    suggestedRatio,
    investmentAmount,
    caps,
    trancheSuggestions,
    warnings,
  };
}

// Investment amounts are in 亿元. One bidding lot is 1000万元 (0.1亿元).
// Correct only machine-precision noise at exact lot boundaries before flooring.
export function floorInvestmentAmount(value) {
  if (!Number.isFinite(value)) return null;
  const lots = value * 10;
  return Math.floor(lots + Number.EPSILON * Math.max(1, Math.abs(lots)) * 2) / 10;
}

// ABS investment amounts are floored to 100万元 (0.01亿元).
// Correct only machine-precision noise at exact 0.01亿元 boundaries before flooring.
export function floorAbsInvestmentAmount(value) {
  if (!Number.isFinite(value)) return null;
  const lots = value * 100;
  return Math.floor(lots + Number.EPSILON * Math.max(1, Math.abs(lots)) * 4) / 100;
}

export function determineApprover(hiddenRating, investmentAmount, isRealEstate) {
  if (isRealEstate) return "本笔为房地产债业务，由林总终批。";
  if (!Number.isFinite(investmentAmount)) return "【待确认终批层级】";

  if (["AAA+", "AAA"].includes(hiddenRating)) {
    if (investmentAmount > 10) return "本笔业务由周总终批。";
    if (investmentAmount > 8) return "本笔业务由金处终批。";
    return "本笔业务由处室终批。";
  }

  if (investmentAmount > 4) return "本笔业务由周总终批。";
  if (investmentAmount > 3.2) return "本笔业务由金处终批。";
  return "本笔业务由处室终批。";
}

export function buildUnderwriter(project) {
  const underwriters = parseUnderwriterNames(project.leadUnderwriter);
  if (project.sponsorStatus === "牵头") return "兴业银行";
  if (project.sponsorStatus === "联席") {
    const leadNames = underwriters.filter((name) => !isXingyeUnderwriter(name));
    const names = uniqueNonEmpty([...leadNames, "兴业银行"]);
    return names.length > 1 ? names.join("、") : "【待补充牵头主承销商】、兴业银行";
  }
  return underwriters.length ? underwriters.join("、") : "【待补充主承销商】";
}

export function parseUnderwriterNames(value = "") {
  return uniqueNonEmpty(
    String(value || "")
      .split(/[、,，;；/]/)
      .map(formatUnderwriterName),
  );
}

const UNDERWRITER_SHORT_NAME_OVERRIDES = new Map([
  ["中国国际金融", "中金公司"],
]);

function formatUnderwriterName(value = "") {
  const normalized = String(value || "")
    .trim()
    .replace(/^(牵头主承销商|主承销商|簿记管理人|簿记人)[:：]?/, "")
    .replace(/(股份有限公司|有限责任公司|责任有限公司|有限公司)$/u, "")
    .trim();
  return UNDERWRITER_SHORT_NAME_OVERRIDES.get(normalized) || normalized;
}

function isXingyeUnderwriter(value = "") {
  return /兴业银行/.test(value);
}

function uniqueNonEmpty(values = []) {
  return [...new Set(values.map((value) => String(value || "").trim()).filter(Boolean))];
}

function formatCreditTermCoverageSentence(suggestion, branch) {
  // Use the same tranche scope as the recommendation and bid-rate wording.
  // An excluded overdue tranche must not make the remaining investment overdue.
  if (!recommendationTrancheSuggestions(suggestion).some((item) => item.exceedsCreditTerm)) return "";
  return `本笔业务期限不覆盖，要求${branch || "【待补充联动分行】"}及时续作授信，或在授信到期前三个月通知我部，避免超期限持有。`;
}

export function formatCreditSentence(issuer) {
  const credit = issuer?.credit || {};
  if (credit.rawText?.trim()) return trimEndingPunctuation(credit.rawText);

  const level = credit.approvalLevel || "【待补充审批层级】";
  const amount = Number.isFinite(numberOrNull(credit.approvedAmount))
    ? `${formatNumber(credit.approvedAmount)}亿`
    : "【待补充批复金额】";
  const offeringType = credit.offeringType
    || (String(credit.rawText || "").includes("公私募") ? "公募、私募" : "【待补充公募/私募】");
  const ratio = Number.isFinite(numberOrNull(credit.approvedRatio))
    ? `${formatNumber(credit.approvedRatio)}%`
    : "【待补充比例】";
  const term = credit.investmentTermText || daysToTermText(credit.investmentTermDays) || "【待补充投资期限】";
  return `${level}批${amount}，${offeringType}，${ratio}，${term}`;
}

export function generateOpinion(project, issuer) {
  if (isAbsProject(project)) return generateAbsOpinion(project, issuer);
  const suggestion = calculateSuggestion(project, issuer);
  const fullName = normalizeBondFullNameForProject(project.fullName, project)
    || buildBondFullName(project.shortName, issuer?.legalName, project);
  const branch = project.branch || issuer?.linkedBranch || issuer?.defaultBranch || "【待补充联动分行】";
  const underwriter = buildUnderwriter(project);
  const ratingAgency = normalizeRatingAgency(project.ratingAgency);
  const rating = project.subjectRating
    ? `${project.subjectRating}${ratingAgency ? `(${ratingAgency})` : ""}`
    : "【待补充主体评级】";
  const dualTranche = isDualTranche(project);
  const issueScale = Number.isFinite(project.issueScale)
    ? `${dualTranche ? "合计" : ""}${formatNumber(project.issueScale)}亿元`
    : "【待补充发行规模】";
  const duration = formatProjectDuration(project);
  const inquiry = formatProjectInquiry(project);
  const amount = Number.isFinite(suggestion.investmentAmount)
    ? `${formatNumber(suggestion.investmentAmount)}亿元`
    : "【待补充投资金额】";
  const ratio = formatSuggestionRatio(suggestion, dualTranche);
  const bidRateItems = recommendationTrancheSuggestions(suggestion);
  const bidRateSentence = dualTranche
    ? bidRateItems.map((item) => `${formatDuration(item.durationText)}期一级投标利率不低于${formatBidRate(project, item.index)}%`).join("、")
    : `一级投标利率不低于${formatBidRate(project, 0)}%`;
  const creditSentence = formatCreditSentence(issuer);
  const approver = determineApprover(project.hiddenRating, suggestion.investmentAmount, Boolean(issuer?.isRealEstate));
  const recommendationAmount = formatRecommendationAmount(suggestion, amount, dualTranche);
  const creditTermCoverageSentence = formatCreditTermCoverageSentence(suggestion, branch);
  const guaranteeClause = formatGuaranteeClause(project.guaranteeInfo);

  const opinion = [
    `${branch}申请与资金营运中心一二级联动投资${fullName || "【待补充债券全称】"}。`,
    `预计发行规模${issueScale}，发行期限${duration}，主体信用评级为${rating}${guaranteeClause}，主承销商为${underwriter}，预计利率区间为${inquiry}。`,
    `授信方面，${creditSentence}。`,
    dualTranche
      ? `${branch}拟申请投资金额合计不超过${amount}。`
      : `${branch}拟申请投资金额不超过${amount}、${bidRateSentence}。`,
    dualTranche
      ? `${recommendationAmount}、${ratio}、${bidRateSentence}。`
      : `建议投资金额不超过${amount}、投资比例不超过最终发行规模的${ratio}、${bidRateSentence}。`,
    creditTermCoverageSentence,
    "本流程可用于一级、二级市场投资。",
    "以上妥否，请领导审核。",
    approver,
  ].filter(Boolean).join("");

  const warnings = [...project.warnings, ...suggestion.warnings];
  if (!issuer) warnings.push("未匹配到主体资料，请选择或新增主体。");
  if (!fullName) warnings.push("无法根据简称生成债券全称，请手工填写。");
  if (bidRateItems.some((item) => !Number.isFinite(bidRateValue(project, item.index)))) {
    warnings.push("未识别市场估值，一级投标利率需手工填写。");
  }
  const guaranteeInfo = normalizeGuaranteeInfo(project.guaranteeInfo);
  if (guaranteeInfo.guarantors.length && !guaranteeInfo.method) {
    warnings.push("已识别担保人，但返回资料无法直接确认担保方式，请根据发行文件补充。");
  }
  for (const guarantor of guaranteeInfo.guarantors) {
    if (!guarantor.subjectRating || !guarantor.ratingAgency) {
      warnings.push(`担保人“${guarantor.name}”的主体评级或评级机构未完整识别，请核对。`);
    }
  }

  return { opinion, suggestion, approver, fullName, warnings };
}

function formatGuaranteeClause(input = {}) {
  const info = normalizeGuaranteeInfo(input);
  if (!info.guarantors.length) return "";
  const parties = info.guarantors.map((guarantor) => {
    const rating = [guarantor.subjectRating, guarantor.ratingAgency].filter(Boolean).join("，");
    return `${guarantor.name}${rating ? `(${rating})` : ""}`;
  });
  const joined = parties.length <= 2
    ? parties.join("和")
    : `${parties.slice(0, -1).join("、")}和${parties.at(-1)}`;
  return `，由${joined}提供${info.method || "【待补充担保方式】"}`;
}

function calculateAbsSuggestion(project, issuer) {
  const abs = defaultAbsInfo(project.absInfo);
  const tranches = abs.tranches.map((tranche) => ({
    ...tranche,
    selected: tranche.selected || absTrancheMatchesSelection(tranche, project, abs),
  }));
  const selected = tranches.filter((tranche) => tranche.selected);
  const investable = selected.length ? selected : tranches.filter(isInvestableAbsTranche);
  const ratio = numberOrNull(abs.approvalRatio) ?? 20;
  const approvalAmount = numberOrNull(abs.approvalAmount);
  const flooredApprovalAmount = Number.isFinite(approvalAmount) ? floorAbsInvestmentAmount(approvalAmount) : null;
  const selectedScale = sumNumbers(investable.map((tranche) => tranche.scale));
  const multiSelected = investable.length > 1;
  const explicitApplicationAmount = numberOrNull(abs.applicationAmount);
  const explicitRecommendedAmount = numberOrNull(abs.recommendedAmount);
  const trancheSuggestions = investable.length
    ? investable.map((tranche, index) => {
        const scale = numberOrNull(tranche.scale);
        const scaleCap = Number.isFinite(scale) && Number.isFinite(ratio)
          ? floorAbsInvestmentAmount(scale * ratio / 100)
          : null;
        const trancheAutoCap = Number.isFinite(flooredApprovalAmount) && Number.isFinite(scaleCap)
          ? Math.min(flooredApprovalAmount, scaleCap)
          : (scaleCap ?? flooredApprovalAmount);
        const explicitTrancheApp = numberOrNull(tranche.applicationAmount);
        const explicitTrancheRec = numberOrNull(tranche.recommendedAmount);
        const trancheApp = floorAbsInvestmentAmount(
          explicitTrancheApp ?? (multiSelected ? null : explicitApplicationAmount) ?? trancheAutoCap,
        );
        const trancheRec = floorAbsInvestmentAmount(
          explicitTrancheRec ?? (multiSelected ? null : explicitRecommendedAmount) ?? trancheApp,
        );
        return {
          index,
          durationText: tranche.expectedTerm || tranche.expectedMaturityDate || tranche.className || `分档${index + 1}`,
          suggestedRatio: ratio,
          className: absTrancheDisplayClassName(tranche, index),
          shortName: tranche.shortName,
          scaleCap,
          investmentAmount: scaleCap,
          applicationAmount: trancheApp,
          recommendedAmount: trancheRec,
          hasExplicitApplicationAmount: Number.isFinite(explicitTrancheApp),
          hasExplicitRecommendedAmount: Number.isFinite(explicitTrancheRec),
        };
      })
    : [{ index: 0, durationText: abs.selectedClass || "优先级", suggestedRatio: ratio }];

  const allScaleCaps = investable.length > 0 && trancheSuggestions.every((item) => Number.isFinite(item.scaleCap));
  const calculatedAmount = allScaleCaps
    ? round(trancheSuggestions.reduce((sum, item) => sum + item.scaleCap, 0), 4)
    : (Number.isFinite(selectedScale) && Number.isFinite(ratio)
        ? floorAbsInvestmentAmount(selectedScale * ratio / 100)
        : null);
  const hasAnyExplicitTrancheApp = investable.length > 0 && trancheSuggestions.some((item) => item.hasExplicitApplicationAmount);
  const hasAnyExplicitTrancheRec = investable.length > 0 && trancheSuggestions.some((item) => item.hasExplicitRecommendedAmount);
  const trancheAppSum = investable.length > 0 && trancheSuggestions.every((item) => Number.isFinite(item.applicationAmount))
    ? round(trancheSuggestions.reduce((sum, item) => sum + item.applicationAmount, 0), 4)
    : null;
  const trancheRecSum = investable.length > 0 && trancheSuggestions.every((item) => Number.isFinite(item.recommendedAmount))
    ? round(trancheSuggestions.reduce((sum, item) => sum + item.recommendedAmount, 0), 4)
    : null;

  let applicationAmount;
  if (!investable.length) {
    applicationAmount = floorAbsInvestmentAmount(explicitApplicationAmount ?? flooredApprovalAmount);
  } else if (!multiSelected) {
    applicationAmount = trancheSuggestions[0].applicationAmount;
  } else if (hasAnyExplicitTrancheApp) {
    applicationAmount = floorAbsInvestmentAmount(trancheAppSum ?? explicitApplicationAmount);
  } else if (Number.isFinite(explicitApplicationAmount)) {
    applicationAmount = floorAbsInvestmentAmount(explicitApplicationAmount);
  } else {
    applicationAmount = Number.isFinite(flooredApprovalAmount) && Number.isFinite(trancheAppSum)
      ? floorAbsInvestmentAmount(Math.min(flooredApprovalAmount, trancheAppSum))
      : floorAbsInvestmentAmount(flooredApprovalAmount ?? trancheAppSum);
  }

  let recommendedAmount;
  if (!investable.length) {
    recommendedAmount = floorAbsInvestmentAmount(explicitRecommendedAmount ?? applicationAmount);
  } else if (!multiSelected) {
    recommendedAmount = trancheSuggestions[0].recommendedAmount;
  } else if (hasAnyExplicitTrancheRec) {
    recommendedAmount = floorAbsInvestmentAmount(trancheRecSum ?? explicitRecommendedAmount ?? applicationAmount);
  } else if (Number.isFinite(explicitRecommendedAmount)) {
    recommendedAmount = floorAbsInvestmentAmount(explicitRecommendedAmount);
  } else if (hasAnyExplicitTrancheApp) {
    recommendedAmount = floorAbsInvestmentAmount(trancheRecSum ?? applicationAmount);
  } else {
    recommendedAmount = applicationAmount;
  }

  const warnings = [];
  if (!abs.creditApprovalId) {
    warnings.push("ABS 项目尚未关联 50217 批单，禁止使用普通信用债 50206 授信替代。");
  }
  if (!Number.isFinite(numberOrNull(abs.approvalRatio))) {
    warnings.push("50217 批单未提供投资比例，暂按 20% 生成，请复核。");
  }
  const textApprovalAmount = numberOrNull(String(abs.creditApprovalText || "").match(/(?:储架)?批\s*([\d.]+)\s*亿/)?.[1]);
  if (Number.isFinite(approvalAmount) && Number.isFinite(textApprovalAmount) && Math.abs(approvalAmount - textApprovalAmount) > 0.0001) {
    warnings.push(`50217 批单批复金额（${formatNumber(approvalAmount)}亿元）与授信表述（${formatNumber(textApprovalAmount)}亿元）不一致，请核对主体与授信库中的 50217 批单。`);
  }
  if (!Number.isFinite(applicationAmount)) warnings.push("ABS 申请投标金额待补充。");
  const trancheRatioConflicts = trancheSuggestions.filter((item) =>
    Number.isFinite(item.scaleCap)
    && [item.applicationAmount, item.recommendedAmount].some((val) => Number.isFinite(val) && val > item.scaleCap + 1e-9),
  );
  const aggregateRatioConflict = Number.isFinite(calculatedAmount)
    && [applicationAmount, recommendedAmount].some((val) => Number.isFinite(val) && val > calculatedAmount + 1e-9);
  const amountRatioConflict = trancheRatioConflicts.length > 0 || aggregateRatioConflict;
  if (amountRatioConflict) {
    if (multiSelected && trancheRatioConflicts.length) {
      const detail = trancheRatioConflicts
        .map((item) => `${item.className || item.shortName || item.durationText}上限${formatNumber(item.scaleCap)}亿元`)
        .join("、");
      warnings.push(`ABS申请或建议金额超过对应分档规模的${formatNumber(ratio)}%（${detail}）。请核对50217批复金额、各分档规模及比例，确认后再保存。`);
    } else {
      warnings.push(`ABS申请或建议金额超过所选分档规模的${formatNumber(ratio)}%（${formatNumber(calculatedAmount)}亿元）。请核对50217批复金额、所选分档规模及比例，确认后再保存。`);
    }
  }
  if (multiSelected && Number.isFinite(trancheAppSum)) {
    if (Number.isFinite(flooredApprovalAmount) && trancheAppSum > flooredApprovalAmount + 1e-9) {
      if (hasAnyExplicitTrancheApp) {
        warnings.push(`所选各分档申请金额合计（${formatNumber(trancheAppSum)}亿元）超过50217批复金额（${formatNumber(flooredApprovalAmount)}亿元），请核对各档金额与50217批单。`);
      } else {
        warnings.push(`所选各分档可投金额合计（${formatNumber(trancheAppSum)}亿元）超过50217批复金额（${formatNumber(flooredApprovalAmount)}亿元），ABS不支持跨档互拨，请在分档结构中填写各档实际申请/建议金额。`);
      }
    } else if (!hasAnyExplicitTrancheApp && Number.isFinite(explicitApplicationAmount) && Number.isFinite(applicationAmount) && trancheAppSum > applicationAmount + 1e-9) {
      warnings.push(`所选各分档上限合计（${formatNumber(trancheAppSum)}亿元）高于申请总额（${formatNumber(applicationAmount)}亿元），ABS不支持跨档互拨，建议在分档结构中明确各档金额。`);
    }
  }

  return {
    offeringType: "ABS",
    approvedRatio: ratio,
    suggestedRatio: ratio,
    investmentAmount: applicationAmount,
    recommendedAmount,
    applicationAmount,
    amountRatioConflict,
    caps: Number.isFinite(ratio) ? [{ value: ratio, reason: `ABS 优先档投资比例不超过${formatNumber(ratio)}%` }] : [],
    trancheSuggestions,
    selectedTranches: investable,
    warnings,
  };
}

function formatAbsBidAmountClause(trancheSuggestions, totalAmount, selectedClassText, kind = "application") {
  if (!Array.isArray(trancheSuggestions) || trancheSuggestions.length <= 1) {
    const amountText = Number.isFinite(numberOrNull(totalAmount))
      ? `${formatNumber(totalAmount)}亿元`
      : "【待补充申请金额】";
    return `${selectedClassText}金额不超过${amountText}`;
  }
  const parts = trancheSuggestions.map((item, index) => {
    const name = item.className || item.shortName || item.durationText || `分档${index + 1}`;
    const value = kind === "recommended"
      ? (item.recommendedAmount ?? item.applicationAmount)
      : item.applicationAmount;
    const amountText = Number.isFinite(numberOrNull(value))
      ? `${formatNumber(value)}亿元`
      : "【待补充申请金额】";
    return `${name}金额不超过${amountText}`;
  });
  return parts.join("、");
}

function generateAbsOpinion(project, issuer) {
  const abs = defaultAbsInfo(project.absInfo);
  const suggestion = calculateAbsSuggestion({ ...project, absInfo: abs }, issuer);
  const branch = project.branch || issuer?.linkedBranch || issuer?.defaultBranch || "【待补充联动分行】";
  const planName = abs.planName || project.fullName || "【待补充专项计划/资产支持产品名称】";
  const totalScale = numberOrNull(abs.totalScale ?? project.issueScale);
  const issueScaleText = Number.isFinite(totalScale) ? `${formatNumber(totalScale)}亿元` : "【待补充发行规模】";
  const tranches = abs.tranches.length ? abs.tranches : suggestion.selectedTranches;
  const descriptiveTranches = tranches.filter(isInvestableAbsTranche);
  const displayedTranches = descriptiveTranches.length ? descriptiveTranches : tranches;
  const selectedTranches = suggestion.selectedTranches?.length ? suggestion.selectedTranches : displayedTranches;
  const selectedClassText = formatAbsClassList(selectedTranches) || abs.selectedClass || "优先级";
  const applicationBidClause = formatAbsBidAmountClause(
    suggestion.trancheSuggestions,
    suggestion.applicationAmount,
    selectedClassText,
    "application",
  );
  const recommendedBidClause = formatAbsBidAmountClause(
    suggestion.trancheSuggestions,
    suggestion.recommendedAmount ?? suggestion.applicationAmount,
    selectedClassText,
    "recommended",
  );
  const ratioText = Number.isFinite(numberOrNull(suggestion.suggestedRatio))
    ? `${formatNumber(suggestion.suggestedRatio)}%`
    : "【待补充比例】";
  const creditSentence = abs.creditApprovalText
    ? trimEndingPunctuation(abs.creditApprovalText)
    : formatAbsCreditSentence(abs, issuer, selectedClassText, ratioText);
  const bookPrefix = abs.bookDate ? `【${abs.bookDate.replace(/-/g, "")}簿记】` : "";
  const trancheSentence = formatAbsTrancheSentence(displayedTranches, abs);
  const ratingSentence = formatAbsRatingSentence(displayedTranches);
  const assetSentence = abs.underlyingAsset
    ? `基础资产为：${trimEndingPunctuation(abs.underlyingAsset)}`
    : "基础资产为：【待补充基础资产】";
  const enhancerSentence = abs.creditEnhancementParty
    ? `${abs.creditEnhancementType || "差额支付承诺人"}为${trimEndingPunctuation(abs.creditEnhancementParty)}`
    : "【待补充差额支付承诺人/流动性支持承诺人】";
  const rateSentence = formatAbsRateSentence(selectedTranches);
  const ratioSentence = formatAbsRatioSentence(selectedClassText, ratioText, selectedTranches);
  const approver = "本笔业务由处室终批。";

  const opinion = [
    `${bookPrefix}${branch}拟与资金营运中心联动投资“${planName}”，发行规模${issueScaleText}${trancheSentence ? `，其中${trancheSentence}` : ""}。`,
    ratingSentence,
    `${assetSentence}，${enhancerSentence}。`,
    `授信方面，${creditSentence}。`,
    `${branch}拟申请投标${applicationBidClause}。`,
    `拟建议投标${recommendedBidClause}${ratioSentence}。`,
    rateSentence,
    "以上妥否，请领导审核。",
    approver,
  ].filter(Boolean).join("");

  const warnings = [...(project.warnings || []), ...suggestion.warnings];
  if (!abs.planName && !project.fullName) warnings.push("ABS 专项计划/产品名称待补充。");
  if (!displayedTranches.length) warnings.push("ABS 分档结构待补充。");
  if (!abs.underlyingAsset) warnings.push("ABS 基础资产待补充。");
  if (!abs.creditEnhancementParty) warnings.push("ABS 差额支付承诺人/流动性支持承诺人待补充。");
  if (selectedTranches.some((tranche) => !Number.isFinite(numberOrNull(tranche.inquiryLow)) || !Number.isFinite(numberOrNull(tranche.inquiryHigh)))) {
    warnings.push("ABS 优先档投标利率区间待补充。");
  }

  return { opinion, suggestion, approver, fullName: planName, warnings };
}

function absTrancheMatchesSelection(tranche, project, abs) {
  const query = String(project.shortName || "").trim();
  const selected = String(abs.selectedClass || "").trim();
  const values = [tranche.className, tranche.shortName].map((value) => String(value || "").trim()).filter(Boolean);
  if (selected && values.some((value) => value.includes(selected) || selected.includes(value))) return true;
  if (query && values.some((value) => value.includes(query) || query.includes(value))) return true;
  return false;
}

function isInvestableAbsTranche(tranche = {}) {
  const value = `${absTrancheDisplayClassName(tranche, 0, false)} ${tranche.shortName || ""}`;
  return !/(次级|劣后|夹层)/.test(value);
}

function sumNumbers(values = []) {
  const numbers = values.map(numberOrNull).filter(Number.isFinite);
  return numbers.length ? round(numbers.reduce((sum, value) => sum + value, 0), 4) : null;
}

function formatAbsClassList(tranches = []) {
  const names = uniqueNonEmpty(tranches.map((tranche, index) => absTrancheDisplayClassName(tranche, index, false)));
  if (!names.length) return "";
  return names.join("、");
}

function absTrancheDisplayClassName(tranche = {}, index = 0, allowGeneric = true) {
  const className = normalizeAbsClassName(
    tranche.className || tranche.trancheLevel || tranche.absClassName || inferAbsClassNameFromShortName(tranche.shortName),
  );
  if (className) return className;
  if (!allowGeneric) return "";
  return tranche.shortName || `分档${index + 1}`;
}

function formatAbsTrancheSentence(tranches = [], abs = {}) {
  return tranches.map((tranche, index) => {
    const className = absTrancheDisplayClassName(tranche, index);
    const scale = Number.isFinite(numberOrNull(tranche.scale)) ? `${formatNumber(tranche.scale)}亿元` : "【待补充规模】";
    const share = Number.isFinite(numberOrNull(tranche.sharePct)) ? `，占比${formatNumber(tranche.sharePct)}%` : "";
    const expectedMaturityDate = tranche.expectedMaturityDate || inferAbsExpectedMaturityDate(tranche.expectedTerm, abs.bookDate);
    const maturity = expectedMaturityDate
      ? `，预期到期日为${expectedMaturityDate.replace(/-/g, "/")}`
      : tranche.expectedTerm
        ? `，预期期限${tranche.expectedTerm}`
        : "";
    return `${className}${scale}${share}${maturity}`;
  }).join("；");
}

export function inferAbsExpectedMaturityDate(expectedTerm = "", bookDate = "") {
  const base = formatAbsDate(bookDate);
  const term = String(expectedTerm || "").trim().toUpperCase();
  if (!base || !term) return "";
  const match = term.match(/^(\d+(?:\.\d+)?)\s*(D|天|M|月|Y|年)$/i);
  if (!match) return "";
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return "";
  const date = new Date(`${base}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return "";
  const unit = match[2].toUpperCase();
  if (unit === "D" || unit === "天") {
    date.setUTCDate(date.getUTCDate() + Math.round(value));
  } else if (unit === "M" || unit === "月") {
    date.setUTCMonth(date.getUTCMonth() + Math.round(value));
  } else if (unit === "Y" || unit === "年") {
    date.setUTCFullYear(date.getUTCFullYear() + Math.round(value));
  } else {
    return "";
  }
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

export function inferAbsExpectedTermFromDates(bookDate = "", expectedMaturityDate = "") {
  const start = formatAbsDate(bookDate);
  const end = formatAbsDate(expectedMaturityDate);
  if (!start || !end) return "";
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return "";
  const days = Math.round((endMs - startMs) / 86400000);
  if (days < 365) return `${days}D`;
  const years = round(days / 365, 2);
  return `${years}Y`;
}

function formatAbsRatingSentence(tranches = []) {
  const rated = tranches.filter((tranche) => tranche.debtRating);
  if (!rated.length) return "";
  const first = rated[0];
  const same = rated.every((tranche) =>
    tranche.debtRating === first.debtRating && (tranche.debtRatingAgency || "") === (first.debtRatingAgency || ""));
  if (same) {
    const names = formatAbsClassList(rated);
    const agency = first.debtRatingAgency ? `（${first.debtRatingAgency}）` : "";
    return `${names}之债项评级均为${first.debtRating}${agency}。`;
  }
  return `${rated.map((tranche, index) => {
    const agency = tranche.debtRatingAgency ? `（${tranche.debtRatingAgency}）` : "";
    return `${absTrancheDisplayClassName(tranche, index)}债项评级为${tranche.debtRating}${agency}`;
  }).join("；")}。`;
}

function formatAbsCreditSentence(abs, issuer, selectedClassText, ratioText) {
  const level = abs.creditApprovalLevel || (abs.approvalAmount ? "总行" : "【待补充审批层级】");
  const scopeWord = abs.creditApprovalScopeType === ABS_CREDIT_SCOPE_SHELF ? "储架批" : "批";
  const amount = Number.isFinite(numberOrNull(abs.approvalAmount))
    ? `${formatNumber(abs.approvalAmount)}亿`
    : "【待补充批复金额】";
  const term = abs.approvalTermText || "【待补充投资期限】";
  return `${level}${scopeWord}${amount}，每期投资金额不超过该期${selectedClassText}发行规模的${ratioText}，投资期限不超过${term}且不超过${selectedClassText}预期到期日`;
}

function formatAbsRatioSentence(selectedClassText, ratioText, tranches = []) {
  if (!ratioText || ratioText.includes("待补充")) return "";
  const scope = tranches.length > 1 ? `${selectedClassText}各档发行规模` : `该期${selectedClassText}发行规模`;
  return `，投资比例不超过${scope}的${ratioText}`;
}

function formatAbsRateSentence(tranches = []) {
  const items = tranches.map((tranche, index) => {
    const low = numberOrNull(tranche.inquiryLow);
    const high = numberOrNull(tranche.inquiryHigh);
    const name = absTrancheDisplayClassName(tranche, index, false) || "优先级";
    if (!Number.isFinite(low) || !Number.isFinite(high)) return "";
    return `${name}投标利率区间为${formatNumber(low)}%-${formatNumber(high)}%`;
  }).filter(Boolean);
  return items.length ? `${items.join("；")}。` : "";
}

export function applyIssuerCommonFields(project, issuer) {
  const sourceCommonFields = project.sourceCommonFields || {
    branch: project.branch || "",
    subjectRating: project.subjectRating || "",
    ratingAgency: project.ratingAgency || "",
    hiddenRating: project.hiddenRating || "",
  };
  const next = {
    ...project,
    sourceCommonFields,
    commonFieldSources: { ...project.commonFieldSources },
    warnings: (project.warnings || []).filter((warning) => !warning.startsWith("主体库要素")),
  };
  if (!issuer) {
    for (const [field, normalize] of [["branch", normalizeBranchName], ["subjectRating", normalizeRatingValue],
      ["ratingAgency", normalizeRatingAgency], ["hiddenRating", normalizeRatingValue]]) {
      if (preserveCommonField(next, field)) next[field] = normalize(next[field]);
      else {
        next[field] = normalize(sourceCommonFields[field]);
        delete next.commonFieldSources[field];
        if (field === "hiddenRating") { next.hiddenRatingSource = ""; next.hiddenRatingAsOf = ""; }
      }
    }
    return next;
  }
  applyIssuerCommonField(next, { branch: issuer.linkedBranch || issuer.defaultBranch }, "branch", "联动分行", normalizeBranchName);
  applyIssuerCommonField(next, issuer, "subjectRating", "主体评级", normalizeRatingValue);
  applyIssuerCommonField(next, issuer, "ratingAgency", "评级机构", normalizeRatingAgency);
  applyIssuerCommonField(next, issuer, "hiddenRating", "市场隐含评级", normalizeRatingValue);
  return next;
}

function preserveCommonField(project, field) {
  const source = field === "hiddenRating" && project.hiddenRatingSource
    || project.commonFieldSources?.[field] || "";
  return Boolean(String(project[field] || "").trim()
    && /^(?:dm|qb|wind)(?:$|[-+])|^manual$/i.test(source));
}

function applyIssuerCommonField(project, issuer, field, label, normalize) {
  const storedRaw = issuer?.[field];
  const storedValue = normalize(storedRaw);
  if (preserveCommonField(project, field)) {
    project[field] = normalize(project[field]);
    if (storedValue && project[field] !== storedValue) {
      const source = field === "hiddenRating" && project.hiddenRatingSource || project.commonFieldSources?.[field] || "";
      const sourceLabel = /^wind/i.test(source) ? "Wind" : /^qb/i.test(source) ? "QB" : /^dm/i.test(source) ? "DM" : "人工确认值";
      const valueLabel = /^wind/i.test(source) && field === "hiddenRating" ? "Wind 中债隐含评级" : sourceLabel;
      project.warnings.push(`主体库要素${label}为“${storedValue}”，${valueLabel}为“${project[field]}”，已优先使用 ${sourceLabel}，请检查。`);
    }
    return;
  }
  const inputValue = normalize(project.sourceCommonFields?.[field] ?? project[field]);
  project[field] = storedValue || inputValue;
  if (!storedValue) {
    delete project.commonFieldSources[field];
    if (field === "hiddenRating") { project.hiddenRatingSource = ""; project.hiddenRatingAsOf = ""; }
    return;
  }
  if (inputValue && inputValue !== storedValue) {
    project.warnings.push(`主体库要素${label}为“${storedValue}”，输入简表为“${inputValue}”，已优先使用主体库，请检查。`);
  }
  project.commonFieldSources[field] = "cloud";
  if (field === "hiddenRating") { project.hiddenRatingSource = "cloud"; project.hiddenRatingAsOf = ""; }
}

function normalizeRatingValue(value = "") {
  return String(value || "").trim().toUpperCase();
}

export function normalizeIssuer(input) {
  const linkedBranch = normalizeBranchName(input.linkedBranch || input.defaultBranch || input.branch || "");
  const issuer = {
    id: input.id || crypto.randomUUID(),
    legalName: String(input.legalName || "").trim(),
    aliases: [...new Set((input.aliases || []).map((value) => String(value).trim()).filter(Boolean))],
    societyCode: normalizeSocietyCode(input.societyCode),
    linkedBranch,
    defaultBranch: linkedBranch,
    enterpriseType: ["央企", "地方国企", "民营企业", "其他"].includes(input.enterpriseType) ? input.enterpriseType : "",
    subjectRating: String(input.subjectRating || "").trim().toUpperCase(),
    ratingAgency: normalizeRatingAgency(input.ratingAgency),
    hiddenRating: String(input.hiddenRating || "").trim().toUpperCase(),
    isRealEstate: Boolean(input.isRealEstate),
    credit: {
      businessCode: ORDINARY_CREDIT_CODE,
      approvalLevel: String(input.credit?.approvalLevel || "").trim(),
      approvedAmount: numberOrNull(input.credit?.approvedAmount),
      privateAmount: numberOrNull(input.credit?.privateAmount),
      offeringType: String(input.credit?.offeringType || "").trim(),
      approvedRatio: numberOrNull(input.credit?.approvedRatio),
      privateRatio: numberOrNull(input.credit?.privateRatio),
      investmentTermText: String(input.credit?.investmentTermText || "").trim(),
      investmentTermDays: String(input.credit?.investmentTermText || "").trim()
        ? durationToDays(input.credit.investmentTermText) : numberOrNull(input.credit?.investmentTermDays),
      rawText: String(input.credit?.rawText || "").trim(),
      sourceRank: numberOrNull(input.credit?.sourceRank),
      updatedAt: input.credit?.updatedAt || new Date().toISOString(),
    },
    updatedAt: new Date().toISOString(),
  };
  if (!issuer.legalName) throw new Error("主体正式名称不能为空。");
  return issuer;
}

export function normalizeAbsCreditApproval(input = {}) {
  const rawText = String(input.rawText || input.creditApprovalText || "").trim();
  const requestedScope = String(input.scopeType || input.creditApprovalScopeType || "").trim().toUpperCase();
  const scopeType = requestedScope === ABS_CREDIT_SCOPE_SHELF || (!requestedScope && /储架批/.test(rawText))
    ? ABS_CREDIT_SCOPE_SHELF
    : ABS_CREDIT_SCOPE_PROJECT;
  return {
    id: input.id || crypto.randomUUID(),
    businessCode: ABS_CREDIT_CODE,
    enhancerIssuerId: String(input.enhancerIssuerId || input.creditEnhancementIssuerId || "").trim(),
    enhancerName: String(input.enhancerName || input.creditEnhancementParty || "").trim(),
    approvalNo: String(input.approvalNo || input.creditApprovalNo || "").trim(),
    approvalLevel: String(input.approvalLevel || input.creditApprovalLevel || "总行").trim(),
    scopeType,
    projectName: scopeType === ABS_CREDIT_SCOPE_PROJECT
      ? String(input.projectName || input.creditApprovalScopeName || "").trim()
      : "",
    shelfName: scopeType === ABS_CREDIT_SCOPE_SHELF
      ? String(input.shelfName || input.creditApprovalScopeName || "").trim()
      : "",
    approvedAmount: numberOrNull(input.approvedAmount ?? input.approvalAmount),
    approvedRatio: numberOrNull(input.approvedRatio ?? input.approvalRatio),
    investmentTermText: String(input.investmentTermText || input.approvalTermText || "").trim(),
    investmentTermDays: durationToDays(input.investmentTermText || input.approvalTermText)
      ?? numberOrNull(input.investmentTermDays),
    rawText,
    linkedProjectIds: [...new Set((input.linkedProjectIds || []).map((value) => String(value || "").trim()).filter(Boolean))],
    linkedProjectNames: [...new Set((input.linkedProjectNames || []).map((value) => String(value || "").trim()).filter(Boolean))],
    updatedAt: input.updatedAt || new Date().toISOString(),
  };
}

export function upsertAbsCreditApproval(state, input) {
  if (input?.businessCode && String(input.businessCode).trim() !== ABS_CREDIT_CODE) {
    throw new Error("ABS 授信库只能保存 50217 批单。");
  }
  const approval = normalizeAbsCreditApproval(input);
  if (!approval.enhancerIssuerId || !approval.enhancerName) throw new Error("50217 批单必须选择增信方主体。");
  if (approval.scopeType === ABS_CREDIT_SCOPE_PROJECT && !approval.projectName) {
    throw new Error("单项目 50217 批单必须填写适用 ABS 项目/专项计划。");
  }
  if (approval.scopeType === ABS_CREDIT_SCOPE_SHELF && !approval.shelfName) {
    throw new Error("储架 50217 批单必须填写储架名称。");
  }
  const approvals = [...(state.absCreditApprovals || [])].map(normalizeAbsCreditApproval);
  if (approval.approvalNo && approvals.some((item) => (
    item.id !== approval.id
    && item.enhancerIssuerId === approval.enhancerIssuerId
    && normalizeApprovalMatchText(item.approvalNo) === normalizeApprovalMatchText(approval.approvalNo)
  ))) {
    throw new Error("同一增信方下已存在相同批单号的 50217 批单。");
  }
  const index = approvals.findIndex((item) => item.id === approval.id);
  if (index >= 0) approvals[index] = approval;
  else approvals.unshift(approval);
  return { ...state, absCreditApprovals: approvals, version: Math.max(Number(state.version) || 0, 5), updatedAt: new Date().toISOString() };
}

export function removeAbsCreditApproval(state, id) {
  return {
    ...state,
    absCreditApprovals: (state.absCreditApprovals || []).filter((item) => item.id !== id),
    updatedAt: new Date().toISOString(),
  };
}

export function absCreditApprovalAppliesToProject(input, project = {}) {
  if (input?.businessCode && String(input.businessCode).trim() !== ABS_CREDIT_CODE) return false;
  const approval = normalizeAbsCreditApproval(input);
  if (approval.businessCode !== ABS_CREDIT_CODE || !isAbsProject(project)) return false;
  const abs = defaultAbsInfo(project.absInfo);
  const enhancerMatches = abs.creditEnhancementIssuerId
    ? approval.enhancerIssuerId === abs.creditEnhancementIssuerId
    : normalizeApprovalMatchText(approval.enhancerName) === normalizeApprovalMatchText(abs.creditEnhancementParty);
  if (!enhancerMatches) return false;
  if (approval.scopeType === ABS_CREDIT_SCOPE_SHELF) return true;
  const planName = abs.planName || project.fullName || "";
  return normalizeApprovalMatchText(approval.projectName) === normalizeApprovalMatchText(planName);
}

export function applicableAbsCreditApprovals(project, approvals = []) {
  return (approvals || [])
    .filter((approval) => absCreditApprovalAppliesToProject(approval, project))
    .map(normalizeAbsCreditApproval)
    .sort((left, right) => {
      if (left.scopeType !== right.scopeType) return left.scopeType === ABS_CREDIT_SCOPE_PROJECT ? -1 : 1;
      return String(right.updatedAt || "").localeCompare(String(left.updatedAt || ""));
    });
}

export function applyAbsCreditApproval(project, input) {
  if (input?.businessCode && String(input.businessCode).trim() !== ABS_CREDIT_CODE) {
    throw new Error("ABS 项目只能关联 50217 批单。");
  }
  const approval = normalizeAbsCreditApproval(input);
  if (approval.businessCode !== ABS_CREDIT_CODE) throw new Error("ABS 项目只能关联 50217 批单。");
  const scopeName = approval.scopeType === ABS_CREDIT_SCOPE_SHELF ? approval.shelfName : approval.projectName;
  return {
    ...project,
    absInfo: {
      ...(project.absInfo || {}),
      creditEnhancementIssuerId: approval.enhancerIssuerId,
      creditEnhancementParty: approval.enhancerName,
      creditApprovalId: approval.id,
      creditApprovalCode: ABS_CREDIT_CODE,
      creditApprovalScopeType: approval.scopeType,
      creditApprovalScopeName: scopeName,
      creditApprovalNo: approval.approvalNo,
      creditApprovalLevel: approval.approvalLevel,
      creditApprovalSource: "50217",
      creditApprovalText: approval.rawText,
      approvalAmount: approval.approvedAmount,
      approvalRatio: approval.approvedRatio,
      approvalTermText: approval.investmentTermText,
    },
  };
}

export function linkAbsCreditApprovalToProject(state, project) {
  const approvalId = String(project?.absInfo?.creditApprovalId || "").trim();
  if (!approvalId || !project?.id) return state;
  const approvals = (state.absCreditApprovals || []).map((input) => {
    const approval = normalizeAbsCreditApproval(input);
    const linkedProjectIds = approval.linkedProjectIds.filter((id) => id !== project.id);
    if (approval.id !== approvalId) return normalizeAbsCreditApproval({ ...approval, linkedProjectIds });
    return normalizeAbsCreditApproval({
      ...approval,
      linkedProjectIds: [...linkedProjectIds, project.id],
      linkedProjectNames: [...approval.linkedProjectNames, project.absInfo?.planName || project.shortName],
    });
  });
  return { ...state, absCreditApprovals: approvals };
}

function normalizeApprovalMatchText(value) {
  return String(value || "").replace(/\s+/g, "").trim().toUpperCase();
}

export function upsertIssuer(state, input) {
  const issuers = [...(state.issuers || [])];
  const existing = input?.id ? issuers.find((item) => item.id === input.id) : null;
  const mergedInput = existing && input?.societyCode === undefined
    ? { ...input, societyCode: existing.societyCode }
    : input;
  const issuer = normalizeIssuer(mergedInput);
  const index = issuers.findIndex((item) => item.id === issuer.id);
  if (index >= 0) issuers[index] = issuer;
  else issuers.push(issuer);
  return { ...state, issuers, updatedAt: new Date().toISOString() };
}

export function mergeImportedIssuers(state, importedIssuers = []) {
  let next = { ...state, issuers: [...(state.issuers || [])] };
  const ordered = importedIssuers
    .map((issuer, index) => ({
      ...issuer,
      credit: { ...(issuer.credit || {}), sourceRank: issuer.credit?.sourceRank ?? index },
    }))
    .sort((left, right) => Number(left.credit.sourceRank) - Number(right.credit.sourceRank));

  for (const input of ordered) {
    const incoming = normalizeIssuer(input);
    const aliases = new Set([incoming.legalName, ...incoming.aliases]);
    const existingIndex = next.issuers.findIndex((issuer) => (
      (incoming.societyCode && normalizeSocietyCode(issuer.societyCode) === incoming.societyCode)
      || [issuer.legalName, ...(issuer.aliases || [])].some((value) => aliases.has(value))
    ));

    if (existingIndex < 0) {
      next.issuers.push(incoming);
      continue;
    }

    const existing = next.issuers[existingIndex];
    const preservedSocietyCode = incoming.societyCode || normalizeSocietyCode(existing.societyCode);
    const existingRank = numberOrNull(existing.credit?.sourceRank);
    const incomingRank = numberOrNull(incoming.credit?.sourceRank);
    if (existingRank !== null && incomingRank !== null && incomingRank < existingRank) {
      next.issuers[existingIndex] = { ...incoming, id: existing.id, societyCode: preservedSocietyCode };
    } else if (preservedSocietyCode && !normalizeSocietyCode(existing.societyCode)) {
      next.issuers[existingIndex] = { ...existing, societyCode: preservedSocietyCode };
    }
  }

  return { ...next, updatedAt: new Date().toISOString() };
}

function chineseNumber(value) {
  if (!Number.isInteger(value) || value <= 0 || value > 999) return String(value);
  const digits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
  if (value < 10) return digits[value];
  if (value < 20) return `十${value % 10 ? digits[value % 10] : ""}`;
  if (value < 100) return `${digits[Math.floor(value / 10)]}十${value % 10 ? digits[value % 10] : ""}`;
  const hundreds = `${digits[Math.floor(value / 100)]}百`;
  const rest = value % 100;
  if (!rest) return hundreds;
  return `${hundreds}${rest < 10 ? "零" : ""}${chineseNumber(rest)}`;
}

function chineseTextToNumber(value) {
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (!/[十百]/.test(value)) {
    const number = [...value].reduce((result, character) => result * 10 + digits[character], 0);
    return Number.isFinite(number) ? number : null;
  }
  let total = 0;
  let current = 0;
  for (const character of value) {
    if (character === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else if (character === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else {
      current = digits[character] ?? current;
    }
  }
  return total + current;
}

export function inferOfferingType(project) {
  if (["公募", "私募"].includes(project?.offeringType)) return project.offeringType;
  const fullName = String(project?.fullName || "");
  const shortName = String(project?.shortName || "").toUpperCase();
  if (fullName.includes("非公开") || /PPN\d*/.test(shortName)) return "私募";
  if (fullName.includes("公开") || /(SCP|CP|MTN)\d*/.test(shortName)) return "公募";
  return "";
}

function isExchangeVenue(venue) {
  return ["上交所", "深交所", "北交所"].includes(String(venue || ""));
}

function exchangeSeriesMarker(shortName) {
  return String(shortName || "").match(/[A-Z](?=\d+$)/i)?.[0]?.toUpperCase() || "";
}

function projectDurationParts(project) {
  if (String(project?.durationText || "").trim() && !Number.isFinite(durationToDays(project.durationText))) return [String(project.durationText)];
  const parts = Array.isArray(project?.durationParts) && project.durationParts.length
    ? project.durationParts : durationParts(project?.durationText);
  return parts.length ? parts : [String(project?.durationText || "")];
}

function isDualTranche(project) {
  return projectDurationParts(project).filter(Boolean).length > 1
    || (project?.shortNames || []).length > 1
    || (project?.inquiryRanges || []).length > 1;
}

function uniqueCaps(caps) {
  return [...new Map(caps.map((cap) => [`${cap.value}:${cap.reason}`, cap])).values()];
}

function overdueRatingCaps(hiddenRating, offeringType, durationText, exceedsCreditTerm) {
  if (!exceedsCreditTerm) return [];
  const rank = hiddenRatingRank(hiddenRating);
  if (!Number.isFinite(rank)) return [];
  const duration = formatDuration(durationText);
  if (rank === 5) {
    return offeringType === "私募"
      ? [{ value: 10, reason: `${duration}超过授信投资期限，隐含评级AA+私募投资比例上限为10%` }]
      : [{ value: 20, reason: `${duration}超过授信投资期限，隐含评级AA+公募投资比例上限为20%` }];
  }
  if (rank <= 4 && offeringType === "私募") {
    return [{ value: 0, reason: `${duration}超过授信投资期限，隐含评级AA及以下不可投资私募债` }];
  }
  if (rank <= 3) {
    return [{ value: 10, reason: `${duration}超过授信投资期限，隐含评级AA(2)及以下公募投资比例上限为10%` }];
  }
  if (rank <= 4) {
    return [{ value: 15, reason: `${duration}超过授信投资期限，隐含评级AA公募投资比例上限为15%` }];
  }
  return [];
}

function hiddenRatingRank(value = "") {
  const text = normalizeMarketImpliedRating(value);
  if (["AAA+", "AAA"].includes(text)) return 7;
  if (text === "AAA-") return 6;
  if (text === "AA+") return 5;
  if (text === "AA") return 4;
  if (text === "AA(2)") return 3;
  if (text === "AA-") return 2;
  if (/^A/.test(text)) return 1;
  if (text) return 0;
  return null;
}

function formatProjectDuration(project) {
  const parts = projectDurationParts(project).filter(Boolean);
  if (!parts.length) return "【待补充发行期限】";
  if (isDualTranche(project)) return `${parts.map(formatDuration).join("/")}（双向互拨）`;
  return formatDuration(parts[0]);
}

function projectInquiryRanges(project) {
  if (Array.isArray(project?.inquiryRanges) && project.inquiryRanges.length) {
    return project.inquiryRanges.filter((range) =>
      Number.isFinite(numberOrNull(range?.low)) && Number.isFinite(numberOrNull(range?.high)),
    );
  }
  const ranges = [];
  if (Number.isFinite(project?.inquiryLow) && Number.isFinite(project?.inquiryHigh)) {
    ranges.push({ low: project.inquiryLow, high: project.inquiryHigh });
  }
  if (Number.isFinite(project?.inquiryLow2) && Number.isFinite(project?.inquiryHigh2)) {
    ranges.push({ low: project.inquiryLow2, high: project.inquiryHigh2 });
  }
  return ranges;
}

function formatProjectInquiry(project) {
  const ranges = projectInquiryRanges(project);
  if (!ranges.length) return "【待补充询价区间】";
  if (!isDualTranche(project)) return formatInquiryRange(ranges[0]);
  const parts = projectDurationParts(project);
  return ranges.map((range, index) =>
    `${parts[index] ? `${formatDuration(parts[index])}期` : `品种${chineseNumber(index + 1)}`}${formatInquiryRange(range)}`,
  ).join("/");
}

function formatInquiryRange(range) {
  return `${formatNumber(range.low)}%-${formatNumber(range.high)}%`;
}

function formatSuggestionRatio(suggestion, dualTranche) {
  if (!dualTranche) {
    return Number.isFinite(suggestion.suggestedRatio)
      ? `${formatNumber(suggestion.suggestedRatio)}%`
      : "【待补充投资比例】";
  }
  const limited = hasNonInvestableTranches(suggestion);
  const items = recommendationTrancheSuggestions(suggestion).filter((item) => item.durationText);
  const ratios = [...new Set(items.map((item) => item.suggestedRatio).filter(Number.isFinite))];
  if (!ratios.length) return "投资比例不超过各期限最终发行规模的【待补充投资比例】";
  if (ratios.length === 1 && !limited) return `投资比例不超过各期限最终发行规模的${formatNumber(ratios[0])}%`;
  if (ratios.length === 1 && items.length === 1) {
    return `投资比例不超过${formatDuration(items[0].durationText)}期最终发行规模的${formatNumber(ratios[0])}%`;
  }
  return `投资比例不超过${items.map((item) =>
    `${formatDuration(item.durationText)}期最终发行规模的${Number.isFinite(item.suggestedRatio) ? `${formatNumber(item.suggestedRatio)}%` : "【待补充投资比例】"}`,
  ).join("和")}`;
}

function formatRecommendationAmount(suggestion, amount, dualTranche) {
  if (!dualTranche || !hasNonInvestableTranches(suggestion)) return `建议投资金额合计不超过${amount}`;
  const items = recommendationTrancheSuggestions(suggestion);
  if (items.length === 1) return `建议限投资${formatDuration(items[0].durationText)}期金额不超过${amount}`;
  return `建议限投资${items.map((item) => `${formatDuration(item.durationText)}期`).join("、")}金额合计不超过${amount}`;
}

function recommendationTrancheSuggestions(suggestion) {
  const items = (suggestion.trancheSuggestions || []).filter((item) => item.durationText);
  const investable = items.filter((item) => Number.isFinite(item.suggestedRatio) && item.suggestedRatio > 0);
  return investable.length ? investable : items;
}

function bidRateValue(project, index = 0) {
  const pricingRow = Array.isArray(project?.tranchePricing) ? project.tranchePricing[index] : null;
  if (pricingRow && Object.prototype.hasOwnProperty.call(pricingRow, "marketValuation")) {
    return numberOrNull(pricingRow.marketValuation);
  }
  const valuations = Array.isArray(project?.valuations) ? project.valuations : [];
  if (index < valuations.length) return numberOrNull(valuations[index]);
  return index === 0 ? numberOrNull(project?.valuation) : null;
}

function formatBidRate(project, index = 0) {
  const value = bidRateValue(project, index);
  return Number.isFinite(value) ? formatNumber(value) : "【待填写】";
}

function hasNonInvestableTranches(suggestion) {
  const items = (suggestion.trancheSuggestions || []).filter((item) => item.durationText);
  return items.some((item) => item.suggestedRatio === 0)
    && items.some((item) => Number.isFinite(item.suggestedRatio) && item.suggestedRatio > 0);
}

function daysToTermText(days) {
  const value = numberOrNull(days);
  if (!Number.isFinite(value)) return "";
  if (value % 365 === 0) return `${value / 365}年`;
  if (value % 30 === 0) return `${value / 30}个月`;
  return `${value}天`;
}

function formatDuration(value = "") {
  const text = String(value).trim().toUpperCase();
  const match = text.match(/^(\d+(?:\.\d+)?(?:\+\d+(?:\.\d+)?)*)\s*(D|M|Y|天|月|年)$/i);
  if (!match) return text;
  const unit = { D: "天", M: "个月", Y: "年", 天: "天", 月: "个月", 年: "年" }[match[2].toUpperCase()] || match[2];
  return `${match[1].split("+").map((item) => formatNumber(item)).join("+")}${unit}`;
}

function trimEndingPunctuation(value) {
  return value.trim().replace(/[。；;，,]+$/, "");
}

function numberOrNull(value) {
  if (value === "" || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatNumber(value) {
  if (!Number.isFinite(Number(value))) return "";
  return Number(value).toFixed(4).replace(/\.?0+$/, "");
}

export function roundValuationThreeFour(value) {
  const num = numberOrNull(value);
  if (!Number.isFinite(num)) return null;
  const tenThousandths = Math.round(num * 10000);
  const rem = ((tenThousandths % 100) + 100) % 100;
  const bp = Math.floor(tenThousandths / 100) + (rem >= 40 ? 1 : 0);
  return round(bp / 100, 2);
}

export function computeDefaultGuidancePrice(valuation, spreadBp) {
  const base = numberOrNull(valuation);
  const bp = Number(spreadBp);
  if (!Number.isFinite(base) || ![1, 2].includes(bp)) return null;
  return round(base + bp / 100, 2);
}

export function formatProjectValuationSummary(project = {}) {
  const trancheValues = Array.isArray(project.tranches)
    ? project.tranches.map((tranche) => numberOrNull(tranche?.marketValuation))
    : [];
  const legacyValues = Array.isArray(project.valuations)
    ? project.valuations.map(numberOrNull)
    : [numberOrNull(project.valuation)];
  const values = trancheValues.some(Number.isFinite) ? trancheValues : legacyValues;
  const displayed = values
    .filter(Number.isFinite)
    .map((value) => `${formatNumber(value)}%`);
  return displayed.length ? `估值 ${displayed.join(" / ")}` : "";
}
