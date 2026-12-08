import { requireUser } from "../_auth.js";
import { isProtectedMutationAllowed } from "../_same-origin.js";
import { withDataSources } from '../qb/fallback.js';
import { rowProvenance } from '../qb/provenance.js';
import { qbRateLimitResponse } from '../qb/errors.js';
import {
  apiHeaders,
  json,
  makeDmClient,
  normalizeSecurityId,
  numberFromRow,
  pickFirstDateString,
  pickFirstString,
  rowsFromDm,
  validateDmConfig,
} from "./lookup.js";
import {
  VALUATION_BATCH_SIZE,
  VALUATION_DATA_FIELDS,
  VALUATION_DATA_PATH,
  VALUATION_SOURCE_CHINABOND,
  VALUATION_SOURCE_CSI,
  chunkIds,
  isDedicatedValuationRow,
  isValuationStopError,
  reliabilityRank,
  rowValuationSource,
  rowValuationType,
  tagValuationRows,
} from "./_valuation-data.js";

const BASIC_INFO_PATH = "/dm-quant-func-service/api/v1/bond/basic-info/info";
const MAX_SECURITIES = 200;
const MARKET_DATA_LOOKBACK_DAYS = 7;
const REQUEST_TIMEOUT_MS = 20_000;
const DATA_SOURCE_LIST = [1, 3, 4, 7];

const BASIC_FIELDS = [
  "securityId",
  "secShortName",
  "nextOptionDate",
  "bondMatu",
  "specialItem",
];

export async function onRequestPost(context) {
  const auth = await requireUser(context);
  if (auth.response) return auth.response;
  if (!isProtectedMutationAllowed(context.request, { requireJson: true })) return json({ ok: false, error: "请求来源不受信任。" }, 403);
  const missingConfig = validateDmConfig(context.env, context.request);
  if (missingConfig) return missingConfig;

  let input;
  try {
    input = await context.request.json();
  } catch {
    return json({ ok: false, error: "请求正文必须是 JSON。" }, 400);
  }

  const securityIds = normalizeSecurityIds(input?.securityIds || input?.security_ids);
  if (!securityIds.length) return json({ ok: false, error: "请至少提供一只债券代码。" }, 400);
  if (securityIds.length > MAX_SECURITIES) {
    return json({ ok: false, error: `单次最多查询 ${MAX_SECURITIES} 只债券。` }, 400);
  }

  const dm = context.data?.dmClient || makeDmClient(context.env, context.request);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const requestedDate = chinaToday();

  try {
    const [basicRows, marketRows] = await Promise.all([
      lookupBasicRows(dm, securityIds, controller.signal),
      lookupValuationRows(dm, securityIds, requestedDate, controller.signal),
    ]);
    const basicById = new Map(basicRows.map((row) => [securityKey(row), row]).filter(([key]) => key));
    const rows = securityIds.map((securityId) => buildValuationRow({
      securityId,
      basic: basicById.get(securityId),
      marketRows,
      requestedDate,
    }));

    return json(withDataSources({
      ok: true,
      source: "DM",
      sourcePath: VALUATION_DATA_PATH,
      sourceScope: "最新可用中债/中证估值",
      requestedDate,
      fetchedAt: new Date().toISOString(),
      rows,
      diagnostic: {
        requested: securityIds.length,
        basicRows: basicRows.length,
        marketRows: marketRows.length,
        marketDataBatches: Math.ceil(securityIds.length / VALUATION_BATCH_SIZE),
      },
    }, dm));
  } catch (error) {
    const limited = qbRateLimitResponse(error);
    if (limited) return limited;
    const timedOut = error?.name === "AbortError";
    console.error(JSON.stringify({
      message: "Realtime valuation lookup failed",
      timedOut,
      error: String(error?.message || error).slice(0, 240),
    }));
    return json({
      ok: false,
      error: timedOut ? "中债/中证估值查询超时。" : "中债/中证估值查询失败。",
      hint: timedOut ? "估值批量查询已在 20 秒后中止，请稍后刷新。" : "请检查所选数据源的估值接口权限或稍后重试。",
    }, timedOut ? 504 : 502);
  } finally {
    clearTimeout(timeout);
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: apiHeaders() });
}

async function lookupBasicRows(dm, securityIds, signal) {
  const raw = await dm.post(BASIC_INFO_PATH, {
    securityIdList: securityIds,
    fieldNames: BASIC_FIELDS,
  }, { signal });
  return rowsFromDm(raw);
}

async function lookupValuationRows(dm, securityIds, requestedDate, signal) {
  const batches = chunkIds(securityIds, VALUATION_BATCH_SIZE);
  const startDate = offsetIsoDate(requestedDate, -MARKET_DATA_LOOKBACK_DAYS);
  const sources = [VALUATION_SOURCE_CHINABOND, VALUATION_SOURCE_CSI];
  const rows = [];
  for (const securityIdList of batches) {
    const settled = await Promise.allSettled(sources.map((valuationSource) => dm.post(VALUATION_DATA_PATH, {
      securityIdList,
      valuationSource,
      startDate,
      endDate: requestedDate,
      fieldNames: VALUATION_DATA_FIELDS,
    }, { signal })));
    const stop = settled.find((item) => item.status === "rejected" && isValuationStopError(item.reason));
    if (stop) throw stop.reason;
    let fulfilledCount = 0;
    let firstError = null;
    settled.forEach((item, index) => {
      if (item.status === "fulfilled") {
        fulfilledCount += 1;
        rows.push(...tagValuationRows(rowsFromDm(item.value), sources[index]));
      } else if (!firstError) {
        firstError = item.reason;
      }
    });
    if (fulfilledCount === 0 && firstError) throw firstError;
  }
  return rows;
}

function buildValuationRow({ securityId, basic = {}, marketRows = [], requestedDate }) {
  const preferExercise = bondPrefersExerciseYield(basic, requestedDate);
  const shortName = pickFirstString(basic, ["sec_short_name", "secShortName"])
    || pickFirstString(marketRows.find((row) => securityKey(row) === securityId) || {}, ["sec_short_name", "secShortName"]);
  return {
    securityId,
    shortName,
    preferredBasis: preferExercise ? "行权" : "到期",
    chinaBond: pickInstitutionValuation(marketRows, securityId, requestedDate, "cb", preferExercise),
    chinaSecurities: pickInstitutionValuation(marketRows, securityId, requestedDate, "cs", preferExercise),
  };
}

function pickInstitutionValuation(rows, securityId, requestedDate, prefix, preferExercise = false) {
  const expectedSource = prefix === "cb" ? VALUATION_SOURCE_CHINABOND : VALUATION_SOURCE_CSI;
  const descriptors = prefix === "cb"
    ? {
        reliability: ["cb_reliability", "cbReliability"],
        ytm: ["cb_ytm", "cbYtm"],
        yte: ["cb_yte", "cbYte"],
        nptm: ["cb_nptm", "cbNptm", "cb_net_price", "cbNetPrice"],
        npte: ["cb_npte", "cbNpte"],
      }
    : {
        reliability: ["cs_reliability", "csReliability"],
        ytm: ["cs_ytm", "csYtm"],
        yte: ["cs_yte", "csYte"],
        nptm: ["cs_nptm", "csNptm"],
        npte: ["cs_npte", "csNpte"],
      };

  const explicitBasisDates = new Set();
  for (const row of rows) {
    if (securityKey(row) !== securityId || !isDedicatedValuationRow(row) || rowValuationSource(row) !== expectedSource) continue;
    const date = pickFirstDateString(row, ["valuation_date", "valuationDate"]);
    const type = rowValuationType(row);
    if (date && (type === "exercise" || type === "maturity")) explicitBasisDates.add(date);
  }

  const chosen = rows
    .map((row) => {
      if (isDedicatedValuationRow(row)) {
        if (securityKey(row) !== securityId || rowValuationSource(row) !== expectedSource) return null;
        const date = pickFirstDateString(row, ["valuation_date", "valuationDate"]);
        const type = rowValuationType(row);
        if (type === "unknown") return null;
        let useExercise;
        let basisFallback;
        if (preferExercise) {
          if (type === "exercise") { useExercise = true; basisFallback = false; }
          else if (type === "maturity") { useExercise = false; basisFallback = true; }
          else return null;
        } else {
          if (type === "maturity" || ((type === "unlabelled" || type === "ordinary") && !explicitBasisDates.has(date))) {
            useExercise = false; basisFallback = false;
          } else if (type === "exercise") {
            useExercise = true; basisFallback = true;
          } else {
            return null;
          }
        }
        return {
          securityId,
          ...rowProvenance(row, ["valuationYield", "valuation_yield", "valuationNetPrice", "valuation_net_price"]),
          date,
          yield: numberFromRow(row, ["valuation_yield", "valuationYield"]),
          netPrice: numberFromRow(row, ["valuation_net_price", "valuationNetPrice"]),
          basis: useExercise ? "行权" : "到期",
          field: `${prefix}${useExercise ? "Yte" : "Ytm"}`,
          reliability: pickFirstString(row, ["reliability"]),
          dataSource: expectedSource,
          _basisFallback: basisFallback,
        };
      }
      const date = marketRowDate(row);
      const ytm = numberFromRow(row, descriptors.ytm);
      const yte = numberFromRow(row, descriptors.yte);
      const useExercise = preferExercise ? Number.isFinite(yte) : !Number.isFinite(ytm) && Number.isFinite(yte);
      const yieldValue = useExercise ? yte : ytm;
      const netPrice = numberFromRow(row, useExercise ? descriptors.npte : descriptors.nptm);
      return {
        securityId: securityKey(row),
        ...rowProvenance(row, [...(useExercise ? descriptors.yte : descriptors.ytm), ...(useExercise ? descriptors.npte : descriptors.nptm)]),
        date,
        yield: yieldValue,
        netPrice,
        basis: useExercise ? "行权" : "到期",
        field: `${prefix}${useExercise ? "Yte" : "Ytm"}`,
        reliability: pickFirstString(row, descriptors.reliability),
        dataSource: numberFromRow(row, ["data_source", "dataSource"]),
        _basisFallback: useExercise !== preferExercise,
      };
    })
    .filter((item) => item
      && item.securityId === securityId
      && isIsoDate(item.date)
      && item.date <= requestedDate
      && Number.isFinite(item.yield)
      && item.yield > -5
      && item.yield < 25)
    .sort((left, right) => right.date.localeCompare(left.date)
      || Number(left._basisFallback) - Number(right._basisFallback)
      || reliabilityRank(right.reliability) - reliabilityRank(left.reliability)
      || dataSourceRank(left.dataSource) - dataSourceRank(right.dataSource))[0] || null;

  if (!chosen) return null;
  const { _basisFallback, ...result } = chosen;
  return result;
}

function bondPrefersExerciseYield(row, requestedDate = "") {
  const nextOptionDate = pickFirstDateString(row || {}, ["next_option_date", "nextOptionDate"]);
  if (nextOptionDate && (!requestedDate || nextOptionDate >= requestedDate)) return true;
  const text = [
    pickFirstString(row || {}, ["bond_matu", "bondMatu"]),
    pickFirstString(row || {}, ["special_item", "specialItem"]),
  ].filter(Boolean).join(" ");
  return /\d+(?:\.\d+)?\s*[Y年]?\s*\+\s*\d|回售|赎回|调整票面利率|投资者选择权|发行人选择权/.test(text);
}

function normalizeSecurityIds(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => normalizeSecurityId(item)).filter(Boolean))];
}

function securityKey(row) {
  return normalizeSecurityId(pickFirstString(row || {}, ["security_id", "securityId"]));
}

function marketRowDate(row) {
  return pickFirstDateString(row, ["valuation_date", "valuationDate", "issue_date", "issueDate"]);
}

function dataSourceRank(value) {
  const index = DATA_SOURCE_LIST.indexOf(Number(value));
  return index >= 0 ? index : DATA_SOURCE_LIST.length;
}

function chinaToday(now = new Date()) {
  return new Date(now.getTime() + 8 * 60 * 60 * 1_000).toISOString().slice(0, 10);
}

function offsetIsoDate(value, days) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const __test__ = {
  bondPrefersExerciseYield,
  buildValuationRow,
  chinaToday,
  normalizeSecurityIds,
  pickInstitutionValuation,
};
