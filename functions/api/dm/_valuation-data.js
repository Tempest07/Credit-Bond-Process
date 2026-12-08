export const VALUATION_DATA_PATH = "/dm-quant-func-service/api/v1/bond/valuation/data";
export const VALUATION_BATCH_SIZE = 500;
export const VALUATION_SOURCE_CHINABOND = 1;
export const VALUATION_SOURCE_CSI = 2;
export const VALUATION_SOURCE_SHCH = 3;

export const VALUATION_DATA_FIELDS = [
  "securityId",
  "secShortName",
  "valuationSource",
  "valuationDate",
  "valuationType",
  "reliability",
  "valuationYield",
  "valuationNetPrice",
];

export const VALUATION_YIELD_FIELDS = [
  "securityId",
  "secShortName",
  "valuationSource",
  "valuationDate",
  "valuationType",
  "reliability",
  "valuationYield",
];

const SOURCE_META = {
  [VALUATION_SOURCE_CHINABOND]: {
    code: VALUATION_SOURCE_CHINABOND,
    prefix: "cb",
    institution: "中债",
    qbInstitution: "CDC",
    priority: 0,
  },
  [VALUATION_SOURCE_CSI]: {
    code: VALUATION_SOURCE_CSI,
    prefix: "cs",
    institution: "中证",
    qbInstitution: "CSI",
    priority: 1,
  },
  [VALUATION_SOURCE_SHCH]: {
    code: VALUATION_SOURCE_SHCH,
    prefix: "shch",
    institution: "上清所",
    qbInstitution: "SHCH",
    priority: 2,
  },
};

const LEGACY_YIELD_KEYS = [
  "cbYtm", "cb_ytm", "cbYte", "cb_yte",
  "csYtm", "cs_ytm", "csYte", "cs_yte",
  "spiderYield", "spider_yield",
  "cbYieldToMaturity", "cb_yield_to_maturity",
  "cbYieldToExercise", "cb_yield_to_exercise",
  "csYieldToMaturity", "cs_yield_to_maturity",
  "csYieldToExercise", "cs_yield_to_exercise",
  "cbYield", "cb_yield",
  "csYield", "cs_yield",
  "shchYtm", "shch_ytm",
  "shchYte", "shch_yte",
  "shchYield", "shch_yield",
];

const DEDICATED_KEYS = [
  "valuationYield", "valuation_yield",
  "valuationType", "valuation_type",
  "valuationSource", "valuation_source",
  "_requestedValuationSource",
];

const NEGATIVE_RELIABILITY_PATTERN = /不推荐|非推荐|不可信|异常|无效|待核实|不可用|not[\s_-]*recommended/i;
const POSITIVE_RELIABILITY_PATTERN = /强推荐|推荐|高|可靠|优|recommended/i;
const CREDIBLE_RELIABILITY_PATTERN = /可信|辅助|参考|credible/i;

const EXERCISE_TYPE_PATTERN = /行权|提前偿还|赎回|回售|option|exercise|\byte\b/i;
const MATURITY_TYPE_PATTERN = /到期|maturity|\bytm\b/i;
const ORDINARY_TYPE_PATTERN = /^(?:普通|常规|标准|一般|普通估值|日终|日终估值|normal|standard|plain)$/i;

export function parseValuationSource(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return value === 1 || value === 2 || value === 3 ? value : null;
  }
  const text = String(value).trim();
  if (!text) return null;
  if (/^(?:1|cdc|cb|chinabond)$/i.test(text) || (/中债|中央结算/.test(text) && !/中证|上清/.test(text))) {
    return VALUATION_SOURCE_CHINABOND;
  }
  if (/^(?:2|csi|cs|chinasecurities)$/i.test(text) || (/中证/.test(text) && !/中债|上清/.test(text))) {
    return VALUATION_SOURCE_CSI;
  }
  if (/^(?:3|shch)$/i.test(text) || (/上清所|上海清算所/.test(text) && !/中债|中证/.test(text))) {
    return VALUATION_SOURCE_SHCH;
  }
  return null;
}

export function sourceMeta(sourceCode) {
  return SOURCE_META[parseValuationSource(sourceCode)] || null;
}

export function rowValuationSource(row, { strict = false } = {}) {
  if (!row || typeof row !== "object") return null;
  const rawValues = [row.valuationSource, row.valuation_source]
    .filter((value) => value !== null && value !== undefined && String(value).trim() !== "");
  const requested = parseValuationSource(row._requestedValuationSource);
  if (rawValues.length) {
    const parsed = rawValues.map(parseValuationSource);
    if (strict && (parsed.some((value) => value === null) || new Set(parsed).size > 1)) return null;
    const resolved = parsed.find((value) => value !== null) ?? null;
    if (resolved === null) return null;
    if (requested !== null && resolved !== requested) return null;
    return resolved;
  }
  return requested;
}

export function classifyValuationType(value) {
  if (value === null || value === undefined) return "unlabelled";
  const text = String(value).trim();
  if (!text || /^[-—]+$/.test(text)) return "unlabelled";
  const isExercise = EXERCISE_TYPE_PATTERN.test(text);
  const isMaturity = MATURITY_TYPE_PATTERN.test(text);
  if (isExercise && isMaturity) return "unknown";
  if (isExercise) return "exercise";
  if (isMaturity) return "maturity";
  if (ORDINARY_TYPE_PATTERN.test(text)) return "ordinary";
  return "unknown";
}

export function rowValuationType(row, { strict = false } = {}) {
  if (!row || typeof row !== "object") return "unlabelled";
  const rawValues = [row.valuationType, row.valuation_type]
    .filter((value) => value !== null && value !== undefined && String(value).trim() !== "");
  if (!rawValues.length) return "unlabelled";
  const classified = rawValues.map(classifyValuationType);
  if (strict && (classified.includes("unknown") || new Set(classified).size > 1)) return "unknown";
  return classified[0];
}

export function reliabilityRank(value) {
  const text = String(value || "").trim();
  if (!text) return 0;
  if (NEGATIVE_RELIABILITY_PATTERN.test(text)) return -1;
  if (POSITIVE_RELIABILITY_PATTERN.test(text)) return 3;
  if (CREDIBLE_RELIABILITY_PATTERN.test(text)) return 2;
  return 1;
}

export function isNegativeReliability(value) {
  return NEGATIVE_RELIABILITY_PATTERN.test(String(value || "").trim());
}

export function isPositiveReliability(value) {
  const text = String(value || "").trim();
  return !NEGATIVE_RELIABILITY_PATTERN.test(text) && POSITIVE_RELIABILITY_PATTERN.test(text);
}

export function isDedicatedValuationRow(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  if (LEGACY_YIELD_KEYS.some((key) => key in row)) return false;
  return DEDICATED_KEYS.some((key) => key in row);
}

export function tagValuationRows(rows, requestedSource) {
  const source = parseValuationSource(requestedSource);
  return (Array.isArray(rows) ? rows : []).map((row) => (
    row && typeof row === "object" && !Array.isArray(row) && source !== null
      ? { ...row, _requestedValuationSource: source }
      : row
  ));
}

export function isValuationStopError(error) {
  if (!error) return false;
  return error.status === 429
    || error.code === "qb_rate_limited"
    || error.name === "AbortError"
    || error.name === "TimeoutError"
    || /\bGW-000-4006\b/.test(String(error.message || ""));
}

export function chunkIds(ids, size = VALUATION_BATCH_SIZE) {
  const groups = [];
  for (let index = 0; index < ids.length; index += size) {
    groups.push(ids.slice(index, index + size));
  }
  return groups;
}
