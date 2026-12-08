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
import { requireUser } from "../_auth.js";
import { isProtectedMutationAllowed } from "../_same-origin.js";
import { withDataSources } from '../qb/fallback.js';
import { fieldProvider } from '../qb/provenance.js';
import { qbRateLimitResponse } from '../qb/errors.js';
import {
  VALUATION_BATCH_SIZE,
  VALUATION_DATA_PATH,
  VALUATION_SOURCE_CHINABOND,
  VALUATION_YIELD_FIELDS,
  chunkIds,
  isDedicatedValuationRow,
  reliabilityRank,
  rowValuationSource,
  rowValuationType,
  tagValuationRows,
} from "./_valuation-data.js";

const BASIC_INFO_PATH = "/dm-quant-func-service/api/v1/bond/basic-info/info";
const MAX_ROWS = 80;
const BASIC_INFO_BATCH_SIZE = 200;
const MARKET_DATA_LOOKBACK_DAYS = 7;
const DATA_SOURCE_LIST = [1, 3, 4, 7];
const BASIC_INFO_FIELDS = [
  "securityId",
  "secShortName",
  "bondType",
  "bondTypeDesc",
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
    return json({ ok: false, reason: "invalidJson", hint: "请求内容不是有效 JSON。" }, 400);
  }
  const requestRows = normalizeRequestRows(input?.rows);
  if (!requestRows.length) {
    return json({ ok: false, reason: "missingRows", hint: "没有可查询的债券代码。" }, 400);
  }

  try {
    const dm = context.data?.dmClient || makeDmClient(context.env, context.request);
    const securityIds = [...new Set(requestRows.map((row) => row.securityId))];
    const basicRows = await lookupBasicInfo(dm, securityIds);
    const marketRows = await lookupMarketData(dm, requestRows);
    const basicById = latestRowsBySecurityId(basicRows);
    const results = requestRows.map((row) =>
      buildResult(row, basicById.get(row.securityId), marketRows)
    );
    return json(withDataSources({
      ok: true,
      source: "DM",
      formulaMapping: {
        shortName: "bond/basic-info/info.secShortName",
        bondType: "bond/basic-info/info.bondTypeDesc",
        valuationYield: "bond/valuation/data.valuationYield（中债行权/到期推荐口径）",
      },
      rows: results,
      queriedAt: new Date().toISOString(),
    }, dm));
  } catch (error) {
    const limited = qbRateLimitResponse(error);
    if (limited) return limited;
    console.error(JSON.stringify({
      message: "Trade-record lookup failed",
      error: String(error?.message || error).slice(0, 240),
    }));
    return json({
      ok: false,
      reason: "dmError",
      hint: "成交台账字段读取失败，请稍后重试。",
    }, 502);
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: apiHeaders() });
}

async function lookupBasicInfo(dm, securityIds) {
  const rows = [];
  for (let index = 0; index < securityIds.length; index += BASIC_INFO_BATCH_SIZE) {
    const securityIdList = securityIds.slice(index, index + BASIC_INFO_BATCH_SIZE);
    const raw = await dm.post(BASIC_INFO_PATH, {
      securityIdList,
      fieldNames: BASIC_INFO_FIELDS,
    });
    rows.push(...rowsFromDm(raw));
  }
  return rows;
}

async function lookupMarketData(dm, requestRows) {
  const rows = [];
  const groups = new Map();
  for (const row of requestRows) {
    if (!groups.has(row.requestedDate)) groups.set(row.requestedDate, new Set());
    groups.get(row.requestedDate).add(row.securityId);
  }
  for (const [requestedDate, ids] of groups) {
    for (const securityIdList of chunkIds([...ids], VALUATION_BATCH_SIZE)) {
      const raw = await dm.post(VALUATION_DATA_PATH, {
        securityIdList,
        valuationSource: VALUATION_SOURCE_CHINABOND,
        startDate: offsetIsoDate(requestedDate, -MARKET_DATA_LOOKBACK_DAYS),
        endDate: requestedDate,
        fieldNames: VALUATION_YIELD_FIELDS,
      });
      rows.push(...tagValuationRows(rowsFromDm(raw), VALUATION_SOURCE_CHINABOND));
    }
  }
  return rows;
}

function buildResult(requestRow, basicRow, marketRows) {
  const valuation = pickChinaBondValuation(
    marketRows,
    requestRow.securityId,
    requestRow.requestedDate,
    bondPrefersExerciseYield(basicRow, requestRow.requestedDate),
  );
  const shortName = pickFirstString(basicRow || {}, ["sec_short_name", "secShortName"]);
  const bondType = pickFirstString(basicRow || {}, ["bond_type_desc", "bondTypeDesc"]);
  const missing = [];
  if (!shortName) missing.push("债券简称");
  if (!bondType) missing.push("债券类型");
  if (!Number.isFinite(valuation?.yield)) missing.push("估值收益率");
  const fieldSources = {
    shortName: fieldProvider(basicRow, ['secShortName', 'sec_short_name']),
    bondType: fieldProvider(basicRow, ['bondTypeDesc', 'bond_type_desc']),
    valuationYield: fieldProvider(valuation?.row, valuation?.provenanceFields || [valuation?.field, valuation?.field === 'cbYte' ? 'cb_yte' : 'cb_ytm']),
  };
  const providers = new Set([...(shortName ? [fieldSources.shortName] : []), ...(bondType ? [fieldSources.bondType] : []), ...(valuation ? [fieldSources.valuationYield] : [])]);
  const qb = providers.has('QB') || providers.has('DM+QB');
  const provenance = qb ? {
    provider: providers.has('DM') || providers.has('DM+QB') ? 'DM+QB' : 'QB',
    providerInfo: valuation?.row?._qb || basicRow?._qb,
    fieldSources,
  } : {};
  return {
    id: requestRow.id,
    securityId: requestRow.securityId,
    shortName,
    bondType,
    valuationYield: Number.isFinite(valuation?.yield) ? valuation.yield : null,
    valuationField: Number.isFinite(valuation?.yield) ? valuation.field : "",
    requestedDate: requestRow.requestedDate,
    valuationDate: valuation?.date || "",
    status: missing.length === 0 ? "complete" : missing.length < 3 ? "partial" : "missing",
    missing,
    queriedAt: new Date().toISOString(),
    ...provenance,
  };
}

function pickChinaBondValuation(rows, securityId, requestedDate, preferExercise = false) {
  const explicitBasisDates = new Set();
  for (const row of rows) {
    const rowSecurityId = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
    if (rowSecurityId !== securityId || !isDedicatedValuationRow(row) || rowValuationSource(row) !== VALUATION_SOURCE_CHINABOND) continue;
    const date = pickFirstDateString(row, ["valuation_date", "valuationDate"]);
    const type = rowValuationType(row);
    if (date && (type === "exercise" || type === "maturity")) explicitBasisDates.add(date);
  }
  return rows
    .map((row) => {
      const rowSecurityId = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
      if (isDedicatedValuationRow(row)) {
        if (rowSecurityId !== securityId || rowValuationSource(row) !== VALUATION_SOURCE_CHINABOND) return null;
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
          } else {
            return null;
          }
        }
        return {
          row,
          securityId: rowSecurityId,
          date,
          yield: numberFromRow(row, ["valuation_yield", "valuationYield"]),
          field: useExercise ? "cbYte" : "cbYtm",
          basisFallback,
          provenanceFields: ["valuationYield", "valuation_yield"],
          reliability: pickFirstString(row, ["reliability"]),
          dataSource: VALUATION_SOURCE_CHINABOND,
        };
      }
      const date = marketRowDate(row);
      const ytm = numberFromRow(row, ["cb_ytm", "cbYtm"]);
      const yte = numberFromRow(row, ["cb_yte", "cbYte"]);
      const useExercise = preferExercise && Number.isFinite(yte);
      const yieldValue = useExercise ? yte : ytm;
      return {
        row,
        securityId: rowSecurityId,
        date,
        yield: yieldValue,
        field: useExercise ? "cbYte" : "cbYtm",
        basisFallback: preferExercise && !useExercise,
        provenanceFields: [useExercise ? "cbYte" : "cbYtm", useExercise ? "cb_yte" : "cb_ytm"],
        reliability: pickFirstString(row, ["cb_reliability", "cbReliability"]),
        dataSource: numberFromRow(row, ["data_source", "dataSource"]),
      };
    })
    .filter((item) =>
      item
      && item.securityId === securityId
      && isIsoDate(item.date)
      && item.date <= requestedDate
      && Number.isFinite(item.yield)
      && item.yield > -5
      && item.yield < 25
    )
    .sort((left, right) =>
      right.date.localeCompare(left.date)
      || Number(left.basisFallback) - Number(right.basisFallback)
      || reliabilityRank(right.reliability) - reliabilityRank(left.reliability)
      || dataSourceRank(left.dataSource) - dataSourceRank(right.dataSource)
    )[0] || null;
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

function normalizeRequestRows(input) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, MAX_ROWS).map((row, index) => {
    const securityId = normalizeSecurityId(row?.securityId || row?.security_id || "");
    const negotiationDate = isIsoDate(row?.negotiationDate) ? row.negotiationDate : "";
    return {
      id: String(row?.id || index),
      securityId,
      negotiationDate,
      requestedDate: negotiationDate ? offsetIsoDate(negotiationDate, -1) : "",
    };
  }).filter((row) => row.securityId && row.requestedDate);
}

function latestRowsBySecurityId(rows) {
  const result = new Map();
  for (const row of rows) {
    const securityId = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
    if (securityId && !result.has(securityId)) result.set(securityId, row);
  }
  return result;
}

function marketRowDate(row) {
  return pickFirstDateString(row, ["valuation_date", "valuationDate", "issue_date", "issueDate"]);
}

function dataSourceRank(value) {
  const index = DATA_SOURCE_LIST.indexOf(Number(value));
  return index >= 0 ? index : DATA_SOURCE_LIST.length;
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
  buildResult,
  normalizeRequestRows,
  pickChinaBondValuation,
};
