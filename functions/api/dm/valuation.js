import {
  apiHeaders,
  json,
  makeDmClient,
  normalizeSecurityId,
  numberFromRow,
  numberOrNull,
  pickFirstDateString,
  pickFirstString,
  round,
  rowsFromDm,
  validateDmConfig,
} from "./lookup.js";
import { requireUser } from "../_auth.js";
import { withDataSources } from '../qb/fallback.js';
import { rowProvenance } from '../qb/provenance.js';
import { qbRateLimitResponse } from '../qb/errors.js';
import {
  VALUATION_BATCH_SIZE,
  VALUATION_DATA_PATH,
  VALUATION_SOURCE_CHINABOND,
  VALUATION_SOURCE_CSI,
  VALUATION_SOURCE_SHCH,
  VALUATION_YIELD_FIELDS,
  chunkIds,
  isDedicatedValuationRow,
  isNegativeReliability,
  isPositiveReliability,
  isValuationStopError,
  rowValuationSource,
  rowValuationType,
  tagValuationRows,
} from "./_valuation-data.js";

const BASIC_INFO_PATH = "/dm-quant-func-service/api/v1/bond/basic-info/info";
const OUTSTANDING_BONDS_PATH = "/dm-quant-func-service/api/v1/bond/basic-info/outstanding-bonds";
const YIELD_CURVE_PATH = "/dm-quant-func-service/api/v1/bond/yield-curve/data";
const IMPLIED_RATING_PATH = "/dm-quant-func-service/api/v1/bond/analysis/implied-rating";
const CFETS_TRADE_PATH = "/dm-quant-func-service/api/v1/bond/market-data/cfets-trade";
const MAX_MARKET_DATA_SECURITIES = 60;
const MARKET_DATA_BATCH_SIZE = VALUATION_BATCH_SIZE;
const MAX_CURVE_TERMS = 20;
const DURATION_SLOPE_BP_PER_YEAR = 5;
const PRIMARY_DURATION_CLUSTER_MIN_ITEMS = 2;
const MAX_DISPLAY_COMPARABLES = 5;
const MARKET_DATA_LOOKBACK_DAYS = 7;
const MIN_LOCAL_SLOPE_SPAN_YEARS = 0.15;
const MIN_LOCAL_SLOPE_BP_PER_YEAR = -10;
const MAX_LOCAL_SLOPE_BP_PER_YEAR = 30;
const OUTLIER_MIN_DISTANCE = 0.08;
const CURVE_RESIDUAL_OUTLIER_MIN_DISTANCE = 0.05;
const STANDARD_CURVE_TERMS = [0, 0.08, 0.17, 0.25, 0.5, 0.75, 1, 2, 3, 4, 5, 7, 10, 15, 20, 30];
const CHINABOND_CURVE_SOURCE = "18";
const CURVE_TYPE_YTM = "1";
const SUPPORTED_CHINABOND_MTN_CURVE_RATINGS = new Set(["AAA+", "AAA", "AAA-", "AA+", "AA", "AA(2)", "AA-", "A+", "A", "A-"]);
const PRIMARY_VALUATION_SOURCES = [VALUATION_SOURCE_CHINABOND, VALUATION_SOURCE_CSI];

// Model evidence deliberately bypasses mechanical adjustment, weighting and the five-bond cluster.
export async function collectModelValuationEvidence(dm, input, { now = new Date() } = {}) {
  const requestedDate = previousChinaBusinessDate(now);
  const targets = targetDurationProfiles(input);
  if (!input.issuerName || !input.shortName || !targets.length) throw new Error('需要发行人、债券简称和有效期限');
  const profile = comparableProfile(input);
  const offeringType = normalizeOffering(input.offeringType);
  const target = { ...input, offeringType, profile };
  const inputRating = normalizeCurveRating(input.hiddenRating);
  const maxModelUniverse = targets.length > 1 ? 30 : 20;
  const outstanding = await lookupOutstandingBonds(dm, input);
  const preselectedRows = preselectOutstandingRowsForModel(outstanding.rows, targets, input, requestedDate, maxModelUniverse);
  const enriched = await enrichOutstandingWithBasicInfo(dm, preselectedRows);
  const excluded = [];
  const eligible = [];
  for (const row of enriched) {
    const c = candidateFromOutstandingRow(row, { valuationDate: requestedDate });
    const name = pickFirstString(row, ['secShortName', 'sec_short_name']);
    let reason = '';
    if (!c?.securityId) reason = '缺少有效剩余期限或券码';
    else if (sameSecurity(c, input)) reason = '目标券本身';
    else if (!targets.some(t => profilesAreComparable(t.profile, c.profile))) reason = '永续、偿付顺序、行权结构或品种不匹配';
    else if (!offeringType || !c.offeringType || c.offeringType !== offeringType) reason = '发行方式未知或不匹配';
    if (reason) excluded.push({ shortName: name, reason }); else eligible.push(c);
  }
  const universe = selectBalancedUniverse(eligible, targets, maxModelUniverse);
  const prefetchedCurvePromise = (inputRating && universe.length)
    ? lookupYieldCurveRows(dm, { impliedRating: inputRating, terms: STANDARD_CURVE_TERMS, valuationDate: requestedDate }).catch(() => null)
    : Promise.resolve(null);
  const [market, prefetchedCurve] = await Promise.all([
    lookupMarketDataRows(dm, universe.map(c => c.securityId), requestedDate),
    prefetchedCurvePromise,
  ]);
  const grouped = groupMarketRowsBySecurityId(market.rows);
  const dates = [...new Set(market.rows.map(marketRowValuationDate).filter(d => d && d <= requestedDate))].sort().reverse();
  const actualDate = dates.find(d => universe.some(c => {
    const v = pickDmValuationRate(grouped.get(c.securityId) || [], c.profile.exercisable, d, requestedDate);
    return v && !v.basisFallback;
  })) || '';
  const candidates = [];
  for (const c of universe) {
    const v = pickDmValuationRate(grouped.get(c.securityId) || [], c.profile.exercisable, actualDate, requestedDate);
    if (!v || v.basisFallback) { excluded.push({ shortName: c.shortName, reason: '所选估值日缺少匹配口径估值' }); continue; }
    candidates.push({ securityId: c.securityId, shortName: c.shortName, years: c.years, offeringType: c.offeringType, profile: c.profile, ...v });
  }
  let rating = inputRating;
  let ratingSource = inputRating ? 'input' : '';
  let curve = null;
  let curveWarning = rating ? '' : '缺少有效隐含评级，未请求评级曲线；不可使用主体评级替代';
  const sourceInfo = dm.sourceInfo?.();
  const ibIds = (actualDate && (sourceInfo?.primary === 'QB' || sourceInfo?.fallback === 'QB'))
    ? candidates.filter(c => c.securityId.endsWith('.IB')).slice(0, 20).map(c => c.securityId)
    : [];
  const cfetsPromise = ibIds.length
    ? dm.post(CFETS_TRADE_PATH, { securityIdList: ibIds, date: actualDate }).catch(() => null)
    : Promise.resolve(null);
  const curveTask = (async () => {
    if (!rating && actualDate && candidates.length) {
      try {
        const impRaw = await dm.post(IMPLIED_RATING_PATH, {
          securityIdList: candidates.slice(0, 12).map(c => c.securityId),
          startDate: offsetIsoDate(actualDate, -6),
          endDate: actualDate,
        });
        const impRows = rowsFromDm(impRaw);
        const inferred = [...new Set(
          impRows
            .map(r => normalizeCurveRating(pickFirstString(r, ['cbImpliedRating', 'cb_implied_rating', 'impliedRating', 'implied_rating'])))
            .filter(Boolean),
        )];
        if (inferred.length === 1) {
          rating = inferred[0];
          ratingSource = 'candidates-implied-rating';
          curveWarning = '';
        } else if (inferred.length > 1) {
          curveWarning = '存续债隐含评级不一致，未自动匹配评级曲线；不可使用主体评级替代';
        }
      } catch {
        // Fail-open: never break evidence collection when implied-rating lookup is unavailable.
      }
    }
    if (rating && actualDate) {
      try {
        const terms = [...targets.map(t => t.years), ...candidates.map(c => c.years)];
        let raw = (prefetchedCurve && rating === inputRating) ? prefetchedCurve : null;
        let rows = raw ? raw.rows.filter(r => pickFirstDateString(r, ['valuationDate', 'valuation_date']) === actualDate) : [];
        if (!rows.length) {
          raw = await lookupYieldCurveRows(dm, { impliedRating: rating, terms, valuationDate: actualDate });
          rows = raw.rows.filter(r => pickFirstDateString(r, ['valuationDate', 'valuation_date']) === actualDate);
        }
        const byTerm = curveRowsByTerm(rows, actualDate);
        curve = {
          name: raw.curveName,
          date: actualDate,
          impliedRating: rating,
          ratingSource,
          nodes: [...new Set(terms)].map(years => ({ years, rate: curveYieldForTerm(byTerm, years) })).filter(n => Number.isFinite(n.rate)),
        };
        if (!curve.nodes.length) { curve = null; curveWarning = '所选估值日无可用曲线节点'; }
      } catch { curveWarning = '评级曲线未取得，本次材料不含曲线'; }
    }
  })();
  const [, tradeRaw] = await Promise.all([curveTask, cfetsPromise]);
  if (tradeRaw) {
    const tradeByCode = new Map(
      rowsFromDm(tradeRaw).map(r => [normalizeSecurityId(pickFirstString(r, ['securityId', 'security_id'])), r]),
    );
    for (const c of candidates) {
      const t = tradeByCode.get(c.securityId);
      if (!t) continue;
      const tradeYield = c.profile.exercisable ? numberOrNull(t.tradeYte) : numberOrNull(t.tradeYtm);
      if (!Number.isFinite(tradeYield) || tradeYield <= 0 || tradeYield > 50) continue;
      c.recentTrade = {
        date: pickFirstDateString(t, ['tradeDate']) || actualDate,
        yield: round(tradeYield, 4),
        yieldBasis: c.profile.exercisable ? '行权收益率' : '到期收益率',
        ...(Number.isFinite(t.dealCount) ? { dealCount: t.dealCount } : {}),
        source: 'QB / CFETS日度行情',
      };
    }
  }
  return withDataSources({ source: 'DM bond/valuation/data', sample: false, collectedAt: now.toISOString(), requestedDate, valuationDate: actualDate,
    target, targets: targets.map(t => ({ ...t, candidateSecurityIds: candidates.filter(c => profilesAreComparable(t.profile, c.profile)).map(c => c.securityId) })),
    candidates, excluded, curve, warnings: [curveWarning, eligible.length > universe.length ? `候选${eligible.length}只，按期限接近度查询前${universe.length}只` : '', actualDate && actualDate !== requestedDate ? '最新可用估值日早于请求日' : ''].filter(Boolean),
    counts: { outstanding: outstanding.rows.length, eligible: eligible.length, queried: universe.length, priced: candidates.length } }, dm);
}

function marketBucketKey(profile = {}) {
  if (!profile?.market) return '';
  return `${profile.market}:${profile.exchangeTech ? 'tech' : 'std'}`;
}

function selectBalancedUniverse(eligible, targets, maxItems) {
  if (eligible.length <= maxItems) {
    return [...eligible].sort((a, b) => Math.min(...targets.map(t => Math.abs(t.years - a.years))) - Math.min(...targets.map(t => Math.abs(t.years - b.years))));
  }
  const picked = [];
  const seen = new Set();
  const add = item => {
    if (!item || seen.has(item.securityId) || picked.length >= maxItems) return;
    seen.add(item.securityId);
    picked.push(item);
  };
  const perTarget = Math.max(8, Math.floor(maxItems / targets.length));
  for (const t of targets) {
    const tgtBucket = marketBucketKey(t.profile);
    const pool = eligible.filter(c => profilesAreComparable(t.profile, c.profile));
    const sameBucket = pool.filter(c => marketBucketKey(c.profile) === tgtBucket);
    const otherBucket = pool.filter(c => marketBucketKey(c.profile) !== tgtBucket);
    const byDist = list => [...list].sort((a, b) => Math.abs(a.years - t.years) - Math.abs(b.years - t.years));
    // Guarantee closest same-bucket peers on both sides of target
    byDist(sameBucket.filter(c => c.years <= t.years)).slice(0, 4).forEach(add);
    byDist(sameBucket.filter(c => c.years > t.years)).slice(0, 4).forEach(add);
    // Guarantee closest cross-market / tech peers for empirical market spread pairs
    byDist(otherBucket.filter(c => c.years <= t.years)).slice(0, 2).forEach(add);
    byDist(otherBucket.filter(c => c.years > t.years)).slice(0, 2).forEach(add);
    byDist(pool).slice(0, perTarget).forEach(add);
  }
  const byAny = [...eligible].sort((a, b) => Math.min(...targets.map(t => Math.abs(t.years - a.years))) - Math.min(...targets.map(t => Math.abs(t.years - b.years))));
  for (const c of byAny) add(c);
  return picked.sort((a, b) => Math.min(...targets.map(t => Math.abs(t.years - a.years))) - Math.min(...targets.map(t => Math.abs(t.years - b.years))));
}

function preselectOutstandingRowsForModel(rows, targets, input, requestedDate, maxRows) {
  if (!Array.isArray(rows) || rows.length <= maxRows) return rows;
  const parsed = rows.map((row) => {
    const c = candidateFromOutstandingRow(row, { valuationDate: requestedDate });
    return { row, c };
  });
  const withTenorCount = parsed.filter(item => Number.isFinite(item.c?.years)).length;
  // Only pre-filter when rows already carry remaining tenors (e.g., QB activeBondInfoByIssuer).
  if (withTenorCount < rows.length * 0.6) return rows;
  const targetOffering = normalizeOffering(input.offeringType);
  const unknownTenor = [];
  const plausible = [];
  for (const { row, c } of parsed) {
    if (!c?.securityId) continue;
    if (sameSecurity(c, input)) continue;
    if (!Number.isFinite(c.years)) { unknownTenor.push(row); continue; }
    if (!targets.some(t => profilesAreComparable(t.profile, c.profile))) continue;
    if (targetOffering && c.offeringType && c.offeringType !== targetOffering) continue;
    plausible.push({ row, ...c });
  }
  if (!plausible.length) return rows.slice(0, maxRows);
  const budget = Math.max(12, maxRows - Math.min(unknownTenor.length, 4));
  const balanced = selectBalancedUniverse(plausible, targets, budget);
  return [...balanced.map(item => item.row), ...unknownTenor.slice(0, 4)];
}

export async function onRequestGet(context) {
  const auth = await requireUser(context);
  if (auth.response) return auth.response;
  const missingConfig = validateDmConfig(context.env, context.request);
  if (missingConfig) return missingConfig;

  const url = new URL(context.request.url);
  const issuerName = (url.searchParams.get("issuerName") || url.searchParams.get("issuer_name") || "").trim();
  const societyCode = (url.searchParams.get("societyCode") || url.searchParams.get("society_code") || "").trim();
  const durationText = (url.searchParams.get("durationText") || url.searchParams.get("duration_text") || "").trim();
  const shortName = (url.searchParams.get("shortName") || url.searchParams.get("short_name") || "").trim();
  const fullName = (url.searchParams.get("fullName") || url.searchParams.get("full_name") || "").trim();
  const offeringType = (url.searchParams.get("offeringType") || url.searchParams.get("offering_type") || "").trim();
  const venue = (url.searchParams.get("venue") || "").trim();
  const impliedRating = normalizeCurveRating(
    url.searchParams.get("hiddenRating")
    || url.searchParams.get("hidden_rating")
    || url.searchParams.get("impliedRating")
    || url.searchParams.get("implied_rating")
    || "",
  );
  const valuationDate = (url.searchParams.get("valuationDate") || url.searchParams.get("valuation_date") || previousChinaBusinessDate()).trim();

  if (!issuerName && !societyCode) {
    return json({ ok: false, reason: "missingIssuer", hint: "缺少发行人，暂无法读取可比券估值。" });
  }
  const targetDurations = targetDurationProfiles({ shortName, fullName, venue, offeringType, durationText });
  if (!targetDurations.length) {
    return json({ ok: false, reason: "missingDuration", hint: "缺少期限，暂无法读取可比券估值。" });
  }

  try {
    const dm = makeDmClient(context.env, context.request);
    const outstanding = await lookupOutstandingBonds(dm, { issuerName, societyCode });
    if (!outstanding.rows.length) {
      return json(withDataSources(noComparablePayload({ issuerName, durationText, valuationDate, reason: "noOutstandingBonds", hint: "数据源未返回该主体的存续债清单。" }), dm));
    }

    const enrichedRows = await enrichOutstandingWithBasicInfo(dm, outstanding.rows);
    const targetProfile = comparableProfile({
      shortName,
      fullName,
      venue,
      offeringType,
      durationText,
    });
    const targetOffering = normalizeOffering(offeringType);
    const candidates = enrichedRows
      .map((row) => candidateFromOutstandingRow(row, { valuationDate }))
      .filter((candidate) => candidate && candidate.securityId)
      .filter((candidate) => !sameSecurity(candidate, { shortName }))
      .filter((candidate) => offeringMatches(targetOffering, candidate.offeringType))
      .filter((candidate) => targetDurations.some(target => profilesAreComparable(target.profile, candidate.profile)));

    if (!candidates.length) {
      return json(withDataSources(noComparablePayload({ issuerName, durationText, valuationDate, reason: "noSimilarBond", hint: "有存续债，但未筛出同发行方式、同类属性的可比券。" }), dm));
    }

    const valuationUniverse = candidatesForMarketData(candidates, targetDurations);
    const marketData = await lookupMarketDataRows(dm, valuationUniverse.map((item) => item.securityId), valuationDate);
    const marketRows = marketData.rows;
    const marketRowsBySecurityId = groupMarketRowsBySecurityId(marketRows);
    let actualValuationDate = commonValuationDateForCandidates(
      candidates,
      marketRowsBySecurityId,
      valuationDate,
    );
    const pricedCandidates = candidates
      .map((candidate) => ({
        ...candidate,
        valuation: pickDmValuationRate(
          marketRowsBySecurityId.get(candidate.securityId) || [],
          candidate.profile.exercisable,
          actualValuationDate,
          valuationDate,
        ),
      }))
      .filter((candidate) => Number.isFinite(candidate.valuation?.rate))
      .filter((candidate) => !candidate.valuation.basisFallback);

    let trancheSuggestions = targetDurations
      .map((target, index) => buildTrancheSuggestion(target, index, pricedCandidates, target.profile, target.hasExercise))
      .filter(Boolean);
    if (impliedRating && trancheSuggestions.some(shouldTryCurveCalibration)) {
      trancheSuggestions = await Promise.all(trancheSuggestions.map((suggestion) => maybeApplyCurveCalibration(dm, {
        suggestion,
        impliedRating,
        valuationDate: actualValuationDate || valuationDate,
        targetProfile: targetDurations[suggestion.index]?.profile || targetProfile,
      })));
    }
    trancheSuggestions = trancheSuggestions.map(enforceSingleAnchorReliability);
    if (!trancheSuggestions.length && impliedRating) {
      trancheSuggestions = await buildCurveOnlyFallbackSuggestions(dm, {
        targetDurations,
        impliedRating,
        valuationDate: actualValuationDate || valuationDate,
        targetProfile,
      });
      actualValuationDate = trancheSuggestions[0]?.valuationDate || actualValuationDate;
    }

    if (!trancheSuggestions.length) {
      return json(withDataSources(noComparablePayload({ issuerName, durationText, valuationDate, reason: "noValuation", hint: "有可比存续债，但近7日未返回同口径的中债/中证/上清所收益率。" }), dm));
    }

    return json(withDataSources({
      ok: true,
      source: "DM bond/valuation/data",
      query: { issuerName, societyCode, durationText, offeringType, shortName, impliedRating, valuationDate },
      valuationDate,
      actualValuationDate,
      targetProfile,
      candidateCount: candidates.length,
      pricedCandidateCount: pricedCandidates.length,
      trancheSuggestions,
      diagnostic: {
        outstandingRows: outstanding.rows.length,
        outstandingPages: outstanding.pages,
        marketRows: marketRows.length,
        marketDataPrimaryRequests: marketData.diagnostic.primaryRequests,
        marketDataFallbackRequests: marketData.diagnostic.fallbackRequests,
        marketDataFallbackSecurities: marketData.diagnostic.fallbackSecurities,
        marketDataFallbackErrors: marketData.diagnostic.fallbackErrors,
        marketDataLookbackDays: MARKET_DATA_LOOKBACK_DAYS,
        curveCalibratedSuggestions: trancheSuggestions.filter((item) => item.clusterMode === "curveResidualCalibration").length,
        curveOnlyFallbackSuggestions: trancheSuggestions.filter((item) => item.clusterMode === "curveOnlyFallback").length,
      },
    }, dm));
  } catch (error) {
    const limited = qbRateLimitResponse(error);
    if (limited) return limited;
    return json({
      ok: false,
      reason: "dmError",
      error: error.message || "估值助手查询失败",
      hint: "请检查所选数据源的估值接口权限、服务配置，或稍后重试。",
    }, 502);
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: apiHeaders() });
}

async function lookupOutstandingBonds(dm, { issuerName, societyCode }) {
  const rows = [];
  const pages = [];
  const seen = new Set();
  const queries = [
    ...(societyCode ? [{ source: "societyCode", societyCode }] : []),
    ...(issuerName ? [{ source: "issuerFullName", issuerFullName: issuerName }] : []),
  ];
  for (const query of queries) {
    const beforeCount = rows.length;
    let offset = 0;
    for (let page = 0; page < 5; page += 1) {
      const payload = {
        bondStatusList: [2],
        offset,
        ...(query.issuerFullName ? { issuerFullName: query.issuerFullName } : {}),
        ...(query.societyCode ? { societyCode: query.societyCode } : {}),
      };
      const raw = await dm.post(OUTSTANDING_BONDS_PATH, payload);
      const pageRows = rowsFromDm(raw);
      for (const row of pageRows) {
        const key = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"])) || JSON.stringify(row);
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
      }
      const nextOffset = raw?.maxOffset ?? raw?.max_offset ?? raw?.Max_Offset ?? raw?.max_Offset;
      pages.push({ source: query.source, offset, count: pageRows.length, nextOffset: nextOffset ?? null });
      if (!pageRows.length || nextOffset === undefined || nextOffset === null || String(nextOffset) === String(offset)) break;
      offset = nextOffset;
    }
    if (rows.length > beforeCount) break;
  }
  return { rows, pages };
}

async function enrichOutstandingWithBasicInfo(dm, rows) {
  const securityIds = [...new Set(rows.map((row) => normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]))).filter(Boolean))];
  const basicRows = [];
  for (let index = 0; index < securityIds.length; index += 200) {
    const securityIdList = securityIds.slice(index, index + 200);
    if (!securityIdList.length) continue;
    const raw = await dm.post(BASIC_INFO_PATH, {
      securityIdList,
      fieldNames: [
        "securityId",
        "secShortName",
        "secFullName",
        "issuerName",
        "nextOptionDate",
        "actuEndDate",
        "matuPayDate",
        "remainingTenor",
        "bondMatu",
        "bondTypeDesc",
        "paymentOrder",
        "specialItem",
        "isCrosMar",
      ],
    }, { qbDimensionOnly: true });
    basicRows.push(...rowsFromDm(raw));
  }
  const basicById = new Map(basicRows.map((row) => [normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"])), row]));
  return rows.map((row) => {
    const securityId = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
    return { ...row, ...(basicById.get(securityId) || {}) };
  });
}

async function lookupMarketDataRows(dm, securityIds, valuationDate) {
  const rows = [];
  const diagnostic = { primaryRequests: 0, fallbackRequests: 0, fallbackSecurities: 0, fallbackErrors: 0 };
  const uniqueIds = [...new Set(securityIds.map(normalizeSecurityId).filter(Boolean))].slice(0, MAX_MARKET_DATA_SECURITIES);
  const startDate = offsetIsoDate(valuationDate, -MARKET_DATA_LOOKBACK_DAYS);
  const chunks = chunkIds(uniqueIds, MARKET_DATA_BATCH_SIZE);
  const chunkResults = await Promise.all(chunks.map(async (securityIdList) => {
    const chunkRows = [];
    const settled = await Promise.allSettled(PRIMARY_VALUATION_SOURCES.map((valuationSource) => {
      diagnostic.primaryRequests += 1;
      return dm.post(VALUATION_DATA_PATH, {
        securityIdList,
        valuationSource,
        startDate,
        endDate: valuationDate,
        fieldNames: VALUATION_YIELD_FIELDS,
      });
    }));
    const stop = settled.find((item) => item.status === "rejected" && isValuationStopError(item.reason));
    if (stop) throw stop.reason;

    let fulfilledCount = 0;
    let firstError = null;
    const batchRows = [];
    for (let index = 0; index < settled.length; index += 1) {
      const item = settled[index];
      const valuationSource = PRIMARY_VALUATION_SOURCES[index];
      if (item.status !== "fulfilled") {
        if (!firstError) firstError = item.reason;
        continue;
      }
      fulfilledCount += 1;
      const sourceRows = tagValuationRows(rowsFromDm(item.value), valuationSource).map(normalizeMarketDataObservationRow);
      batchRows.push(...sourceRows);
      chunkRows.push(...sourceRows);

      const returnedIds = new Set(sourceRows
        .map((row) => normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"])))
        .filter(Boolean));
      const pricedIds = new Set(sourceRows
        .filter((row) => marketRowValuationDate(row) && marketRowHasUsableValuation(row))
        .map((row) => normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"])))
        .filter(Boolean));
      const fallbackIds = securityIdList.filter((securityId) => returnedIds.has(securityId) && !pricedIds.has(securityId));
      if (!fallbackIds.length) continue;

      diagnostic.fallbackRequests += 1;
      diagnostic.fallbackSecurities += fallbackIds.length;
      try {
        const fallbackRaw = await dm.post(VALUATION_DATA_PATH, {
          securityIdList: fallbackIds,
          valuationSource,
          startDate,
          endDate: valuationDate,
        });
        const fallbackRows = tagValuationRows(rowsFromDm(fallbackRaw), valuationSource).map(normalizeMarketDataObservationRow);
        batchRows.push(...fallbackRows);
        chunkRows.push(...fallbackRows);
      } catch (error) {
        if (isValuationStopError(error)) throw error;
        diagnostic.fallbackErrors += 1;
      }
    }
    if (fulfilledCount === 0 && firstError) throw firstError;

    const allPricedIds = new Set(batchRows
      .filter((row) => marketRowValuationDate(row) && marketRowHasUsableValuation(row))
      .map((row) => normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"])))
      .filter(Boolean));
    const shchIds = securityIdList.filter((securityId) => !allPricedIds.has(securityId));
    if (shchIds.length) {
      try {
        const shchRaw = await dm.post(VALUATION_DATA_PATH, {
          securityIdList: shchIds,
          valuationSource: VALUATION_SOURCE_SHCH,
          startDate,
          endDate: valuationDate,
          fieldNames: VALUATION_YIELD_FIELDS,
        });
        chunkRows.push(...tagValuationRows(rowsFromDm(shchRaw), VALUATION_SOURCE_SHCH).map(normalizeMarketDataObservationRow));
      } catch (error) {
        if (error?.status === 429 || error?.code === "qb_rate_limited" || error?.name === "AbortError" || error?.name === "TimeoutError") {
          throw error;
        }
      }
    }
    return chunkRows;
  }));
  for (const chunkRows of chunkResults) rows.push(...chunkRows);
  return { rows, diagnostic };
}

async function lookupYieldCurveRows(dm, { impliedRating, terms, valuationDate }) {
  const curveName = chinaBondMtnCurveName(impliedRating);
  const curveTermList = normalizeCurveTerms(terms).slice(0, MAX_CURVE_TERMS);
  if (!curveName || !curveTermList.length) return { curveName, rows: [], raw: null };
  const raw = await dm.post(YIELD_CURVE_PATH, {
    dataSource: CHINABOND_CURVE_SOURCE,
    curveName,
    curveTermList,
    curveType: CURVE_TYPE_YTM,
    startDate: offsetIsoDate(valuationDate, -MARKET_DATA_LOOKBACK_DAYS),
    endDate: valuationDate,
    fieldNames: ["curveChName", "curveTerm", "curveType", "valuationDate", "yield"],
  });
  return { curveName, rows: rowsFromDm(raw), raw };
}

function candidateFromOutstandingRow(row, { valuationDate }) {
  const securityId = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
  const shortName = pickFirstString(row, ["sec_short_name", "secShortName"]);
  const fullName = pickFirstString(row, ["sec_full_name", "secFullName"]);
  const nextOptionDate = pickFirstDateString(row, ["next_option_date", "nextOptionDate"]);
  const profile = comparableProfile(row);
  const years = comparableYears(row, valuationDate, profile.exercisable);
  if (!Number.isFinite(years) || years <= 0) return null;
  return {
    securityId,
    shortName,
    fullName,
    issuerName: pickFirstString(row, ["issuer_name", "issuerName"]),
    durationText: pickFirstString(row, ["remaining_tenor", "remainingTenor", "bond_issue_tenor", "bondIssueTenor", "bond_matu", "bondMatu"]),
    years,
    nextOptionDate,
    offeringType: inferOfferingType(row),
    bondTypeDesc: pickFirstString(row, ["bond_type_desc", "bondTypeDesc"]),
    profile,
    raw: row,
  };
}

function comparableYears(row, valuationDate, candidateHasExercise) {
  const nextOptionDate = pickFirstDateString(row, ["next_option_date", "nextOptionDate"]);
  if (candidateHasExercise && nextOptionDate) {
    const years = yearsBetween(valuationDate, nextOptionDate);
    if (Number.isFinite(years) && years > 0) return years;
  }
  return durationToYears(pickFirstString(row, ["remaining_tenor", "remainingTenor"]))
    ?? durationToYears(pickFirstString(row, ["bond_issue_tenor", "bondIssueTenor", "bond_matu", "bondMatu"]));
}

function candidatesForMarketData(candidates, targets) {
  const ranked = candidates.map((candidate) => ({
    ...candidate,
    nearestGap: Math.min(...targets.map((target) => Math.abs(candidate.years - target.years))),
  }));
  return ranked
    .filter((candidate) => candidate.nearestGap <= maxDurationGapYears(candidate.years))
    .sort((left, right) => left.nearestGap - right.nearestGap || left.shortName.localeCompare(right.shortName, "zh-Hans-CN"))
    .slice(0, MAX_MARKET_DATA_SECURITIES);
}

function buildTrancheSuggestion(target, index, candidates, targetProfile, preferExercise) {
  const maxGap = maxDurationGapYears(target.years);
  const allComparableItems = candidates
    .filter(candidate => profilesAreComparable(targetProfile, candidate.profile))
    .map((candidate) => {
      const durationGapYears = target.years - candidate.years;
      const absoluteGapYears = Math.abs(durationGapYears);
      if (absoluteGapYears > maxGap) return null;
      const marketAdjustment = marketQualityAdjustment(targetProfile, candidate.profile);
      const reliabilityWeight = Number.isFinite(candidate.valuation.reliabilityWeight)
        ? candidate.valuation.reliabilityWeight
        : 0.8;
      return {
        shortName: candidate.shortName,
        securityId: candidate.securityId,
        durationText: candidate.durationText,
        years: round(candidate.years, 2),
        rate: candidate.valuation.rate,
        source: candidate.valuation.source,
        ...(candidate.valuation.provider ? { provider: candidate.valuation.provider, providerInfo: candidate.valuation.providerInfo } : {}),
        sourceField: candidate.valuation.sourceField,
        dataSource: candidate.valuation.dataSource,
        sourceCount: candidate.valuation.sourceCount,
        sourceSpreadBp: candidate.valuation.sourceSpreadBp,
        yieldBasis: candidate.valuation.yieldBasis,
        reliability: candidate.valuation.reliability,
        reliabilityWeight,
        valuationDate: candidate.valuation.valuationDate,
        ageDays: candidate.valuation.ageDays,
        stale: candidate.valuation.stale,
        durationGapYears: round(durationGapYears, 4),
        marketAdjustment: round(marketAdjustment, 4),
        absoluteGapYears: round(absoluteGapYears, 4),
        candidateMarketPremiumBp: marketQualityPremiumBp(candidate.profile),
        targetMarketPremiumBp: marketQualityPremiumBp(targetProfile),
        ordinaryEquivalentRate: round(candidate.valuation.rate + marketAdjustment, 4),
        weight: reliabilityWeight / (0.35 + absoluteGapYears),
      };
    })
    .filter(Boolean)
    .sort(compareDurationGapThenName);

  const cluster = selectPrimaryDurationCluster(allComparableItems, target.years);
  if (!cluster.items.length) return null;
  const durationModel = deriveDurationSlope(cluster.items, cluster.mode);
  const adjustedClusterItems = cluster.items.map((item) => {
    const durationAdjustment = (item.durationGapYears * durationModel.slopeBpPerYear) / 100;
    const adjustment = durationAdjustment + item.marketAdjustment;
    return {
      ...item,
      durationAdjustment: round(durationAdjustment, 4),
      adjustment: round(adjustment, 4),
      adjustedRate: round(item.rate + adjustment, 4),
    };
  });
  const outlierResult = filterNumericOutliers(adjustedClusterItems, "adjustedRate", OUTLIER_MIN_DISTANCE, 4);
  const comparableItems = outlierResult.items.length ? outlierResult.items : adjustedClusterItems;
  const totalWeight = comparableItems.reduce((sum, item) => sum + item.weight, 0);
  const center = round(comparableItems.reduce((sum, item) => sum + item.adjustedRate * item.weight, 0) / totalWeight, 2);
  const spread = Math.max(
    suggestionSpread(comparableItems, center, cluster),
    valuationQualitySpreadFloor(comparableItems),
  );
  const clusterNote = [
    cluster.note,
    outlierResult.excludedCount ? `剔除${outlierResult.excludedCount}只明显偏离券` : "",
  ].filter(Boolean).join("；");
  return {
    index,
    durationText: target.durationText,
    years: round(target.years, 2),
    center,
    low: round(center - spread, 2),
    high: round(center + spread, 2),
    confidence: adjustConfidenceForValuationQuality(confidenceLabel(comparableItems, cluster), comparableItems),
    clusterMode: cluster.mode,
    clusterNote,
    comparableCount: comparableItems.length,
    excludedOutlierCount: outlierResult.excludedCount,
    durationModel,
    profileLabel: comparableProfileLabel(targetProfile),
    valuationDate: comparableItems[0]?.valuationDate || "",
    preferredYield: preferExercise ? "行权收益率" : "到期收益率",
    method: `存续债实际估值日数据；${clusterNote}；${durationModel.description}，并纳入普通交易所约1bp、交易所科创债约4bp的口径调整`,
    comparableItems,
  };
}

function deriveDurationSlope(items, clusterMode) {
  const sorted = [...items].sort((left, right) => left.years - right.years);
  const pairSlopes = [];
  for (let leftIndex = 0; leftIndex < sorted.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < sorted.length; rightIndex += 1) {
      const left = sorted[leftIndex];
      const right = sorted[rightIndex];
      const span = right.years - left.years;
      if (span < MIN_LOCAL_SLOPE_SPAN_YEARS) continue;
      const slope = ((right.ordinaryEquivalentRate - left.ordinaryEquivalentRate) * 100) / span;
      if (slope < MIN_LOCAL_SLOPE_BP_PER_YEAR || slope > MAX_LOCAL_SLOPE_BP_PER_YEAR) continue;
      pairSlopes.push(slope);
    }
  }
  if (pairSlopes.length) {
    const slopeBpPerYear = round(median(pairSlopes), 2);
    return {
      type: clusterMode === "bracketInterpolation" ? "bracketSlope" : "issuerLocalSlope",
      slopeBpPerYear,
      pairCount: pairSlopes.length,
      description: `期限差按主体可比券局部斜率约${formatNumber(slopeBpPerYear)}bp/年调整`,
    };
  }
  return {
    type: "mechanicalFallback",
    slopeBpPerYear: DURATION_SLOPE_BP_PER_YEAR,
    pairCount: 0,
    description: `缺少可验证局部斜率，期限差仅按保守兜底${DURATION_SLOPE_BP_PER_YEAR}bp/年调整`,
  };
}

function valuationQualitySpreadFloor(items) {
  const sourceSpreadBp = Math.max(0, ...items.map((item) => Number(item.sourceSpreadBp) || 0));
  const stale = items.some((item) => item.stale);
  return Math.max(sourceSpreadBp / 200, stale ? 0.08 : 0);
}

function adjustConfidenceForValuationQuality(confidence, items) {
  const maxSourceSpreadBp = Math.max(0, ...items.map((item) => Number(item.sourceSpreadBp) || 0));
  const penalty = (items.some((item) => item.stale) ? 1 : 0) + (maxSourceSpreadBp >= 8 ? 1 : 0);
  if (!penalty) return confidence;
  const levels = ["较低", "中等", "较高"];
  const currentIndex = levels.indexOf(confidence);
  if (currentIndex < 0) return confidence;
  return levels[Math.max(0, currentIndex - penalty)];
}

function shouldTryCurveCalibration(suggestion) {
  return suggestion?.clusterMode && suggestion.clusterMode !== "nearestCluster";
}

async function maybeApplyCurveCalibration(dm, { suggestion, impliedRating, valuationDate, targetProfile }) {
  if (!shouldTryCurveCalibration(suggestion)) return suggestion;
  const curveName = chinaBondMtnCurveName(impliedRating);
  if (!curveName) return {
    ...suggestion,
    clusterNote: `${suggestion.clusterNote}；隐含评级缺少可用中债中短票曲线`,
  };
  const curveTerms = [suggestion.years, ...suggestion.comparableItems.map((item) => item.years)];
  const curve = await lookupYieldCurveRows(dm, { impliedRating, terms: curveTerms, valuationDate });
  const curveByTerm = curveRowsByTerm(curve.rows, valuationDate);
  const targetCurveYield = curveYieldForTerm(curveByTerm, suggestion.years);
  if (!Number.isFinite(targetCurveYield)) return suggestion;
  const targetPremium = marketQualityPremiumBp(targetProfile) / 100;
  const targetCurveAdjusted = targetCurveYield - targetPremium;

  const rawResidualItems = suggestion.comparableItems
    .map((item) => {
      const curveYield = curveYieldForTerm(curveByTerm, item.years);
      if (!Number.isFinite(curveYield)) return null;
      const ordinaryEquivalentRate = item.rate + ((item.candidateMarketPremiumBp || 0) / 100);
      const residual = ordinaryEquivalentRate - curveYield;
      const curveAdjustedRate = targetCurveAdjusted + residual;
      const adjustment = curveAdjustedRate - item.rate;
      return {
        ...item,
        curveYield: round(curveYield, 4),
        curveResidual: round(residual, 4),
        curveResidualBp: round(residual * 100, 1),
        curveAdjustedRate: round(curveAdjustedRate, 4),
        adjustment: round(adjustment, 4),
        adjustedRate: round(curveAdjustedRate, 4),
      };
    })
    .filter(Boolean);
  if (!rawResidualItems.length) return suggestion;
  const residualOutlierResult = filterNumericOutliers(
    rawResidualItems,
    "curveResidual",
    CURVE_RESIDUAL_OUTLIER_MIN_DISTANCE,
    3,
  );
  const residualItems = residualOutlierResult.items.length ? residualOutlierResult.items : rawResidualItems;

  const totalWeight = residualItems.reduce((sum, item) => sum + item.weight, 0);
  const averageResidual = residualItems.reduce((sum, item) => sum + item.curveResidual * item.weight, 0) / totalWeight;
  const residualDeviation = weightedValueDeviation(residualItems, averageResidual, "curveResidual");
  const center = round(targetCurveAdjusted + averageResidual, 2);
  const spread = Math.max(
    curveCalibrationSpread(residualItems, residualDeviation),
    valuationQualitySpreadFloor(residualItems),
  );
  const residualDeviationBp = round(residualDeviation * 100, 1);
  const averageResidualBp = round(averageResidual * 100, 1);

  return {
    ...suggestion,
    center,
    low: round(center - spread, 2),
    high: round(center + spread, 2),
    confidence: adjustConfidenceForValuationQuality(
      curveCalibrationConfidence(residualItems, residualDeviationBp),
      residualItems,
    ),
    clusterMode: "curveResidualCalibration",
    clusterNote: `目标附近无足够券，采用隐含评级中债中短票曲线 + 主体曲线偏离校准${residualOutlierResult.excludedCount ? `；剔除${residualOutlierResult.excludedCount}个曲线残差异常值` : ""}`,
    method: `存续债实际估值日数据；按${impliedRating}隐含评级中债中短票标准节点线性插值，并加主体曲线偏离${formatSignedBp(averageResidualBp)}校准；不使用主体评级`,
    comparableItems: residualItems,
    curveCalibration: {
      curveName,
      impliedRating,
      targetCurveYield: round(targetCurveYield, 4),
      targetCurveAdjusted: round(targetCurveAdjusted, 4),
      averageResidual: round(averageResidual, 4),
      averageResidualBp,
      residualDeviation: round(residualDeviation, 4),
      residualDeviationBp,
      itemCount: residualItems.length,
      excludedOutlierCount: residualOutlierResult.excludedCount,
      valuationDate,
    },
  };
}

async function buildCurveOnlyFallbackSuggestions(dm, { targetDurations, impliedRating, valuationDate, targetProfile }) {
  const curveName = chinaBondMtnCurveName(impliedRating);
  if (!curveName) return [];
  const curve = await lookupYieldCurveRows(dm, {
    impliedRating,
    terms: targetDurations.map((target) => target.years),
    valuationDate,
  });
  const curveByTerm = curveRowsByTerm(curve.rows, valuationDate);
  return targetDurations
    .map((target, index) => buildCurveOnlyFallbackSuggestion({
      target,
      index,
      impliedRating,
      curveName,
      curveByTerm,
      targetProfile: target.profile || targetProfile,
    }))
    .filter(Boolean);
}

function buildCurveOnlyFallbackSuggestion({ target, index, impliedRating, curveName, curveByTerm, targetProfile }) {
  const curveInfo = curveYieldInfoForTerm(curveByTerm, target.years);
  if (!curveInfo || !Number.isFinite(curveInfo.yieldRate)) return null;
  const targetPremium = marketQualityPremiumBp(targetProfile) / 100;
  const targetCurveAdjusted = curveInfo.yieldRate - targetPremium;
  const center = round(targetCurveAdjusted, 2);
  const spread = curveOnlyFallbackSpread(target.years);
  const nodesText = curveInfo.nodes.length > 1
    ? `标准节点${curveInfo.nodes.map((node) => `${formatNumber(node)}Y`).join("/")}线性插值`
    : `标准节点${formatNumber(curveInfo.nodes[0] || target.years)}Y`;
  const curveItem = {
    shortName: `中债中短票曲线(${impliedRating})`,
    securityId: "",
    durationText: `${formatNumber(target.years)}Y`,
    years: round(target.years, 4),
    rate: round(curveInfo.yieldRate, 4),
    source: "曲线到期收益率",
    sourceField: "yield",
    dataSource: CHINABOND_CURVE_SOURCE,
    sourceCount: 1,
    sourceSpreadBp: 0,
    yieldBasis: "到期收益率",
    reliability: "曲线兜底",
    reliabilityWeight: 0.45,
    valuationDate: curveInfo.valuationDate || "",
    ageDays: 0,
    stale: false,
    durationGapYears: 0,
    marketAdjustment: round(-targetPremium, 4),
    absoluteGapYears: 0,
    candidateMarketPremiumBp: 0,
    targetMarketPremiumBp: marketQualityPremiumBp(targetProfile),
    ordinaryEquivalentRate: round(curveInfo.yieldRate, 4),
    weight: 0.45,
    durationAdjustment: 0,
    adjustment: round(-targetPremium, 4),
    adjustedRate: round(targetCurveAdjusted, 4),
    curveYield: round(curveInfo.yieldRate, 4),
    curveResidual: null,
    curveResidualBp: null,
    curveAdjustedRate: round(targetCurveAdjusted, 4),
  };
  return {
    index,
    durationText: target.durationText,
    years: round(target.years, 2),
    center,
    low: round(center - spread, 2),
    high: round(center + spread, 2),
    confidence: "较低",
    clusterMode: "curveOnlyFallback",
    clusterNote: "同主体可比债未返回估值收益率，使用隐含评级曲线兜底",
    comparableCount: 0,
    excludedOutlierCount: 0,
    durationModel: {
      type: "curveOnlyFallback",
      slopeBpPerYear: null,
      pairCount: 0,
      description: "未取得同主体可比券曲线偏离，未做主体残差校准",
    },
    profileLabel: comparableProfileLabel(targetProfile),
    valuationDate: curveInfo.valuationDate || "",
    preferredYield: "到期收益率",
    method: `有可比存续债但数据源未返回同口径估值收益率；按${impliedRating}隐含评级中债中短票${nodesText}给参考；未做主体曲线偏离校准；不使用主体评级`,
    comparableItems: [curveItem],
    curveCalibration: {
      curveName,
      impliedRating,
      targetCurveYield: round(curveInfo.yieldRate, 4),
      targetCurveAdjusted: round(targetCurveAdjusted, 4),
      averageResidual: null,
      averageResidualBp: null,
      residualDeviation: null,
      residualDeviationBp: null,
      itemCount: 0,
      excludedOutlierCount: 0,
      valuationDate: curveInfo.valuationDate || "",
      fallbackOnly: true,
    },
  };
}

function curveOnlyFallbackSpread(years) {
  if (years <= 1) return 0.08;
  if (years <= 3) return 0.1;
  return 0.12;
}

function curveRowsByTerm(rows = [], ceilingDate = "") {
  const map = new Map();
  const normalizedRows = rows.map((row) => {
    const term = numberFromRow(row, ["curve_term", "curveTerm"]);
    const yieldRate = numberFromRow(row, ["yield"]);
    const valuationDate = pickFirstDateString(row, ["valuation_date", "valuationDate"]) || "";
    if (!Number.isFinite(term) || !Number.isFinite(yieldRate)) return null;
    if (valuationDate && ceilingDate && parseDate(valuationDate)?.getTime() > parseDate(ceilingDate)?.getTime()) return null;
    return {
      term,
      yieldRate,
      curveName: pickFirstString(row, ["curve_ch_name", "curveChName"]),
      valuationDate,
    };
  }).filter(Boolean);
  const selectedDate = selectCurveSnapshotDate(normalizedRows);
  for (const row of normalizedRows) {
    if (selectedDate && row.valuationDate !== selectedDate) continue;
    map.set(curveTermKey(row.term), row);
  }
  return map;
}

function selectCurveSnapshotDate(rows = []) {
  const coverageByDate = new Map();
  for (const row of rows) {
    if (!coverageByDate.has(row.valuationDate)) coverageByDate.set(row.valuationDate, new Set());
    coverageByDate.get(row.valuationDate).add(curveTermKey(row.term));
  }
  return [...coverageByDate.entries()]
    .sort((left, right) => right[1].size - left[1].size || right[0].localeCompare(left[0]))
    .at(0)?.[0] || "";
}

function curveYieldForTerm(curveByTerm, years) {
  return curveYieldInfoForTerm(curveByTerm, years)?.yieldRate ?? null;
}

function curveYieldInfoForTerm(curveByTerm, years) {
  const exact = curveByTerm.get(curveTermKey(years));
  if (exact) return {
    yieldRate: exact.yieldRate,
    valuationDate: exact.valuationDate,
    nodes: [exact.term],
  };
  const sorted = [...curveByTerm.values()].sort((left, right) => left.term - right.term);
  const lower = [...sorted].reverse().find((value) => value.term < years);
  const upper = sorted.find((value) => value.term > years);
  if (!lower || !upper) return null;
  const weight = (years - lower.term) / (upper.term - lower.term);
  return {
    yieldRate: lower.yieldRate + ((upper.yieldRate - lower.yieldRate) * weight),
    valuationDate: [lower.valuationDate, upper.valuationDate].filter(Boolean).sort().at(-1) || "",
    nodes: [lower.term, upper.term],
  };
}

function normalizeCurveTerms(terms = []) {
  const seen = new Set();
  const result = [];
  for (const term of terms) {
    const value = Number(term);
    if (!Number.isFinite(value) || value < 0) continue;
    const exact = STANDARD_CURVE_TERMS.find((candidate) => Math.abs(candidate - value) < 0.0001);
    const lower = [...STANDARD_CURVE_TERMS].reverse().find((candidate) => candidate < value);
    const upper = STANDARD_CURVE_TERMS.find((candidate) => candidate > value);
    for (const curveTerm of Number.isFinite(exact) ? [exact] : [lower, upper]) {
      if (!Number.isFinite(curveTerm)) continue;
      const key = curveTermKey(curveTerm);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(formatCurveTerm(curveTerm));
    }
  }
  return result;
}

function curveTermKey(value) {
  return String(round(Number(value), 4));
}

function formatCurveTerm(value) {
  return String(round(Number(value), 4));
}

function chinaBondMtnCurveName(impliedRating) {
  const rating = normalizeCurveRating(impliedRating);
  if (rating === "AA(2)") return "中债城投债收益率曲线(AA(2))";
  return rating ? `中债中短期票据收益率曲线(${rating})` : "";
}

function normalizeCurveRating(value = "") {
  const rating = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/（/g, "(")
    .replace(/）/g, ")");
  if (!SUPPORTED_CHINABOND_MTN_CURVE_RATINGS.has(rating)) return "";
  return rating;
}

function curveCalibrationSpread(items, residualDeviation) {
  return items.length <= 1 ? 0.08 : Math.max(0.05, Math.min(0.18, residualDeviation));
}

function curveCalibrationConfidence(items, residualDeviationBp) {
  if (items.length >= 3 && residualDeviationBp <= 5) return "中等";
  if (items.length >= 2 && residualDeviationBp <= 8) return "中等";
  return "较低";
}

function weightedValueDeviation(items, center, key) {
  const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
  const variance = items.reduce((sum, item) => sum + ((item[key] - center) ** 2) * item.weight, 0) / totalWeight;
  return Math.sqrt(variance);
}

function filterNumericOutliers(items, key, minimumDistance, minimumItems) {
  if (items.length < minimumItems) return { items, excludedCount: 0 };
  const values = items.map((item) => Number(item[key])).filter(Number.isFinite);
  if (values.length < minimumItems) return { items, excludedCount: 0 };
  const middle = median(values);
  const medianAbsoluteDeviation = median(values.map((value) => Math.abs(value - middle)));
  const threshold = Math.max(minimumDistance, medianAbsoluteDeviation * 1.4826 * 3);
  const kept = items.filter((item) => Math.abs(Number(item[key]) - middle) <= threshold);
  if (!kept.length) return { items, excludedCount: 0 };
  return { items: kept, excludedCount: items.length - kept.length };
}

function median(values) {
  const sorted = values.map(Number).filter(Number.isFinite).sort((left, right) => left - right);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function formatSignedBp(value) {
  return `${value > 0 ? "+" : ""}${formatNumber(value)}bp`;
}

function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  return String(round(number, 1));
}

function selectPrimaryDurationCluster(items, targetYears) {
  const sorted = [...items].sort(compareDurationGapThenName);
  if (!sorted.length) return { items: [], mode: "empty", note: "暂无可用期限簇" };

  const tightGap = primaryDurationClusterGapYears(targetYears);
  const tightCluster = sorted.filter((item) => itemAbsoluteGap(item) <= tightGap);
  if (tightCluster.length >= PRIMARY_DURATION_CLUSTER_MIN_ITEMS) {
    return {
      items: tightCluster.slice(0, MAX_DISPLAY_COMPARABLES),
      mode: "nearestCluster",
      note: "中心值优先采用最近期限簇",
    };
  }
  if (tightCluster.length === 1) {
    const expandedGap = Math.min(maxDurationGapYears(targetYears), tightGap + fallbackDurationClusterGapYears(targetYears));
    const expanded = sorted.filter((item) => itemAbsoluteGap(item) <= expandedGap).slice(0, MAX_DISPLAY_COMPARABLES);
    return {
      items: expanded.length ? expanded : tightCluster,
      mode: expanded.length >= PRIMARY_DURATION_CLUSTER_MIN_ITEMS ? "sparseNearCluster" : "singleAnchor",
      note: expanded.length >= PRIMARY_DURATION_CLUSTER_MIN_ITEMS
        ? "目标附近可比券不足，采用最近锚点并有限扩展相邻期限"
        : "目标附近仅1只可比券，采用最近锚点并降低置信度",
    };
  }

  const shorter = sorted.filter((item) => item.durationGapYears > 0).sort(compareDurationGapThenName);
  const longer = sorted.filter((item) => item.durationGapYears < 0).sort(compareDurationGapThenName);
  if (shorter.length && longer.length) {
    return {
      items: [shorter[0], longer[0]].sort(compareDurationGapThenName),
      mode: "bracketInterpolation",
      note: "目标附近无足够券，采用上下相邻期限插值并降低置信度",
    };
  }

  const nearestGap = itemAbsoluteGap(sorted[0]);
  const fallbackGap = Math.min(maxDurationGapYears(targetYears), nearestGap + fallbackDurationClusterGapYears(targetYears));
  const oneSideItems = sorted
    .filter((item) => itemAbsoluteGap(item) <= fallbackGap)
    .slice(0, MAX_DISPLAY_COMPARABLES);
  return {
    items: oneSideItems.length ? oneSideItems : [sorted[0]],
    mode: "oneSidedExtrapolation",
    note: "目标附近无足够券，采用单侧最近期限外推，置信度较低",
  };
}

function enforceSingleAnchorReliability(suggestion) {
  if (!suggestion || suggestion.curveCalibration || suggestion.referenceOnly) return suggestion;
  const items = suggestion.comparableItems || [];
  if (items.length !== 1) return suggestion;
  const gap = itemAbsoluteGap(items[0]);
  if (gap <= primaryDurationClusterGapYears(suggestion.years)) return suggestion;
  const clusterNote = `${suggestion.clusterNote}；单只远端可比券且无可用隐含评级曲线，不输出点估值`;
  return {
    ...suggestion,
    center: null,
    low: null,
    high: null,
    confidence: "不足",
    referenceOnly: true,
    clusterNote,
    method: `存续债实际估值日数据；${clusterNote}；该券仅供人工参考`,
  };
}

function suggestionSpread(items, center, cluster) {
  const baseSpread = items.length === 1 ? 0.05 : Math.max(0.03, Math.min(0.15, weightedDeviation(items, center)));
  if (cluster.mode === "nearestCluster") return baseSpread;
  if (cluster.mode === "sparseNearCluster") return Math.max(baseSpread, 0.05);
  if (cluster.mode === "singleAnchor") return Math.max(baseSpread, 0.08);
  if (cluster.mode === "bracketInterpolation") return Math.max(baseSpread, 0.06);
  if (cluster.mode === "oneSidedExtrapolation") return Math.max(baseSpread, 0.08);
  return baseSpread;
}

function primaryDurationClusterGapYears(years) {
  if (years <= 1) return 0.15;
  if (years <= 3) return 0.35;
  if (years <= 5) return 0.5;
  return 0.75;
}

function fallbackDurationClusterGapYears(years) {
  if (years <= 1) return 0.2;
  if (years <= 3) return 0.4;
  if (years <= 5) return 0.5;
  return 0.75;
}

function compareDurationGapThenName(left, right) {
  return itemAbsoluteGap(left) - itemAbsoluteGap(right)
    || left.shortName.localeCompare(right.shortName, "zh-Hans-CN");
}

function itemAbsoluteGap(item) {
  return Number.isFinite(item.absoluteGapYears) ? item.absoluteGapYears : Math.abs(item.durationGapYears || 0);
}

function dedicatedSourceDescriptor(sourceCode, groupKey) {
  if (sourceCode === VALUATION_SOURCE_CHINABOND) {
    return groupKey === "yte"
      ? { source: "中债行权估值", sourceField: "cbYte", priority: 0 }
      : { source: "中债到期估值", sourceField: "cbYtm", priority: 0 };
  }
  if (sourceCode === VALUATION_SOURCE_CSI) {
    return groupKey === "yte"
      ? { source: "中证行权估值", sourceField: "csYte", priority: 1 }
      : { source: "中证到期估值", sourceField: "csYtm", priority: 1 };
  }
  if (sourceCode === VALUATION_SOURCE_SHCH) {
    return groupKey === "yte"
      ? { source: "上清所行权估值", sourceField: "shchYte", priority: 2 }
      : { source: "上清所到期估值", sourceField: "spiderYield", priority: 2 };
  }
  return null;
}

function pickDmValuationRate(rows, preferExercise, valuationDate = "", requestedDate = valuationDate) {
  const actualDate = valuationDate || latestValuationDate(rows, requestedDate);
  if (!actualDate) return null;
  const sameDateRows = rows.filter((row) => marketRowValuationDate(row) === actualDate);
  const explicitDedicatedSources = new Set();
  for (const row of sameDateRows) {
    if (!isDedicatedValuationRow(row)) continue;
    const sourceCode = rowValuationSource(row);
    const type = rowValuationType(row);
    if (sourceCode && (type === "exercise" || type === "maturity")) explicitDedicatedSources.add(sourceCode);
  }
  const descriptors = {
    yte: [
      { keys: ["cb_yte", "cbYte", "cb_yield_to_exercise", "cbYieldToExercise"], source: "中债行权估值", sourceField: "cbYte", reliabilityKeys: ["cb_reliability", "cbReliability"], priority: 0 },
      { keys: ["cs_yte", "csYte", "cs_yield_to_exercise", "csYieldToExercise"], source: "中证行权估值", sourceField: "csYte", reliabilityKeys: ["cs_reliability", "csReliability"], priority: 1 },
      { keys: ["shch_yte", "shchYte"], source: "上清所行权估值", sourceField: "shchYte", reliabilityKeys: [], priority: 2 },
    ],
    ytm: [
      { keys: ["cb_ytm", "cbYtm", "cb_yield_to_maturity", "cbYieldToMaturity", "cb_yield", "cbYield"], source: "中债到期估值", sourceField: "cbYtm", reliabilityKeys: ["cb_reliability", "cbReliability"], priority: 0 },
      { keys: ["cs_ytm", "csYtm", "cs_yield_to_maturity", "csYieldToMaturity", "cs_yield", "csYield"], source: "中证到期估值", sourceField: "csYtm", reliabilityKeys: ["cs_reliability", "csReliability"], priority: 1 },
      { keys: ["spider_yield", "spiderYield", "shch_ytm", "shchYtm", "shch_yield", "shchYield"], source: "上清所到期估值", sourceField: "spiderYield", reliabilityKeys: [], priority: 2 },
    ],
  };
  const groups = preferExercise
    ? [{ key: "yte", yieldBasis: "行权收益率", basisFallback: false }, { key: "ytm", yieldBasis: "到期收益率", basisFallback: true }]
    : [{ key: "ytm", yieldBasis: "到期收益率", basisFallback: false }, { key: "yte", yieldBasis: "行权收益率", basisFallback: true }];

  for (const group of groups) {
    const observations = [];
    for (const row of sameDateRows) {
      if (!isDedicatedValuationRow(row)) continue;
      const sourceCode = rowValuationSource(row);
      if (!sourceCode) continue;
      const type = rowValuationType(row);
      if (type === "unknown") continue;
      const rowGroupKey = type === "exercise" ? "yte"
        : type === "maturity" ? "ytm"
        : (!preferExercise && !explicitDedicatedSources.has(sourceCode)) ? "ytm"
        : "";
      if (rowGroupKey !== group.key) continue;
      const descriptor = dedicatedSourceDescriptor(sourceCode, group.key);
      if (!descriptor) continue;
      const rate = numberFromRow(row, ["valuation_yield", "valuationYield"]);
      if (!Number.isFinite(rate) || rate <= 0 || rate > 50) continue;
      const reliability = pickFirstString(row, ["reliability"]);
      const reliabilityWeight = valuationReliabilityWeight(reliability, descriptor.sourceField);
      if (reliabilityWeight <= 0) continue;
      observations.push({
        ...descriptor,
        ...rowProvenance(row, ["valuationYield", "valuation_yield"]),
        rate,
        reliability,
        reliabilityWeight,
        dataSource: String(sourceCode),
      });
    }
    for (const descriptor of descriptors[group.key]) {
      for (const row of sameDateRows) {
        if (isDedicatedValuationRow(row)) continue;
        const rate = numberFromRow(row, descriptor.keys);
        if (!Number.isFinite(rate) || rate <= 0 || rate > 50) continue;
        const reliability = pickFirstString(row, descriptor.reliabilityKeys);
        const reliabilityWeight = valuationReliabilityWeight(reliability, descriptor.sourceField);
        if (reliabilityWeight <= 0) continue;
        observations.push({
          ...descriptor,
          ...rowProvenance(row, descriptor.keys),
          rate,
          reliability,
          reliabilityWeight,
          dataSource: pickFirstString(row, ["data_source", "dataSource"]),
        });
      }
    }
    if (!observations.length) continue;
    observations.sort((left, right) => right.reliabilityWeight - left.reliabilityWeight
      || left.priority - right.priority
      || left.rate - right.rate);
    const best = observations[0];
    const uniqueObservations = deduplicateValuationObservations(observations);
    const rates = uniqueObservations.map((item) => item.rate);
    const sourceSpreadBp = rates.length > 1 ? (Math.max(...rates) - Math.min(...rates)) * 100 : 0;
    const ageDays = Math.max(0, daysBetweenIsoDates(actualDate, requestedDate));
    return {
      rate: best.rate,
      source: best.source,
      ...(best.provider ? { provider: best.provider, providerInfo: best.providerInfo } : {}),
      sourceField: best.sourceField,
      dataSource: best.dataSource,
      sourceCount: uniqueObservations.length,
      sourceSpreadBp: round(sourceSpreadBp, 1),
      reliability: best.reliability,
      reliabilityWeight: best.reliabilityWeight,
      valuationDate: actualDate,
      ageDays,
      stale: ageDays > 0,
      yieldBasis: group.yieldBasis,
      basisFallback: group.basisFallback,
    };
  }
  return null;
}

function valuationReliabilityWeight(reliability, sourceField = "") {
  const text = String(reliability || "").trim();
  if (isNegativeReliability(text)) return 0;
  if (isPositiveReliability(text)) return 1;
  if (!text) return sourceField === "spiderYield" || sourceField === "shchYte" ? 0.65 : 0.8;
  return 0.7;
}

function deduplicateValuationObservations(observations) {
  const seen = new Set();
  return observations.filter((item) => {
    const key = `${item.sourceField}:${item.dataSource || "default"}:${round(item.rate, 6)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function marketRowValuationDate(row) {
  return pickFirstDateString(row, ["valuation_date", "valuationDate"]);
}

function normalizeMarketDataObservationRow(row) {
  if (!row || typeof row !== "object") return row;
  if (isDedicatedValuationRow(row)) return row;
  const valuationDate = pickFirstDateString(row, ["valuation_date", "valuationDate", "issue_date", "issueDate"]);
  if (!valuationDate || row.valuation_date || row.valuationDate) return row;
  return { ...row, valuation_date: valuationDate };
}

function latestValuationDate(rows, ceilingDate = "") {
  const ceiling = parseDate(ceilingDate);
  const coverageByDate = new Map();
  rows.forEach((row, index) => {
    const value = marketRowValuationDate(row);
    if (
      !value
      || (ceiling && parseDate(value)?.getTime() > ceiling.getTime())
      || !marketRowHasUsableValuation(row)
    ) return;
    if (!coverageByDate.has(value)) coverageByDate.set(value, new Set());
    coverageByDate.get(value).add(
      normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"])) || `row-${index}`,
    );
  });
  return [...coverageByDate.entries()]
    .sort((left, right) => right[1].size - left[1].size || right[0].localeCompare(left[0]))
    .at(0)?.[0] || "";
}

function commonValuationDateForCandidates(candidates, marketRowsBySecurityId, requestedDate) {
  const requested = parseDate(requestedDate);
  const dates = [...new Set(
    [...marketRowsBySecurityId.values()]
      .flat()
      .map(marketRowValuationDate)
      .filter(Boolean)
      .filter((value) => !requested || parseDate(value)?.getTime() <= requested.getTime()),
  )];
  const scoredDates = dates.map((date) => ({
    date,
    coverage: candidates.reduce((count, candidate) => {
      const valuation = pickDmValuationRate(
        marketRowsBySecurityId.get(candidate.securityId) || [],
        candidate.profile.exercisable,
        date,
        requestedDate,
      );
      return count + (Number.isFinite(valuation?.rate) && !valuation.basisFallback ? 1 : 0);
    }, 0),
  }));
  return scoredDates
    .filter((item) => item.coverage > 0)
    .sort((left, right) => right.coverage - left.coverage || right.date.localeCompare(left.date))
    .at(0)?.date || "";
}

function marketRowHasUsableValuation(row) {
  if (isDedicatedValuationRow(row)) {
    const sourceCode = rowValuationSource(row);
    if (!sourceCode || rowValuationType(row) === "unknown") return false;
    const rate = numberFromRow(row, ["valuation_yield", "valuationYield"]);
    const sourceField = sourceCode === VALUATION_SOURCE_SHCH ? "spiderYield" : "";
    return Number.isFinite(rate)
      && rate > 0
      && rate <= 50
      && valuationReliabilityWeight(pickFirstString(row, ["reliability"]), sourceField) > 0;
  }
  const checks = [
    [["cb_yte", "cbYte", "cb_yield_to_exercise", "cbYieldToExercise"], ["cb_reliability", "cbReliability"], "cbYte"],
    [["cb_ytm", "cbYtm", "cb_yield_to_maturity", "cbYieldToMaturity", "cb_yield", "cbYield"], ["cb_reliability", "cbReliability"], "cbYtm"],
    [["cs_yte", "csYte", "cs_yield_to_exercise", "csYieldToExercise"], ["cs_reliability", "csReliability"], "csYte"],
    [["cs_ytm", "csYtm", "cs_yield_to_maturity", "csYieldToMaturity", "cs_yield", "csYield"], ["cs_reliability", "csReliability"], "csYtm"],
    [["spider_yield", "spiderYield", "shch_ytm", "shchYtm", "shch_yte", "shchYte", "shch_yield", "shchYield"], [], "spiderYield"],
  ];
  return checks.some(([rateKeys, reliabilityKeys, sourceField]) => {
    const rate = numberFromRow(row, rateKeys);
    return Number.isFinite(rate)
      && rate > 0
      && rate <= 50
      && valuationReliabilityWeight(pickFirstString(row, reliabilityKeys), sourceField) > 0;
  });
}

function groupMarketRowsBySecurityId(rows) {
  const map = new Map();
  for (const row of rows) {
    const securityId = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
    if (!securityId) continue;
    if (!map.has(securityId)) map.set(securityId, []);
    map.get(securityId).push(row);
  }
  return map;
}

function noComparablePayload({ issuerName, durationText, valuationDate, reason, hint }) {
  return {
    ok: false,
    reason,
    hint,
    source: "DM bond/valuation/data",
    query: { issuerName, durationText, valuationDate },
    valuationDate,
    trancheSuggestions: [],
  };
}

function targetDurationParts(durationText) {
  return splitDurationParts(durationText)
    .map((part) => ({ durationText: part, years: durationToYears(part), hasExercise: durationHasExercise(part) }))
    .filter((item) => Number.isFinite(item.years) && item.years > 0);
}

function targetDurationProfiles(input) {
  return targetDurationParts(input.durationText).map(target => ({
    ...target,
    offeringType: normalizeOffering(input.offeringType),
    profile: { ...comparableProfile({ ...input, durationText: target.durationText }), exercisable: target.hasExercise },
  }));
}

function splitDurationParts(value = "") {
  const text = String(value || "").trim().toUpperCase().replace(/期$/, "");
  const unit = text.match(/(D|M|Y|天|日|月|年)$/i)?.[1] || "";
  if (!unit) return text ? [text] : [];
  return text
    .split("/")
    .map((part) => (/(D|M|Y|天|日|月|年)$/i.test(part) ? part : `${part}${unit}`))
    .filter(Boolean);
}

function durationToYears(value = "") {
  const text = String(value || "").trim().toUpperCase().replace(/期$/, "");
  let match = text.match(/^(\d+(?:\.\d+)?)\s*(D|天|日)$/i);
  if (match) return Number(match[1]) / 365;
  match = text.match(/^(\d+(?:\.\d+)?)\s*(M|月)$/i);
  if (match) return Number(match[1]) / 12;
  match = text.match(/^([\d.+/]+)\s*(Y|年)$/i);
  if (match) {
    const years = match[1].split("/").map((part) => Number(part.split("+")[0])).filter(Number.isFinite);
    return years.length ? Math.max(...years) : null;
  }
  match = text.match(/(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?/i);
  if (match && match[0]) {
    return (Number(match[1] || 0)) + (Number(match[2] || 0) / 12) + (Number(match[3] || 0) / 365);
  }
  return null;
}

function durationHasExercise(value = "") {
  return /\d\s*\+|[Y年]\s*\+\s*\d/i.test(String(value || ""));
}

function maxDurationGapYears(years) {
  if (years <= 1) return 0.5;
  if (years <= 3) return 1.25;
  if (years <= 5) return 2;
  return 3;
}

function yearsBetween(startDate, endDate) {
  const start = parseDate(startDate);
  const end = parseDate(endDate);
  if (!start || !end) return null;
  return (end.getTime() - start.getTime()) / (365 * 24 * 60 * 60 * 1000);
}

function parseDate(value = "") {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

function offsetIsoDate(value, offsetDays) {
  const date = parseDate(value);
  if (!date) return value;
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function daysBetweenIsoDates(earlier, later) {
  const start = parseDate(earlier);
  const end = parseDate(later);
  if (!start || !end) return 0;
  return Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000));
}

function comparableProfile(source = {}) {
  const tenorText = [
    source.remaining_tenor,
    source.remainingTenor,
    source.bond_issue_tenor,
    source.bondIssueTenor,
    source.bond_matu,
    source.bondMatu,
  ].filter(Boolean).join(" ").toUpperCase();
  const text = [
    source.shortName,
    source.sec_short_name,
    source.secShortName,
    source.fullName,
    source.sec_full_name,
    source.secFullName,
    source.venue,
    source.offeringType,
    source.bond_type_desc,
    source.bondTypeDesc,
    source.payment_order,
    source.paymentOrder,
    source.special_item,
    source.specialItem,
    source.next_option_date,
    source.nextOptionDate,
    source.durationText,
    tenorText,
  ].filter(Boolean).join(" ").toUpperCase();
  const shortNameCore = String(source.shortName || source.sec_short_name || source.secShortName || "")
    .trim()
    .toUpperCase()
    .replace(/[（(][^）)]*[）)]/g, "");
  const exchangeMarket = marketFromText(text) === "exchange";
  const shortNameIsExchangeTech = Boolean(
    exchangeMarket
    && shortNameCore
    && !/(?:MTN|SCP|CP|PPN|PRN|ABS|ABN)/.test(shortNameCore)
    && /(?:[GYV]?K\d{1,2}|\d{1,2}K)(?:[A-Z])?(?:\/[A-Z0-9]+)?$/.test(shortNameCore),
  );
  return {
    bondClass: bondClassFromText(text),
    market: marketFromText(text),
    exchangeTech: exchangeMarket && (/科创|科技创新|创新创业|双创/.test(text) || shortNameIsExchangeTech),
    perpetual: textHasPerpetualTerms(text) || tenorLooksPerpetual(tenorText),
    subordinated: /次级|二级资本|资本补充|TLAC|清偿顺序|劣后/.test(text)
      || /^(?:SUB|TIER2|AT1|SEC)/i.test(String(source.qbPaymentOrderCode || "").trim()),
    structured: /ABS|ABN|资产支持|可转债|可交换|REIT|项目收益/.test(text),
    exercisable: Boolean(
      pickFirstDateString(source, ["next_option_date", "nextOptionDate"])
      || durationHasExercise(source.durationText)
      || durationHasExercise(tenorText)
      || /回售|赎回|调整票面利率|投资者选择权|发行人选择权/.test(text)
    ),
  };
}

function textHasPerpetualTerms(text = "") {
  return /永续|可续期|无固定期限|续期中票|续期选择权|发行人续期|递延支付|利息递延|可递延|PERP/.test(text);
}

function tenorLooksPerpetual(text = "") {
  const value = String(text || "").toUpperCase().replace(/\s+/g, "");
  if (!value) return false;
  return /\+\s*N/.test(value);
}

function profilesAreComparable(target, candidate) {
  if (
    target.bondClass
    && candidate.bondClass
    && target.bondClass !== candidate.bondClass
    && !bondClassesCrossMarketComparable(target.bondClass, candidate.bondClass)
  ) return false;
  return target.perpetual === candidate.perpetual
    && target.subordinated === candidate.subordinated
    && target.structured === candidate.structured
    && Boolean(target.exercisable) === Boolean(candidate.exercisable);
}

function bondClassesCrossMarketComparable(targetClass, candidateClass) {
  const publicOrdinary = new Set(["SCP", "CP", "MTN", "公司债", "企业债"]);
  if (publicOrdinary.has(targetClass) && publicOrdinary.has(candidateClass)) return true;
  const privateOrdinary = new Set(["PPN", "公司债"]);
  return privateOrdinary.has(targetClass) && privateOrdinary.has(candidateClass);
}

function bondClassFromText(text = "") {
  if (/SCP|超短期融资券/.test(text)) return "SCP";
  if (/(^|[^S])CP|短期融资券/.test(text)) return "CP";
  if (/MTN|中期票据/.test(text)) return "MTN";
  if (/PPN|定向债务融资工具/.test(text)) return "PPN";
  if (/企业债/.test(text)) return "企业债";
  if (/公司债|小公募|私募债|\.SH|\.SZ|上交所|深交所/.test(text)) return "公司债";
  return "";
}

function comparableProfileLabel(profile = {}) {
  const labels = [];
  if (profile.bondClass) labels.push(profile.bondClass);
  if (profile.market === "exchange") labels.push(profile.exchangeTech ? "交易所科创" : "交易所");
  if (profile.market === "interbank") labels.push("银行间");
  labels.push(profile.perpetual ? "永续" : "非永续");
  if (profile.subordinated) labels.push("次级/资本类");
  if (profile.structured) labels.push("结构化");
  return labels.join(" · ");
}

function marketFromText(text = "") {
  if (/\.SH|\.SZ|上交所|深交所|交易所|公司债/.test(text)) return "exchange";
  if (/\.IB|银行间|SCP|MTN|PPN|短期融资券|中期票据|定向债务融资工具/.test(text)) return "interbank";
  return "";
}

function marketQualityAdjustment(targetProfile = {}, candidateProfile = {}) {
  return (marketQualityPremiumBp(candidateProfile) - marketQualityPremiumBp(targetProfile)) / 100;
}

function marketQualityPremiumBp(profile = {}) {
  if (profile.market !== "exchange") return 0;
  if (profile.exchangeTech) return 4;
  return 1;
}

function inferOfferingType(row = {}) {
  const qbCode = String(row.qbOfferingTypeCode || row.ofr_typ || "").trim().toUpperCase();
  if (/^(?:PRI|PRV|PRIVATE)$/.test(qbCode)) return "private";
  if (/^(?:PUB|PUBLIC)$/.test(qbCode)) return "public";
  const text = [
    pickFirstString(row, ["public_offering_status", "publicOfferingStatus"]),
    pickFirstString(row, ["sec_short_name", "secShortName"]),
    pickFirstString(row, ["sec_full_name", "secFullName"]),
    pickFirstString(row, ["bond_type_desc", "bondTypeDesc"]),
  ].filter(Boolean).join(" ");
  return normalizeOffering(text);
}

function normalizeOffering(value = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/公私/.test(text)) return "mixed";
  if (/非公开|私募|定向|PPN/.test(text)) return "private";
  if (/公开|公募|SCP|短期融资券|CP|MTN|中期票据|公司债券|企业债/.test(text)) return "public";
  return "";
}

function offeringMatches(targetOffering, candidateOffering) {
  if (!targetOffering || targetOffering === "mixed") return true;
  if (!candidateOffering || candidateOffering === "mixed") return targetOffering === "public";
  return targetOffering === candidateOffering;
}

function sameSecurity(candidate, target) {
  const candidateId = normalizeName(candidate?.securityId || candidate?.security_id || "");
  const targetId = normalizeName(target?.securityId || target?.security_id || "");
  if (candidateId && targetId) return candidateId === targetId;
  const targetName = normalizeBaseShortName(target?.shortName);
  return Boolean(targetName && normalizeBaseShortName(candidate?.shortName) === targetName);
}

function normalizeBaseShortName(value = "") {
  return normalizeName(String(value || "").replace(/[（(][^）)]{1,24}[）)]/g, ""));
}

function normalizeName(value = "") {
  return String(value || "").toUpperCase().replace(/\s+/g, "").trim();
}

function confidenceLabel(items = [], cluster = {}) {
  if (cluster.mode === "singleAnchor" || cluster.mode === "oneSidedExtrapolation") return "较低";
  if (cluster.mode === "bracketInterpolation" || cluster.mode === "sparseNearCluster") return "中等";
  if (items.length >= 4 && items.every((item) => Math.abs(item.durationGapYears) <= 1)) return "较高";
  if (items.length >= 2) return "中等";
  return "较低";
}

function weightedDeviation(items, center) {
  const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
  const variance = items.reduce((sum, item) => sum + ((item.adjustedRate - center) ** 2) * item.weight, 0) / totalWeight;
  return Math.sqrt(variance);
}

function previousChinaBusinessDate(reference = new Date()) {
  const chinaNow = new Date(reference.getTime() + 8 * 60 * 60 * 1000);
  const date = new Date(Date.UTC(chinaNow.getUTCFullYear(), chinaNow.getUTCMonth(), chinaNow.getUTCDate()));
  do {
    date.setUTCDate(date.getUTCDate() - 1);
  } while (date.getUTCDay() === 0 || date.getUTCDay() === 6);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

export const __test__ = {
  buildTrancheSuggestion,
  chinaBondMtnCurveName,
  commonValuationDateForCandidates,
  comparableProfile,
  curveRowsByTerm,
  curveYieldForTerm,
  durationToYears,
  enforceSingleAnchorReliability,
  filterNumericOutliers,
  latestValuationDate,
  sameSecurity,
  normalizeCurveRating,
  normalizeCurveTerms,
  previousChinaBusinessDate,
  pickDmValuationRate,
  profilesAreComparable,
  inferOfferingType,
  selectPrimaryDurationCluster,
  targetDurationParts,
};
