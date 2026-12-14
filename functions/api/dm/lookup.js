import { requireUser } from "../_auth.js";
import { readStoredStateRow } from "../../../state-storage.js";
import { lookupWindImpliedRating, windImpliedRatingEnabled } from "../_wind.js";
import { sameBondIdentity, sameSecurityCode, sameIssuance, sameTrancheSeries, compatibleIssuanceDates, validateIssueGroup, normalizeLookupPayload } from "../../../bond-identity.js";
import { createFallbackClient, withDataSources } from "../qb/fallback.js";
import { fieldProvider, rowProvenance } from '../qb/provenance.js';
import { resolveDataSourceMode } from '../_data-source.js';
import { qbRateLimitResponse } from '../qb/errors.js';
import { normalizeMarketImpliedRating } from "../../../bond-ratings.js";
import { findIssuerByIdentity } from "../../../core.js";
import { canonicalDmParamsString, defaultDmEdgeCache, readDmEdgeCache, writeDmEdgeCache } from "./_edge-cache.js";

const DM_BASE_URL = "https://gapi-ext.innodealing.com";
const BASIC_INFO_PATH = "/dm-quant-func-service/api/v1/bond/basic-info/info";
const SIBLING_BASIC_FIELDS = ["securityId", "secShortName", "secFullName", "issuerName", "issStartDate", "bondMatu"];
const PRIMARY_PATH = "/dm-quant-func-service/api/v1/bond/primary/data";
const COMPANY_INFO_PATH = "/dm-quant-func-service/api/v1/company/basic-info/info";
const OUTSTANDING_BONDS_PATH = "/dm-quant-func-service/api/v1/bond/basic-info/outstanding-bonds";
const COMPANY_RATING_PATH = "/dm-quant-func-service/api/v1/company/rating/data";
const BOND_RATING_PATH = "/dm-quant-func-service/api/v1/bond/rating/data";
const IMPLIED_RATING_PATH = "/dm-quant-func-service/api/v1/bond/analysis/implied-rating";
const DEFAULT_RATE_PATH = "/dm-quant-func-service/api/v1/bond/default-rate/data";
const CANCELLED_ISSUE_PATTERN = /(?:取消发行|发行取消|终止发行|发行终止|发行失败|流标|cancel(?:led|ed)?|withdrawn)/i;
const CANCELLED_ISSUE_LABEL_PATTERN = /[（(]?\s*(?:取消发行|发行取消|终止发行|发行终止|发行失败|流标|cancel(?:led|ed)?|withdrawn)\s*[）)]?/gi;

function normalizeRatingAgencyName(value = "") {
  const text = String(value || "").trim();
  const compact = text.replace(/\s+/g, "");
  if (/中诚信国际|中诚信.*评级/u.test(compact)) return "中诚信国际";
  if (/联合资信/u.test(compact)) return "联合资信";
  if (/大公国际/u.test(compact)) return "大公国际";
  return text;
}

const SBOX = [
  0xd6, 0x90, 0xe9, 0xfe, 0xcc, 0xe1, 0x3d, 0xb7, 0x16, 0xb6, 0x14, 0xc2, 0x28, 0xfb, 0x2c, 0x05,
  0x2b, 0x67, 0x9a, 0x76, 0x2a, 0xbe, 0x04, 0xc3, 0xaa, 0x44, 0x13, 0x26, 0x49, 0x86, 0x06, 0x99,
  0x9c, 0x42, 0x50, 0xf4, 0x91, 0xef, 0x98, 0x7a, 0x33, 0x54, 0x0b, 0x43, 0xed, 0xcf, 0xac, 0x62,
  0xe4, 0xb3, 0x1c, 0xa9, 0xc9, 0x08, 0xe8, 0x95, 0x80, 0xdf, 0x94, 0xfa, 0x75, 0x8f, 0x3f, 0xa6,
  0x47, 0x07, 0xa7, 0xfc, 0xf3, 0x73, 0x17, 0xba, 0x83, 0x59, 0x3c, 0x19, 0xe6, 0x85, 0x4f, 0xa8,
  0x68, 0x6b, 0x81, 0xb2, 0x71, 0x64, 0xda, 0x8b, 0xf8, 0xeb, 0x0f, 0x4b, 0x70, 0x56, 0x9d, 0x35,
  0x1e, 0x24, 0x0e, 0x5e, 0x63, 0x58, 0xd1, 0xa2, 0x25, 0x22, 0x7c, 0x3b, 0x01, 0x21, 0x78, 0x87,
  0xd4, 0x00, 0x46, 0x57, 0x9f, 0xd3, 0x27, 0x52, 0x4c, 0x36, 0x02, 0xe7, 0xa0, 0xc4, 0xc8, 0x9e,
  0xea, 0xbf, 0x8a, 0xd2, 0x40, 0xc7, 0x38, 0xb5, 0xa3, 0xf7, 0xf2, 0xce, 0xf9, 0x61, 0x15, 0xa1,
  0xe0, 0xae, 0x5d, 0xa4, 0x9b, 0x34, 0x1a, 0x55, 0xad, 0x93, 0x32, 0x30, 0xf5, 0x8c, 0xb1, 0xe3,
  0x1d, 0xf6, 0xe2, 0x2e, 0x82, 0x66, 0xca, 0x60, 0xc0, 0x29, 0x23, 0xab, 0x0d, 0x53, 0x4e, 0x6f,
  0xd5, 0xdb, 0x37, 0x45, 0xde, 0xfd, 0x8e, 0x2f, 0x03, 0xff, 0x6a, 0x72, 0x6d, 0x6c, 0x5b, 0x51,
  0x8d, 0x1b, 0xaf, 0x92, 0xbb, 0xdd, 0xbc, 0x7f, 0x11, 0xd9, 0x5c, 0x41, 0x1f, 0x10, 0x5a, 0xd8,
  0x0a, 0xc1, 0x31, 0x88, 0xa5, 0xcd, 0x7b, 0xbd, 0x2d, 0x74, 0xd0, 0x12, 0xb8, 0xe5, 0xb4, 0xb0,
  0x89, 0x69, 0x97, 0x4a, 0x0c, 0x96, 0x77, 0x7e, 0x65, 0xb9, 0xf1, 0x09, 0xc5, 0x6e, 0xc6, 0x84,
  0x18, 0xf0, 0x7d, 0xec, 0x3a, 0xdc, 0x4d, 0x20, 0x79, 0xee, 0x5f, 0x3e, 0xd7, 0xcb, 0x39, 0x48,
];

const FK = [0xa3b1bac6, 0x56aa3350, 0x677d9197, 0xb27022dc];
const CK = [
  0x00070e15, 0x1c232a31, 0x383f464d, 0x545b6269, 0x70777e85, 0x8c939aa1, 0xa8afb6bd, 0xc4cbd2d9,
  0xe0e7eef5, 0xfc030a11, 0x181f262d, 0x343b4249, 0x50575e65, 0x6c737a81, 0x888f969d, 0xa4abb2b9,
  0xc0c7ced5, 0xdce3eaf1, 0xf8ff060d, 0x141b2229, 0x30373e45, 0x4c535a61, 0x686f767d, 0x848b9299,
  0xa0a7aeb5, 0xbcc3cad1, 0xd8dfe6ed, 0xf4fb0209, 0x10171e25, 0x2c333a41, 0x484f565d, 0x646b7279,
];

export async function onRequestGet(context) {
  const auth = await requireUser(context);
  if (auth.response) return auth.response;

  const url = new URL(context.request.url);
  const shortName = (url.searchParams.get("shortName") || url.searchParams.get("short_name") || "").trim();
  let securityId = (url.searchParams.get("securityId") || url.searchParams.get("security_id") || "").trim();
  const fullName = (url.searchParams.get("fullName") || url.searchParams.get("full_name") || "").trim();
  const startDate = (url.searchParams.get("startDate") || url.searchParams.get("start_date") || "").trim();
  const endDate = (url.searchParams.get("endDate") || url.searchParams.get("end_date") || "").trim();
  const scope = (url.searchParams.get("scope") || "").trim().toLowerCase();
  const stage = (url.searchParams.get("stage") || "").trim().toLowerCase();
  const isIntake = scope === "intake";
  const resolvedMode = resolveDataSourceMode(context.env, context.request);

  if (!shortName && !securityId && !fullName) {
    return json({ error: "请提供 shortName、securityId 或 fullName" }, 400);
  }
  const missingConfig = validateDmConfig(context.env, context.request);
  if (missingConfig) return missingConfig;

  try {
    const waitUntil = typeof context.waitUntil === "function" ? context.waitUntil.bind(context) : undefined;
    const dm = makeDmClient(context.env, context.request, { waitUntil });
    const mode = dm.sourceInfo?.()?.mode || resolvedMode;
    const windEnabled = mode === "auto" && windImpliedRatingEnabled(context.env);
    const asOfDate = endDate || chinaDate(new Date());

    if (stage === "enrich") {
      const rawToken = (context.request.headers.get("X-Bond-Enrich-Token") || url.searchParams.get("enrichToken") || "").trim();
      const tokenData = await verifyEnrichToken(rawToken, context.env, {
        uid: auth.user.id,
        mode,
        shortName,
        securityId,
        fullName,
      });
      if (tokenData) {
        const d1StatePromise = startD1StateRead(context.env.DB, auth.user.id);
        const core = tokenData.core || {};
        const enrichAsOfDate = tokenData.asOfDate || asOfDate;
        const {
          company,
          guaranteeDiscovery,
          guaranteeEnrichedNormalized,
          dmRatingDiscovery,
          dmEnrichedNormalized,
        } = await runEnrichmentPipeline(dm, {
          dmMatched: true,
          issuerName: core.issuerName || "",
          preliminaryNormalized: core,
          basic: { raw: null, rows: [] },
          primary: { raw: null, rows: [] },
          mode,
          isIntake,
          asOfDate: enrichAsOfDate,
          preIssueOverride: tokenData.preIssue || null,
          coreCompat: tokenData.coreCompat || null,
        });
        const windImpliedRating = windEnabled && !dmEnrichedNormalized.isAbs && !dmEnrichedNormalized.impliedRating
          ? await lookupWindImpliedRating(context.env, {
              securityId: dmEnrichedNormalized.securityId || securityId,
              shortName: dmEnrichedNormalized.shortName || shortName,
              signal: context.request.signal,
            })
          : skippedWindImpliedRating({ dmMatched: true, windEnabled: windEnabled && !dmEnrichedNormalized.isAbs, target: securityId || shortName || fullName });
        const windEnrichedNormalized = applyWindImpliedRating(dmEnrichedNormalized, windImpliedRating, windEnabled && !dmEnrichedNormalized.isAbs);
        const d1State = await d1StatePromise;
        const issuerRatingFallback = lookupIssuerRatingFallback(d1State, windEnrichedNormalized);
        const enrichedNormalized = applyIssuerRatingFallback(windEnrichedNormalized, issuerRatingFallback);
        const window = resolvePrimaryWindow(startDate, endDate);
        return json(withDataSources(normalizeLookupPayload({
          ok: true,
          stage: "enrich",
          enrichmentPending: false,
          noDmBondResult: false,
          query: { shortName, securityId, fullName, startDate: window.startDate, endDate: window.endDate },
          normalized: enrichedNormalized,
          issueGroup: null,
          suggestions: [],
          diagnostic: {
            dmMatched: true,
            issuerIdentity: issuerIdentityDiagnostic(null),
            rating: ratingDiagnostic(
              guaranteeEnrichedNormalized,
              dmRatingDiscovery,
              windImpliedRating,
              issuerRatingFallback,
              enrichedNormalized,
              Boolean(context.env.DB),
              windEnabled,
              mode,
            ),
            guarantee: guaranteeDiagnostic(guaranteeDiscovery),
            issueGroup: issueGroupDiagnostic(null),
            nearMatches: null,
          },
          fieldCandidates: isIntake ? [] : collectFieldCandidates([
            company?.rows,
            ...(guaranteeDiscovery.sources || []).map((source) => source.rows),
            ...(dmRatingDiscovery.sources || []).map((source) => source.rows),
          ].filter(Boolean)),
          raw: isIntake ? null : {
            basicInfo: null,
            primaryData: null,
            companyInfo: company?.raw || null,
            guarantorRatings: Object.fromEntries((guaranteeDiscovery.sources || []).map((source) => [source.name, source.raw])),
            dmRatingDiscovery: Object.fromEntries((dmRatingDiscovery.sources || []).map((source) => [source.name, source.raw])),
            windImpliedRating,
          },
        }), dm));
      }
    }

    if (fullName && !shortName && !securityId) {
      const discovery = await discoverFullNameBond(dm, fullName);
      if (!discovery.securityId) {
        return json(withDataSources({ ok: false, noResult: true, requiresSelection: true,
          error: discovery.suggestions.length ? "请核对并选择债券候选" : discovery.diagnostic.errors?.length ? "债券候选查询未完成，请稍后重试" : "未找到该全称对应的债券，请核对主体、年份和期次",
          suggestions: discovery.suggestions, diagnostic: { dmMatched: false, fullNameDiscovery: discovery.diagnostic } }, dm));
      }
      securityId = discovery.securityId;
    }
    const d1StatePromise = startD1StateRead(context.env.DB, auth.user.id);
    let d1State;
    let basic = await lookupBasicInfo(dm, { shortName, securityId, fullName });
    if (!rowsFromDm(basic.raw).length && shortName && !securityId) {
      d1State = await d1StatePromise;
      const candidates = attributedShortNameCandidates(shortName, d1State);
      if (candidates.length) basic = await lookupBasicInfo(dm, { shortName, securityId, fullName }, candidates);
    }
    const ambiguousBonds = ambiguousLookupBonds(basic.rows, { shortName, securityId });
    if (ambiguousBonds.length) return json(withDataSources({ ok: false, requiresSelection: true,
      error: "查询对应多个不同证券代码，请选择准确债券。", suggestions: ambiguousBonds,
      query: { shortName, securityId, fullName } }, dm));
    const basicRow = firstRow(basic);
    const basicShortName = pickFirstString(basicRow, ["sec_short_name", "secShortName"]);
    const basicFullName = pickFirstString(basicRow, ["sec_full_name", "secFullName"]);
    const basicIssuerName = pickFirstString(basicRow, ["issuer_name", "issuerName"]);
    const shouldPrefetchSiblingBasic = mode !== "qb"
      && Boolean(basicIssuerName && hasExplicitTrancheMarker(basicFullName))
      && splitCombinedShortNames(shortName).length <= 1
      && !isAbsLookupText([basicShortName || shortName, basicFullName, rowAbsSearchText(basicRow)].filter(Boolean).join(" "));
    const prefetchSiblingNames = shouldPrefetchSiblingBasic
      ? (() => {
          const knownBasicNames = new Set(rowsFromDm(basic?.raw).flatMap(rowShortNames).map(normalizeLookupName).filter(Boolean));
          return siblingTrancheNameCandidates(basicShortName || shortName)
            .filter((name) => !knownBasicNames.has(normalizeLookupName(name)));
        })()
      : [];
    const siblingBasicPrefetchPromise = prefetchSiblingNames.length
      ? dm.post(BASIC_INFO_PATH, { secShortNameList: prefetchSiblingNames, fieldNames: SIBLING_BASIC_FIELDS })
          .then(rowsFromDm)
          .catch(() => [])
      : Promise.resolve([]);
    let primary = await lookupPrimaryData(dm, {
      shortName,
      securityId,
      fullName,
      issuerName: basicIssuerName,
      absHintText: rowAbsSearchText(basicRow),
      startDate,
      endDate,
    });
    const historicalWindow = primary.rows.length ? null : historicalPrimaryWindow(basicRow, primary.window);
    if (historicalWindow) {
      primary = await lookupPrimaryData(dm, {
        shortName, securityId: pickFirstString(basicRow, ["security_id", "securityId"]) || securityId, fullName,
        issuerName: basicIssuerName,
        absHintText: rowAbsSearchText(basicRow), ...historicalWindow,
      });
    }
    const dmMatched = hasMatchedDmLookupResult(basic, primary);
    const issuerName = pickFirstString(firstRow(primary), ["issuer_full_name", "issuerFullName"])
      || pickFirstString(firstRow(basic), ["issuer_name", "issuerName"]);
    let preliminaryNormalized = normalizeDmLookup({ shortName, securityId, fullName, basic, primary, company: null });
    const absSiblingRows = dmMatched && preliminaryNormalized.isAbs && issuerName
      ? await lookupAbsPlanSiblingRows(dm, {
          normalized: preliminaryNormalized,
          query: { shortName, securityId, fullName },
          basic,
          primary,
          issuerName,
        })
      : [];
    if (absSiblingRows.length) {
      preliminaryNormalized = enrichNormalizedAbsFromSiblingRows(preliminaryNormalized, absSiblingRows);
    }
    const prefetchedSiblingBasicRows = await siblingBasicPrefetchPromise;
    const nonAbsSiblingRows = dmMatched && !preliminaryNormalized.isAbs && issuerName && preliminaryNormalized.fullName
      ? await lookupNonAbsSiblingRows(dm, {
          normalized: preliminaryNormalized,
          query: { shortName, securityId, fullName },
          basic,
          primary,
          issuerName,
          prefetchedBasicRows: prefetchedSiblingBasicRows,
        })
      : [];
    const siblingRows = [...absSiblingRows, ...nonAbsSiblingRows];

    if (stage === "core") {
      const coreCompat = dmMatched
        ? extractRatingsFromDmSources([
            { name: "basicInfo", raw: basic.raw, rows: basic.rows || [] },
            { name: "primaryData", raw: primary.raw, rows: primary.rows || [] },
          ], { includeImplied: true })
        : { values: {}, matches: {}, authoritativeFields: [] };
      const coreDiscovery = {
        ...coreCompat,
        sources: [
          { name: "basicInfo", raw: basic.raw, rows: basic.rows || [] },
          { name: "primaryData", raw: primary.raw, rows: primary.rows || [] },
        ],
        errors: [],
      };
      const coreNormalized = dmMatched
        ? applyDmRatingDiscovery(preliminaryNormalized, coreDiscovery)
        : preliminaryNormalized;
      if (d1State === undefined) d1State = await d1StatePromise;
      const issuerIdentityFallback = dmMatched
        ? null
        : lookupIssuerIdentityFallback(d1State, coreNormalized, { shortName, securityId, fullName });
      const issuerEnrichedNormalized = applyIssuerIdentityFallback(coreNormalized, issuerIdentityFallback);
      const issuerRatingFallback = lookupIssuerRatingFallback(d1State, issuerEnrichedNormalized);
      const enrichedNormalized = applyIssuerRatingFallback(issuerEnrichedNormalized, issuerRatingFallback);
      const issueGroup = applyNormalizedBondRatingToIssueGroup(
        lookupIssueGroup(
          d1State,
          dmMatched ? enrichedNormalized : coreNormalized,
          { shortName, securityId, fullName },
          dmMatched ? primary : null,
          dmMatched ? basic : null,
          siblingRows,
        ),
        enrichedNormalized,
      );
      const nearMatches = !dmMatched && !issueGroup
        ? await lookupDmNearMatchSuggestions(dm, {
            shortName,
            securityId,
            fullName,
            issuerName: enrichedNormalized.issuerName
              || issuerIdentityFallback?.legalName
              || issuerRatingFallback?.legalName
              || "",
            primaryRows: rowsFromDm(primary?.raw),
          })
        : emptyDmNearMatchLookup();
      if (!dmMatched && !issuerIdentityFallback && !issuerRatingFallback && !issueGroup) {
        return json(withDataSources(dmNoResultPayload({ shortName, securityId, fullName, basic, primary, nearMatches }), dm));
      }
      const noDmBondResult = !dmMatched && !issueGroup && Boolean(issuerIdentityFallback || issuerRatingFallback);
      const sourcedIssueGroup = attachIssueGroupProvenance(issueGroup, [...basic.rows, ...primary.rows, ...siblingRows]);
      const normalizedWithIssueGroup = sourcedIssueGroup ? { ...enrichedNormalized, issueGroup: sourcedIssueGroup } : enrichedNormalized;
      const enrichmentPending = Boolean(dmMatched);
      const hasReallocated = Boolean(sourcedIssueGroup?.tranches?.some((tranche) => tranche.status === "reallocated"));
      const enrichToken = enrichmentPending && !hasReallocated
        ? await signEnrichToken({
            v: 1,
            exp: Date.now() + 120_000,
            uid: auth.user.id,
            mode,
            asOfDate,
            query: { shortName, securityId, fullName },
            core: compactEnrichCore(preliminaryNormalized, sourcedIssueGroup),
            coreCompat: { values: coreCompat.values || {}, matches: coreCompat.matches || {}, authoritativeFields: coreCompat.authoritativeFields || [] },
            preIssue: confirmedPreIssueEvidence({ normalized: preliminaryNormalized, basic, primary, asOfDate }),
          }, context.env)
        : "";
      const skippedWind = skippedWindImpliedRating({ dmMatched, windEnabled, target: securityId || shortName || fullName, pending: enrichmentPending });
      return json(withDataSources(normalizeLookupPayload({
        ok: true,
        stage: "core",
        enrichmentPending,
        ...(enrichToken ? { enrichToken } : {}),
        noDmBondResult,
        query: { shortName, securityId, fullName, startDate: primary.window.startDate, endDate: primary.window.endDate },
        normalized: normalizedWithIssueGroup,
        issueGroup: sourcedIssueGroup,
        suggestions: noDmBondResult ? nearMatches.suggestions : [],
        diagnostic: {
          dmMatched,
          issuerIdentity: issuerIdentityDiagnostic(issuerIdentityFallback),
          rating: ratingDiagnostic(
            preliminaryNormalized,
            coreDiscovery,
            skippedWind,
            issuerRatingFallback,
            enrichedNormalized,
            Boolean(context.env.DB),
            windEnabled,
            mode,
          ),
          guarantee: guaranteeDiagnostic({ guaranteeInfo: preliminaryNormalized.guaranteeInfo, sources: [], errors: [] }),
          issueGroup: issueGroupDiagnostic(issueGroup),
          nearMatches: noDmBondResult ? nearMatches.diagnostic : null,
        },
        fieldCandidates: isIntake ? [] : collectFieldCandidates([basic.rows, primary.rows].filter(Boolean)),
        raw: isIntake ? null : {
          basicInfo: basic.raw,
          primaryData: primary.raw,
          companyInfo: null,
          guarantorRatings: {},
          dmRatingDiscovery: {},
          windImpliedRating: skippedWind,
        },
      }), dm));
    }

    const preGroupForRatings = dmMatched && preliminaryNormalized.isAbs
      ? buildIssueGroupFromDmRows(preliminaryNormalized, { shortName, securityId, fullName }, primary, basic, absSiblingRows)
      : null;
    if (preGroupForRatings?.tranches?.length) {
      preliminaryNormalized = {
        ...preliminaryNormalized,
        absTrancheTargets: absTrancheTargetsFromGroup(preliminaryNormalized, preGroupForRatings),
      };
    }
    const {
      company,
      guaranteeDiscovery,
      guaranteeEnrichedNormalized,
      dmRatingDiscovery,
      dmEnrichedNormalized,
    } = await runEnrichmentPipeline(dm, {
      dmMatched,
      issuerName,
      preliminaryNormalized,
      basic,
      primary,
      mode,
      isIntake,
      asOfDate,
      query: { shortName, securityId, fullName },
    });
    const windImpliedRating = dmMatched && windEnabled && !dmEnrichedNormalized.isAbs && !dmEnrichedNormalized.impliedRating
      ? await lookupWindImpliedRating(context.env, {
          securityId: dmEnrichedNormalized.securityId || securityId,
          shortName: dmEnrichedNormalized.shortName || shortName,
          signal: context.request.signal,
        })
      : skippedWindImpliedRating({ dmMatched, windEnabled: windEnabled && !dmEnrichedNormalized.isAbs, target: securityId || shortName || fullName });
    const windEnrichedNormalized = applyWindImpliedRating(dmEnrichedNormalized, windImpliedRating, windEnabled && !dmEnrichedNormalized.isAbs);
    if (d1State === undefined) d1State = await d1StatePromise;
    const issuerIdentityFallback = dmMatched
      ? null
      : lookupIssuerIdentityFallback(d1State, windEnrichedNormalized, { shortName, securityId, fullName });
    const issuerEnrichedNormalized = applyIssuerIdentityFallback(windEnrichedNormalized, issuerIdentityFallback);
    const issuerRatingFallback = lookupIssuerRatingFallback(d1State, issuerEnrichedNormalized);
    const enrichedNormalized = applyIssuerRatingFallback(issuerEnrichedNormalized, issuerRatingFallback);
    const issueGroup = applyNormalizedBondRatingToIssueGroup(
      lookupIssueGroup(
        d1State,
        dmMatched ? enrichedNormalized : windEnrichedNormalized,
        { shortName, securityId, fullName },
        dmMatched ? primary : null,
        dmMatched ? basic : null,
        siblingRows,
      ),
      enrichedNormalized,
    );
    const nearMatches = !dmMatched && !issueGroup
      ? await lookupDmNearMatchSuggestions(dm, {
          shortName,
          securityId,
          fullName,
          issuerName: enrichedNormalized.issuerName
            || issuerIdentityFallback?.legalName
            || issuerRatingFallback?.legalName
            || "",
          primaryRows: rowsFromDm(primary?.raw),
        })
      : emptyDmNearMatchLookup();
    if (!dmMatched && !issuerIdentityFallback && !issuerRatingFallback && !issueGroup) {
      return json(withDataSources(dmNoResultPayload({ shortName, securityId, fullName, basic, primary, nearMatches }), dm));
    }
    const noDmBondResult = !dmMatched && !issueGroup && Boolean(issuerIdentityFallback || issuerRatingFallback);
    const sourcedIssueGroup = attachIssueGroupProvenance(issueGroup, [...basic.rows, ...primary.rows, ...siblingRows]);
    const normalizedWithIssueGroup = sourcedIssueGroup ? { ...enrichedNormalized, issueGroup: sourcedIssueGroup } : enrichedNormalized;

    return json(withDataSources(normalizeLookupPayload({
      ok: true,
      ...(stage ? { stage, enrichmentPending: false } : {}),
      noDmBondResult,
      query: { shortName, securityId, fullName, startDate: primary.window.startDate, endDate: primary.window.endDate },
      normalized: normalizedWithIssueGroup,
      issueGroup: sourcedIssueGroup,
      suggestions: noDmBondResult ? nearMatches.suggestions : [],
      diagnostic: {
        dmMatched,
        issuerIdentity: issuerIdentityDiagnostic(issuerIdentityFallback),
        rating: ratingDiagnostic(
          guaranteeEnrichedNormalized,
          dmRatingDiscovery,
          windImpliedRating,
          issuerRatingFallback,
          enrichedNormalized,
          Boolean(context.env.DB),
          windEnabled,
          mode,
        ),
        guarantee: guaranteeDiagnostic(guaranteeDiscovery),
        issueGroup: issueGroupDiagnostic(issueGroup),
        nearMatches: noDmBondResult ? nearMatches.diagnostic : null,
      },
      fieldCandidates: isIntake ? [] : collectFieldCandidates([
        basic.rows,
        primary.rows,
        company?.rows,
        ...(guaranteeDiscovery.sources || []).map((source) => source.rows),
        ...(dmRatingDiscovery.sources || []).map((source) => source.rows),
      ].filter(Boolean)),
      raw: isIntake ? null : {
        basicInfo: basic.raw,
        primaryData: primary.raw,
        companyInfo: company?.raw || null,
        guarantorRatings: Object.fromEntries((guaranteeDiscovery.sources || []).map((source) => [source.name, source.raw])),
        dmRatingDiscovery: Object.fromEntries((dmRatingDiscovery.sources || []).map((source) => [source.name, source.raw])),
        windImpliedRating,
      },
    }), dm));
  } catch (error) {
    const limited = qbRateLimitResponse(error);
    if (limited) return limited;
    return json({
      ok: false,
      error: error.message || "债券资料查询失败",
      diagnostic: error.diagnostic || null,
      hint: resolveDataSourceMode(context.env, context.request) === 'qb'
        ? '请检查 QB 服务配置、接口权限或稍后重试，并核对债券名称或代码。'
        : resolveDataSourceMode(context.env, context.request) === 'dm'
          ? "请检查 DM 服务配置、接口权限或稍后重试，并核对债券名称或代码。"
          : "请检查数据源服务配置、接口权限或稍后重试，并核对债券名称或代码。",
    }, 502);
  }
}

function startD1StateRead(db, userId = "admin") {
  const promise = db ? readD1AppState(db, userId) : Promise.resolve(null);
  promise.catch(() => {});
  return promise;
}

function skippedWindImpliedRating({ dmMatched, windEnabled, target, pending = false }) {
  return {
    status: pending
      ? "pending"
      : !dmMatched
        ? "skipped_no_dm_match"
        : !windEnabled
          ? "disabled"
          : "skipped_dm_available",
    source: "wind-analytics",
    target,
    rating: "",
    windCode: "",
    shortName: "",
    asOf: "",
    rowCount: 0,
  };
}

function absTrancheTargetsFromGroup(normalized = {}, issueGroup = null) {
  const seen = new Set();
  const list = [];
  for (const entry of [...(issueGroup?.tranches || []), { securityId: normalized?.securityId, shortName: normalized?.shortName }]) {
    const securityId = String(entry?.securityId || "").trim();
    const shortName = String(entry?.shortName || "").trim();
    if (!securityId && !shortName) continue;
    const key = `${normalizeSecurityId(securityId)}|${normalizeLookupName(shortName)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ securityId, shortName });
    if (list.length >= 12) break;
  }
  return list;
}

function compactEnrichCore(normalized = {}, issueGroup = null) {
  const isAbs = Boolean(normalized.isAbs);
  return {
    securityId: normalized.securityId || "",
    identityAliases: Array.isArray(normalized.identityAliases) ? normalized.identityAliases : [],
    shortName: normalized.shortName || "",
    fullName: normalized.fullName || "",
    issuerName: normalized.issuerName || "",
    societyCode: normalized.societyCode || "",
    isAbs,
    ...(isAbs ? { absTrancheTargets: absTrancheTargetsFromGroup(normalized, issueGroup) } : {}),
    ...(isAbs && normalized.absInfo ? {
      absInfo: {
        type: normalized.absInfo.type || "ABS",
        planName: normalized.absInfo.planName || "",
        creditEnhancementType: normalized.absInfo.creditEnhancementType || "",
        creditEnhancementParty: normalized.absInfo.creditEnhancementParty || "",
      },
    } : {}),
    subjectRating: normalized.subjectRating || "",
    ratingAgency: normalized.ratingAgency || "",
    impliedRating: normalized.impliedRating || "",
    ...(normalized.fieldSource ? { fieldSource: normalized.fieldSource } : {}),
    ...(normalized.ratingSource ? { ratingSource: normalized.ratingSource } : {}),
    guaranteeInfo: normalized.guaranteeInfo || { method: "", guarantors: [], rawText: "", source: "", conflict: false, warnings: [] },
  };
}

function enrichTokenSecret(env = {}) {
  const base = String(
    env.TEMPEST_AUTH_SECRET
    || env.GATEWAY_AUTH_SECRET
    || env.QB_ACCESS_KEY
    || env.INNO_APP_SECRET
    || env.INNO_SM4_KEY
    || env.APP_PASSWORD
    || "",
  ).trim();
  return base ? `dm-lookup-enrich-v1:${base}` : "";
}

async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8Encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, utf8Encode(message));
  return bytesToHex(new Uint8Array(signature));
}

function timingSafeTextEqual(left, right) {
  const a = String(left || "");
  const b = String(right || "");
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
}

async function signEnrichToken(payload, env = {}) {
  const secret = enrichTokenSecret(env);
  if (!secret) return "";
  const body = base64UrlEncode(utf8Encode(JSON.stringify(payload)));
  const signature = await hmacSha256Hex(secret, body);
  return `${body}.${signature}`;
}

async function verifyEnrichToken(token, env = {}, expected = {}) {
  const secret = enrichTokenSecret(env);
  const [body, signature] = String(token || "").split(".");
  if (!secret || !body || !signature) return null;
  const expectedSig = await hmacSha256Hex(secret, body);
  if (!timingSafeTextEqual(signature, expectedSig)) return null;
  let payload;
  try {
    payload = JSON.parse(utf8Decode(base64UrlDecode(body)));
  } catch {
    return null;
  }
  if (!payload || payload.v !== 1 || !Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
  if (expected.uid && payload.uid !== expected.uid) return null;
  if (expected.mode && payload.mode !== expected.mode) return null;
  const q = payload.query || {};
  if ((q.shortName || "") !== (expected.shortName || "")
    || (q.securityId || "") !== (expected.securityId || "")
    || (q.fullName || "") !== (expected.fullName || "")) {
    return null;
  }
  return payload;
}

async function runEnrichmentPipeline(dm, {
  dmMatched,
  issuerName,
  preliminaryNormalized,
  basic,
  primary,
  mode,
  isIntake,
  asOfDate,
  query = null,
  preIssueOverride = null,
  coreCompat = null,
}) {
  const skipCompany = !issuerName || (mode === "qb" && isIntake);
  const needsCompanyBeforeRatings = Boolean(dmMatched && !skipCompany && mode !== "qb" && !preliminaryNormalized?.societyCode);
  const emptyGuarantee = { guaranteeInfo: preliminaryNormalized?.guaranteeInfo, sources: [], errors: [] };
  const emptyRating = { values: {}, matches: {}, sources: [], errors: [] };

  const companyPromise = skipCompany ? Promise.resolve(null) : lookupCompanyInfo(dm, issuerName);
  const [company, guaranteeDiscovery, rawRatingDiscovery] = await Promise.all([
    companyPromise,
    dmMatched ? lookupDmGuarantorRatings(dm, preliminaryNormalized.guaranteeInfo, { asOfDate }) : Promise.resolve(emptyGuarantee),
    dmMatched
      ? lookupDmRatingDiscovery(
          dm,
          { normalized: preliminaryNormalized, basic, primary, company: null },
          {
            includeImplied: true,
            includeDefaultRate: !isIntake,
            asOfDate,
            preIssueOverride,
            coreCompat,
            mode,
            companyPromise: needsCompanyBeforeRatings ? companyPromise : null,
          },
        )
      : Promise.resolve(emptyRating),
  ]);
  const normalized = company
    ? (query ? normalizeDmLookup({ ...query, basic, primary, company }) : mergeCompanyIntoCoreNormalized(preliminaryNormalized, company))
    : preliminaryNormalized;
  const guaranteeEnrichedNormalized = {
    ...normalized,
    guaranteeInfo: guaranteeDiscovery.guaranteeInfo,
  };
  let dmRatingDiscovery = rawRatingDiscovery;
  if (dmMatched && company?.rows?.length) {
    const companySource = { name: "companyInfo", raw: company.raw, rows: company.rows };
    const companyCompat = extractRatingsFromDmSources([companySource], { includeImplied: true });
    const merged = mergeRatingDiscoveries(rawRatingDiscovery, companyCompat);
    const nextSources = (rawRatingDiscovery.sources || []).map((source) => (
      source.name === "companyInfo" ? companySource : source
    ));
    if (!nextSources.some((source) => source.name === "companyInfo")) nextSources.push(companySource);
    dmRatingDiscovery = { ...rawRatingDiscovery, ...merged, sources: nextSources };
  }
  const dmEnrichedNormalized = applyDmRatingDiscovery(guaranteeEnrichedNormalized, dmRatingDiscovery);
  return { company, guaranteeDiscovery, guaranteeEnrichedNormalized, dmRatingDiscovery, dmEnrichedNormalized };
}

function mergeCompanyIntoCoreNormalized(core = {}, company = null) {
  const companyRow = firstRow(company);
  if (!companyRow || !Object.keys(companyRow).length) return core;
  const societyCode = core.societyCode || pickFirstString(companyRow, ["society_code", "societyCode"]);
  const issuerName = core.issuerName || pickFirstString(companyRow, ["com_full_name", "comFullName"]);
  return { ...core, issuerName, societyCode };
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: apiHeaders() });
}

function fullNameIdentity(value) {
  return normalizeFullNameForLookup(String(value).normalize("NFKC"))
    .replace(/[〇零一二三四五六七八九两]{4}(?=年)/g, text => [...text].map(c => "零一二三四五六七八九".indexOf(c === "〇" ? "零" : c === "两" ? "二" : c)).join(""))
    .replace(/第([一二三四五六七八九十百零两]+)(期|次)/g, (_, text, suffix) => {
      let n = 0, digit = 0;
      for (const c of text) { if (c === "十" || c === "百") { n += (digit || 1) * (c === "十" ? 10 : 100); digit = 0; } else digit = "零一二三四五六七八九".indexOf(c === "两" ? "二" : c); }
      return `第${n + digit}${suffix}`;
    });
}

async function discoverFullNameBond(dm, fullName) {
  const identity = fullNameIdentity(fullName);
  const match = identity.match(/^(.+?(?:有限公司|股份公司|集团公司|银行))((?:19|20)\d{2})年?度?/);
  if (!match) return { securityId: "", suggestions: [], diagnostic: { reason: "issuerOrYearMissing" } };
  const issuerName = match[1], year = match[2];
  const candidates = [], errors = [];
  // Run issuer-scoped outstanding universe and year-scoped primary issuance concurrently.
  const [outstandingResult, primaryResult] = await Promise.all([
    dm.post(OUTSTANDING_BONDS_PATH, { issuerFullName: issuerName })
      .then((raw) => ({ rows: rowsFromDm(raw), error: null }))
      .catch((error) => ({ rows: [], error: error.message })),
    lookupPrimaryData(dm, { fullName, issuerName, startDate: `${year}-01-01`, endDate: `${year}-12-31` })
      .then((primary) => ({ rows: rowsFromDm(primary.raw), error: null }))
      .catch((error) => ({ rows: [], error: error.message })),
  ]);
  candidates.push(...outstandingResult.rows, ...primaryResult.rows);
  if (outstandingResult.error) errors.push(outstandingResult.error);
  if (primaryResult.error) errors.push(primaryResult.error);
  const matches = new Map();
  for (const row of candidates) {
    const code = pickFirstString(row, ["security_id", "securityId"]);
    if (code && rowFullNames(row).some(name => fullNameIdentity(name) === identity)) matches.set(code, row);
  }
  const suggestions = closestDmLookupSuggestions({ fullName, issuerName, rows: candidates });
  if (matches.size === 1) {
    const code = [...matches.keys()][0];
    const verified = await lookupBasicInfo(dm, { securityId: code });
    if (verified.rows.some(row => rowShortNames(row).length && rowFullNames(row).some(name => fullNameIdentity(name) === identity))) {
      return { securityId: code, suggestions, diagnostic: { issuerName, year, verified: true } };
    }
  }
  return { securityId: "", suggestions, diagnostic: { issuerName, year, exactMatches: matches.size, errors } };
}

async function lookupBasicInfo(dm, { shortName, securityId, fullName }, candidates = null) {
  if (!shortName && !securityId) return { raw: null, rows: [] };
  const payload = securityId
    ? { securityIdList: [securityId] }
    : { secShortNameList: candidates || basicShortNameCandidates(shortName) };
  const raw = await dm.post(BASIC_INFO_PATH, payload);
  const rows = rowsFromDm(raw);
  return { raw, rows: rows.filter((row) => primaryRowMatchesQuery(row, { shortName, securityId, fullName })) };
}

function basicShortNameCandidates(shortName = "") {
  // DM stores individual securities, not display names such as MTN002A/B.
  // Expand once, then reuse these names for the existing result/group matching.
  return uniqueStrings(splitCombinedShortNames(shortName).flatMap((value) => {
    const label = value.match(/(\([^()]*\)|（[^（）]*）)$/)?.[1] || "";
    const core = label ? value.slice(0, -label.length) : value;
    if (!/^(?:.*)(?:MTN|PPN|PRN)\d{3}$/i.test(core)) return [value];
    return [value, `${core}A${label}`, `${core}B${label}`];
  }));
}

function attributedShortNameCandidates(shortName = "", state = null) {
  // Exact-name APIs do not expand an omitted theme label. Cloud names are only
  // search seeds: every candidate must still be returned by the selected vendor.
  const originals = basicShortNameCandidates(shortName);
  const cores = new Set(originals.map(normalizeLookupName));
  if (!originals.length || originals.some(name => !/^\d{2}.+(?:MTN|PPN|PRN)\d{3}[A-Z]?$/i.test(normalizeLookupName(name)))) return [];
  const known = (Array.isArray(state?.projects) ? state.projects : []).flatMap(project =>
    [project?.shortName, ...(Array.isArray(project?.shortNames) ? project.shortNames : []),
      ...(Array.isArray(project?.tranches) ? project.tranches : []).map(entry => entry?.shortName)]
      .filter(name => typeof name === 'string').flatMap(splitCombinedShortNames))
    .filter(name => cores.has(normalizeLookupName(name)));
  // This verified attribute is used by the current issuance catalogue. Try
  // it only after the ordinary exact-name request is empty, never as an identity.
  const themed = originals.filter(name => !/[（(]/.test(name)).map(name => `${name}(科创债)`);
  return uniqueStrings([...known, ...themed]).filter(name => !originals.includes(name)).slice(0, 12);
}

async function lookupPrimaryData(dm, { shortName, securityId, fullName, issuerName, absHintText, startDate, endDate }) {
  const window = resolvePrimaryWindow(startDate, endDate);
  const basePayload = {
    startDate: window.startDate,
    endDate: window.endDate,
  };
  if (issuerName) basePayload.issuerFullName = issuerName;

  const shouldTryAbsCategories = isAbsLookupText([shortName, fullName, absHintText].filter(Boolean).join(" "))
    || looksLikeAbsShortName(shortName);
  const payloads = [
    { ...basePayload, bond_category: "1" },
    ...(shouldTryAbsCategories ? [
      { ...basePayload, bond_category: "2" },
      { ...basePayload, bond_category: "3" },
      { ...basePayload },
    ] : []),
  ];
  const allRows = [];
  const seen = new Set();
  const sources = [];
  let firstRaw = null;

  const settled = await Promise.all(payloads.map(async (payload, index) => {
    try {
      const raw = await dm.post(PRIMARY_PATH, payload);
      return { index, payload, raw, rows: rowsFromDm(raw), error: null };
    } catch (error) {
      return { index, payload, raw: null, rows: [], error };
    }
  }));
  if (settled[0]?.error) throw settled[0].error;

  for (const item of settled) {
    if (item.error) {
      sources.push({
        bondCategory: item.payload.bond_category || "",
        error: item.error.message || "primary-data optional ABS lookup failed",
      });
      continue;
    }
    if (!firstRaw) firstRaw = item.raw;
    sources.push({
      bondCategory: item.payload.bond_category || "",
      rowCount: item.rows.length,
    });
    for (const row of item.rows) {
      const key = primaryRowDedupKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      allRows.push(row);
    }
  }

  const filtered = allRows.filter((row) => primaryRowMatchesQuery(row, { shortName, securityId, fullName }));
  const raw = sources.length > 1 ? { list: allRows, sources, firstRaw } : (firstRaw || { list: allRows });
  return { raw, rows: shortName || securityId || fullName ? filtered : allRows, window };
}

async function lookupCompanyInfo(dm, issuerName) {
  const raw = await dm.post(COMPANY_INFO_PATH, { comFullNameList: [issuerName] });
  return { raw, rows: rowsFromDm(raw) };
}

function hasMatchedDmLookupResult(basic, primary) {
  return Boolean((basic?.rows || []).length || (primary?.rows || []).length);
}

function dmNoResultPayload({ shortName, securityId, fullName, basic, primary, nearMatches = null }) {
  const suggestions = Array.isArray(nearMatches?.suggestions)
    ? nearMatches.suggestions
    : closestDmLookupSuggestions({
        shortName,
        securityId,
        fullName,
        rows: rowsFromDm(primary?.raw),
      });
  return {
    ok: false,
    noResult: true,
    error: "未查询到匹配债券",
    hint: suggestions.length
      ? "请确认债券简称、债券代码或查询日期窗口；下方已列出相近候选，可点击继续查询。"
      : "请确认债券简称、债券代码或查询日期窗口；数据源已返回，但没有匹配到该债券。",
    query: { shortName, securityId, fullName, startDate: primary.window.startDate, endDate: primary.window.endDate },
    normalized: null,
    issueGroup: null,
    suggestions,
    diagnostic: {
      dmMatched: false,
      noResult: {
        basicRows: (basic?.rows || []).length,
        matchedPrimaryRows: (primary?.rows || []).length,
        rawPrimaryRows: rowsFromDm(primary?.raw).length,
        suggestionCount: suggestions.length,
        suggestionSources: nearMatches?.diagnostic?.sources || [],
        suggestionLookupError: nearMatches?.diagnostic?.error || "",
        reason: "No basic-info row or primary-data row matched the requested short name or security id.",
      },
    },
    fieldCandidates: [],
    raw: {
      basicInfo: basic.raw,
      primaryData: primary.raw,
      companyInfo: null,
      dmRatingDiscovery: {},
    },
  };
}

async function lookupDmNearMatchSuggestions(dm, {
  shortName = "",
  securityId = "",
  fullName = "",
  issuerName = "",
  primaryRows = [],
} = {}) {
  const rows = [...(primaryRows || [])];
  const sources = [{ name: "primaryData", rowCount: rows.length }];
  let error = "";

  if (issuerName) {
    try {
      const raw = await dm.post(OUTSTANDING_BONDS_PATH, { issuerFullName: issuerName });
      const outstandingRows = rowsFromDm(raw);
      rows.push(...outstandingRows.map((row) => ({ ...row, __dmSuggestionIssuerScoped: true })));
      sources.push({ name: "outstandingBondsByIssuer", rowCount: outstandingRows.length });
    } catch (lookupError) {
      error = lookupError?.message || "相关债券查询失败";
      sources.push({ name: "outstandingBondsByIssuer", rowCount: 0, error });
    }
  }

  return {
    suggestions: closestDmLookupSuggestions({ shortName, securityId, fullName, issuerName, rows }),
    diagnostic: {
      issuerName,
      sources,
      candidateRowCount: rows.length,
      error,
    },
  };
}

function emptyDmNearMatchLookup() {
  return {
    suggestions: [],
    diagnostic: { issuerName: "", sources: [], candidateRowCount: 0, error: "" },
  };
}

function closestDmLookupSuggestions({ shortName, securityId, fullName, issuerName = "", rows }) {
  const bestByKey = new Map();
  for (const row of rows || []) {
    const scoring = dmLookupSuggestionScore(row, { shortName, securityId, fullName, issuerName });
    const score = scoring.score;
    if (score < 35) continue;
    const suggestion = dmLookupSuggestionFromRow(row, score, scoring.reasons);
    if (!suggestion.shortName && !suggestion.securityId) continue;
    const key = `${normalizeLookupName(suggestion.shortName)}|${normalizeSecurityId(suggestion.securityId)}`;
    if (!bestByKey.has(key) || score > bestByKey.get(key).score) {
      bestByKey.set(key, suggestion);
    }
  }
  return [...bestByKey.values()]
    .sort((left, right) => right.score - left.score || String(left.shortName).localeCompare(String(right.shortName), "zh-Hans-CN"))
    .slice(0, 5);
}

function dmLookupSuggestionScore(row, query) {
  const queryName = normalizeLookupName(query?.shortName);
  const querySecurityId = normalizeSecurityId(query?.securityId);
  const queryFullName = normalizeFullNameForLookup(query?.fullName);
  const queryIssuer = normalizeIssuerMatchText(query?.issuerName);
  let score = 0;
  const reasons = [];
  if (queryFullName) {
    for (const name of rowFullNames(row)) {
      const candidateName = normalizeFullNameForLookup(name);
      if (!candidateName) continue;
      let candidateScore = 0;
      if (candidateName === queryFullName) {
        candidateScore = 100;
      } else if (candidateName.includes(queryFullName) || queryFullName.includes(candidateName)) {
        candidateScore = 82 + Math.round(12 * Math.min(candidateName.length, queryFullName.length) / Math.max(candidateName.length, queryFullName.length));
      } else {
        candidateScore = Math.round(100 * stringSimilarity(queryFullName, candidateName));
      }
      if (candidateScore > score) {
        score = candidateScore;
        reasons.splice(0, reasons.length, candidateScore >= 95 ? "鍏ㄧО楂樺害鍖归厤" : "鍏ㄧО鐩歌繎");
      }
    }
  }
  if (queryName) {
    const queryProfile = shortNameProfile(queryName);
    for (const name of rowShortNames(row)) {
      const candidate = scoreShortNameCandidate(queryName, queryProfile, normalizeLookupName(name));
      if (candidate.score > score) {
        score = candidate.score;
        reasons.splice(0, reasons.length, ...candidate.reasons);
      }
    }
  }
  if (querySecurityId) {
    const queryCode = stripSecuritySuffix(querySecurityId);
    for (const securityId of rowSecurityIds(row)) {
      const candidateCode = stripSecuritySuffix(normalizeSecurityId(securityId));
      const candidateScore = Math.round(100 * stringSimilarity(queryCode, candidateCode));
      if (candidateScore > score) {
        score = candidateScore;
        reasons.splice(0, reasons.length, candidateScore >= 90 ? "代码相近" : "代码部分相近");
      }
    }
  }
  if (queryIssuer) {
    const rowIssuer = normalizeIssuerMatchText(pickFirstString(row, [
      "issuer_full_name", "issuerFullName", "issuer_name", "issuerName",
    ]));
    const sameIssuer = Boolean(row?.__dmSuggestionIssuerScoped)
      || Boolean(rowIssuer && issuerMatchScore(rowIssuer, queryIssuer) >= 90);
    if (sameIssuer) {
      score = Math.max(score, 78);
      reasons.unshift("同发行人");
    } else if (rowIssuer) {
      score = Math.min(score, 34);
    }
  }
  return { score, reasons: uniqueStrings(reasons).slice(0, 3) };
}

function scoreShortNameCandidate(queryName, queryProfile, candidateName) {
  if (!candidateName) return { score: 0, reasons: [] };
  if (queryName === candidateName) return { score: 100, reasons: ["简称完全一致"] };

  const rawScore = Math.round(100 * stringSimilarity(queryName, candidateName));
  const candidateProfile = shortNameProfile(candidateName);
  const aliasScore = queryProfile.alias && candidateProfile.alias
    ? stringSimilarity(queryProfile.alias, candidateProfile.alias)
    : 0;
  const reasons = [];
  let score = rawScore;

  if (queryProfile.alias && candidateProfile.alias) {
    if (aliasScore >= 0.98) {
      score = Math.max(score, 72);
      reasons.push("同主体简称");
    } else if (aliasScore >= 0.75) {
      score = Math.max(score, 66 + Math.round(aliasScore * 20));
      reasons.push("简称高度相近");
    } else if (aliasScore >= 0.55) {
      score = Math.max(score, 40 + Math.round(aliasScore * 25));
      reasons.push("简称相近");
    } else {
      score = Math.min(score, 34);
    }
  }

  if (score >= 40 && queryProfile.year && queryProfile.year === candidateProfile.year) {
    score += 6;
    reasons.push("同发行年份");
  }
  if (score >= 45 && queryProfile.product && queryProfile.product === candidateProfile.product) {
    score += 8;
    reasons.push("同品种");
  }
  if (score >= 45 && Number.isFinite(queryProfile.serial) && Number.isFinite(candidateProfile.serial)) {
    const distance = Math.abs(queryProfile.serial - candidateProfile.serial);
    if (distance === 0) {
      score += 8;
      reasons.push("同期次");
    } else if (distance <= 2) {
      score += 6;
      reasons.push("期次相近");
    }
  }

  return { score: Math.min(100, score), reasons };
}

function shortNameProfile(value = "") {
  const normalized = normalizeLookupName(value);
  const yearMatch = normalized.match(/^(\d{2})(.+)$/);
  const year = yearMatch?.[1] || "";
  const body = yearMatch?.[2] || normalized;
  const productMatch = body.match(/^(.*?)(SCP|MTN|PPN|PRN|ABN|CP|GN)(\d{1,4})([A-Z]?(?:\/[A-Z])?)?$/i);
  if (productMatch) {
    return {
      normalized,
      year,
      alias: productMatch[1],
      product: productMatch[2].toUpperCase(),
      serial: Number(productMatch[3]),
    };
  }

  const serialMatch = body.match(/^(.*?)(\d{1,4})([A-Z]?)$/i);
  if (serialMatch) {
    let alias = serialMatch[1];
    let product = "";
    const marker = alias.match(/^(.+?)([A-Z])$/i);
    if (marker) {
      alias = marker[1];
      product = marker[2].toUpperCase();
    }
    return {
      normalized,
      year,
      alias,
      product,
      serial: Number(serialMatch[2]),
    };
  }

  return { normalized, year, alias: body, product: "", serial: null };
}

function dmLookupSuggestionFromRow(row, score, reasons = []) {
  const scaleWan = numberFromRow(row, ["plan_issue_amount", "planIssueAmount"])
    ?? numberFromRow(row, ["actu_issue_amount", "actuIssueAmount"]);
  return {
    shortName: pickFirstString(row, ["sec_short_name", "secShortName"]),
    securityId: pickFirstString(row, ["security_id", "securityId"]),
    fullName: pickFirstString(row, ["sec_full_name", "secFullName"]),
    issuerName: pickFirstString(row, ["issuer_full_name", "issuerFullName", "issuer_name", "issuerName"]),
    tenor: pickFirstString(row, ["bond_issue_tenor", "bondIssueTenor", "bond_matu", "bondMatu"]),
    issueScaleYi: Number.isFinite(scaleWan) ? round(scaleWan / 10000, 4) : null,
    inquiryRange: normalizeInquiryRange(pickFirstString(row, ["subscribe_rate", "subscribeRate"])),
    subscribeDate: pickFirstDateString(row, [
      "subscribe_date", "subscribeDate", "book_date", "bookDate",
      "issue_start_date", "issueStartDate", "iss_start_date", "issStartDate",
    ]),
    issueStatus: pickFirstString(row, ["issue_status_desc", "issueStatusDesc"]),
    score,
    matchReason: reasons.join("、"),
  };
}

function stringSimilarity(left, right) {
  const a = String(left || "");
  const b = String(right || "");
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLength = Math.max(a.length, b.length);
  const minLength = Math.min(a.length, b.length);
  let score = 0;
  if (a.includes(b) || b.includes(a)) score = Math.max(score, 0.7 + (minLength / maxLength) * 0.2);
  score = Math.max(score, commonPrefixLength(a, b) / maxLength);
  score = Math.max(score, diceCoefficient(a, b));
  score = Math.max(score, 1 - levenshteinDistance(a, b) / maxLength);
  return Math.max(0, Math.min(1, score));
}

function commonPrefixLength(left, right) {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index += 1;
  return index;
}

function diceCoefficient(left, right) {
  const a = bigrams(left);
  const b = bigrams(right);
  if (!a.length || !b.length) return left[0] === right[0] ? 0.2 : 0;
  const counts = new Map();
  for (const item of a) counts.set(item, (counts.get(item) || 0) + 1);
  let overlap = 0;
  for (const item of b) {
    const count = counts.get(item) || 0;
    if (count > 0) {
      overlap += 1;
      counts.set(item, count - 1);
    }
  }
  return (2 * overlap) / (a.length + b.length);
}

function bigrams(value) {
  const chars = [...String(value || "")];
  if (chars.length < 2) return chars;
  return chars.slice(0, -1).map((char, index) => `${char}${chars[index + 1]}`);
}

function levenshteinDistance(left, right) {
  const a = [...String(left || "")];
  const b = [...String(right || "")];
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 0; i < a.length; i += 1) {
    const current = [i + 1];
    for (let j = 0; j < b.length; j += 1) {
      current[j + 1] = Math.min(
        current[j] + 1,
        previous[j + 1] + 1,
        previous[j] + (a[i] === b[j] ? 0 : 1),
      );
    }
    previous.splice(0, previous.length, ...current);
  }
  return previous[b.length] || 0;
}

function normalizeDmLookup({ shortName, securityId, fullName, basic, primary, company }) {
  const basicRow = firstRow(basic);
  const basicIdentity = dmRowIssueEntry(basicRow);
  const primaryCandidate = bestPrimaryRow(primary, basicIdentity.shortName || shortName, securityId || basicIdentity.securityId, fullName);
  const primaryIdentity = dmRowIssueEntry(primaryCandidate);
  const primaryRow = basicIdentity.securityId && primaryIdentity.securityId
    && !rowMatchesSecurityId(primaryCandidate, basicIdentity.securityId) ? {} : primaryCandidate;
  const companyRow = firstRow(company);
  const resolvedDuration = resolveDmDurationText(primaryRow, basicRow);
  const issuerName = pickFirstString(primaryRow, ["issuer_full_name", "issuerFullName"])
    || pickFirstString(basicRow, ["issuer_name", "issuerName"])
    || pickFirstString(companyRow, ["com_full_name", "comFullName"]);
  const societyCode = pickFirstString(primaryRow, ["society_code", "societyCode"])
    || pickFirstString(basicRow, ["society_code", "societyCode"])
    || pickFirstString(companyRow, ["society_code", "societyCode"]);
  const leadUnderwriter = pickFirstString(primaryRow, ["unde_name", "undeName"]);
  const scaleWan = numberFromRow(primaryRow, ["plan_issue_amount", "planIssueAmount"])
    ?? numberFromRow(primaryRow, ["actu_issue_amount", "actuIssueAmount"]);
  // Basic issuance amount and primary issuance amounts are in 万元; balance is not issuance scale.
  const resolvedScaleWan = scaleWan ?? numberFromRow(basicRow, ["actu_iss_amut", "actuIssAmut"]);
  const scaleYi = Number.isFinite(resolvedScaleWan) ? round(resolvedScaleWan / 10000, 4) : null;
  const primarySecurityId = pickFirstString(primaryRow, ["security_id", "securityId"]);
  const basicSecurityId = pickFirstString(basicRow, ["security_id", "securityId"]);
  const resolvedShortName = pickFirstString(primaryRow, ["sec_short_name", "secShortName"])
    || pickFirstString(basicRow, ["sec_short_name", "secShortName"])
    || shortName;
  const absInfo = normalizeAbsLookupFields({ primaryRow, basicRow, companyRow, primaryRows: primary?.rows || [], query: { shortName, fullName } });
  const guaranteeInfo = normalizeDmGuaranteeInfo({ primaryRows: primary?.rows || [], basicRows: basic?.rows || [] });
  const bondTypeDesc = pickFirstString(primaryRow, ["bond_type_desc", "bondTypeDesc"]) || pickFirstString(basicRow, ["bond_type_desc", "bondTypeDesc"]);
  const textForType = [resolvedShortName, fullName, pickFirstString(primaryRow, ["sec_full_name", "secFullName"]), pickFirstString(basicRow, ["sec_full_name", "secFullName"]), bondTypeDesc].join(" ");
  const normalized = {
    instrumentType: absInfo?.type || "",
    securityId: primarySecurityId || basicSecurityId || securityId,
    identityAliases: parseCrossMarketEntries(primarySecurityId ? primaryRow : basicRow),
    shortName: resolvedShortName,
    fullName: pickFirstString(primaryRow, ["sec_full_name", "secFullName"]) || pickFirstString(basicRow, ["sec_full_name", "secFullName"]),
    issuerName,
    societyCode,
    durationText: resolvedDuration.value,
    durationSource: resolvedDuration.source,
    specialItem: pickFirstString(basicRow, ["special_item", "specialItem"]),
    nextOptionDate: pickFirstDateString(basicRow, ["next_option_date", "nextOptionDate"]),
    issueScaleYi: scaleYi,
    inquiryRange: normalizeInquiryRange(pickFirstString(primaryRow, ["subscribe_rate", "subscribeRate"])),
    venue: pickFirstString(primaryRow, [
      "tender_market_desc", "tenderMarketDesc",
      "market_desc", "marketDesc",
      "exchange", "list_place", "listPlace",
      "listing_place", "listingPlace",
      "trade_place", "tradePlace",
    ])
      || venueFromQbMarketCode(pickFirstString(basicRow, ["qb_listed_market_code", "qbListedMarketCode"]))
      || inferVenue(primarySecurityId || basicSecurityId || securityId, resolvedShortName, bondTypeDesc),
    offeringType: pickFirstString(primaryRow, ["public_offering_status", "publicOfferingStatus"])
      || offeringTypeFromQbCode(pickFirstString(basicRow, ["qb_offering_type_code", "qbOfferingTypeCode"])),
    leadUnderwriter,
    sponsorStatus: inferSponsorStatus(leadUnderwriter),
    subscribeDate: pickFirstDateString(primaryRow, ["subscribe_date", "subscribeDate"])
      || pickFirstDateString(basicRow, ["subscribe_date", "subscribeDate"]),
    subscribeTime: pickFirstString(primaryRow, ["subscribe_time", "subscribeTime"]),
    paymentDate: pickFirstDateString(primaryRow, ["pay_date", "payDate"])
      || pickFirstDateString(basicRow, ["pay_date", "payDate"]),
    expectedMaturityDate: pickAbsExpectedMaturityDate(primaryRow) || pickAbsExpectedMaturityDate(basicRow),
    issueStartDate: pickFirstDateString(primaryRow, ["issue_start_date", "issueStartDate"]) || pickFirstDateString(basicRow, ["iss_start_date", "issStartDate"]),
    issueEndDate: pickFirstDateString(primaryRow, ["issue_end_date", "issueEndDate"]) || pickFirstDateString(basicRow, ["iss_end_date", "issEndDate"]),
    subjectRating: pickRatingLike([basicRow, primaryRow, companyRow], "subject"),
    ratingAgency: normalizeRatingAgencyName(pickRatingLike([basicRow, primaryRow, companyRow], "agency")),
    impliedRating: pickRatingLike([basicRow, primaryRow, companyRow], "implied"),
    guaranteeInfo,
    absInfo,
    isAbs: Boolean(absInfo || isAbsLookupText(textForType)),
  };
  return attachLookupFieldProvenance(normalized, { basicRow, primaryRow, companyRow, resolvedDuration });
}

function attachLookupFieldProvenance(normalized, { basicRow, primaryRow, companyRow, resolvedDuration }) {
  if (![basicRow, primaryRow, companyRow].some(row => row?._qb || /QB/.test(row?._provider || ''))) return normalized;
  const fieldSource = {}, ratingSource = {};
  const aliases = (...keys) => keys.flatMap(key => [key, key.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase())]);
  const mark = (field, candidates) => {
    if (normalized[field] === '' || normalized[field] === null || normalized[field] === undefined) return;
    for (const [row, keys] of candidates) {
      const actual = keys.filter(key => row?.[key] !== '' && row?.[key] !== null && row?.[key] !== undefined);
      if (!actual.length) continue;
      const provider = fieldProvider(row, actual);
      if (provider !== 'DM') fieldSource[field] = provider;
      break;
    }
  };
  const primaryBasic = keys => [[primaryRow, aliases(...keys)], [basicRow, aliases(...keys)]];
  mark('securityId', primaryBasic(['securityId']));
  mark('shortName', primaryBasic(['secShortName']));
  mark('fullName', primaryBasic(['secFullName']));
  mark('issuerName', [[primaryRow, aliases('issuerFullName')], [basicRow, aliases('issuerName')], [companyRow, aliases('comFullName')]]);
  mark('societyCode', [...primaryBasic(['societyCode']), [companyRow, aliases('societyCode')]]);
  mark('durationText', /bond_matu|special_item|next_option_date/.test(resolvedDuration.source)
    ? [[basicRow, aliases('bondMatu', 'specialItem', 'nextOptionDate')]] : [[primaryRow, aliases('bondIssueTenor')]]);
  for (const [field, keys] of Object.entries({ specialItem: ['specialItem'], nextOptionDate: ['nextOptionDate'] })) mark(field, [[basicRow, aliases(...keys)]]);
  mark('issueScaleYi', [[primaryRow, aliases('planIssueAmount', 'actuIssueAmount')], [basicRow, aliases('actuIssAmut')]]);
  mark('offeringType', [[primaryRow, aliases('publicOfferingStatus')], [basicRow, aliases('qbOfferingTypeCode')]]);
  mark('subscribeDate', [[primaryRow, aliases('subscribeDate')], [basicRow, aliases('subscribeDate')]]);
  mark('paymentDate', [[primaryRow, aliases('payDate')], [basicRow, aliases('payDate')]]);
  for (const [field, keys] of Object.entries({ inquiryRange: ['subscribeRate'], leadUnderwriter: ['undeName'], sponsorStatus: ['undeName'], subscribeTime: ['subscribeTime'] })) mark(field, [[primaryRow, aliases(...keys)]]);
  mark('venue', [[primaryRow, aliases('tenderMarketDesc', 'marketDesc', 'exchange', 'listPlace', 'listingPlace', 'tradePlace')], [basicRow, aliases('qbListedMarketCode')], ...primaryBasic(['securityId', 'bondTypeDesc'])]);
  mark('issueStartDate', [[primaryRow, aliases('issueStartDate')], [basicRow, aliases('issStartDate')]]);
  mark('issueEndDate', [[primaryRow, aliases('issueEndDate')], [basicRow, aliases('issEndDate')]]);
  for (const [field, kind] of [['subjectRating', 'subject'], ['ratingAgency', 'agency'], ['impliedRating', 'implied']]) {
    const row = [basicRow, primaryRow, companyRow].find(candidate => pickRatingLike([candidate], kind));
    const rawFields = row ? flattenDmValues(row).filter(item => pickRatingLike([{ [item.key]: item.value }], kind) === normalized[field]).map(item => item.key) : [];
    const provider = row && (rawFields.length ? fieldProvider(row, rawFields) : row._provider === 'DM+QB' ? 'DM' : fieldProvider(row));
    if (provider && provider !== 'DM') {
      fieldSource[field] = provider;
      ratingSource[field] = 'qb-discovery';
    }
  }
  if (normalized.guaranteeInfo?.guarantors?.length) mark('guaranteeInfo', [[primaryRow, aliases('guraName', 'guarantor')], [basicRow, aliases('guraName', 'guarantor')]]);
  return { ...normalized, ...(Object.keys(fieldSource).length ? { fieldSource } : {}), ...(Object.keys(ratingSource).length ? { ratingSource } : {}) };
}

function attachIssueGroupProvenance(group, rows = []) {
  if (!group || !rows.some(row => row?._qb)) return group;
  const tranches = (group.tranches || []).map(tranche => {
    if (tranche.source !== 'dm') return tranche;
    const matched = rows.filter(row => tranche.securityId ? rowMatchesSecurityId(row, tranche.securityId)
      : rowShortNames(row).some(name => normalizeLookupName(name) === normalizeLookupName(tranche.shortName)));
    const qb = matched.find(row => row?._qb);
    return qb ? { ...tranche, ...rowProvenance(qb) } : tranche;
  });
  if (!tranches.some(tranche => tranche.provider)) return group;
  const providers = tranches.map(tranche => tranche.provider || (tranche.source === 'dm' ? 'DM' : ''));
  const provider = providers.includes('DM+QB') || providers.includes('DM') && providers.includes('QB') ? 'DM+QB' : 'QB';
  return { ...group, tranches, ...(group.source === 'dm' ? { provider, providerInfo: tranches.find(tranche => tranche.providerInfo)?.providerInfo } : {}) };
}

function venueFromQbMarketCode(code = "") {
  const value = String(code || "").trim().toUpperCase();
  if (value === "SSE" || value === "SH") return "上交所";
  if (value === "SZSE" || value === "SZ") return "深交所";
  if (value === "CIB" || value === "IB") return "银行间";
  if (value === "BSE" || value === "BJ") return "北交所";
  return "";
}

function offeringTypeFromQbCode(code = "") {
  const value = String(code || "").trim().toUpperCase();
  if (value === "PRI") return "私募";
  if (value === "PUB") return "公募";
  return "";
}

function normalizeAbsLookupFields({ primaryRow = {}, basicRow = {}, companyRow = {}, primaryRows = [], query = {} }) {
  const rows = [primaryRow, basicRow, companyRow, ...primaryRows].filter(Boolean);
  const allText = [
    query.shortName,
    query.fullName,
    ...rows.map(rowAbsSearchText),
  ].filter(Boolean).join(" ");
  if (!isAbsLookupText(allText)) return null;

  const planName = normalizeAbsPlanName(
    pickFirstStringFromRows(rows, [
      "special_plan_name", "specialPlanName",
      "asset_support_plan_name", "assetSupportPlanName",
      "plan_name", "planName",
      "product_full_name", "productFullName",
      "asset_plan_name", "assetPlanName",
      "sec_full_name", "secFullName",
      "bond_full_name", "bondFullName",
    ]) || query.fullName,
  );
  const totalScale = dmAmountYiFromRows(rows, [
    "total_issue_amount", "totalIssueAmount",
    "total_plan_issue_amount", "totalPlanIssueAmount",
    "total_actu_issue_amount", "totalActuIssueAmount",
    "issue_amount", "issueAmount",
    "product_scale", "productScale",
    "plan_scale", "planScale",
  ]);
  const underlyingAsset = pickTextByKeyHints(rows, [/underlying.*asset/i, /base.*asset/i, /basic.*asset/i, /asset.*pool/i, /asset.*type/i, /基础资产/, /底层资产/, /资产池/]);
  const differencePaymentCommitter = pickTextByKeyHints(rows, [/difference.*payment/i, /deficien/i, /差额支付/, /差补/, /差额补足/]);
  const liquiditySupportCommitter = pickTextByKeyHints(rows, [/liquidity.*support/i, /liquidity.*provider/i, /流动性支持/, /流动性承诺/]);
  const explicitEnhancer = pickTextByKeyHints(rows, [/credit.*enhance/i, /enhancement.*party/i, /增信.*(主体|机构|方|人)/]);
  const guarantorParty = pickFirstStringFromRows(rows, ["gura_name", "guraName", "guarantor"]);
  const absCreditEntity = pickFirstStringFromRows(rows, ["abs_credit_entity", "absCreditEntity", "abs_crdt_enty_inst_full_nm"]);
  const creditEnhancementParty = differencePaymentCommitter || liquiditySupportCommitter
    || explicitEnhancer || guarantorParty || absCreditEntity;
  const creditEnhancementType = differencePaymentCommitter
    ? "差额支付承诺人"
    : liquiditySupportCommitter
      ? "流动性支持承诺人"
      : explicitEnhancer
        ? "增信主体"
        : guarantorParty
          ? "担保人（连带责任保证）"
          : absCreditEntity
            ? "增信主体"
            : "";

  return {
    type: /ABN|资产支持票据/i.test(allText) ? "ABN" : "ABS",
    planName,
    totalScale,
    underlyingAsset,
    creditEnhancementType,
    creditEnhancementParty,
    differencePaymentCommitter,
    liquiditySupportCommitter,
    bookDate: pickFirstDateStringFromRows(rows, [
      "subscribe_date", "subscribeDate", "book_date", "bookDate",
      "issue_start_date", "issueStartDate", "iss_start_date", "issStartDate",
    ]),
    selectedClass: extractAbsTrancheLevel(primaryRow) || extractAbsTrancheLevel(basicRow) || "",
    source: "dm",
  };
}

function rowAbsSearchText(row = {}) {
  return [
    pickFirstString(row, ["sec_short_name", "secShortName"]),
    pickFirstString(row, ["sec_full_name", "secFullName"]),
    pickFirstString(row, ["bond_full_name", "bondFullName"]),
    pickFirstString(row, ["bond_type_desc", "bondTypeDesc"]),
    pickFirstString(row, ["security_type_desc", "securityTypeDesc"]),
    pickFirstString(row, ["qb_bond_type_code", "qbBondTypeCode", "bond_typ"]),
    pickFirstString(row, ["qb_bond_subtype_code", "qbBondSubtypeCode", "bond_subtyp"]),
    pickFirstString(row, ["product_full_name", "productFullName"]),
    pickFirstString(row, ["special_plan_name", "specialPlanName"]),
    pickFirstString(row, ["asset_support_plan_name", "assetSupportPlanName"]),
  ].filter(Boolean).join(" ");
}

function looksLikeAbsShortName(value = "") {
  const first = splitCombinedShortNames(value)[0] || String(value || "").trim();
  const clean = normalizeLookupName(first);
  if (!clean || /(?:MTN|SCP|PPN|PRN|CP|GN)\d/i.test(clean)) return false;
  return /^(?:\d{2}|G|GC|GK|GN)[\p{Script=Han}A-Z]{1,12}\d+(?:[ABC]\d+|优[ABC]?\d*|次级?|劣后?|SUB)$/iu.test(clean)
    || /^\d{2}[\p{Script=Han}]{1,6}\d+[ABC]$/iu.test(clean);
}

function absShortNameSeriesPrefix(value = "") {
  const first = splitCombinedShortNames(value)[0] || String(value || "").trim();
  const clean = normalizeLookupName(first);
  if (!clean || /(?:MTN|SCP|PPN|PRN|CP|GN)\d/i.test(clean)) return "";
  const match = clean.match(/^(.+?\d)(?:[ABC]\d*|[优次劣][A-Z\d级后]*|SUB)$/iu);
  return match?.[1] || "";
}

function shortNameLeadingYear(value = "") {
  return String(value || "").trim().match(/^(\d{2})[^\d]/)?.[1] || "";
}

function mergeHydratedAbsRow(baseRow = {}, detailRow = null) {
  if (!detailRow || typeof detailRow !== "object") return baseRow;
  const merged = { ...baseRow };
  for (const [key, value] of Object.entries(detailRow)) {
    if (value !== null && value !== undefined && value !== "") {
      merged[key] = value;
    }
  }
  return merged;
}

function absSiblingNeedsHydration(row = {}) {
  if (!rowFullNames(row).length) return true;
  if (!pickFirstDateString(row, [
    "expected_maturity_date", "expectedMaturityDate",
    "pre_maturity_date", "preMaturityDate",
    "plan_maturity_date", "planMaturityDate",
    "matu_pay_date", "matuPayDate",
  ])) return true;
  if (!pickFirstDateString(row, [
    "subscribe_date", "subscribeDate", "book_date", "bookDate",
    "issue_start_date", "issueStartDate", "iss_start_date", "issStartDate",
  ])) return true;
  return false;
}

async function lookupAbsPlanSiblingRows(dm, { normalized, query, basic, primary, issuerName }) {
  const primaryRows = rowsFromDm(primary?.raw);
  const primaryGroup = buildAbsIssueGroupFromDmRows(normalized, query, primaryRows);
  if (primaryGroup && primaryGroup.tranches.length >= 2) return [];
  const existingRows = uniqueRowsByKey([...primaryRows, ...rowsFromDm(basic?.raw)]);
  let outRows = [];
  try {
    const raw = await dm.post(OUTSTANDING_BONDS_PATH, { issuerFullName: issuerName });
    outRows = rowsFromDm(raw);
  } catch {
    return [];
  }
  if (!outRows.length) return [];

  const rawPlanTargets = uniqueStrings([
    normalized?.absInfo?.planName,
    normalized?.fullName,
    query?.fullName,
  ]).filter((value) => Boolean(normalizeAbsPlanComparable(value)));
  const seriesPrefixes = uniqueStrings([
    normalized?.shortName,
    query?.shortName,
  ].flatMap(splitCombinedShortNames).map(absShortNameSeriesPrefix)).filter(Boolean);
  const targetShortYears = uniqueStrings([
    normalized?.shortName,
    query?.shortName,
  ].flatMap(splitCombinedShortNames).map(shortNameLeadingYear)).filter(Boolean);
  const anchorDate = normalized?.subscribeDate || normalized?.absInfo?.bookDate || normalized?.issueStartDate || "";
  const existingCodes = new Set(existingRows.flatMap(rowSecurityIds).map(normalizeSecurityId).filter(Boolean));

  const rowMatchesAbsPlan = (row) => {
    if (!isAbsLookupText(rowAbsSearchText(row))) return false;
    const rawRowPlans = rowFullNames(row)
      .concat([
        pickFirstString(row, ["special_plan_name", "specialPlanName"]),
        pickFirstString(row, ["asset_support_plan_name", "assetSupportPlanName"]),
        pickFirstString(row, ["plan_name", "planName"]),
        pickFirstString(row, ["product_full_name", "productFullName"]),
      ])
      .filter((value) => Boolean(normalizeAbsPlanComparable(value)));
    if (rawPlanTargets.length) {
      if (rawRowPlans.length) {
        const planMatched = rawRowPlans.some((rowPlan) => rawPlanTargets.some((target) => absPlanMatches(rowPlan, target)));
        if (!planMatched) return false;
      } else {
        const rowPrefixes = rowShortNames(row).map(absShortNameSeriesPrefix).filter(Boolean);
        const prefixMatched = Boolean(seriesPrefixes.length && rowPrefixes.some((prefix) => seriesPrefixes.includes(prefix)));
        if (!prefixMatched) return false;
      }
    } else {
      const rowPrefixes = rowShortNames(row).map(absShortNameSeriesPrefix).filter(Boolean);
      const prefixMatched = Boolean(seriesPrefixes.length && rowPrefixes.some((prefix) => seriesPrefixes.includes(prefix)));
      if (!prefixMatched) return false;
    }
    if (targetShortYears.length) {
      const candidateYears = uniqueStrings(rowShortNames(row).map(shortNameLeadingYear)).filter(Boolean);
      if (candidateYears.length && !candidateYears.some((year) => targetShortYears.includes(year))) return false;
    }
    const rowDate = pickFirstDateString(row, ["subscribe_date", "subscribeDate", "book_date", "bookDate", "issue_start_date", "issueStartDate", "iss_start_date", "issStartDate"]);
    if (anchorDate && rowDate && !compatibleIssuanceDates(anchorDate, rowDate, { sameSeries: true })) {
      const diffDays = Math.abs(Date.parse(`${anchorDate}T00:00:00Z`) - Date.parse(`${rowDate}T00:00:00Z`)) / 86400000;
      if (!Number.isFinite(diffDays) || diffDays > 7) return false;
    }
    return true;
  };

  const matchedSiblings = outRows.filter(rowMatchesAbsPlan);
  if (!matchedSiblings.length) return [];

  const missingDetailCodes = uniqueStrings(matchedSiblings
    .filter(absSiblingNeedsHydration)
    .map((row) => pickFirstString(row, ["security_id", "securityId"]))
    .filter((id) => id && !existingCodes.has(normalizeSecurityId(id)))).slice(0, 12);

  let hydratedRows = [];
  if (missingDetailCodes.length) {
    try {
      const detailRaw = await dm.post(BASIC_INFO_PATH, { securityIdList: missingDetailCodes });
      hydratedRows = rowsFromDm(detailRaw);
    } catch {
      hydratedRows = [];
    }
  }
  const hydratedByCode = new Map();
  for (const row of hydratedRows) {
    const id = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
    if (id && !hydratedByCode.has(id)) hydratedByCode.set(id, row);
  }
  return matchedSiblings
    .map((row) => {
      const id = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
      return mergeHydratedAbsRow(row, id ? hydratedByCode.get(id) : null);
    })
    .filter(rowMatchesAbsPlan);
}

function hasExplicitTrancheMarker(value = "") {
  return /(?:[(（]\s*品种\s*(?:[一二三四五六七八九十\d]+|[A-Z])\s*[)）]|品种\s*(?:[一二三四五六七八九十\d]+|[A-Z])\s*$|\bTRANCHE\s+[A-Z0-9]+\b)/i.test(String(value || ""));
}

function siblingTrancheNameCandidates(value = "") {
  const text = String(value || "").trim();
  if (!text) return [];
  const label = text.match(/(\([^()]*\)|（[^（）]*）)$/)?.[1] || "";
  const core = label ? text.slice(0, -label.length) : text;
  const letterMatch = core.match(/^(\d{2}.+\d)([AB])$/i);
  if (letterMatch && !/^\d{2}[A-Z]{2,6}\d{1,3}[AB]$/i.test(core)) {
    const sibling = letterMatch[2].toUpperCase() === "A" ? "B" : "A";
    return [`${letterMatch[1]}${sibling}${label}`];
  }
  if (/(?:MTN|SCP|CP|PPN|PRN|ABN|ABS|GN|NCD|DRN|CB|EB)\d/i.test(core)) return [];
  const tagMatch = core.match(/^(\d{2}[^\dA-Z\s]{1,12}[A-Z]{1,2})(\d{1,2})$/i);
  if (tagMatch) {
    const num = Number(tagMatch[2]);
    const width = tagMatch[2].length;
    if (Number.isInteger(num) && num >= 1) {
      const candidates = [];
      if (num > 1) candidates.push(`${tagMatch[1]}${String(num - 1).padStart(width, "0")}${label}`);
      if (num < 99) candidates.push(`${tagMatch[1]}${String(num + 1).padStart(width, "0")}${label}`);
      return uniqueStrings(candidates);
    }
  }
  const serialMatch = core.match(/^(\d{2}[^\dA-Z\s]{1,12})(\d{2})$/);
  if (serialMatch) {
    const num = Number(serialMatch[2]);
    if (Number.isInteger(num) && num >= 1) {
      const candidates = [];
      if (num > 1) candidates.push(`${serialMatch[1]}${String(num - 1).padStart(2, "0")}${label}`);
      if (num < 99) candidates.push(`${serialMatch[1]}${String(num + 1).padStart(2, "0")}${label}`);
      return uniqueStrings(candidates);
    }
  }
  return [];
}

function hasNonEmptyRowField(value) {
  return value !== null && value !== undefined && !(typeof value === "string" && !value.trim());
}

function mergeHydratedSiblingRow(primaryRow = {}, basicRow = null) {
  if (!basicRow || typeof basicRow !== "object") return primaryRow;
  const merged = { ...primaryRow };
  for (const [key, value] of Object.entries(basicRow)) {
    if (key.startsWith("_")) continue;
    if (!hasNonEmptyRowField(value)) continue;
    const snakeKey = key.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
    const camelKey = key.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
    if (hasNonEmptyRowField(merged[key]) || hasNonEmptyRowField(merged[snakeKey]) || hasNonEmptyRowField(merged[camelKey])) continue;
    merged[key] = value;
  }
  if (basicRow._qb && !merged._qb) merged._qb = basicRow._qb;
  if (basicRow._provider && !merged._provider) merged._provider = basicRow._provider;
  if (basicRow._fieldSources && !merged._fieldSources) merged._fieldSources = basicRow._fieldSources;
  return merged;
}

async function lookupNonAbsSiblingRows(dm, { normalized, query, basic, primary, issuerName, prefetchedBasicRows = [] }) {
  if (!normalized?.fullName || !issuerName || normalized?.isAbs) return [];
  const targets = issueGroupTargets(normalized, query);
  const issuerTarget = normalizeIssuerMatchText(issuerName);
  const targetNames = targets.names.flatMap(splitCombinedShortNames);
  const anchorDate = normalized.subscribeDate || normalized.issueStartDate || "";
  const anchorStart = normalized.issueStartDate || "";
  const explicitTranche = hasExplicitTrancheMarker(normalized.fullName);

  const isExactTargetRow = (row) => rowSecurityIds(row).some((id) => targets.securityIds.some((target) => securityIdMatches(id, target)))
    || rowShortNames(row).some((name) => targetNames.some((target) => normalizeLookupName(name) === normalizeLookupName(target)));

  const basicRawRows = rowsFromDm(basic?.raw);
  const primaryRawRows = rowsFromDm(primary?.raw);
  const basicFullNameByCode = new Map();
  const basicFullNameByName = new Map();
  let hasBasicNonExactSibling = false;
  for (const row of basicRawRows) {
    const id = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
    const shortNameKey = normalizeLookupName(pickFirstString(row, ["sec_short_name", "secShortName"]));
    const fn = pickFirstString(row, ["sec_full_name", "secFullName"]);
    if (fn) {
      if (id && !basicFullNameByCode.has(id)) basicFullNameByCode.set(id, row);
      if (shortNameKey && !basicFullNameByName.has(shortNameKey)) basicFullNameByName.set(shortNameKey, row);
    }
    if (!isExactTargetRow(row)) {
      const rowIssuer = normalizeIssuerMatchText(pickFirstString(row, ["issuer_full_name", "issuerFullName", "issuer_name", "issuerName"]));
      if (!rowIssuer || issuerMatchScore(rowIssuer, issuerTarget) >= 90) hasBasicNonExactSibling = true;
    }
  }
  const prefetchedMatchingRows = [];
  for (const row of Array.isArray(prefetchedBasicRows) ? prefetchedBasicRows : []) {
    const rowIssuer = normalizeIssuerMatchText(pickFirstString(row, ["issuer_full_name", "issuerFullName", "issuer_name", "issuerName"]));
    if (rowIssuer && issuerMatchScore(rowIssuer, issuerTarget) < 90) continue;
    prefetchedMatchingRows.push(row);
    const id = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
    const shortNameKey = normalizeLookupName(pickFirstString(row, ["sec_short_name", "secShortName"]));
    const fn = pickFirstString(row, ["sec_full_name", "secFullName"]);
    if (fn) {
      if (id && !basicFullNameByCode.has(id)) basicFullNameByCode.set(id, row);
      if (shortNameKey && !basicFullNameByName.has(shortNameKey)) basicFullNameByName.set(shortNameKey, row);
    }
  }

  const primaryCandidates = primaryRawRows.filter((row) => {
    if (isExactTargetRow(row)) return false;
    const rowIssuer = normalizeIssuerMatchText(pickFirstString(row, ["issuer_full_name", "issuerFullName", "issuer_name", "issuerName"]));
    if (!rowIssuer || issuerMatchScore(rowIssuer, issuerTarget) < 90) return false;
    const rowNames = rowShortNames(row);
    const entry = dmRowIssueEntry(row);
    const rowSameSeries = rowNames.some((name) => targetNames.some((target) =>
      sameTrancheSeries(name, target) || normalizeLookupName(name) === normalizeLookupName(target)));
    const hasComparableDates = Boolean((anchorDate && entry.subscribeDate) || (anchorStart && entry.issueStartDate));
    if (!hasComparableDates) return false;
    const datesCompatible = compatibleIssuanceDates(anchorDate, entry.subscribeDate, { sameSeries: rowSameSeries })
      || Boolean(anchorStart && entry.issueStartDate && anchorStart === entry.issueStartDate);
    if (!datesCompatible) return false;
    const rowNameMatch = rowNames.map((name) => issueNameGroupMatchType(name, targets)).find(Boolean);
    return Boolean(rowNameMatch || explicitTranche);
  });

  const hydratedOutput = [];
  const missingCodes = [];
  const missingNames = [];
  const needsFetch = [];
  for (const row of primaryCandidates) {
    const entry = dmRowIssueEntry(row);
    if (entry.fullName) continue;
    const id = normalizeSecurityId(entry.securityId);
    const nameKey = normalizeLookupName(entry.shortName);
    const existingBasic = (id && basicFullNameByCode.get(id)) || (nameKey && basicFullNameByName.get(nameKey)) || null;
    if (existingBasic) {
      const merged = mergeHydratedSiblingRow(row, existingBasic);
      if (pickFirstString(merged, ["sec_full_name", "secFullName"])) hydratedOutput.push(merged);
      continue;
    }
    needsFetch.push({ row, id, nameKey, rawId: entry.securityId, rawName: entry.shortName });
    if (entry.securityId) missingCodes.push(entry.securityId);
    else if (entry.shortName) missingNames.push(entry.shortName);
  }

  const fetchedBasicRows = [];
  const codeBatch = uniqueStrings(missingCodes).slice(0, 12);
  const nameBatch = uniqueStrings(missingNames).slice(0, 8);
  if (codeBatch.length) {
    try {
      const raw = await dm.post(BASIC_INFO_PATH, { securityIdList: codeBatch, fieldNames: SIBLING_BASIC_FIELDS });
      fetchedBasicRows.push(...rowsFromDm(raw));
    } catch {
      // Non-fatal: keep lookup resilient if optional sibling basic hydration fails.
    }
  }
  if (nameBatch.length) {
    try {
      const raw = await dm.post(BASIC_INFO_PATH, { secShortNameList: nameBatch, fieldNames: SIBLING_BASIC_FIELDS });
      fetchedBasicRows.push(...rowsFromDm(raw));
    } catch {
      // Non-fatal.
    }
  }

  if (fetchedBasicRows.length) {
    const fetchedByCode = new Map();
    const fetchedByName = new Map();
    for (const row of fetchedBasicRows) {
      const id = normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"]));
      const nameKey = normalizeLookupName(pickFirstString(row, ["sec_short_name", "secShortName"]));
      if (id && !fetchedByCode.has(id)) fetchedByCode.set(id, row);
      if (nameKey && !fetchedByName.has(nameKey)) fetchedByName.set(nameKey, row);
    }
    for (const item of needsFetch) {
      const matched = (item.id && fetchedByCode.get(item.id)) || (item.nameKey && fetchedByName.get(item.nameKey)) || null;
      if (!matched) continue;
      const merged = mergeHydratedSiblingRow(item.row, matched);
      if (pickFirstString(merged, ["sec_full_name", "secFullName"])) hydratedOutput.push(merged);
    }
  }

  if (!primaryCandidates.length && !hasBasicNonExactSibling && explicitTranche) {
    if (prefetchedMatchingRows.length) {
      hydratedOutput.push(...prefetchedMatchingRows);
    } else {
      const knownNameKeys = new Set([
        ...basicRawRows.flatMap(rowShortNames),
        ...primaryRawRows.flatMap(rowShortNames),
      ].map(normalizeLookupName).filter(Boolean));
      const probeNames = siblingTrancheNameCandidates(normalized.shortName || query?.shortName)
        .filter((name) => !knownNameKeys.has(normalizeLookupName(name)));
      if (probeNames.length) {
        try {
          const raw = await dm.post(BASIC_INFO_PATH, { secShortNameList: probeNames, fieldNames: SIBLING_BASIC_FIELDS });
          for (const row of rowsFromDm(raw)) {
            const rowIssuer = normalizeIssuerMatchText(pickFirstString(row, ["issuer_full_name", "issuerFullName", "issuer_name", "issuerName"]));
            if (rowIssuer && issuerMatchScore(rowIssuer, issuerTarget) < 90) continue;
            hydratedOutput.push(row);
          }
        } catch {
          // Non-fatal.
        }
      }
    }
  }

  return hydratedOutput;
}

function enrichNormalizedAbsFromSiblingRows(normalized = {}, siblingRows = []) {
  if (!normalized?.isAbs || !siblingRows.length) return normalized;
  const absInfo = normalized.absInfo ? { ...normalized.absInfo } : null;
  if (!absInfo) return normalized;
  const next = { ...normalized, absInfo };
  if (!absInfo.creditEnhancementParty) {
    const gura = pickFirstStringFromRows(siblingRows, ["gura_name", "guraName", "guarantor"]);
    const entity = pickFirstStringFromRows(siblingRows, ["abs_credit_entity", "absCreditEntity", "abs_crdt_enty_inst_full_nm"]);
    if (gura) {
      absInfo.creditEnhancementParty = gura;
      absInfo.creditEnhancementType = absInfo.creditEnhancementType || "担保人（连带责任保证）";
    } else if (entity) {
      absInfo.creditEnhancementParty = entity;
      absInfo.creditEnhancementType = absInfo.creditEnhancementType || "增信主体";
    }
  }
  if (!absInfo.bookDate) {
    absInfo.bookDate = pickFirstDateStringFromRows(siblingRows, [
      "subscribe_date", "subscribeDate", "book_date", "bookDate",
      "issue_start_date", "issueStartDate", "iss_start_date", "issStartDate",
    ]);
  }
  if (!next.subscribeDate && absInfo.bookDate) next.subscribeDate = absInfo.bookDate;
  return next;
}

function isAbsLookupText(value = "") {
  return /(?:\bABS\b|\bABN\b|资产支持|专项计划|资产支持票据|资产支持证券|优先[ABC]?\d*级|次级|劣后)/i.test(String(value || ""));
}

function normalizeAbsPlanName(value = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  return text
    .replace(/\s+/g, "")
    .replace(/[（(]\s*(?:优先|次级|劣后|夹层)[^)）]*[)）]$/u, "")
    .replace(/(?:优先[ABC]?\d*级?|优先级|次级|劣后级?|夹层级?)(?:资产支持(?:证券|票据))?$/u, "")
    .replace(/(?:资产支持证券|资产支持票据)(?:优先[ABC]?\d*级?|优先级|次级|劣后级?|夹层级?)$/u, "资产支持证券")
    .trim();
}

function normalizeAbsChinesePeriodDigits(value = "") {
  const digits = { "〇": "0", "零": "0", "一": "1", "二": "2", "两": "2", "三": "3", "四": "4", "五": "5", "六": "6", "七": "7", "八": "8", "九": "9" };
  return String(value || "")
    .replace(/[〇零一二三四五六七八九两]{4}(?=年)/gu, (match) => [...match].map((ch) => digits[ch] ?? ch).join(""))
    .replace(/第([一二三四五六七八九十百零两]+)(期|号|次)/gu, (_, raw, unit) => {
      let total = 0;
      let cur = 0;
      for (const ch of raw) {
        if (ch === "百") {
          total += (cur || 1) * 100;
          cur = 0;
        } else if (ch === "十") {
          total += (cur || 1) * 10;
          cur = 0;
        } else {
          cur = Number(digits[ch] ?? 0);
        }
      }
      return `第${total + cur}${unit}`;
    });
}

function absPlanCanonicalKey(value = "", { stripTags = false } = {}) {
  let text = normalizeAbsPlanName(value);
  if (!text) return "";
  text = normalizeAbsChinesePeriodDigits(text);
  if (stripTags) {
    text = text.replace(/[（(][^()（）]{1,24}[)）]/gu, "");
  }
  return normalizeFullNameForLookup(text)
    .replace(/(20\d{2})年度/gu, "$1年")
    .replace(/第(\d+)(期|号|次)/gu, "$1$2")
    .replace(/资产支持专项计划资产支持(?:证券|票据)$/u, "资产支持专项计划")
    .replace(/资产支持票据资产支持票据$/u, "资产支持票据");
}

function absPlanComparableKeys(value = "") {
  return uniqueStrings([
    absPlanCanonicalKey(value, { stripTags: false }),
    absPlanCanonicalKey(value, { stripTags: true }),
  ]);
}

function normalizeAbsPlanComparable(value = "") {
  return absPlanCanonicalKey(value, { stripTags: false });
}

function pickFirstStringFromRows(rows, keys) {
  for (const row of rows || []) {
    const value = pickFirstString(row, keys);
    if (value) return value;
  }
  return "";
}

function pickFirstDateStringFromRows(rows, keys) {
  for (const row of rows || []) {
    const value = pickFirstDateString(row, keys);
    if (value) return value;
  }
  return "";
}

function dmAmountYiFromRows(rows, keys) {
  for (const row of rows || []) {
    const value = dmAmountYiFromRow(row, keys);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function dmAmountYiFromRow(row, keys) {
  for (const key of keys) {
    const raw = row?.[key];
    const value = numberOrNull(raw);
    if (!Number.isFinite(value)) continue;
    return amountKeyLooksYi(key) ? round(value, 4) : round(value / 10000, 4);
  }
  return null;
}

function amountKeyLooksYi(key = "") {
  return /(Yi|_yi|亿元|billion|amount_yi|scale_yi)$/i.test(String(key || ""));
}

function pickTextByKeyHints(rows, patterns) {
  for (const row of rows || []) {
    for (const item of flattenDmValues(row)) {
      const key = String(item.key || "");
      const value = String(item.value ?? "").trim();
      if (!value || value.length > 500) continue;
      if (patterns.some((pattern) => pattern.test(key))) return value;
    }
  }
  return "";
}

function extractAbsTrancheLevel(row = {}, { hasNumberedA = false } = {}) {
  const explicit = pickFirstString(row, [
    "tranche_level", "trancheLevel",
    "priority_level", "priorityLevel",
    "security_level", "securityLevel",
    "class_name", "className",
    "bond_level", "bondLevel",
    "debt_level", "debtLevel",
  ]);
  const source = explicit || [
    pickFirstString(row, ["sec_short_name", "secShortName"]),
    pickFirstString(row, ["sec_full_name", "secFullName"]),
    pickFirstString(row, ["bond_full_name", "bondFullName"]),
  ].filter(Boolean).join(" ");
  const match = String(source || "").match(/(优先[ABC]?\d*级?|优先级|次级|劣后级?|夹层级?)/i);
  if (match?.[1] || explicit) {
    const raw = (match?.[1] || explicit || "").trim();
    if (/^夹层/i.test(raw)) return "夹层";
    if (/^(?:次|劣后)/i.test(raw)) return "次级";
    return raw.replace(/级?$/, (value) => value ? "级" : "").trim();
  }
  const shortName = pickFirstString(row, ["sec_short_name", "secShortName"]);
  if (/(?:次级?|劣后?|SUB)$/i.test(shortName)) return "次级";
  if (/夹层级?$/i.test(shortName)) return "夹层";
  const suffix = String(shortName || "").match(/(?:\d)(A\d?|B\d?|C\d?)$/i)?.[1];
  return absClassNameFromShortSuffix(suffix, { hasNumberedA });
}

function absClassNameFromShortSuffix(suffix = "", { hasNumberedA = false } = {}) {
  const value = String(suffix || "").toUpperCase();
  if (value === "A") return "优先A1级";
  if (value === "B") return hasNumberedA ? "优先B级" : "优先A2级";
  if (value === "C") return hasNumberedA ? "优先C级" : "次级";
  if (/^A\d+$/.test(value)) return `优先${value}级`;
  if (/^[BC]\d+$/.test(value)) return `优先${value}级`;
  return "";
}

function pickAbsDebtRating(row = {}) {
  const direct = pickFirstString(row, [
    "bond_rating", "bondRating",
    "debt_rating", "debtRating",
    "credit_rating", "creditRating",
    "security_rating", "securityRating",
    "tranche_rating", "trancheRating",
  ]);
  const parsed = parseRatingWithAgency(direct);
  if (parsed.rating) return parsed.rating;
  for (const item of flattenDmValues(row)) {
    const key = String(item.key || "");
    if (/^_qb\b|subject|issuer|main|augment|type|subtype|code|status|market|freq|matu|date|name|entity|主体|发行人|增信|类型|代码|名称|日期|期限/i.test(key)) continue;
    if (!/(rating|grade|债项.*级|评级|信用等级|信用级别)/i.test(key)) continue;
    const rating = parseRatingWithAgency(item.value).rating;
    if (rating) return rating;
  }
  return "";
}

function pickAbsDebtRatingAgency(row = {}) {
  const direct = pickFirstString(row, [
    "bond_rating_agency", "bondRatingAgency",
    "debt_rating_agency", "debtRatingAgency",
    "credit_rating_agency", "creditRatingAgency",
    "rating_agency", "ratingAgency",
    "agency_name", "agencyName",
  ]);
  const parsed = parseRatingWithAgency(direct);
  if (parsed.agency) return normalizeRatingAgencyName(parsed.agency);
  return direct && !ratingValuePattern().test(direct) ? normalizeRatingAgencyName(direct) : "";
}

function resolveDmDurationText(primaryRow, basicRow) {
  const primaryTenor = pickFirstString(primaryRow, ["bond_issue_tenor", "bondIssueTenor"]);
  const basicTenor = pickFirstString(basicRow, ["bond_matu", "bondMatu"]);
  const specialItem = pickFirstString(basicRow, ["special_item", "specialItem"]);
  const unit = dmTenorUnit(primaryTenor) || dmTenorUnit(basicTenor) || "Y";
  const basicOption = normalizeDmOptionTenor(basicTenor, unit);
  if (basicOption) return { value: basicOption, source: "bond_matu" };
  const primaryOption = normalizeDmOptionTenor(primaryTenor, unit);
  if (primaryOption) return { value: primaryOption, source: "bond_issue_tenor" };
  const specialOption = normalizeDmOptionTenor(specialItem, unit);
  if (specialOption) return { value: specialOption, source: "special_item" };

  const inferred = inferDmOptionTenorFromDates(primaryTenor, primaryRow, basicRow);
  if (inferred) return { value: inferred, source: "next_option_date" };
  if (primaryTenor) return { value: normalizeDmPlainTenor(primaryTenor), source: "bond_issue_tenor" };
  if (basicTenor) return { value: normalizeDmPlainTenor(basicTenor, pickFirstString(basicRow, ["bond_matu_unit_par", "bondMatuUnitPar"])), source: "bond_matu" };
  return { value: "", source: "" };
}

function normalizeDmPlainTenor(value, explicitUnit = "") {
  const text = String(value || "").trim();
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(Y|M|D|年|月|天)?$/i);
  if (!match) return text;
  const unit = (match[2] || explicitUnit || "Y").toUpperCase();
  const canonical = ({ 年: "Y", 月: "M", 天: "D" })[unit] || unit;
  if (!["Y", "M", "D"].includes(canonical)) return text;
  const amount = Number(match[1]);
  const days = amount * 365;
  // Recover whole-day tenors encoded as rounded decimal years, without rounding ordinary year terms.
  if (canonical === "Y" && /\.\d{4,}$/.test(match[1]) && Math.abs(days - Math.round(days)) < .001) return `${Math.round(days)}D`;
  return `${amount}${canonical}`;
}

function normalizeDmOptionTenor(value = "", fallbackUnit = "Y") {
  const text = String(value || "")
    .normalize("NFKC")
    .replace(/＋/g, "+")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (!text || !text.includes("+")) return "";
  const canonicalUnit = (unit = "") => ({ 年: "Y", 月: "M", 天: "D" })[unit] || unit.toUpperCase();
  const stripped = text.replace(/期$/, "");
  const legs = stripped.split("+");
  if (legs.length >= 2) {
    const parsed = legs.map((part, index) => {
      if (index > 0 && /^N(?:Y|年)?$/.test(part)) return { num: "N", unit: part.length > 1 ? "Y" : "" };
      const match = part.match(/^(\d+(?:\.\d+)?)(D|M|Y|天|月|年)?$/);
      if (!match) return null;
      return { num: match[1], unit: match[2] ? canonicalUnit(match[2]) : "" };
    });
    if (parsed.every(Boolean)) {
      const units = [...new Set(parsed.map((item) => item.unit).filter(Boolean))];
      if (units.length <= 1) return `${parsed.map((item) => item.num).join("+")}${units[0] || canonicalUnit(fallbackUnit || "Y")}`;
      return "";
    }
  }
  const match = text.match(/(\d+(?:\.\d+)?)(D|M|Y|天|月|年)?((?:\+(?:\d+(?:\.\d+)?|N)(?:D|M|Y|天|月|年)?)+)(?:期)?/);
  if (!match) return "";
  const subParts = `${match[1]}${match[2] || ""}${match[3]}`.split("+").map((part, index) => {
    if (index > 0 && /^N(?:Y|年)?$/.test(part)) return { num: "N", unit: part.length > 1 ? "Y" : "" };
    const partMatch = part.match(/^(\d+(?:\.\d+)?)(D|M|Y|天|月|年)?$/);
    if (!partMatch) return null;
    return { num: partMatch[1], unit: partMatch[2] ? canonicalUnit(partMatch[2]) : "" };
  });
  if (!subParts.every(Boolean)) return "";
  const units = [...new Set(subParts.map((item) => item.unit).filter(Boolean))];
  if (units.length > 1) return "";
  return `${subParts.map((item) => item.num).join("+")}${units[0] || canonicalUnit(fallbackUnit || "Y")}`;
}

function dmTenorUnit(value = "") {
  const unit = String(value || "").trim().match(/(D|M|Y|天|月|年)(?:期)?$/i)?.[1] || "";
  return unit ? unit.toUpperCase() : "";
}

function inferDmOptionTenorFromDates(primaryTenor, primaryRow, basicRow) {
  const finalYears = simpleDmTenorYears(primaryTenor);
  if (!Number.isFinite(finalYears) || finalYears <= 0) return "";
  const optionDate = pickFirstDateString(basicRow, ["next_option_date", "nextOptionDate"]);
  const startDate = pickFirstDateString(primaryRow, ["issue_start_date", "issueStartDate", "subscribe_date", "subscribeDate"])
    || pickFirstDateString(basicRow, ["iss_start_date", "issStartDate", "inte_start_date", "inteStartDate"]);
  const firstYears = yearsBetweenLocalDates(startDate, optionDate);
  if (!Number.isFinite(firstYears) || firstYears <= 0 || firstYears >= finalYears) return "";
  const first = roundToReasonableTenor(firstYears);
  const remaining = roundToReasonableTenor(finalYears - first);
  if (!Number.isFinite(first) || !Number.isFinite(remaining) || remaining <= 0) return "";
  return `${formatTenorNumber(first)}+${formatTenorNumber(remaining)}Y`;
}

function simpleDmTenorYears(value = "") {
  const match = String(value || "").trim().toUpperCase().match(/^(\d+(?:\.\d+)?)\s*(Y|年)$/i);
  return match ? Number(match[1]) : null;
}

function yearsBetweenLocalDates(start, end) {
  if (!start || !end) return null;
  const startDate = new Date(`${start}T00:00:00Z`);
  const endDate = new Date(`${end}T00:00:00Z`);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) return null;
  return (endDate.getTime() - startDate.getTime()) / (365 * 24 * 60 * 60 * 1000);
}

function roundToReasonableTenor(value) {
  if (!Number.isFinite(value)) return null;
  const nearestHalf = Math.round(value * 2) / 2;
  return Math.abs(value - nearestHalf) < 0.08 ? nearestHalf : round(value, 2);
}

function formatTenorNumber(value) {
  return Number(value).toFixed(4).replace(/\.?0+$/, "");
}

async function lookupDmRatingDiscovery(dm, { normalized, basic, primary, company }, {
  includeImplied = true,
  includeDefaultRate = true,
  asOfDate = "",
  preIssueOverride = null,
  coreCompat = null,
  mode = "",
  companyPromise = null,
} = {}) {
  const sources = [
    { name: "basicInfo", raw: basic.raw, rows: basic.rows || [] },
    { name: "primaryData", raw: primary.raw, rows: primary.rows || [] },
    { name: "companyInfo", raw: company?.raw || null, rows: company?.rows || [] },
  ];
  const errors = [];
  const preIssue = preIssueOverride || confirmedPreIssueEvidence({ normalized, basic, primary, asOfDate });
  const issuerName = normalized?.issuerName || pickFirstString(firstRow(basic), ["issuer_name", "issuerName"]);
  const societyCode = pickFirstString(firstRow(basic), ["society_code", "societyCode"])
    || pickFirstString(firstRow(company), ["society_code", "societyCode"])
    || normalized?.societyCode
    || "";
  const compatible = mergeRatingDiscoveries(
    extractRatingsFromDmSources(sources, { includeImplied }),
    coreCompat || { values: {}, matches: {}, authoritativeFields: [] },
  );
  const allowPeerImplied = Boolean(includeImplied && !normalized?.isAbs);
  const overlapPreIssuePeer = Boolean(
    allowPeerImplied
    && preIssue.confirmed
    && !normalized?.impliedRating
    && !compatible.values?.impliedRating
    && !normalized?.securityId
    && (issuerName || societyCode),
  );

  const fetchOutstandingAndPeer = async ({ needPeer }) => {
    const resolvedCompany = companyPromise ? await companyPromise.catch(() => null) : company;
    const resolvedSocietyCode = societyCode
      || pickFirstString(firstRow(resolvedCompany), ["society_code", "societyCode"])
      || "";
    const outstandingPayloads = [];
    if (issuerName) outstandingPayloads.push({ issuerFullName: issuerName });
    if (resolvedSocietyCode) outstandingPayloads.push({ societyCode: resolvedSocietyCode });
    const outSources = [];
    const outErrors = [];
    const outstandingRows = [];
    let outDiscovery = { values: {}, matches: {}, authoritativeFields: [] };

    for (const payload of outstandingPayloads) {
      const sourceName = payload.issuerFullName ? "outstandingBondsByIssuer" : "outstandingBondsBySocietyCode";
      try {
        const raw = await dm.post(OUTSTANDING_BONDS_PATH, payload);
        const source = { name: sourceName, raw, rows: rowsFromDm(raw) };
        outSources.push(source);
        outstandingRows.push(...source.rows);
        // Outstanding bonds may belong to a different capital structure. They can
        // fill issuer-level fields here, but implied rating is handled separately
        // with pre-issue and non-perpetual guards below.
        outDiscovery = mergeRatingDiscoveries(
          outDiscovery,
          extractRatingsFromDmSources([source], { includeImplied: false }),
        );
        if (outstandingRows.length > 0) break;
      } catch (error) {
        outErrors.push({
          source: sourceName,
          payloadKeys: Object.keys(payload),
          error: error.message || "评级资料查询失败",
        });
      }
    }

    let peer = null;
    if (needPeer) {
      peer = await lookupIssuerPeerImpliedRating(dm, {
        rows: outstandingRows,
        normalized,
        asOfDate,
      });
    }
    return { outSources, outErrors, outstandingRows, outDiscovery, peer };
  };

  let dedicated;
  let overlapped = null;
  if (overlapPreIssuePeer) {
    [dedicated, overlapped] = await Promise.all([
      lookupDedicatedDmRatingSources(dm, normalized, { includeImplied, includeDefaultRate, asOfDate, mode, companyPromise }),
      fetchOutstandingAndPeer({ needPeer: true }),
    ]);
  } else {
    dedicated = await lookupDedicatedDmRatingSources(dm, normalized, { includeImplied, includeDefaultRate, asOfDate, mode, companyPromise });
  }
  // Dedicated records have already been filtered by bond identity and as-of date.
  // Do not run their raw rows through the generic discovery path again.
  sources.push(...dedicated.sources);
  errors.push(...dedicated.errors);
  const initial = mergeRatingDiscoveries(dedicated, compatible);
  if (!overlapped && ratingsComplete({ ...normalized, ...initial.values }, { includeImplied })) {
    return { ...initial, sources, errors };
  }

  let discovered = initial;
  let peerImpliedRating = {
    eligible: Boolean(allowPeerImplied && preIssue.confirmed && !normalized?.impliedRating && !discovered.values?.impliedRating),
    status: normalized?.isAbs ? "skipped_abs" : "not_needed",
    reason: normalized?.isAbs ? "abs_no_originator_peer_implied" : preIssue.reason,
    evidenceDate: preIssue.evidenceDate,
    evidenceStatus: preIssue.evidenceStatus,
  };

  if (overlapped) {
    sources.push(...overlapped.outSources);
    errors.push(...overlapped.outErrors);
    discovered = mergeRatingDiscoveries(discovered, overlapped.outDiscovery);
    if (peerImpliedRating.eligible && overlapped.peer) {
      sources.push(...overlapped.peer.sources);
      errors.push(...overlapped.peer.errors);
      discovered = mergeRatingDiscoveries(discovered, overlapped.peer);
      peerImpliedRating = { ...peerImpliedRating, ...overlapped.peer.diagnostic };
    }
    return { ...discovered, sources, errors, peerImpliedRating };
  }

  if (normalized?.isAbs) {
    return { ...discovered, sources, errors, peerImpliedRating };
  }

  const sequential = await fetchOutstandingAndPeer({ needPeer: false });
  sources.push(...sequential.outSources);
  errors.push(...sequential.outErrors);
  discovered = mergeRatingDiscoveries(discovered, sequential.outDiscovery);
  peerImpliedRating.eligible = Boolean(allowPeerImplied && preIssue.confirmed && !normalized?.impliedRating && !discovered.values?.impliedRating);
  if (peerImpliedRating.eligible) {
    const peer = await lookupIssuerPeerImpliedRating(dm, {
      rows: sequential.outstandingRows,
      normalized,
      asOfDate,
    });
    sources.push(...peer.sources);
    errors.push(...peer.errors);
    discovered = mergeRatingDiscoveries(discovered, peer);
    peerImpliedRating = { ...peerImpliedRating, ...peer.diagnostic };
  }

  return { ...discovered, sources, errors, peerImpliedRating };
}

function confirmedPreIssueEvidence({ normalized, basic, primary, asOfDate = "" } = {}) {
  const primaryRow = bestPrimaryRow(primary, normalized?.shortName, normalized?.securityId, normalized?.fullName);
  const basicRow = firstRow(basic);
  const rows = [primaryRow, basicRow].filter((row) => row && Object.keys(row).length);
  const hasIssueResult = rows.some((row) => {
    const actualAmount = numberFromRow(row, ["actu_issue_amount", "actuIssueAmount", "actu_iss_amut", "actuIssAmut", "new_size", "newSize"]);
    const couponRate = numberFromRow(row, ["coupon_rate", "couponRate", "issue_rate", "issueRate", "winning_rate", "winningRate"]);
    return Number.isFinite(actualAmount) && actualAmount > 0
      || Number.isFinite(couponRate) && couponRate > 0;
  });
  if (hasIssueResult) return { confirmed: false, reason: "issue_result_present", evidenceDate: "", evidenceStatus: "" };

  const evidenceStatus = rows.map((row) => pickFirstString(row, [
    "issue_status_desc", "issueStatusDesc", "issue_status", "issueStatus",
    "issuance_status_desc", "issuanceStatusDesc", "issuance_status", "issuanceStatus",
  ])).filter(Boolean).join(" ");
  if (/(?:发行成功|已发行|发行完毕|发行结束|已上市)/.test(evidenceStatus)) {
    return { confirmed: false, reason: "issued_status", evidenceDate: "", evidenceStatus };
  }
  if (/(?:发行失败|取消发行|终止发行|流标)/.test(evidenceStatus)) {
    return { confirmed: false, reason: "failed_or_cancelled", evidenceDate: "", evidenceStatus };
  }
  if (/(?:尚未发行|未发行|待发行|预发行|计划发行|即将发行|发行中|簿记中|待簿记|申购中)/.test(evidenceStatus)) {
    return { confirmed: true, reason: "pre_issue_status", evidenceDate: "", evidenceStatus };
  }

  const cutoff = /^\d{4}-\d{2}-\d{2}$/.test(asOfDate) ? asOfDate : chinaDate(new Date());
  const evidenceDate = uniqueStrings(rows.flatMap((row) => [
    pickFirstDateString(row, ["subscribe_date", "subscribeDate"]),
    pickFirstDateString(row, ["issue_start_date", "issueStartDate", "iss_start_date", "issStartDate"]),
  ])).filter((date) => date > cutoff).sort()[0] || "";
  return evidenceDate
    ? { confirmed: true, reason: "future_issue_date", evidenceDate, evidenceStatus }
    : { confirmed: false, reason: "pre_issue_not_confirmed", evidenceDate: "", evidenceStatus };
}

async function lookupIssuerPeerImpliedRating(dm, { rows = [], normalized, asOfDate = "" } = {}) {
  const candidates = issuerPeerImpliedRatingCandidates(rows, normalized);
  const sources = [];
  const errors = [];
  const dateWindow = dmDailyRatingWindow(asOfDate);
  const batches = chunk(candidates.filter((candidate) => candidate.securityId), 12);

  for (const batch of batches) {
    const payload = { securityIdList: batch.map((candidate) => candidate.securityId), ...dateWindow };
    try {
      const raw = await dm.post(IMPLIED_RATING_PATH, payload);
      const ratingRows = rowsFromDm(raw);
      const source = { name: "issuerPeerImpliedRating", path: IMPLIED_RATING_PATH, raw, rows: ratingRows };
      sources.push(source);
      const ids = new Set(batch.map((candidate) => normalizeSecurityId(candidate.securityId)));
      const impliedRow = latestDmRatingRow(ratingRows, asOfDate, (row) => (
        ids.has(normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"])))
        && Boolean(dmImpliedRatingValues(row).rating)
      ));
      const implied = dmImpliedRatingValues(impliedRow);
      if (implied.rating) {
        const peerSecurityId = pickFirstString(impliedRow, ["security_id", "securityId"]);
        const peer = batch.find((candidate) => securityIdMatches(candidate.securityId, normalizeSecurityId(peerSecurityId))) || batch[0];
        return issuerPeerImpliedRatingResult({ implied, peer, sources, errors, sourceField: implied.field, row: impliedRow });
      }
    } catch (error) {
      errors.push({
        source: "issuerPeerImpliedRating",
        path: IMPLIED_RATING_PATH,
        payloadKeys: Object.keys(payload),
        error: dmDedicatedRatingError(error),
      });
    }
  }

  const nameOnly = candidates.filter((candidate) => !candidate.securityId && candidate.shortName);
  for (const batch of chunk(nameOnly, 12)) {
    const payload = { secShortNameList: batch.map((candidate) => candidate.shortName), ...dateWindow };
    try {
      const raw = await dm.post(IMPLIED_RATING_PATH, payload);
      const ratingRows = rowsFromDm(raw);
      const source = { name: "issuerPeerImpliedRating", path: IMPLIED_RATING_PATH, raw, rows: ratingRows };
      sources.push(source);
      const names = new Set(batch.map((candidate) => normalizeLookupName(candidate.shortName)));
      const impliedRow = latestDmRatingRow(ratingRows, asOfDate, (row) => (
        names.has(normalizeLookupName(pickFirstString(row, ["sec_short_name", "secShortName"])))
        && Boolean(dmImpliedRatingValues(row).rating)
      ));
      const implied = dmImpliedRatingValues(impliedRow);
      if (implied.rating) {
        const peerShortName = pickFirstString(impliedRow, ["sec_short_name", "secShortName"]);
        const peer = batch.find((candidate) => normalizeLookupName(candidate.shortName) === normalizeLookupName(peerShortName)) || batch[0];
        return issuerPeerImpliedRatingResult({ implied, peer, sources, errors, sourceField: implied.field, row: impliedRow });
      }
    } catch (error) {
      errors.push({
        source: "issuerPeerImpliedRating",
        path: IMPLIED_RATING_PATH,
        payloadKeys: Object.keys(payload),
        error: dmDedicatedRatingError(error),
      });
    }
  }

  for (const candidate of candidates) {
    const rating = pickRatingLike([candidate.row], "implied");
    if (!rating) continue;
    const implied = { cbRating: "", csRating: "", rating, basis: "", field: "implied_rating", date: "" };
    return issuerPeerImpliedRatingResult({ implied, peer: candidate, sources, errors, sourceField: "implied_rating", row: candidate.row });
  }

  return {
    values: {},
    matches: {},
    authoritativeFields: [],
    sources,
    errors,
    diagnostic: {
      status: candidates.length ? "no_rating" : "no_non_perpetual_peer",
      candidateCount: candidates.length,
      peerSecurityId: "",
      peerShortName: "",
    },
  };
}

function issuerPeerImpliedRatingResult({ implied, peer, sources, errors, sourceField, row }) {
  return {
    values: {
      cbImpliedRating: implied.cbRating,
      csImpliedRating: implied.csRating,
      impliedRating: implied.rating,
      impliedRatingBasis: implied.basis,
      impliedRatingAsOf: implied.date,
    },
    matches: {
      impliedRating: {
        source: "issuerPeerImpliedRating",
        apiPath: IMPLIED_RATING_PATH,
        path: sourceField,
        value: implied.rating,
        date: implied.date,
        peerSecurityId: peer.securityId,
        peerShortName: peer.shortName,
        ...rowProvenance(row, [sourceField, sourceField.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())]),
      },
    },
    authoritativeFields: [],
    sources,
    errors,
    diagnostic: {
      status: "filled",
      candidateCount: null,
      peerSecurityId: peer.securityId,
      peerShortName: peer.shortName,
      rating: implied.rating,
      ratingAsOf: implied.date,
    },
  };
}

function issuerPeerImpliedRatingCandidates(rows = [], normalized = {}) {
  const targetSecurityId = normalizeSecurityId(normalized?.securityId);
  const targetShortName = normalizeLookupName(normalized?.shortName);
  const seen = new Set();
  const candidates = [];
  for (const row of rows || []) {
    if (outstandingBondIsPerpetual(row)) continue;
    const securityId = pickFirstString(row, ["security_id", "securityId"]);
    const shortName = pickFirstString(row, ["sec_short_name", "secShortName"]);
    if (!securityId && !shortName) continue;
    if (targetSecurityId && securityIdMatches(securityId, targetSecurityId)) continue;
    if (targetShortName && normalizeLookupName(shortName) === targetShortName) continue;
    const key = `${normalizeSecurityId(securityId)}|${normalizeLookupName(shortName)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ securityId, shortName, row });
  }
  return candidates;
}

function outstandingBondIsPerpetual(row = {}) {
  const tenor = pickFirstString(row, [
    "remaining_tenor", "remainingTenor", "bond_issue_tenor", "bondIssueTenor", "bond_matu", "bondMatu",
  ]).toUpperCase().replace(/\s+/g, "");
  const text = [
    pickFirstString(row, ["sec_short_name", "secShortName"]),
    pickFirstString(row, ["sec_full_name", "secFullName"]),
    pickFirstString(row, ["bond_type_desc", "bondTypeDesc"]),
    pickFirstString(row, ["special_item", "specialItem"]),
    tenor,
  ].filter(Boolean).join(" ").toUpperCase();
  return /永续|可续期|无固定期限|续期中票|续期选择权|发行人续期|递延支付|利息递延|可递延|PERP/.test(text)
    || /\+N(?:Y)?$/.test(tenor)
    || /N\+N/.test(tenor);
}

function chunk(values = [], size = 5) {
  const result = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

async function lookupDedicatedDmRatingSources(dm, normalized, {
  includeImplied = true,
  includeDefaultRate = true,
  asOfDate = "",
  mode = "",
  companyPromise = null,
} = {}) {
  const skipOriginatorCompanyRating = Boolean(mode === "qb" && normalized?.isAbs && !normalized?.subjectRating);
  const issuerPayload = skipOriginatorCompanyRating
    ? null
    : normalized?.societyCode
      ? { societyCodeList: [normalized.societyCode] }
      : normalized?.issuerName
        ? { comChiNameList: [normalized.issuerName] }
        : null;
  const absTargets = normalized?.isAbs && Array.isArray(normalized?.absTrancheTargets)
    ? normalized.absTrancheTargets
    : [];
  const absSecurityIds = uniqueStrings(absTargets.map((item) => item?.securityId).filter(Boolean)).slice(0, 12);
  const absShortNames = uniqueStrings(absTargets.map((item) => item?.shortName).filter(Boolean)).slice(0, 12);
  const bondPayload = absSecurityIds.length
    ? { securityIdList: absSecurityIds }
    : absShortNames.length
      ? { secShortNameList: absShortNames }
      : normalized?.securityId
        ? { securityIdList: [normalized.securityId] }
        : normalized?.shortName
          ? { secShortNameList: [normalized.shortName] }
          : null;
  const ownBondPayload = normalized?.securityId
    ? { securityIdList: [normalized.securityId] }
    : normalized?.shortName
      ? { secShortNameList: [normalized.shortName] }
      : null;
  const dateWindow = dmDailyRatingWindow(asOfDate);
  let resolvedSocietyCode = normalized?.societyCode || "";
  const runRequest = async (request) => {
    try {
      const raw = await dm.post(request.path, request.payload);
      return {
        source: { name: request.name, path: request.path, raw, rows: rowsFromDm(raw) },
        error: null,
      };
    } catch (error) {
      return {
        source: null,
        error: {
          source: request.name,
          path: request.path,
          payloadKeys: Object.keys(request.payload),
          error: dmDedicatedRatingError(error),
        },
      };
    }
  };
  const tasks = [
    ...(bondPayload ? [runRequest({ name: "bondRating", path: BOND_RATING_PATH, payload: bondPayload })] : []),
    ...(ownBondPayload && includeImplied && !normalized?.isAbs ? [runRequest({ name: "bondImpliedRating", path: IMPLIED_RATING_PATH, payload: { ...ownBondPayload, ...dateWindow } })] : []),
    ...(ownBondPayload && includeDefaultRate ? [runRequest({ name: "bondDefaultRate", path: DEFAULT_RATE_PATH, payload: { ...ownBondPayload, ...dateWindow } })] : []),
  ];
  if (!skipOriginatorCompanyRating) {
    if (companyPromise && !resolvedSocietyCode) {
      tasks.unshift((async () => {
        const company = await companyPromise.catch(() => null);
        const companySocietyCode = pickFirstString(firstRow(company), ["society_code", "societyCode"]);
        if (companySocietyCode) resolvedSocietyCode = companySocietyCode;
        const payload = companySocietyCode
          ? { societyCodeList: [companySocietyCode] }
          : normalized?.issuerName
            ? { comChiNameList: [normalized.issuerName] }
            : null;
        if (!payload) return { source: null, error: null };
        return runRequest({ name: "companyRating", path: COMPANY_RATING_PATH, payload });
      })());
    } else if (issuerPayload) {
      tasks.unshift(runRequest({ name: "companyRating", path: COMPANY_RATING_PATH, payload: issuerPayload }));
    }
  }
  const results = await Promise.all(tasks);
  const sources = results.map((result) => result.source).filter(Boolean);
  const errors = results.map((result) => result.error).filter(Boolean);
  const values = {};
  const matches = {};
  const sourceByName = Object.fromEntries(sources.map((source) => [source.name, source]));
  const companyNormalized = resolvedSocietyCode && resolvedSocietyCode !== normalized?.societyCode
    ? { ...normalized, societyCode: resolvedSocietyCode }
    : normalized;

  const companyRow = latestDmRatingRow(sourceByName.companyRating?.rows, asOfDate, (row) => (
    dmCompanyRatingRowMatches(row, companyNormalized)
    && Boolean(externalDmRating(row, { requireInstitution: true }))
  ));
  const companyRating = externalDmRating(companyRow, { requireInstitution: true });
  if (companyRating) {
    values.subjectRating = companyRating.rating;
    values.ratingAgency = companyRating.institution;
    values.subjectRatingAsOf = companyRating.date;
    values.subjectRatingOutlook = companyRating.outlook;
    matches.subjectRating = dedicatedRatingMatch("companyRating", COMPANY_RATING_PATH, "rating", companyRating.rating, companyRating.date, companyRow);
    matches.ratingAgency = dedicatedRatingMatch("companyRating", COMPANY_RATING_PATH, "rating_institution_short_name", companyRating.institution, companyRating.date, companyRow);
  }

  const bondRow = latestDmRatingRow(sourceByName.bondRating?.rows, asOfDate, (row) => (
    dmBondRatingRowMatches(row, normalized)
    && Boolean(externalDmRating(row, { requireInstitution: true }))
  ));
  const bondRating = externalDmRating(bondRow, { requireInstitution: true });
  if (bondRating) {
    values.bondRating = bondRating.rating;
    values.bondRatingAgency = bondRating.institution;
    values.bondRatingAsOf = bondRating.date;
    values.bondRatingOutlook = bondRating.outlook;
    matches.bondRating = dedicatedRatingMatch("bondRating", BOND_RATING_PATH, "rating", bondRating.rating, bondRating.date, bondRow);
    matches.bondRatingAgency = dedicatedRatingMatch("bondRating", BOND_RATING_PATH, "rating_institution_short_name", bondRating.institution, bondRating.date, bondRow);
  }
  if (absTargets.length && sourceByName.bondRating?.rows?.length) {
    const absTrancheRatings = {};
    for (const target of absTargets) {
      const targetRow = latestDmRatingRow(sourceByName.bondRating.rows, asOfDate, (row) => (
        dmBondRatingRowMatches(row, target) && Boolean(externalDmRating(row, { requireInstitution: true }))
      ));
      const parsed = externalDmRating(targetRow, { requireInstitution: true });
      if (!parsed) continue;
      const key = normalizeSecurityId(target.securityId) || normalizeLookupName(target.shortName);
      if (!key) continue;
      absTrancheRatings[key] = {
        securityId: target.securityId || pickFirstString(targetRow, ["security_id", "securityId"]),
        shortName: target.shortName || pickFirstString(targetRow, ["sec_short_name", "secShortName"]),
        debtRating: parsed.rating,
        debtRatingAgency: parsed.institution,
        ratingDate: parsed.date,
        provider: fieldProvider(targetRow, ["rating", "bond_ratinglevel_latest"]),
      };
    }
    if (Object.keys(absTrancheRatings).length) {
      values.absTrancheRatings = absTrancheRatings;
    }
  }

  const impliedRow = latestDmRatingRow(sourceByName.bondImpliedRating?.rows, asOfDate, (row) => (
    dmBondRatingRowMatches(row, normalized)
    && Boolean(dmImpliedRatingValues(row).rating)
  ));
  const implied = dmImpliedRatingValues(impliedRow);
  if (implied.rating) {
    values.cbImpliedRating = implied.cbRating;
    values.csImpliedRating = implied.csRating;
    values.impliedRating = implied.rating;
    values.impliedRatingBasis = implied.basis;
    values.impliedRatingAsOf = implied.date;
    matches.impliedRating = dedicatedRatingMatch("bondImpliedRating", IMPLIED_RATING_PATH, implied.field, implied.rating, implied.date, impliedRow);
  }

  const defaultRow = latestDmRatingRow(sourceByName.bondDefaultRate?.rows, asOfDate, (row) => (
    dmBondRatingRowMatches(row, normalized)
    && dmRowHasDefaultRate(row)
  ));
  if (defaultRow) {
    const date = dmRatingDate(defaultRow);
    values.defaultRateAsOf = date;
    values.cbRemainingTenorYear = numberFromRow(defaultRow, ["cb_remaining_tenor_year", "cbRemainingTenorYear"]);
    values.cbImpliedDefaultRate = numberFromRow(defaultRow, ["cb_implied_default_rate", "cbImpliedDefaultRate"]);
    values.cbOneYearImpliedDefaultRate = numberFromRow(defaultRow, ["cb_one_year_implied_default_rate", "cbOneYearImpliedDefaultRate"]);
    values.csOneYearImpliedDefaultRate = numberFromRow(defaultRow, ["cs_one_year_implied_default_rate", "csOneYearImpliedDefaultRate"]);
    values.yyDefaultRate = numberFromRow(defaultRow, ["yy_default_rate", "yyDefaultRate"]);
    matches.defaultRateAsOf = dedicatedRatingMatch("bondDefaultRate", DEFAULT_RATE_PATH, "rating_date", date, date, defaultRow);
  }

  return { values, matches, authoritativeFields: Object.keys(values), sources, errors };
}

function mergeRatingDiscoveries(primary, secondary) {
  return {
    values: { ...(secondary?.values || {}), ...(primary?.values || {}) },
    matches: { ...(secondary?.matches || {}), ...(primary?.matches || {}) },
    authoritativeFields: uniqueStrings([...(secondary?.authoritativeFields || []), ...(primary?.authoritativeFields || [])]),
  };
}

function dedicatedRatingMatch(source, apiPath, path, value, date, row) {
  const keys = [path, path.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())];
  return { source, apiPath, path, value, date, authoritative: true, ...rowProvenance(row, keys) };
}

function dmDailyRatingWindow(asOfDate = "") {
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(asOfDate) ? asOfDate : chinaDate(new Date());
  const parsed = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return {};
  parsed.setUTCDate(parsed.getUTCDate() - 29);
  return { startDate: parsed.toISOString().slice(0, 10), endDate };
}

function latestDmRatingRow(rows = [], asOfDate = "", predicate = () => true) {
  const cutoff = /^\d{4}-\d{2}-\d{2}$/.test(asOfDate) ? asOfDate : "";
  return (rows || [])
    .map((row, index) => ({ row, index, date: dmRatingDate(row) }))
    .filter(({ row, date }) => predicate(row) && (!cutoff || !date || date <= cutoff))
    .sort((left, right) => right.date.localeCompare(left.date) || left.index - right.index)[0]?.row || null;
}

function dmRatingDate(row = {}) {
  return pickFirstDateString(row, ["rating_date", "ratingDate"]);
}

function dmCompanyRatingRowMatches(row, normalized) {
  const societyCode = String(normalized?.societyCode || "").trim().toUpperCase();
  if (societyCode) {
    return String(pickFirstString(row, ["society_code", "societyCode"])).trim().toUpperCase() === societyCode;
  }
  const issuerName = String(normalized?.issuerName || "").trim();
  const rowName = pickFirstString(row, ["com_chi_name", "comChiName"]);
  if (!issuerName || !rowName) return false;
  return Boolean(findIssuerByIdentity(issuerName, [{ legalName: rowName }]));
}

function dmBondRatingRowMatches(row, normalized) {
  if (normalized?.securityId) return rowMatchesSecurityId(row, normalized.securityId);
  return Boolean(normalized?.shortName && rowMatchesShortName(row, normalized.shortName));
}

function dmDedicatedRatingError(error) {
  const message = String(error?.message || "");
  if (error?.code === 'qb_rate_limited' || Number(error?.status) === 429 && /^QB\b/i.test(message)) return "QB 接口限流（429）";
  const qbHttp = message.match(/QB HTTP\s+(\d+)/i);
  if (qbHttp) return `QB HTTP ${qbHttp[1]}`;
  if (/^QB\b/i.test(message) || String(error?.code || '').startsWith('qb_')) return "QB 评级接口请求失败";
  const http = message.match(/DM HTTP\s+(\d+)/i);
  if (http) return `DM HTTP ${http[1]}`;
  const api = message.match(/DM API\s+([^:\s]+)/i);
  if (api) return `DM API ${api[1]}`;
  return "评级接口请求失败";
}

function externalDmRating(row, { requireInstitution = false } = {}) {
  if (!row) return null;
  const ratingText = pickFirstString(row, ["rating"]);
  const rating = parseRatingWithAgency(ratingText).rating;
  const institution = normalizeRatingAgencyName(pickFirstString(row, ["rating_institution_short_name", "ratingInstitutionShortName"]));
  const dataSource = pickFirstString(row, ["data_source", "dataSource"]);
  if (!rating || requireInstitution && !institution) return null;
  if (/(?:^|[^A-Z])PCA(?:[^A-Z]|$)|YY|评分|score/i.test(`${dataSource} ${institution}`)) return null;
  return {
    rating,
    institution,
    date: dmRatingDate(row),
    outlook: pickFirstString(row, ["rating_outlook", "ratingOutlook"]),
  };
}

function dmImpliedRatingValues(row = {}) {
  const cbRating = normalizeImpliedRating(pickFirstString(row, ["cb_implied_rating", "cbImpliedRating"]));
  const csRating = normalizeImpliedRating(pickFirstString(row, ["cs_implied_rating", "csImpliedRating"]));
  return {
    cbRating,
    csRating,
    rating: cbRating || csRating,
    basis: cbRating ? "中债" : csRating ? "中证" : "",
    field: cbRating ? "cb_implied_rating" : csRating ? "cs_implied_rating" : "",
    date: dmRatingDate(row),
  };
}

function dmRowHasDefaultRate(row = {}) {
  return [
    "cb_remaining_tenor_year", "cbRemainingTenorYear",
    "cb_implied_default_rate", "cbImpliedDefaultRate",
    "cb_one_year_implied_default_rate", "cbOneYearImpliedDefaultRate",
    "cs_one_year_implied_default_rate", "csOneYearImpliedDefaultRate",
    "yy_default_rate", "yyDefaultRate",
  ].some((key) => Number.isFinite(numberFromRow(row, [key])));
}

function extractRatingsFromDmSources(sources, { includeImplied = true } = {}) {
  const values = {};
  const matches = {};
  for (const source of sources) {
    for (const row of rowsFromDm(source.rows)) {
      for (const item of flattenDmValues(row).sort((a, b) => impliedRatingFieldRank(a.key) - impliedRatingFieldRank(b.key))) {
        const previousMatches = new Set(Object.keys(matches));
        applyRatingCandidate(values, matches, item, source.name, { includeImplied });
        for (const field of Object.keys(matches)) if (!previousMatches.has(field)) Object.assign(matches[field], rowProvenance(row, [item.key]));
        if (ratingsComplete(values, { includeImplied })) return { values, matches };
      }
    }
  }
  return { values, matches };
}

function flattenDmValues(value, path = "") {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => flattenDmValues(item, path ? `${path}[${index}]` : `[${index}]`));
  }
  if (value && typeof value === "object") {
    return Object.entries(value).filter(([key]) => !key.startsWith('_')).flatMap(([key, child]) => flattenDmValues(child, path ? `${path}.${key}` : key));
  }
  return [{ key: path.split(".").pop() || path, path, value }];
}

function applyRatingCandidate(values, matches, item, source, { includeImplied = true } = {}) {
  const keyText = String(item.key || "");
  const path = item.path || keyText;
  const valueText = String(item.value ?? "").trim();
  if (!valueText) return;

  const ratingWithAgency = parseRatingWithAgency(valueText);
  if (!values.subjectRating && ratingWithAgency.rating && ratingKeyMatches(keyText, "subject")) {
    values.subjectRating = ratingWithAgency.rating;
    matches.subjectRating = { source, path, value: valueText };
  }
  if (!values.ratingAgency && ratingWithAgency.agency && ratingKeyMatches(keyText, "subject")) {
    values.ratingAgency = ratingWithAgency.agency;
    matches.ratingAgency = { source, path, value: valueText };
  }
  if (!values.ratingAgency && ratingKeyMatches(keyText, "agency") && !ratingValuePattern().test(valueText)) {
    values.ratingAgency = normalizeRatingAgencyName(valueText);
    matches.ratingAgency = { source, path, value: valueText };
  }
  if (includeImplied && !values.impliedRating && normalizeImpliedRating(valueText) && ratingKeyMatches(keyText, "implied")) {
    values.impliedRating = normalizeImpliedRating(valueText);
    matches.impliedRating = { source, path, value: valueText };
  }
}

function ratingKeyMatches(key, kind) {
  if (kind === "implied") return Number.isFinite(impliedRatingFieldRank(key));
  const text = String(key || "");
  const patterns = {
    subject: [
      /subject.*rating/i,
      /issuer.*rating/i,
      /main.*rating/i,
      /credit.*rating/i,
      /rating.*level/i,
      /主体.*评/i,
      /发行人.*评/i,
      /信用.*评/i,
    ],
    agency: [
      /rating.*agency/i,
      /agency/i,
      /rating.*(?:org|inst)/i,
      /(?:org|inst).*rating/i,
      /评.*机构/i,
      /评级.*公司/i,
    ],
  }[kind] || [];
  return patterns.some((pattern) => pattern.test(text));
}

function parseRatingWithAgency(value) {
  const text = String(value || "").trim();
  const match = text.match(/(?:^|[^A-Z0-9])(AAA|AA\+|AA\(2\)|AA-|AA|A\+|A-|A|BBB\+|BBB-|BBB|BB\+|BB-|BB|B\+|B-|B)(?=$|[^A-Z0-9])(?:\s*[\(（]\s*([^)）]+?)\s*[\)）])?/i);
  return {
    rating: match?.[1]?.toUpperCase() || "",
    agency: normalizeRatingAgencyName(match?.[2]?.trim() || ""),
  };
}

function ratingValuePattern() {
  return /^(?:AAA|AA\+|AA\(2\)|AA-|AA|A\+|A-|A|BBB\+|BBB-|BBB|BB\+|BB-|BB|B\+|B-|B)$/i;
}

function ratingsComplete(value, { includeImplied = true } = {}) {
  return Boolean(value?.subjectRating && value?.ratingAgency && (!includeImplied || value?.impliedRating));
}

function applyDmRatingDiscovery(normalized, discovery) {
  const values = discovery?.values || {};
  const next = { ...normalized };
  const ratingSource = { ...(next.ratingSource || {}) };
  const issuerPeerFields = new Set(["impliedRating", "impliedRatingBasis", "impliedRatingAsOf", "cbImpliedRating", "csImpliedRating"]);
  for (const [field, value] of Object.entries(values)) {
    if (field === "absTrancheRatings" && value && typeof value === "object") {
      next.absTrancheRatings = { ...(next.absTrancheRatings || {}), ...value };
      continue;
    }
    const family = field.startsWith('subjectRating') || field === 'ratingAgency' ? 'subjectRating'
      : field.startsWith('bondRating') ? 'bondRating' : issuerPeerFields.has(field) ? 'impliedRating' : 'defaultRateAsOf';
    const match = discovery?.matches?.[field] || discovery?.matches?.[family];
    const qb = /QB/.test(match?.provider || '');
    const existingFamilySource = next.ratingSource?.[family] || next.fieldSource?.[family] || '';
    // A secondary provider cannot replace an already available DM rating or
    // attach its date/outlook to a different retained rating.
    if (qb && next[family] && !/^qb|QB/.test(existingFamilySource)) {
      if (field === family || next[family] !== values[family] || (next[field] !== '' && next[field] !== null && next[field] !== undefined)) continue;
    }
    const authoritative = (discovery?.authoritativeFields || []).includes(field)
      || Boolean(discovery?.matches?.[field]?.authoritative);
    if (value !== null && value !== undefined && value !== "" && (authoritative || !next[field])) {
      next[field] = value;
      ratingSource[field] = discovery?.peerImpliedRating?.status === "filled" && issuerPeerFields.has(field)
        ? qb ? 'qb-issuer-peer' : "dm-issuer-peer"
        : qb ? authoritative ? 'qb-rating-api' : 'qb-discovery' : authoritative ? "dm-rating-api" : "dm-discovery";
      if (next.fieldSource?.[field] || qb) next.fieldSource = { ...(next.fieldSource || {}), [field]: qb ? match.provider : 'DM' };
      if (qb && match.providerInfo) next.ratingProviderInfo = { ...(next.ratingProviderInfo || {}), [field]: match.providerInfo };
    }
  }
  if (Object.keys(ratingSource).length) next.ratingSource = ratingSource;
  return next;
}

function applyWindImpliedRating(normalized, windResult, enabled) {
  if (!enabled || normalized?.impliedRating) return normalized;
  const next = { ...normalized };
  const ratingSource = { ...(next.ratingSource || {}) };
  if (windResult?.status === "ok" && windResult.rating) {
    next.impliedRating = String(windResult.rating).trim().toUpperCase();
    next.impliedRatingAsOf = String(windResult.asOf || "").trim();
    ratingSource.impliedRating = "wind-analytics";
  }
  if (Object.keys(ratingSource).length) next.ratingSource = ratingSource;
  else delete next.ratingSource;
  return next;
}

async function readD1AppState(db, userId = "admin") {
  if (!db) return null;
  try {
    const row = await readStoredStateRow(db, "current", [userId]);
    if (row) return row.data;
  } catch (error) {
    if (!/no such table:\s*user_app_state\b/i.test(String(error?.message || error))) throw error;
  }
  try {
    const row = await readStoredStateRow(db, "legacy", []);
    return row ? row.data : null;
  } catch (error) {
    if (/no such table:\s*app_state\b/i.test(String(error?.message || error))) return null;
    throw error;
  }
}

function lookupIssuerRatingFallback(data, normalized) {
  if (!data) return null;
  if (normalized?.subjectRating && normalized?.ratingAgency && normalized?.impliedRating) return null;
  const issuers = Array.isArray(data?.issuers) ? data.issuers : [];
  const issuer = matchIssuerForRating(normalized, issuers);
  if (issuer) return issuer;
  const projects = Array.isArray(data?.projects) ? data.projects : [];
  return matchProjectForRating(normalized, projects);
}

function lookupIssuerIdentityFallback(data, normalized, query) {
  if (!data || normalized?.issuerName) return null;
  const queryNames = uniqueStrings([
    query?.shortName,
    query?.fullName,
    normalized?.shortName,
    normalized?.fullName,
  ]).flatMap((value) => splitCombinedShortNames(value));
  const normalizedNames = uniqueStrings(queryNames.map(normalizeLookupName));
  const families = uniqueStrings(queryNames.map(issueShortNameFamily));
  const seriesKeys = uniqueStrings(queryNames.map(issueShortNameSeriesKey));
  const candidates = [];

  for (const project of Array.isArray(data?.projects) ? data.projects : []) {
    const legalName = String(project?.issuerName || "").trim();
    if (!legalName) continue;
    let bestMatch = null;
    for (const entry of projectIssueEntries(project)) {
      const entryName = normalizeLookupName(entry.shortName);
      let score = 0;
      let matchType = "";
      if (entryName && normalizedNames.includes(entryName)) {
        score = 140;
        matchType = "exact-short-name";
      } else {
        const seriesKey = issueShortNameSeriesKey(entry.shortName);
        if (seriesKey && seriesKeys.includes(seriesKey)) {
          score = 110;
          matchType = "same-series";
        } else if (specificShortNameFamilyMatches(issueShortNameFamily(entry.shortName), families)) {
          score = 90;
          matchType = "same-short-name-family";
        }
      }
      if (score > (bestMatch?.score || 0)) {
        bestMatch = { score, matchType, matchedBy: entry.shortName || project.shortName || "" };
      }
    }
    if (bestMatch) candidates.push({ project, legalName, ...bestMatch });
  }

  candidates.sort((left, right) => right.score - left.score);
  const best = candidates[0];
  if (!best || best.score < 90) return null;
  const tiedIssuerNames = uniqueStrings(
    candidates
      .filter((candidate) => candidate.score === best.score)
      .map((candidate) => normalizeIssuerMatchText(candidate.legalName)),
  );
  if (tiedIssuerNames.length !== 1) return null;
  return {
    legalName: best.legalName,
    matchedBy: best.matchedBy,
    matchedTarget: query?.shortName || query?.fullName || normalized?.shortName || "",
    matchedRecordType: best.matchType,
    confidence: best.score,
    source: "cloud-project-index",
  };
}

function matchProjectForRating(normalized, projects) {
  const querySecurityId = normalizeSecurityId(normalized?.securityId);
  const queryNames = uniqueStrings([normalized?.shortName, normalized?.fullName])
    .map((value) => ({ raw: value, normalized: normalizeIssuerMatchText(value) }));
  const issuerTargets = uniqueStrings([normalized?.issuerName, normalized?.fullName])
    .map((value) => ({ raw: value, normalized: normalizeIssuerMatchText(value) }));

  let best = null;
  for (const project of projects) {
    if (String(normalized?.issuerName || "").trim()
      && !findIssuerByIdentity(normalized.issuerName, [{ legalName: project.issuerName }])) continue;
    const ratingFields = projectRatingFields(project);
    if (!projectHasAnyRating(ratingFields)) continue;
    const codeScore = querySecurityId && projectSecurityIds(project).some((value) => securityIdMatches(value, querySecurityId)) ? 120 : 0;
    const nameScore = projectShortNames(project).reduce((score, name) => {
      const normalizedName = normalizeIssuerMatchText(name);
      const matched = queryNames.reduce((innerScore, target) => Math.max(innerScore, issuerMatchScore(normalizedName, target.normalized)), 0);
      return Math.max(score, matched);
    }, 0);
    const issuerScore = uniqueStrings([project.issuerName]).reduce((score, name) => {
      const normalizedName = normalizeIssuerMatchText(name);
      const matched = issuerTargets.reduce((innerScore, target) => Math.max(innerScore, issuerMatchScore(normalizedName, target.normalized)), 0);
      return Math.max(score, matched);
    }, 0);
    const score = Math.max(codeScore, nameScore, issuerScore > 0 ? issuerScore - 20 : 0);
    if (score > (best?.score || 0)) best = { project, ratingFields, score };
  }

  if (!best?.project || best.score < 80) return null;
  return {
    subjectRating: best.ratingFields.subjectRating || "",
    ratingAgency: normalizeRatingAgencyName(best.ratingFields.ratingAgency),
    hiddenRating: best.ratingFields.hiddenRating || "",
    legalName: best.project.issuerName || "",
    matchedBy: best.project.shortName || "",
    matchedTarget: normalized?.shortName || normalized?.securityId || "",
    matchedRecordType: "project",
  };
}

function projectHasAnyRating(project) {
  return Boolean(project?.subjectRating || project?.ratingAgency || project?.hiddenRating || project?.impliedRating);
}

function projectRatingFields(project) {
  const parsed = parseProjectRatingText(`${project?.sourceText || ""}\n${project?.opinion || ""}\n${project?.notes || ""}`);
  return {
    subjectRating: String(project?.subjectRating || parsed.subjectRating || "").trim().toUpperCase(),
    ratingAgency: normalizeRatingAgencyName(project?.ratingAgency || parsed.ratingAgency),
    hiddenRating: String(project?.hiddenRating || project?.impliedRating || parsed.hiddenRating || "").trim().toUpperCase(),
  };
}

function parseProjectRatingText(text = "") {
  const value = String(text || "");
  const ratingPattern = "(AAA|AA\\+|AA\\(2\\)|AA-|AA|A\\+|A-|A|BBB\\+|BBB-|BBB|BB\\+|BB-|BB|B\\+|B-|B)";
  const compact = value.match(new RegExp(`${ratingPattern}\\s*[（(]\\s*([^）)\\n]+?)\\s*[）)]\\s*[/／]\\s*隐含\\s*${ratingPattern}`, "i"));
  if (compact) {
    return {
      subjectRating: compact[1].toUpperCase(),
      ratingAgency: normalizeRatingAgencyName(compact[2]),
      hiddenRating: compact[3].toUpperCase(),
    };
  }
  const subject = value.match(new RegExp(`主体(?:信用)?评级(?:为|[:：\\s])*${ratingPattern}(?:\\s*[（(]\\s*([^）)\\n]+?)\\s*[）)])?`, "i"));
  const agency = value.match(/评级机构(?:为|[:：\s])*([^\s,，;；/／。]+)/);
  const hidden = value.match(new RegExp(`(?:隐含|市场隐含评级)(?:评级)?(?:为|[:：\\s])*${ratingPattern}`, "i"));
  return {
    subjectRating: subject?.[1]?.toUpperCase() || "",
    ratingAgency: normalizeRatingAgencyName(subject?.[2]?.trim() || agency?.[1]?.trim() || ""),
    hiddenRating: hidden?.[1]?.toUpperCase() || "",
  };
}

function projectSecurityIds(project) {
  return uniqueStrings([
    project?.securityId,
    project?.security_id,
    project?.bondCode,
    project?.code,
    ...(project?.tranches || []).flatMap((tranche) => [tranche.securityId, tranche.security_id, tranche.bondCode, tranche.code]),
  ]);
}

function projectShortNames(project) {
  return uniqueStrings([
    project?.shortName,
    ...(project?.shortNames || []),
    ...(project?.tranches || []).map((tranche) => tranche.shortName),
  ]);
}

function matchIssuerForRating(normalized, issuers) {
  const issuerName = String(normalized?.issuerName || "").trim();
  const societyCode = String(normalized?.societyCode || "").trim();
  if (issuerName || societyCode) {
    const issuer = findIssuerByIdentity(issuerName, issuers, { societyCode });
    return issuer ? {
      ...issuer,
      matchedBy: issuerName || societyCode,
      matchedTarget: issuerName || societyCode,
      matchedRecordType: "issuer",
    } : null;
  }
  const targets = uniqueStrings([
    normalized?.issuerName,
    normalized?.fullName,
    normalized?.shortName,
  ]).map((value) => ({ raw: value, normalized: normalizeIssuerMatchText(value) }));

  let best = null;
  for (const issuer of issuers) {
    const names = uniqueStrings([issuer?.legalName, ...(issuer?.aliases || [])]);
    for (const name of names) {
      const normalizedName = normalizeIssuerMatchText(name);
      if (!normalizedName) continue;
      for (const target of targets) {
        const score = issuerMatchScore(normalizedName, target.normalized);
        if (score > (best?.score || 0)) best = { issuer, matchedBy: name, matchedTarget: target.raw, score };
      }
    }
  }
  return best?.issuer && best.score >= 100
    ? { ...best.issuer, matchedBy: best.matchedBy, matchedTarget: best.matchedTarget, matchedRecordType: "issuer" }
    : null;
}

function issuerMatchScore(name, target) {
  if (!name || !target) return 0;
  if (name === target) return 100 + name.length;
  if (name.length >= 4 && target.includes(name)) return 80 + name.length;
  if (target.length >= 4 && name.includes(target)) return 60 + target.length;
  const coreName = issuerCoreMatchText(name);
  const coreTarget = issuerCoreMatchText(target);
  if (coreName && coreTarget) {
    if (coreName === coreTarget) return 90 + coreName.length;
    if (coreName.length >= 4 && coreTarget.includes(coreName)) return 70 + coreName.length;
    if (coreTarget.length >= 4 && coreName.includes(coreTarget)) return 50 + coreTarget.length;
  }
  return 0;
}

function normalizeIssuerMatchText(value = "") {
  return String(value || "")
    .replace(/\s+/g, "")
    .replace(/[()（）【】\[\]{}]/g, "")
    .toUpperCase();
}

function issuerCoreMatchText(value = "") {
  let text = normalizeIssuerMatchText(value);
  const suffixes = [
    "股份有限公司",
    "有限责任公司",
    "责任有限公司",
    "集团有限公司",
    "有限公司",
    "股份公司",
    "集团公司",
    "控股公司",
    "公司",
  ];
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of suffixes) {
      if (text.endsWith(suffix) && text.length - suffix.length >= 4) {
        text = text.slice(0, -suffix.length);
        changed = true;
      }
    }
  }
  return text;
}

function applyIssuerRatingFallback(normalized, issuer) {
  if (!issuer) return normalized;
  const next = { ...normalized };
  const fieldSource = { ...(next.fieldSource || {}) };
  const ratingSource = { ...(next.ratingSource || {}) };
  if (
    issuer.matchedRecordType === "issuer"
    && issuer.legalName
    && (!next.issuerName || fieldSource.issuerName === "cloud-project-index")
  ) {
    next.issuerName = String(issuer.legalName).trim();
    fieldSource.issuerName = "issuer-db";
  }
  if (!next.subjectRating && issuer.subjectRating) {
    next.subjectRating = String(issuer.subjectRating).trim().toUpperCase();
    ratingSource.subjectRating = "issuer-db";
  }
  if (!next.ratingAgency && issuer.ratingAgency) {
    next.ratingAgency = normalizeRatingAgencyName(issuer.ratingAgency);
    ratingSource.ratingAgency = "issuer-db";
  }
  if (!next.impliedRating && issuer.hiddenRating) {
    next.impliedRating = String(issuer.hiddenRating).trim().toUpperCase();
    ratingSource.impliedRating = "issuer-db";
  }
  if (Object.keys(fieldSource).length) next.fieldSource = fieldSource;
  if (Object.keys(ratingSource).length) next.ratingSource = ratingSource;
  return next;
}

function applyIssuerIdentityFallback(normalized, issuerIdentity) {
  if (!issuerIdentity?.legalName || normalized?.issuerName) return normalized;
  return {
    ...normalized,
    issuerName: String(issuerIdentity.legalName).trim(),
    fieldSource: {
      ...(normalized?.fieldSource || {}),
      issuerName: issuerIdentity.source || "cloud-project-index",
    },
  };
}

function lookupIssueGroup(data, normalized, query, primary, basic, extraRows = []) {
  const dmGroup = buildIssueGroupFromDmRows(normalized, query, primary, basic, extraRows);
  let dbGroup = null;
  if (data) {
    const projects = Array.isArray(data?.projects) ? data.projects : [];
    dbGroup = buildIssueGroupFromProjects(normalized, query, projects);
  }
  const group = dmGroup
    ? mergeIssueGroups(dmGroup, dbGroup, { includeUnmatchedSecondary: false }) || dmGroup
    : dbGroup;
  const annotatedGroup = validateIssueGroup(annotateIssueGroupReallocationTargets(group), normalized, query);
  return shouldExposeIssueGroup(annotatedGroup, query, normalized) ? annotatedGroup : null;
}

function applyNormalizedBondRatingToIssueGroup(group, normalized) {
  if (!group?.tranches?.length) return group;
  const trancheMap = normalized?.absTrancheRatings || {};
  const hasMap = Object.keys(trancheMap).length > 0;
  if (!normalized?.bondRating && !hasMap) return group;
  const target = { shortName: normalized.shortName || "", securityId: normalized.securityId || "" };
  return {
    ...group,
    tranches: group.tranches.map((tranche) => {
      const mapped = hasMap
        ? (trancheMap[normalizeSecurityId(tranche.securityId)] || trancheMap[normalizeLookupName(tranche.shortName)] || null)
        : null;
      if (mapped?.debtRating) {
        return {
          ...tranche,
          debtRating: mapped.debtRating,
          debtRatingAgency: mapped.debtRatingAgency || tranche.debtRatingAgency || "",
        };
      }
      return normalized?.bondRating && issueTranchesMatch(tranche, target)
        ? {
            ...tranche,
            debtRating: normalized.bondRating,
            debtRatingAgency: normalized.bondRatingAgency || tranche.debtRatingAgency || "",
          }
        : tranche;
    }),
  };
}

function buildIssueGroupFromProjects(normalized, query, projects) {
  const targets = issueGroupTargets(normalized, query);
  let best = null;
  for (const project of projects || []) {
    const entries = projectIssueEntries(project);
    if (!entries.length) continue;
    const score = projectIssueGroupScore(project, entries, targets);
    if (score >= 90 && score > (best?.score || 0)) {
      const group = validateIssueGroup(annotateIssueGroupReallocationTargets(issueGroupFromProject(project, entries, targets, score)), normalized, query);
      if (group) best = { group, score };
    }
  }
  if (!best || best.score < 90) return null;
  const group = best.group;
  return group?.tranches?.length ? group : null;
}

function projectIssueGroupScore(project, entries, targets) {
  let score = 0;
  const projectIssuer = normalizeIssuerMatchText(project?.issuerName || "");
  const issuerScore = targets.issuerTargets.reduce((maxScore, target) =>
    Math.max(maxScore, issuerMatchScore(projectIssuer, normalizeIssuerMatchText(target))), 0);
  if (projectIssuer && targets.issuerTargets.length && issuerScore < 80) return 0;
  for (const entry of entries) {
    const entrySecurityId = normalizeSecurityId(entry.securityId);
    if (entrySecurityId && targets.securityIds.length && !targets.securityIds.some(target => sameSecurityCode(entrySecurityId, target))) continue;
    if (entrySecurityId && targets.securityIds.some((target) => securityIdMatches(entrySecurityId, target))) score = Math.max(score, 160);
    const entryName = normalizeLookupName(entry.shortName);
    if (entryName && targets.names.some((target) => normalizeLookupName(target) === entryName)) score = Math.max(score, 140);
    const entrySeriesKey = issueShortNameSeriesKey(entry.shortName);
    if (entrySeriesKey && targets.seriesKeys.includes(entrySeriesKey) && issuerScore >= 80) score = Math.max(score, 95);
  }
  // Historical opinion/source prose is not bond identity. A reused full name
  // there must never attach an older project's tranches to the queried bond.
  return score;
}

function specificShortNameFamilyMatches(entryFamily, targetFamilies = []) {
  const family = normalizeLookupName(entryFamily);
  if (!family || !targetFamilies.map(normalizeLookupName).includes(family)) return false;
  const body = family.replace(/^\d{2}/, "");
  if (body.length < 2) return false;
  return /[\u4e00-\u9fff]/.test(body) || /[A-Z]{2,}/i.test(body);
}

function issueGroupFromProject(project, entries, targets, score) {
  const finalEntries = sortIssueEntries(collapseCancelledReissueEntries(entries)).map((entry) => ({
    ...entry,
    isQueriedInput: entryMatchesTargets(entry, targets.inputNames, targets.inputSecurityIds),
    isDmMatched: entryMatchesTargets(entry, targets.normalizedNames, targets.normalizedSecurityIds),
  }));
  const groupHasIssued = finalEntries.some((entry) => entryHasIssuedFields(entry));
  const projectResultConfirmed = Boolean(project?.resultConfirmed);
  const tranches = finalEntries.map((entry, index) => {
    const status = inferIssueTrancheStatus(entry, { groupHasIssued, projectResultConfirmed });
    return cleanIssueTranche({
      shortName: entry.shortName || `${project?.shortName || "品种"}-${index + 1}`,
      securityId: entry.securityId || "",
      fullName: entry.fullName || "",
      issuerName: project?.issuerName || "",
      subscribeDate: entry.subscribeDate || project?.cutoffAt?.slice(0, 10) || "",
      tenor: entry.durationText || "",
      planScale: entry.planScale,
      actualScale: entry.actualScale,
      inquiryRange: formatIssueGroupRange(entry.inquiryLow, entry.inquiryHigh),
      couponRate: entry.couponRate,
      status,
      statusReason: issueTrancheStatusReason(status),
      reallocationTargetShortName: entry.reallocationTargetShortName,
      reallocationTargetSecurityId: entry.reallocationTargetSecurityId,
      source: "cloud-db",
      isQueriedInput: entry.isQueriedInput,
      isDmMatched: entry.isDmMatched,
    });
  });
  return {
    groupId: project?.id || issueGroupIdFromParts(project?.issuerName, project?.shortName),
    source: "cloud-db",
    confidence: Math.min(99, Math.max(90, score)),
    issuerName: project?.issuerName || "",
    issueName: project?.shortName || "",
    subscribeDate: project?.cutoffAt?.slice(0, 10) || "",
    venue: project?.venue || "",
    leadUnderwriter: project?.leadUnderwriter || "",
    queriedInput: targets.inputNames[0] || targets.inputSecurityIds[0] || "",
    tranches,
  };
}

function buildIssueGroupFromDmRows(normalized, query, primary, basic, extraRows = []) {
  const rows = uniqueRowsByKey([
    ...rowsFromDm(primary?.raw),
    ...rowsFromDm(basic?.raw),
    ...(Array.isArray(extraRows) ? extraRows : []),
  ]);
  if (!rows.length) return null;
  if (normalized?.isAbs || normalized?.absInfo) {
    const absGroup = buildAbsIssueGroupFromDmRows(normalized, query, rows);
    if (absGroup) return absGroup;
  }
  const targets = issueGroupTargets(normalized, query);
  const issuerTarget = normalizeIssuerMatchText(normalized?.issuerName || "");
  const anchorDate = normalized?.subscribeDate || normalized?.issueStartDate || "";
  const anchorRef = {
    ...normalized,
    subscribeDate: anchorDate,
    issueStartDate: normalized?.issueStartDate || "",
  };
  const targetNames = targets.names.flatMap(splitCombinedShortNames);
  const candidates = rows.filter((row) => {
    const rowNames = rowShortNames(row);
    const entry = dmRowIssueEntry(row);
    const rowNameMatch = rowNames.map((name) => issueNameGroupMatchType(name, targets)).find(Boolean);
    const rowSameIssuance = sameIssuance(entry, anchorRef);
    if (!rowNameMatch && !(rowSameIssuance && Boolean(entry.fullName && anchorRef.fullName))) return false;
    const rowIssuer = normalizeIssuerMatchText(pickFirstString(row, ["issuer_full_name", "issuerFullName", "issuer_name", "issuerName"]));
    const issuerMatched = Boolean(issuerTarget && rowIssuer && issuerMatchScore(rowIssuer, issuerTarget) >= 90);
    if (rowNameMatch === "series" && !issuerMatched) return false;
    if (issuerTarget && rowIssuer && issuerMatchScore(rowIssuer, issuerTarget) < 90) return false;
    const rowDate = entry.subscribeDate;
    const rowSameSeries = rowNames.some((name) => targetNames.some((target) =>
      sameTrancheSeries(name, target) || normalizeLookupName(name) === normalizeLookupName(target)));
    const datesCompatible = compatibleIssuanceDates(anchorDate, rowDate, { sameSeries: rowSameSeries })
      || Boolean(anchorRef.issueStartDate && entry.issueStartDate && anchorRef.issueStartDate === entry.issueStartDate);
    if (!datesCompatible) return false;
    const exactBond = rowSecurityIds(row).some((id) => targets.securityIds.some((target) => securityIdMatches(id, target)))
      || rowNames.some((name) => targetNames.some((target) => normalizeLookupName(name) === normalizeLookupName(target)));
    // Exchange serials such as 03/04/05 share a name family, not necessarily
    // an issuance. A missing date must not turn previous issues into siblings.
    const sameNumberedTranche = rowNames.some((name) => {
      const key = issueShortNameSeriesKey(name);
      if (key && targets.seriesKeys.includes(key)) return true;
      const base = normalizeLookupName(name).replace(/(\d)[A-Z]$/i, '$1');
      return targetNames.some((target) => base === normalizeLookupName(target).replace(/(\d)[A-Z]$/i, '$1'));
    });
    if (!exactBond && !sameNumberedTranche && !rowSameIssuance) return false;
    if (rowNames.some(name => normalizeLookupName(name) === normalizeLookupName(normalized.shortName))
      && normalized.securityId && rowSecurityIds(row).length
      && !rowSecurityIds(row).some(id => sameSecurityCode(id, normalized.securityId))) return false;
    return true;
  });
  const entries = sortIssueEntries(uniqueIssueEntries(collapseCancelledReissueEntries(
    candidates.map(dmRowIssueEntry).filter((entry) => entry.shortName || entry.securityId),
  )))
    .map((entry) => entryMatchesTargets(entry, targets.normalizedNames, targets.normalizedSecurityIds) && normalized?.durationText
      ? { ...entry, durationText: normalized.durationText }
      : entry);
  if (entries.length < 2) return null;
  return {
    groupId: issueGroupIdFromParts(normalized?.issuerName, entries[0]?.shortName || normalized?.shortName),
    source: "dm",
    confidence: 86,
    issuerName: normalized?.issuerName || "",
    issueName: issueShortNameFamily(entries[0]?.shortName || normalized?.shortName) || normalized?.shortName || "",
    subscribeDate: normalized?.subscribeDate || "",
    venue: normalized?.venue || "",
    leadUnderwriter: normalized?.leadUnderwriter || "",
    queriedInput: query?.shortName || query?.securityId || query?.fullName || "",
    tranches: entries.map((entry) => cleanIssueTranche({
      shortName: entry.shortName,
      securityId: entry.securityId,
      fullName: entry.fullName,
      issuerName: entry.issuerName,
      subscribeDate: entry.subscribeDate,
      issueStartDate: entry.issueStartDate,
      tenor: entry.durationText,
      planScale: entry.planScale,
      actualScale: entry.actualScale,
      inquiryRange: entry.inquiryRange,
      couponRate: entry.couponRate,
      status: inferIssueTrancheStatus(entry, { groupHasIssued: entries.some(entryHasIssuedFields), projectResultConfirmed: false }),
      statusReason: issueTrancheStatusReason(inferIssueTrancheStatus(entry, { groupHasIssued: entries.some(entryHasIssuedFields), projectResultConfirmed: false })),
      source: "dm",
      isQueriedInput: entryMatchesTargets(entry, targets.inputNames, targets.inputSecurityIds),
      isDmMatched: entryMatchesTargets(entry, targets.normalizedNames, targets.normalizedSecurityIds),
    })),
  };
}

function dmRowIssueEntry(row) {
  const planWan = numberFromRow(row, ["plan_issue_amount", "planIssueAmount"]);
  const actualWan = numberFromRow(row, ["actu_issue_amount", "actuIssueAmount", "actu_iss_amut", "actuIssAmut", "new_size", "newSize"]);
  const couponRate = numberFromRow(row, ["coupon_rate", "couponRate", "issue_rate", "issueRate", "winning_rate", "winningRate"]);
  const rawTenor = pickFirstString(row, ["bond_issue_tenor", "bondIssueTenor", "bond_matu", "bondMatu"]);
  const normalizedTenor = rawTenor ? (normalizeDmOptionTenor(rawTenor) || normalizeDmPlainTenor(rawTenor)) : "";
  return {
    shortName: pickFirstString(row, ["sec_short_name", "secShortName"]),
    securityId: pickFirstString(row, ["security_id", "securityId"]),
    fullName: pickFirstString(row, ["sec_full_name", "secFullName"]),
    issuerName: pickFirstString(row, ["issuer_full_name", "issuerFullName", "issuer_name", "issuerName"]),
    subscribeDate: pickFirstDateString(row, [
      "subscribe_date", "subscribeDate", "book_date", "bookDate",
      "issue_start_date", "issueStartDate", "iss_start_date", "issStartDate",
    ]),
    issueStartDate: pickFirstDateString(row, [
      "issue_start_date", "issueStartDate", "iss_start_date", "issStartDate",
    ]),
    durationText: normalizedTenor,
    planScale: Number.isFinite(planWan) ? round(planWan / 10000, 4) : null,
    actualScale: Number.isFinite(actualWan) ? round(actualWan / 10000, 4) : null,
    inquiryRange: normalizeInquiryRange(pickFirstString(row, ["subscribe_rate", "subscribeRate"])),
    couponRate,
    trancheLevel: extractAbsTrancheLevel(row),
    sharePct: numberFromRow(row, ["issue_ratio", "issueRatio", "scale_ratio", "scaleRatio", "tranche_ratio", "trancheRatio", "ratio", "shareRatio"]),
    expectedMaturityDate: pickAbsExpectedMaturityDate(row),
    debtRating: pickAbsDebtRating(row),
    debtRatingAgency: pickAbsDebtRatingAgency(row),
    isCancelledIssue: isExplicitlyCancelledIssueRow(row),
  };
}

function normalizeDmGuaranteeInfo({ primaryRows = [], basicRows = [] } = {}) {
  const primaryNames = dmGuarantorNames(primaryRows, ["gura_name", "guraName"]);
  const basicNames = dmGuarantorNames(basicRows, ["guarantor"]);
  const primaryKeys = new Set(primaryNames.map(normalizeIssuerMatchText));
  const basicKeys = new Set(basicNames.map(normalizeIssuerMatchText));
  const conflicts = primaryNames.length && basicNames.length
    && (primaryKeys.size !== basicKeys.size || [...primaryKeys].some((name) => !basicKeys.has(name)));
  const guarantors = uniqueStrings([...primaryNames, ...basicNames]).map((name) => ({
    name,
    subjectRating: "",
    ratingAgency: "",
    source: primaryKeys.has(normalizeIssuerMatchText(name)) ? "dm-primary" : "dm-basic",
  }));
  return {
    method: guarantors.length ? "不可撤销连带责任保证担保" : "",
    guarantors,
    rawText: uniqueStrings([
      ...primaryRows.map((row) => pickFirstString(row, ["gura_name", "guraName"])),
      ...basicRows.map((row) => pickFirstString(row, ["guarantor"])),
    ]).join("；"),
    source: primaryNames.length ? "dm-primary" : basicNames.length ? "dm-basic" : "",
    conflict: Boolean(conflicts),
    warnings: conflicts ? ["一级发行数据与债券基本信息的担保人口径不一致，请复核。"] : [],
  };
}

function dmGuarantorNames(rows = [], keys = []) {
  return uniqueStrings(rows.flatMap((row) => splitDmGuarantorNames(pickFirstString(row, keys))));
}

function splitDmGuarantorNames(value = "") {
  const text = String(value || "").trim();
  if (!text || /^(?:无|暂无|不适用|[-—/])$/u.test(text)) return [];
  return text
    .split(/\s*[、,，;；\n]+\s*/u)
    .map((name) => name.replace(/^由\s*/u, "").replace(/\s*提供.*$/u, "").trim())
    .filter((name) => name && !/^(?:无|暂无|不适用|[-—/])$/u.test(name));
}

async function lookupDmGuarantorRatings(dm, input = {}, { asOfDate = "" } = {}) {
  const guaranteeInfo = {
    method: String(input?.method || "").trim(),
    guarantors: Array.isArray(input?.guarantors) ? input.guarantors.map((item) => ({ ...item })) : [],
    rawText: String(input?.rawText || "").trim(),
    source: String(input?.source || "").trim(),
    conflict: Boolean(input?.conflict),
    warnings: Array.isArray(input?.warnings) ? [...input.warnings] : [],
  };
  const names = uniqueStrings(guaranteeInfo.guarantors.map((item) => item.name));
  if (!names.length) return { guaranteeInfo, sources: [], errors: [] };

  const batchResults = await Promise.all(chunk(names, 5).map(async (batch, index) => {
    const payload = { comChiNameList: batch };
    try {
      const raw = await dm.post(COMPANY_RATING_PATH, payload);
      return {
        source: { name: `guarantorCompanyRating${index + 1}`, path: COMPANY_RATING_PATH, raw, rows: rowsFromDm(raw) },
        error: null,
      };
    } catch (error) {
      return {
        source: null,
        error: {
          source: "guarantorCompanyRating",
          path: COMPANY_RATING_PATH,
          payloadKeys: Object.keys(payload),
          error: dmDedicatedRatingError(error),
        },
      };
    }
  }));
  const sources = batchResults.map((item) => item.source).filter(Boolean);
  const errors = batchResults.map((item) => item.error).filter(Boolean);

  const ratingRows = sources.flatMap((source) => source.rows || []);
  guaranteeInfo.guarantors = guaranteeInfo.guarantors.map((guarantor) => {
    const targetName = String(guarantor?.name || "").trim();
    const row = latestDmRatingRow(ratingRows, asOfDate, (candidate) => {
      const candidateName = pickFirstString(candidate, ["com_chi_name", "comChiName"]);
      return Boolean(targetName && candidateName && findIssuerByIdentity(targetName, [{ legalName: candidateName }]))
        && Boolean(externalDmRating(candidate, { requireInstitution: true }));
    });
    const rating = externalDmRating(row, { requireInstitution: true });
    return rating ? {
      ...guarantor,
      subjectRating: rating.rating,
      ratingAgency: rating.institution,
      ratingAsOf: rating.date,
      ratingSource: fieldProvider(row, ['rating']) === 'DM' ? "dm-company-rating" : 'qb-company-rating',
      ...rowProvenance(row, ['rating', 'ratingInstitutionShortName', 'rating_institution_short_name']),
    } : guarantor;
  });
  return { guaranteeInfo, sources, errors };
}

function guaranteeDiagnostic(discovery = {}) {
  const info = discovery.guaranteeInfo || {};
  return {
    source: info.source || "",
    conflict: Boolean(info.conflict),
    guarantorCount: Array.isArray(info.guarantors) ? info.guarantors.length : 0,
    ratedGuarantorCount: Array.isArray(info.guarantors)
      ? info.guarantors.filter((item) => item.subjectRating && item.ratingAgency).length
      : 0,
    warnings: Array.isArray(info.warnings) ? info.warnings : [],
    errors: Array.isArray(discovery.errors) ? discovery.errors : [],
  };
}

function pickAbsExpectedMaturityDate(row = {}) {
  const direct = pickFirstDateString(row, [
    "expected_maturity_date", "expectedMaturityDate",
    "exp_matu_date", "expMatuDate",
    "expected_due_date", "expectedDueDate",
    "expected_end_date", "expectedEndDate",
    "pre_maturity_date", "preMaturityDate",
    "plan_maturity_date", "planMaturityDate",
    "est_maturity_date", "estMaturityDate",
    "pln_pay_date", "plnPayDate", "pln_pay_dt",
    "matu_pay_date", "matuPayDate",
    "maturity_date", "maturityDate",
    "due_date", "dueDate",
    "expire_date", "expireDate",
    "end_date", "endDate",
  ]);
  if (direct) return direct;
  for (const item of flattenDmValues(row)) {
    const key = String(item.key || "");
    if (!/(expected|expect|exp|pre|plan|maturity|matu|due|expire|兑付|到期|预期)/i.test(key)) continue;
    const text = formatDmDate(item.value);
    if (/\d{4}-\d{2}-\d{2}/.test(text)) return text;
  }
  return "";
}

function absTrancheSeniorityRank(entry = {}) {
  const level = String(entry.trancheLevel || entry.className || "").trim().toUpperCase();
  const shortName = String(entry.shortName || "").trim().toUpperCase();
  if (/次级|劣后/.test(level) || /(?:次级?|劣后?|SUB)$/i.test(shortName)) return [900, 0, shortName];
  if (/夹层/.test(level) || /夹层/i.test(shortName)) return [400, 0, shortName];
  const explicit = level.match(/优先([ABC])(\d+)?级?/) || shortName.match(/\d([ABC])(\d+)?$/);
  if (explicit) {
    const letterRank = explicit[1] === "A" ? 100 : explicit[1] === "B" ? 200 : 300;
    const numRank = explicit[2] ? Number(explicit[2]) : 0;
    return [letterRank, numRank, shortName];
  }
  if (/优先/.test(level)) return [390, 0, shortName];
  return [500, 0, shortName];
}

function sortAbsIssueEntries(entries = []) {
  return [...entries].sort((left, right) => {
    const a = absTrancheSeniorityRank(left);
    const b = absTrancheSeniorityRank(right);
    return (a[0] - b[0]) || (a[1] - b[1]) || a[2].localeCompare(b[2], "zh-Hans-CN");
  });
}

function buildAbsIssueGroupFromDmRows(normalized, query, rows) {
  const targets = issueGroupTargets(normalized, query);
  const issuerTarget = normalizeIssuerMatchText(normalized?.issuerName || "");
  const rawPlanTargets = uniqueStrings([
    normalized?.absInfo?.planName,
    normalized?.fullName,
    query?.fullName,
  ]).filter((value) => Boolean(normalizeAbsPlanComparable(value)));
  const seriesPrefixes = uniqueStrings([
    normalized?.shortName,
    query?.shortName,
  ].flatMap(splitCombinedShortNames).map(absShortNameSeriesPrefix)).filter(Boolean);
  const targetShortYears = uniqueStrings([
    normalized?.shortName,
    query?.shortName,
  ].flatMap(splitCombinedShortNames).map(shortNameLeadingYear)).filter(Boolean);
  const subscribeDate = normalized?.subscribeDate || normalized?.absInfo?.bookDate || normalized?.issueStartDate || "";
  const candidates = rows.filter((row) => {
    if (!isAbsLookupText(rowAbsSearchText(row))) return false;
    const rawRowPlans = rowFullNames(row)
      .concat([
        pickFirstString(row, ["special_plan_name", "specialPlanName"]),
        pickFirstString(row, ["asset_support_plan_name", "assetSupportPlanName"]),
        pickFirstString(row, ["plan_name", "planName"]),
        pickFirstString(row, ["product_full_name", "productFullName"]),
      ])
      .filter((value) => Boolean(normalizeAbsPlanComparable(value)));
    const rowPrefixes = rowShortNames(row).map(absShortNameSeriesPrefix).filter(Boolean);
    const planMatched = rawPlanTargets.length
      ? (rawRowPlans.length
        ? rawRowPlans.some((rowPlan) => rawPlanTargets.some((target) => absPlanMatches(rowPlan, target)))
        : Boolean(seriesPrefixes.length && rowPrefixes.some((prefix) => seriesPrefixes.includes(prefix))))
      : true;
    if (!planMatched) return false;
    if (targetShortYears.length) {
      const candidateYears = uniqueStrings(rowShortNames(row).map(shortNameLeadingYear)).filter(Boolean);
      if (candidateYears.length && !candidateYears.some((year) => targetShortYears.includes(year))) return false;
    }
    const rowIssuer = normalizeIssuerMatchText(pickFirstString(row, ["issuer_full_name", "issuerFullName", "issuer_name", "issuerName"]));
    if (issuerTarget && rowIssuer && issuerMatchScore(rowIssuer, issuerTarget) < 75) return false;
    const rowDate = pickFirstDateString(row, ["subscribe_date", "subscribeDate", "book_date", "bookDate", "issue_start_date", "issueStartDate", "iss_start_date", "issStartDate"]);
    if (subscribeDate && rowDate && !compatibleIssuanceDates(subscribeDate, rowDate, { sameSeries: true })) return false;
    return true;
  });
  const rawEntries = uniqueIssueEntries(candidates.map(dmRowIssueEntry).filter((entry) => entry.shortName || entry.securityId));
  if (rawEntries.length < 1) return null;
  const hasNumberedA = rawEntries.some((entry) => /\dA\d+$/i.test(entry.shortName || ""));
  const entries = sortAbsIssueEntries(rawEntries.map((entry) => {
    if (!hasNumberedA) return entry;
    const hasExplicitNameLevel = /(优先[ABC]?\d*级?|次级|劣后|夹层)/.test(entry.fullName || "");
    if (hasExplicitNameLevel) return entry;
    const suffix = String(entry.shortName || "").match(/\d([BC])$/i)?.[1]?.toUpperCase() || "";
    if (suffix === "B") return { ...entry, trancheLevel: "优先B级" };
    if (suffix === "C") return { ...entry, trancheLevel: "优先C级" };
    return entry;
  }));
  const totalScale = normalized?.absInfo?.totalScale
    ?? sumIssueEntryScales(entries.map((entry) => entry.actualScale ?? entry.planScale));
  return {
    groupId: issueGroupIdFromParts(normalized?.absInfo?.planName || normalized?.fullName || normalized?.issuerName, entries[0]?.shortName || normalized?.shortName),
    source: "dm",
    confidence: 90,
    instrumentType: normalized?.instrumentType || normalized?.absInfo?.type || "ABS",
    issuerName: normalized?.issuerName || "",
    issueName: normalized?.absInfo?.planName || normalizeAbsPlanName(entries[0]?.fullName) || normalized?.fullName || "",
    subscribeDate: subscribeDate || "",
    venue: normalized?.venue || "",
    leadUnderwriter: normalized?.leadUnderwriter || "",
    queriedInput: query?.shortName || query?.securityId || query?.fullName || "",
    totalScale,
    tranches: entries.map((entry) => {
      const scale = numberOrNull(entry.actualScale) ?? numberOrNull(entry.planScale);
      const sharePct = Number.isFinite(numberOrNull(entry.sharePct))
        ? numberOrNull(entry.sharePct)
        : Number.isFinite(scale) && Number.isFinite(totalScale) && totalScale > 0
          ? round(scale / totalScale * 100, 2)
          : null;
      const status = inferIssueTrancheStatus(entry, { groupHasIssued: entries.some(entryHasIssuedFields), projectResultConfirmed: false });
      return cleanIssueTranche({
        shortName: entry.shortName,
        securityId: entry.securityId,
        fullName: entry.fullName,
        subscribeDate: entry.subscribeDate,
        planIdentity: normalizeAbsPlanComparable(entry.fullName)
          || normalizeAbsPlanComparable(normalized?.absInfo?.planName || normalized?.fullName),
        tenor: entry.durationText,
        planScale: entry.planScale,
        actualScale: entry.actualScale,
        inquiryRange: entry.inquiryRange,
        couponRate: entry.couponRate,
        trancheLevel: entry.trancheLevel,
        sharePct,
        expectedMaturityDate: entry.expectedMaturityDate,
        debtRating: entry.debtRating,
        debtRatingAgency: entry.debtRatingAgency,
        status,
        statusReason: issueTrancheStatusReason(status),
        source: "dm",
        isQueriedInput: entryMatchesTargets(entry, targets.inputNames, targets.inputSecurityIds),
        isDmMatched: entryMatchesTargets(entry, targets.normalizedNames, targets.normalizedSecurityIds),
      });
    }),
  };
}

function absPlanMatches(rowPlanRaw, targetRaw) {
  const rowKeys = absPlanComparableKeys(rowPlanRaw);
  const targetKeys = absPlanComparableKeys(targetRaw);
  if (!rowKeys.length || !targetKeys.length) return false;
  const rowYear = rowKeys[0].match(/(20\d{2})年/)?.[1] || "";
  const targetYear = targetKeys[0].match(/(20\d{2})年/)?.[1] || "";
  if (rowYear && targetYear && rowYear !== targetYear) return false;
  const rowPeriod = rowKeys[0].match(/(\d+)(期|号|次)/);
  const targetPeriod = targetKeys[0].match(/(\d+)(期|号|次)/);
  if (rowPeriod && targetPeriod && (rowPeriod[1] !== targetPeriod[1] || rowPeriod[2] !== targetPeriod[2])) return false;
  return rowKeys.some((rowKey) => targetKeys.includes(rowKey));
}

function sumIssueEntryScales(values = []) {
  const numbers = values.map(numberOrNull).filter(Number.isFinite);
  return numbers.length ? round(numbers.reduce((sum, value) => sum + value, 0), 4) : null;
}

function issueGroupTargets(normalized, query) {
  const inputNames = uniqueStrings([query?.shortName, ...splitCombinedShortNames(query?.shortName), query?.fullName]);
  const normalizedNames = uniqueStrings([normalized?.shortName, ...splitCombinedShortNames(normalized?.shortName), normalized?.fullName]);
  const names = uniqueStrings([...inputNames, ...normalizedNames]);
  const splitNames = names.flatMap((name) => splitCombinedShortNames(name));
  const inputSecurityIds = uniqueStrings([query?.securityId].map(normalizeSecurityId));
  const normalizedSecurityIds = uniqueStrings([normalized?.securityId].map(normalizeSecurityId));
  const securityIds = uniqueStrings([...inputSecurityIds, ...normalizedSecurityIds]);
  return {
    inputNames,
    normalizedNames,
    names,
    inputSecurityIds,
    normalizedSecurityIds,
    securityIds,
    issuerTargets: uniqueStrings([normalized?.issuerName, normalized?.fullName]),
    families: uniqueStrings(splitNames.map(issueShortNameFamily)),
    seriesKeys: uniqueStrings(splitNames.map(issueShortNameSeriesKey)),
    seriesProfiles: splitNames.map(issueShortNameSeriesProfile).filter(Boolean),
  };
}

function projectIssueEntries(project) {
  const entries = [];
  for (const tranche of project?.tranches || []) {
    const issueScale = numberOrNull(tranche?.issueScale);
    const explicitActualScale = numberOrNull(tranche?.actualScale);
    const couponRate = numberOrNull(tranche?.winningRate ?? tranche?.couponRate);
    const winningAmountWan = numberOrNull(tranche?.winningAmountWan);
    const hasResultEvidence = Boolean(
      project?.resultConfirmed
      || Number.isFinite(explicitActualScale)
      || Number.isFinite(couponRate)
      || Number.isFinite(winningAmountWan) && winningAmountWan > 0,
    );
    entries.push({
      shortName: tranche?.shortName || "",
      securityId: tranche?.securityId || tranche?.security_id || tranche?.securityCode || tranche?.bondCode || tranche?.code || "",
      fullName: tranche?.fullName || "",
      subscribeDate: tranche?.subscribeDate || "",
      status: tranche?.status || "",
      reallocationTargetShortName: tranche?.reallocationTargetShortName || "",
      reallocationTargetSecurityId: tranche?.reallocationTargetSecurityId || "",
      durationText: tranche?.durationText || "",
      planScale: numberOrNull(tranche?.planScale) ?? issueScale,
      actualScale: explicitActualScale ?? (hasResultEvidence ? issueScale : null),
      inquiryLow: numberOrNull(tranche?.inquiryLow),
      inquiryHigh: numberOrNull(tranche?.inquiryHigh),
      couponRate,
      winningAmountWan,
    });
  }
  const knownNames = new Set(entries.map((entry) => normalizeLookupName(entry.shortName)).filter(Boolean));
  const projectShortNameParts = splitCombinedShortNames(project?.shortName);
  const extraNames = uniqueStrings([
    ...(project?.shortNames || []),
    ...projectShortNameParts,
    projectShortNameParts.length ? "" : project?.shortName,
  ]);
  for (const name of extraNames) {
    const normalizedName = normalizeLookupName(name);
    if (normalizedName && !knownNames.has(normalizedName)) {
      entries.push({ shortName: name, securityId: "", durationText: "", planScale: null, actualScale: null });
      knownNames.add(normalizedName);
    }
  }
  return uniqueIssueEntries(entries);
}

function uniqueIssueEntries(entries) {
  const result = [];
  for (const entry of entries) {
    const entryName = normalizeLookupName(entry.shortName);
    const entryCode = normalizeSecurityId(entry.securityId);
    const entryIssuer = normalizeIssuerMatchText(entry.issuerName || "");
    const existingIndex = result.findIndex((item) => {
      const itemName = normalizeLookupName(item.shortName);
      const itemCode = normalizeSecurityId(item.securityId);
      if (entryName !== itemName) return false;
      if (entryCode && itemCode) return sameSecurityCode(entryCode, itemCode);
      const itemIssuer = normalizeIssuerMatchText(item.issuerName || "");
      return !entryIssuer || !itemIssuer || entryIssuer === itemIssuer;
    });
    if (existingIndex < 0) {
      result.push(entry);
      continue;
    }
    const existing = result[existingIndex];
    result[existingIndex] = {
      ...entry,
      ...existing,
      shortName: existing.shortName || entry.shortName,
      securityId: existing.securityId || entry.securityId,
      fullName: existing.fullName || entry.fullName,
      issuerName: existing.issuerName || entry.issuerName,
      subscribeDate: existing.subscribeDate || entry.subscribeDate,
      issueStartDate: existing.issueStartDate || entry.issueStartDate,
      durationText: existing.durationText || entry.durationText,
      planScale: existing.planScale ?? entry.planScale,
      actualScale: existing.actualScale ?? entry.actualScale,
      inquiryRange: existing.inquiryRange || entry.inquiryRange,
      couponRate: existing.couponRate ?? entry.couponRate,
      trancheLevel: existing.trancheLevel || entry.trancheLevel,
      sharePct: existing.sharePct ?? entry.sharePct,
      expectedMaturityDate: existing.expectedMaturityDate || entry.expectedMaturityDate,
      debtRating: existing.debtRating || entry.debtRating,
      debtRatingAgency: existing.debtRatingAgency || entry.debtRatingAgency,
      isCancelledIssue: Boolean(existing.isCancelledIssue || entry.isCancelledIssue),
    };
  }
  return result;
}

function collapseCancelledReissueEntries(entries = []) {
  const activeIdentities = new Set(entries
    .filter((entry) => !isExplicitlyCancelledIssueEntry(entry))
    .map(issueEntryEconomicIdentity)
    .filter(Boolean));
  if (!activeIdentities.size) return entries;
  return entries.filter((entry) => !isExplicitlyCancelledIssueEntry(entry) || !activeIdentities.has(issueEntryEconomicIdentity(entry)));
}

function issueEntryEconomicIdentity(entry = {}) {
  return normalizeLookupName(stripIssueCancellationMarker(entry.shortName));
}

function sortIssueEntries(entries) {
  return [...(entries || [])].sort(compareIssueEntries);
}

function compareIssueEntries(left, right) {
  const a = issueEntrySortParts(left);
  const b = issueEntrySortParts(right);
  return a.groupKey.localeCompare(b.groupKey, "zh-Hans-CN")
    || a.variant - b.variant
    || a.text.localeCompare(b.text, "zh-Hans-CN");
}

function issueEntrySortParts(entry = {}) {
  const text = normalizeLookupName(entry.shortName || entry.securityId || "");
  const product = text.match(/^(\d{2})(.*?)(SCP|CP|MTN|PPN|ABN|PRN)(\d{1,3})([A-Z])?$/i);
  if (product) {
    return {
      groupKey: `${product[1]}-${product[3].toUpperCase()}-${product[4].padStart(3, "0")}`,
      variant: issueLetterSortValue(product[5]),
      text,
    };
  }
  const letter = text.match(/^(.*\d)([A-Z])$/i);
  if (letter) return { groupKey: letter[1], variant: issueLetterSortValue(letter[2]), text };
  const number = text.match(/^(.*?)(\d+)$/);
  if (number) return { groupKey: number[1], variant: Number(number[2]), text };
  return { groupKey: text, variant: 0, text };
}

function issueLetterSortValue(letter = "") {
  const text = String(letter || "").toUpperCase();
  if (!text) return 0;
  const code = text.charCodeAt(0);
  return code >= 65 && code <= 90 ? code - 64 : 99;
}

function mergeIssueGroups(primaryGroup, secondaryGroup, { includeUnmatchedSecondary = true } = {}) {
  if (!primaryGroup || !secondaryGroup) return null;
  const mergedTranches = [...primaryGroup.tranches];
  for (const secondary of secondaryGroup.tranches || []) {
    const index = mergedTranches.findIndex((item) => issueTranchesMatch(item, secondary));
    if (index >= 0) {
      mergedTranches[index] = {
        ...secondary,
        ...mergedTranches[index],
        securityId: mergedTranches[index].securityId || secondary.securityId,
        fullName: mergedTranches[index].fullName || secondary.fullName,
        tenor: mergedTranches[index].tenor || secondary.tenor,
        planScale: mergedTranches[index].planScale ?? secondary.planScale,
        actualScale: mergedTranches[index].actualScale ?? secondary.actualScale,
        inquiryRange: mergedTranches[index].inquiryRange || secondary.inquiryRange,
        couponRate: mergedTranches[index].couponRate ?? secondary.couponRate,
        trancheLevel: mergedTranches[index].trancheLevel || secondary.trancheLevel,
        sharePct: mergedTranches[index].sharePct ?? secondary.sharePct,
        expectedMaturityDate: mergedTranches[index].expectedMaturityDate || secondary.expectedMaturityDate,
        debtRating: mergedTranches[index].debtRating || secondary.debtRating,
        debtRatingAgency: mergedTranches[index].debtRatingAgency || secondary.debtRatingAgency,
        status: mergedTranches[index].status === "unknown" ? secondary.status : mergedTranches[index].status,
        isQueriedInput: Boolean(mergedTranches[index].isQueriedInput || secondary.isQueriedInput),
        isDmMatched: Boolean(mergedTranches[index].isDmMatched || secondary.isDmMatched),
        source: mergedTranches[index].source === secondary.source ? mergedTranches[index].source : "mixed",
      };
    } else if (includeUnmatchedSecondary) {
      mergedTranches.push(secondary);
    }
  }
  return {
    ...primaryGroup,
    source: "mixed",
    confidence: Math.max(primaryGroup.confidence || 0, secondaryGroup.confidence || 0),
    tranches: sortIssueEntries(mergedTranches),
  };
}

function annotateIssueGroupReallocationTargets(group) {
  if (!group?.tranches?.length) return group;
  const issued = group.tranches.filter((tranche) => tranche.status === "issued");
  if (!issued.length) return group;
  const tranches = group.tranches.map((tranche) => {
    if (tranche.status !== "reallocated") return tranche;
    const target = reallocationTargetForTranche(tranche, issued);
    if (!target) return tranche;
    const targetShortName = target.shortName || "";
    return {
      ...tranche,
      reallocationTargetShortName: targetShortName,
      reallocationTargetSecurityId: target.securityId || "",
      statusReason: issueTrancheStatusReason(tranche.status, targetShortName),
    };
  });
  return { ...group, tranches };
}

function reallocationTargetForTranche(tranche, issuedTranches) {
  return issuedTranches.find(item => sameBondIdentity(item, {
    shortName: tranche.reallocationTargetShortName, securityId: tranche.reallocationTargetSecurityId,
  })) || null;
}

function issueTranchesMatch(a, b) {
  return sameBondIdentity(a, b);
}

function entryMatchesTargets(entry, names, securityIds) {
  const securityId = normalizeSecurityId(entry?.securityId);
  if (securityId && securityIds.length) return securityIds.some((target) => securityIdMatches(securityId, target));
  const name = normalizeLookupName(entry?.shortName);
  return Boolean(name && names.some((target) => normalizeLookupName(target) === name));
}

function shouldExposeIssueGroup(group, query, normalized) {
  if (!group?.tranches?.length) return false;
  if (group.tranches.length >= 2) return true;
  if (/^(ABS|ABN)$/i.test(String(group.instrumentType || "")) && (normalized?.isAbs || normalized?.absInfo)) return true;
  if (group.tranches.some((tranche) => tranche.status === "reallocated")) return true;
  const inputName = normalizeLookupName(query?.shortName);
  const normalizedName = normalizeLookupName(normalized?.shortName);
  return Boolean(inputName && normalizedName && inputName !== normalizedName);
}

function inferIssueTrancheStatus(entry, { groupHasIssued, projectResultConfirmed }) {
  if (isExplicitlyCancelledIssueEntry(entry)) return "cancelled";
  if (entry.status === "reallocated" && (entry.reallocationTargetShortName || entry.reallocationTargetSecurityId)) return "reallocated";
  if (entryHasIssuedFields(entry)) return "issued";
  return "unknown";
}

function entryHasIssuedFields(entry) {
  return Boolean(
    Number.isFinite(numberOrNull(entry?.actualScale))
    || Number.isFinite(numberOrNull(entry?.couponRate))
    || Number.isFinite(numberOrNull(entry?.winningAmountWan)) && numberOrNull(entry?.winningAmountWan) > 0,
  );
}

function issueTrancheStatusReason(status, targetShortName = "") {
  if (status === "cancelled") return "数据源已明确标记为取消发行，不作为当前有效品种";
  if (status === "issued") return "已取得发行结果字段";
  if (status === "reallocated" && targetShortName) return `本期债券已全部回拨至${targetShortName}`;
  if (status === "reallocated") return "同组其他期限已有发行结果，本期限未见发行结果，可能全额回拨或未发行";
  return "已识别同次发行关系，发行结果待确认";
}

function cleanIssueTranche(tranche) {
  return {
    shortName: tranche.shortName || "",
    securityId: tranche.securityId || "",
    fullName: tranche.fullName || "",
    issuerName: tranche.issuerName || "",
    subscribeDate: tranche.subscribeDate || "",
    ...(tranche.issueStartDate ? { issueStartDate: tranche.issueStartDate } : {}),
    planIdentity: tranche.planIdentity || "",
    tenor: tranche.tenor || "",
    planScale: numberOrNull(tranche.planScale),
    actualScale: numberOrNull(tranche.actualScale),
    inquiryRange: tranche.inquiryRange || "",
    couponRate: numberOrNull(tranche.couponRate),
    trancheLevel: tranche.trancheLevel || "",
    sharePct: numberOrNull(tranche.sharePct),
    expectedMaturityDate: tranche.expectedMaturityDate || "",
    debtRating: tranche.debtRating || "",
    debtRatingAgency: normalizeRatingAgencyName(tranche.debtRatingAgency),
    status: tranche.status || "unknown",
    statusReason: tranche.statusReason || "",
    reallocationTargetShortName: tranche.reallocationTargetShortName || "",
    reallocationTargetSecurityId: tranche.reallocationTargetSecurityId || "",
    source: tranche.source || "",
    isQueriedInput: Boolean(tranche.isQueriedInput),
    isDmMatched: Boolean(tranche.isDmMatched),
  };
}

function splitCombinedShortNames(value = "") {
  const text = String(value || "").trim().replace(/／/g, "/");
  if (!text || !text.includes("/")) return text ? [text] : [];
  const label = text.match(/(\([^()]*\)|（[^（）]*）)$/)?.[1] || "";
  const core = label ? text.slice(0, -label.length) : text;
  const parts = core.split("/").map((part) => part.trim()).filter(Boolean);
  if (parts.length <= 1) return parts;
  const first = parts[0];
  const absTrancheBase = first.match(/^(.*?\d)([A-Z]\d+)$/i);
  if (absTrancheBase && parts.slice(1).every((part) => /^(?:[A-Z]\d*|\d+|次|次级|劣|劣后|SUB)$/iu.test(part))) {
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
    && parts.slice(1).every((part) => new RegExp(`^${letterNumberBase[2].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\d{1,2}$`, "i").test(part))) {
    const tag = letterNumberBase[2].toUpperCase();
    const width = letterNumberBase[3].length;
    return [first, ...parts.slice(1).map((part) => `${letterNumberBase[1]}${tag}${part.slice(tag.length).padStart(width, "0")}`)]
      .map((name) => name + label);
  }
  const numberBase = first.match(/^(.*?)(\d{1,3})$/);
  if (numberBase && parts.slice(1).every((part) => /^\d{1,3}$/.test(part))) {
    const width = numberBase[2].length;
    return [first, ...parts.slice(1).map((part) => `${numberBase[1]}${part.padStart(width, "0")}`)].map((name) => name + label);
  }
  const letterBase = first.match(/^(.*?)([A-Z])$/i);
  if (letterBase && parts.slice(1).every((part) => /^[A-Z]$/i.test(part))) {
    return [first, ...parts.slice(1).map((part) => `${letterBase[1]}${part.toUpperCase()}`)].map((name) => name + label);
  }
  return text.split("/").map((part) => part.trim()).filter(Boolean);
}

function issueShortNameFamily(value = "") {
  const names = splitCombinedShortNames(value);
  const text = normalizeLookupName(names[0] || value);
  if (!text) return "";
  const letter = text.match(/^(.*\d)[A-Z]$/i);
  if (letter) return letter[1];
  const twoDigits = text.match(/^(.*\D)(\d{2})$/);
  if (twoDigits) return twoDigits[1];
  const letterDigit = text.match(/^(.*[A-Z])\d$/i);
  if (letterDigit) return letterDigit[1];
  return text;
}

function issueShortNameSeriesKey(value = "") {
  const names = splitCombinedShortNames(value);
  const text = normalizeLookupName(names[0] || value);
  if (!text) return "";
  const match = text.match(/^(\d{2}).*?(SCP|CP|MTN|PPN|ABN|PRN)(\d{1,3})([A-Z])?$/i);
  if (!match) return "";
  return `${match[1]}-${match[2].toUpperCase()}-${match[3].padStart(3, "0")}`;
}

function issueShortNameSeriesProfile(value = "") {
  const names = splitCombinedShortNames(value);
  const profile = shortNameProfile(names[0] || value);
  if (!profile.product || !Number.isFinite(profile.serial) || !profile.alias) return null;
  return {
    year: profile.year,
    alias: profile.alias,
    product: profile.product,
    serial: profile.serial,
  };
}

function issueSeriesProfilesCompatible(candidate, target) {
  if (!candidate || !target) return false;
  if (candidate.year && target.year && candidate.year !== target.year) return false;
  if (candidate.product !== target.product || candidate.serial !== target.serial) return false;
  return stringSimilarity(candidate.alias, target.alias) >= 0.75;
}

function issueNameMatchesGroupTargets(name, targets) {
  return Boolean(issueNameGroupMatchType(name, targets));
}

function issueNameGroupMatchType(name, targets) {
  const family = issueShortNameFamily(name);
  if (family && targets.families.includes(family)) return "family";
  const profile = issueShortNameSeriesProfile(name);
  if (profile && (targets.seriesProfiles || []).some((target) => issueSeriesProfilesCompatible(profile, target))) {
    return "seriesAlias";
  }
  const seriesKey = issueShortNameSeriesKey(name);
  return seriesKey && targets.seriesKeys.includes(seriesKey) ? "series" : "";
}

function formatIssueGroupRange(low, high) {
  return Number.isFinite(numberOrNull(low)) && Number.isFinite(numberOrNull(high))
    ? `${formatDecimal(low)}-${formatDecimal(high)}`
    : "";
}

function issueGroupIdFromParts(...parts) {
  return normalizeLookupName(parts.filter(Boolean).join("-")).slice(0, 80);
}

function issueGroupDiagnostic(issueGroup) {
  if (!issueGroup) return { found: false };
  return {
    found: true,
    source: issueGroup.source,
    confidence: issueGroup.confidence,
    trancheCount: issueGroup.tranches?.length || 0,
    statuses: (issueGroup.tranches || []).map((tranche) => ({
      shortName: tranche.shortName,
      status: tranche.status,
      source: tranche.source,
    })),
  };
}

function issuerIdentityDiagnostic(issuerIdentity) {
  if (!issuerIdentity) return { found: false };
  return {
    found: true,
    source: issuerIdentity.source,
    issuerName: issuerIdentity.legalName,
    matchedBy: issuerIdentity.matchedBy,
    matchedTarget: issuerIdentity.matchedTarget,
    matchType: issuerIdentity.matchedRecordType,
    confidence: issuerIdentity.confidence,
  };
}

function ratingDiagnostic(original, dmDiscovery, windImpliedRating, issuerFallback, enriched, hasDb, windEnabled, mode = 'auto') {
  const fields = ["subjectRating", "ratingAgency", "impliedRating"];
  const fromQb = (value, field) => /QB/i.test(value?.ratingSource?.[field] || value?.fieldSource?.[field] || '');
  const filledFromDm = fields.filter((field) => Boolean(original?.[field]) && !fromQb(original, field));
  const filledFromQb = fields.filter(field => Boolean(enriched?.[field]) && fromQb(enriched, field));
  const filledFromDmRatingApi = fields.filter((field) => enriched?.ratingSource?.[field] === "dm-rating-api");
  const filledFromDmDiscovery = fields.filter((field) => enriched?.ratingSource?.[field] === "dm-discovery");
  const filledFromIssuerPeer = fields.filter((field) => enriched?.ratingSource?.[field] === "dm-issuer-peer");
  const filledFromWind = fields.filter((field) => enriched?.ratingSource?.[field] === "wind-analytics");
  const filledFromIssuerDb = fields.filter((field) => enriched?.ratingSource?.[field] === "issuer-db");
  return {
    filledFromDm,
    filledFromDmRatingApi,
    filledFromDmDiscovery,
    filledFromIssuerPeer,
    filledFromWind,
    filledFromIssuerDb,
    ...(filledFromQb.length ? { filledFromQb } : {}),
    missing: fields.filter((field) => !enriched?.[field]),
    dmDiscoverySources: (dmDiscovery?.sources || []).map((source) => source.name),
    dmRatingApiSources: (dmDiscovery?.sources || []).filter((source) => source.path).map((source) => source.name),
    dmDiscoveryMatches: dmDiscovery?.matches || {},
    dmDiscoveryErrors: dmDiscovery?.errors || [],
    issuerPeerImpliedRating: dmDiscovery?.peerImpliedRating || {
      eligible: false,
      status: "not_run",
      reason: "",
      peerSecurityId: "",
      peerShortName: "",
    },
    windImpliedRating: {
      enabled: windEnabled,
      status: windImpliedRating?.status || "not_run",
      target: windImpliedRating?.target || "",
      windCode: windImpliedRating?.windCode || "",
      shortName: windImpliedRating?.shortName || "",
      asOf: windImpliedRating?.asOf || "",
      rowCount: windImpliedRating?.rowCount || 0,
      errorCode: windImpliedRating?.errorCode || "",
      error: windImpliedRating?.error || "",
    },
    issuerDbAvailable: hasDb,
    matchedIssuer: issuerFallback?.legalName || "",
    matchedBy: issuerFallback?.matchedBy || "",
    matchedTarget: issuerFallback?.matchedTarget || "",
    note: filledFromQb.length && mode === 'qb'
      ? enriched?.ratingSource?.impliedRating === 'qb-issuer-peer'
        ? `目标债券尚未发行且自身无隐含评级，已通过 QB 取得同主体非永续债${dmDiscovery?.peerImpliedRating?.peerShortName ? `“${dmDiscovery.peerImpliedRating.peerShortName}”` : ""}的隐含评级；各字段来源和数据日期已保留。`
        : `已通过 QB 取得${filledFromQb.map(field => ({ subjectRating: '主体评级', ratingAgency: '评级机构', impliedRating: '隐含评级' })[field]).join('、')}；各字段来源和数据日期已保留。`
      : filledFromQb.length
      ? enriched?.ratingSource?.impliedRating === 'qb-issuer-peer'
        ? `目标债券尚未发行且自身无隐含评级，已通过 QB 取得同主体非永续债${dmDiscovery?.peerImpliedRating?.peerShortName ? `“${dmDiscovery.peerImpliedRating.peerShortName}”` : ""}的隐含评级；已有 DM 数据保持优先。`
        : `DM 未返回的${filledFromQb.map(field => ({ subjectRating: '主体评级', ratingAgency: '评级机构', impliedRating: '隐含评级' })[field]).join('、')}已由 QB 补齐；已有 DM 数据保持优先，各字段来源和数据日期已保留。`
      : filledFromDmRatingApi.includes("impliedRating")
      ? "DM V2.5 专用评级接口已为新增项目返回主体评级、评级机构和隐含评级；Wind 不覆盖 DM。"
      : filledFromIssuerPeer.includes("impliedRating")
      ? `目标债券尚未发行且自身无隐含评级，已采用同主体非永续债${dmDiscovery?.peerImpliedRating?.peerShortName ? `“${dmDiscovery.peerImpliedRating.peerShortName}”` : ""}的 DM 隐含评级。`
      : filledFromWind.length
      ? "DM 未返回隐含评级，已仅将 Wind 用作备用来源。"
      : filledFromDmRatingApi.length
      ? "Dedicated DM V2.5 rating APIs returned the current rating fields before compatibility fallbacks were used."
      : filledFromDmDiscovery.length
      ? "Rating fields were not present in the initially selected DM row, but were found by scanning additional DM results before D1 fallback."
      : filledFromIssuerDb.length
      ? "数据源未返回全部评级字段，缺失字段已从主体库补齐。"
      : "数据源未查得评级字段，剩余字段也没有可用的主体库备用资料。",
  };
}

function bestPrimaryRow(primary, shortName, securityId, fullName) {
  const rows = primary?.rows || [];
  const matched = rows.find((row) => rowMatchesSecurityId(row, securityId))
    || rows.find((row) => rowMatchesShortName(row, shortName))
    || rows.find((row) => rowMatchesFullName(row, fullName))
    || rows[0]
    || {};
  return preferActiveReissueRow(matched, rows, { shortName, securityId, fullName });
}

function preferActiveReissueRow(matched, rows = [], query = {}) {
  if (!isExplicitlyCancelledIssueRow(matched)) return matched;
  if (query.securityId || queryExplicitlyTargetsOnlyCancelledIssue(query)) return matched;
  const cancelledIdentities = new Set(rowShortNames(matched)
    .flatMap((name) => splitCombinedShortNames(name))
    .map(stripIssueCancellationMarker)
    .map(normalizeLookupName)
    .filter(Boolean));
  if (!cancelledIdentities.size) return matched;
  return rows.find((row) => !isExplicitlyCancelledIssueRow(row)
    && rowShortNames(row).some((name) => cancelledIdentities.has(normalizeLookupName(stripIssueCancellationMarker(name))))) || matched;
}

function queryExplicitlyTargetsOnlyCancelledIssue(query = {}) {
  const names = splitCombinedShortNames(query.shortName || query.fullName || "");
  return Boolean(names.length && names.every((name) => CANCELLED_ISSUE_PATTERN.test(name)));
}

export function isExplicitlyCancelledIssueRow(row = {}) {
  const evidence = [
    ...rowShortNames(row),
    ...rowFullNames(row),
    pickFirstString(row, ["issue_status_desc", "issueStatusDesc", "issue_status", "issueStatus"]),
    pickFirstString(row, ["issuance_status_desc", "issuanceStatusDesc", "issuance_status", "issuanceStatus"]),
  ].filter(Boolean).join(" ");
  return CANCELLED_ISSUE_PATTERN.test(evidence);
}

function isExplicitlyCancelledIssueEntry(entry = {}) {
  return Boolean(entry.isCancelledIssue || CANCELLED_ISSUE_PATTERN.test([
    entry.shortName,
    entry.fullName,
    entry.issueStatus,
  ].filter(Boolean).join(" ")));
}

function stripIssueCancellationMarker(value = "") {
  return String(value || "").replace(CANCELLED_ISSUE_LABEL_PATTERN, "").replace(/\s+/g, "").trim();
}

function primaryRowMatchesQuery(row, { shortName, securityId, fullName }) {
  if (securityId && rowSecurityIds(row).length) return rowMatchesSecurityId(row, securityId);
  return rowMatchesSecurityId(row, securityId)
    || rowMatchesShortName(row, shortName)
    || rowMatchesFullName(row, fullName)
    || rowMatchesLikelyShortName(row, shortName);
}

function ambiguousLookupBonds(rows = [], query = {}) {
  if (!query.securityId && splitCombinedShortNames(query.shortName).length !== 1) return [];
  const exact = rows.filter(row => !isExplicitlyCancelledIssueRow(row)
    && (query.securityId ? rowMatchesSecurityId(row, query.securityId) : rowMatchesShortName(row, query.shortName)));
  const entries = exact.map(row => ({ row, entry: dmRowIssueEntry(row) })).filter(({ entry }) => entry.securityId);
  const conflict = entries.some(({ row, entry }, index) => entries.slice(index + 1).some(other =>
    !sameSecurityCode(entry.securityId, other.entry.securityId)
    && !rowMatchesSecurityId(row, other.entry.securityId) && !rowMatchesSecurityId(other.row, entry.securityId)));
  return conflict ? exact.map(row => dmLookupSuggestionFromRow(row, 100, ["精确查询存在多个代码"])) : [];
}

function primaryRowDedupKey(row = {}) {
  return [
    normalizeSecurityId(pickFirstString(row, ["security_id", "securityId"])),
    normalizeLookupName(pickFirstString(row, ["sec_short_name", "secShortName"])),
    normalizeFullNameForLookup(pickFirstString(row, ["sec_full_name", "secFullName", "bond_full_name", "bondFullName"])),
  ].filter(Boolean).join("|") || JSON.stringify(row);
}

function uniqueRowsByKey(rows = []) {
  const seen = new Set();
  return rows.filter((row) => {
    const key = primaryRowDedupKey(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function rowMatchesSecurityId(row, securityId) {
  const query = normalizeSecurityId(securityId);
  if (!query) return false;
  return rowSecurityIds(row).some((candidate) => securityIdMatches(candidate, query));
}

function rowMatchesShortName(row, shortName) {
  const queries = splitCombinedShortNames(shortName).map(normalizeLookupName).filter(Boolean);
  if (!queries.length) return false;
  return rowShortNames(row).some((candidate) => queries.includes(normalizeLookupName(candidate)));
}

function rowMatchesLikelyShortName(row, shortName) {
  const query = normalizeLookupName(shortName);
  if (!query) return false;
  const profile = shortNameProfile(query);
  if (!profile.product || !Number.isFinite(profile.serial)) return false;
  return rowShortNames(row).some((candidate) => {
    const candidateName = normalizeLookupName(candidate);
    const candidateProfile = shortNameProfile(candidateName);
    if (profile.year && candidateProfile.year && profile.year !== candidateProfile.year) return false;
    if (profile.product !== candidateProfile.product || profile.serial !== candidateProfile.serial) return false;
    const aliasScore = profile.alias && candidateProfile.alias
      ? stringSimilarity(profile.alias, candidateProfile.alias)
      : 0;
    return aliasScore >= 0.75 && scoreShortNameCandidate(query, profile, candidateName).score >= 88;
  });
}

function rowMatchesFullName(row, fullName) {
  const query = fullNameIdentity(fullName);
  if (!query || query.length < 8) return false;
  return rowFullNames(row).some((candidate) => {
    const normalized = fullNameIdentity(candidate);
    if (!normalized) return false;
    if (normalized === query) return true;
    if ((normalized.includes(query) || query.includes(normalized))
      && Math.min(normalized.length, query.length) / Math.max(normalized.length, query.length) >= 0.82) return true;
    return false;
  });
}

function rowSecurityIds(row) {
  return uniqueStrings([
    row?.security_id,
    row?.securityId,
    ...parseCrossMarketEntries(row).map((item) => item.securityId),
  ]);
}

function rowShortNames(row) {
  return uniqueStrings([
    row?.sec_short_name,
    row?.secShortName,
    ...parseCrossMarketEntries(row).map((item) => item.shortName),
  ]);
}

function rowFullNames(row) {
  return uniqueStrings([
    row?.sec_full_name,
    row?.secFullName,
    row?.bond_full_name,
    row?.bondFullName,
  ]);
}

function parseCrossMarketEntries(row) {
  const text = String(row?.cros_mar_bond ?? row?.crosMarBond ?? "").trim();
  if (!text) return [];
  return text.split(/[,，、;]/).map((part) => {
    const item = part.trim();
    const securityId = [...item.matchAll(/\(([^()]+)\)/g)]
      .map((match) => normalizeSecurityId(match[1]))
      .find(Boolean) || "";
    const shortName = item.replace(/\([^()]*\)/g, "").trim();
    return { shortName, securityId };
  }).filter((item) => item.shortName || item.securityId);
}

function securityIdMatches(candidate, query) {
  const candidateId = normalizeSecurityId(candidate);
  if (!candidateId || !query) return false;
  if (candidateId === query) return true;
  if (candidateId.includes(".") && query.includes(".")) return false;
  return stripSecuritySuffix(candidateId) === stripSecuritySuffix(query);
}

export function normalizeSecurityId(value = "") {
  const text = String(value || "").trim().toUpperCase();
  return /^[A-Z]*\d+(?:\.[A-Z]+)?$/.test(text) ? text : "";
}

function stripSecuritySuffix(value = "") {
  return String(value || "").replace(/\.[A-Z]+$/i, "");
}

function normalizeLookupName(value = "") {
  return normalizeName(value)
    .replace(/[\(（][^\)）]*[\)）]/g, "")
    .replace(/[\[\{][^\]\}]*[\]\}]/g, "")
    .replace(/_BC$/i, "")
    .replace(/[·.,，。:：;；"'`]/g, "")
    .replace(/债(?=\d+$)/g, "");
}

function normalizeFullNameForLookup(value = "") {
  return normalizeName(value)
    .replace(/[()（）\[\]{}"'`.,，。;；:：、\-_]/g, "");
}

function uniqueStrings(values) {
  return [...new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean))];
}

function firstRow(result) {
  return result?.rows?.[0] || {};
}

export function rowsFromDm(raw) {
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw?.list)) return raw.list;
  if (Array.isArray(raw?.data)) return raw.data;
  if (raw && typeof raw === "object") return [raw];
  return [];
}

function collectFieldCandidates(rawItems) {
  const candidates = [];
  for (const raw of rawItems) {
    for (const row of rowsFromDm(raw).slice(0, 5)) {
      for (const [key, value] of Object.entries(row || {})) {
        const valueText = String(value ?? "");
        const keyText = String(key);
        if (/(rating|agency|credit|grade|level|implied|rate|tenor|matu|option|special|asset|plan|tranche|ratio|support|enhance|underlying|评级|隐含|等级|级别|主体|机构|期限|条款|行权|回售|赎回|基础资产|底层资产|专项|计划|分档|优先|次级|劣后|占比|到期|差额|流动性|承诺|增信)/i.test(`${keyText} ${valueText}`)) {
          candidates.push({ key, value });
        }
      }
    }
  }
  return candidates.slice(0, 200);
}

// Explicit field contract: default rates, tenors, scores and rating dates never qualify.
function impliedRatingFieldRank(key) {
  const normalized = String(key).replace(/[_\s-]/g, "").toLowerCase();
  const groups = [
    ["cbimpliedrating", "cbcrating", "中债隐含评级"],
    ["csimpliedrating", "中证隐含评级"],
    ["impliedrating", "hiddenrating", "marketrating", "marketimpliedrating", "隐含评级", "市场隐含评级"],
  ];
  const rank = groups.findIndex((keys) => keys.includes(normalized));
  return rank < 0 ? Infinity : rank;
}

function normalizeImpliedRating(value) {
  return normalizeMarketImpliedRating(value);
}

function pickRatingLike(rows, kind) {
  if (kind === "implied") {
    const candidates = rows.flatMap((row) => Object.entries(row || {}))
      .filter(([key, value]) => Number.isFinite(impliedRatingFieldRank(key)) && normalizeImpliedRating(value))
      .sort(([a], [b]) => impliedRatingFieldRank(a) - impliedRatingFieldRank(b));
    return candidates.length ? normalizeImpliedRating(candidates[0][1]) : "";
  }
  const keyPatterns = {
    subject: [/subject.*rating/i, /issuer.*rating/i, /main.*rating/i, /主体.*评/i],
    agency: [/rating.*agency/i, /agency/i, /评.*机构/i],
  }[kind] || [];
  const valuePattern = /^(?:AAA|AA\+?|AA\(2\)|AA-?|A\+?|A-?|BBB\+?|BBB-?|BB\+?|BB-?|B\+?|B-?)(?:\(.+?\))?$/i;
  for (const row of rows) {
    for (const [key, value] of Object.entries(row || {})) {
      const keyText = String(key);
      const valueText = String(value ?? "").trim();
      if (!valueText) continue;
      if (keyPatterns.some((pattern) => pattern.test(keyText))) return valueText;
      if (kind === "subject" && valuePattern.test(valueText) && /(rating|grade|level|评级|等级|级别)/i.test(keyText)) return valueText;
    }
  }
  return "";
}

export function pickFirstString(row, keys) {
  for (const key of keys) {
    const value = row?.[key];
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
  }
  return "";
}

export function pickFirstDateString(row, keys) {
  for (const key of keys) {
    const value = row?.[key];
    const text = formatDmDate(value);
    if (text) return text;
  }
  return "";
}

export function numberFromRow(row, keys) {
  for (const key of keys) {
    const value = numberOrNull(row?.[key]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

export function numberOrNull(value) {
  if (value === "" || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeInquiryRange(value = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  const matches = text.match(/\d+(?:\.\d+)?/g);
  if (matches?.length >= 2) return `${formatDecimal(matches[0])}-${formatDecimal(matches[1])}`;
  return text.replace(/\s*~\s*/g, "-");
}

function formatDecimal(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value || "");
  return String(Number(number.toFixed(6)));
}

function formatDmDate(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number" && Number.isFinite(value)) return chinaDate(new Date(value));
  const text = String(value).trim();
  if (!text) return "";
  if (/^\d{13}$/.test(text)) return chinaDate(new Date(Number(text)));
  const dateMatch = text.match(/\d{4}[-/]\d{1,2}[-/]\d{1,2}/);
  if (dateMatch) {
    const [year, month, day] = dateMatch[0].split(/[-/]/);
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  return text;
}

function inferVenue(securityId = "", shortName = "", bondTypeDesc = "") {
  const value = String(securityId || "").toUpperCase();
  if (value.endsWith(".IB")) return "银行间";
  if (value.endsWith(".SH")) return "上交所";
  if (value.endsWith(".SZ")) return "深交所";
  if (/(SCP|CP|MTN|PPN|ABN|短期融资券|中期票据|定向工具|资产支持票据)/i.test(`${shortName} ${bondTypeDesc}`)) return "银行间";
  return "";
}

function inferSponsorStatus(leadUnderwriter = "") {
  const names = String(leadUnderwriter || "")
    .split(/[,\uFF0C、;；]/)
    .map((item) => item.trim())
    .filter(Boolean);
  const xingyeIndex = names.findIndex((name) => /兴业银行/.test(name));
  if (xingyeIndex < 0) return "非我行主承";
  return xingyeIndex === 0 ? "牵头" : "联席";
}

function normalizeName(value = "") {
  return String(value || "").replace(/\s+/g, "").toUpperCase();
}

function historicalPrimaryWindow(basicRow, currentWindow) {
  const issued = pickFirstDateString(basicRow, ["iss_start_date", "issStartDate"]);
  if (!issued || (issued >= currentWindow.startDate && issued <= currentWindow.endDate)) return null;
  const anchor = new Date(`${issued}T00:00:00Z`);
  if (!Number.isFinite(anchor.getTime())) return null;
  const start = new Date(anchor); start.setUTCDate(start.getUTCDate() - 14);
  const end = new Date(anchor); end.setUTCDate(end.getUTCDate() + 1);
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
}

function resolvePrimaryWindow(startDate, endDate) {
  if (startDate && endDate) return { startDate, endDate };
  const todayIso = chinaDate(new Date());
  const anchor = new Date(`${todayIso}T00:00:00Z`);
  const start = new Date(anchor);
  start.setUTCDate(start.getUTCDate() - 14);
  const end = new Date(anchor);
  end.setUTCDate(end.getUTCDate() + 15);
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
}

export function localDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function chinaDate(date) {
  const adjusted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const year = adjusted.getUTCFullYear();
  const month = String(adjusted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(adjusted.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function makeDmClient(env, request, options = {}) {
  const appKey = env.INNO_APP_KEY;
  const appSecret = env.INNO_APP_SECRET || env.INNO_SM4_KEY;
  const baseUrl = (env.INNO_BASE_URL || DM_BASE_URL).replace(/\/+$/, "");
  const edgeCache = options.edgeCache !== undefined ? options.edgeCache : defaultDmEdgeCache();
  const waitUntil = options.waitUntil;
  const today = options.today || chinaDate(new Date());
  const inflight = new Map();
  const rawClient = {
    async post(path, data, postOptions = {}) {
      if (!appKey || !appSecret) throw new Error('DM 凭据未配置。');
      const params = data && typeof data === "object" ? data : {};
      const cacheKey = `${path}|${canonicalDmParamsString(params)}`;
      if (inflight.has(cacheKey)) return inflight.get(cacheKey);
      const task = (async () => {
        if (edgeCache) {
          const cached = await readDmEdgeCache(edgeCache, { path, params, today });
          if (cached !== null) return cached;
        }
        const payload = sm4EncryptToBase64Url(JSON.stringify(data), appSecret);
        const response = await fetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": request.headers.get("User-Agent") || "Mozilla/5.0 Cloudflare Pages",
            "X-Dm-App-Key": appKey,
          },
          body: payload,
          signal: postOptions.signal,
        });
        const text = await response.text();
        if (!response.ok) throw new Error(`DM HTTP ${response.status}: ${text.slice(0, 300)}`);
        let content;
        try {
          content = JSON.parse(text);
        } catch {
          content = text;
        }
        const encrypted = extractDmEncryptedPayload(content);
        const parsed = typeof encrypted === "string"
          ? JSON.parse(decryptDmPayload(encrypted, appSecret, { content, response, text }))
          : encrypted;
        if (parsed && typeof parsed === "object" && "code" in parsed && parsed.code !== 0) {
          throw new Error(`DM API ${parsed.code}: ${parsed.message || "unknown error"}`);
        }
        const result = parsed?.data ?? parsed;
        if (edgeCache) {
          writeDmEdgeCache(edgeCache, { path, params, today, data: result, waitUntil });
        }
        return result;
      })();
      inflight.set(cacheKey, task);
      task.catch(() => {
        if (inflight.get(cacheKey) === task) inflight.delete(cacheKey);
      });
      return task;
    },
  };
  return createFallbackClient(env, request, rawClient, options);
}

export function validateDmConfig(env, request) {
  const mode = resolveDataSourceMode(env, request);
  if (mode === 'qb') return env.QB_ACCESS_KEY ? null : json({ error: '当前选择 QB，服务端 QB_ACCESS_KEY 尚未配置。' }, 503);
  if (mode === 'auto' && env.QB_ACCESS_KEY) return null;
  if (!env.INNO_APP_KEY) return json({ error: "Cloudflare Secret INNO_APP_KEY 尚未配置" }, 503);
  if (!env.INNO_APP_SECRET && !env.INNO_SM4_KEY) return json({ error: "Cloudflare Secret INNO_APP_SECRET 尚未配置" }, 503);
  return null;
}

export function apiHeaders() {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: apiHeaders() });
}

function extractDmEncryptedPayload(content, depth = 0) {
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (depth < 4 && looksLikeJson(trimmed)) {
      try {
        return extractDmEncryptedPayload(JSON.parse(trimmed), depth + 1);
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }

  if (content && typeof content === "object") {
    for (const key of ["data", "result", "content", "payload", "cipherText", "ciphertext"]) {
      if (typeof content[key] === "string" && content[key].trim()) {
        return extractDmEncryptedPayload(content[key], depth + 1);
      }
    }

    if ("code" in content && content.code !== 0) {
      throw new Error(`DM API ${content.code}: ${content.message || content.msg || "unknown error"}`);
    }

    if (Array.isArray(content)) return content;
    if (content.data && typeof content.data === "object") return content.data;
    if (content.result && typeof content.result === "object") return content.result;

    const keys = Object.keys(content).slice(0, 12).join(", ");
    throw new Error(`DM response shape unsupported: object keys [${keys}]`);
  }

  throw new Error(`DM response shape unsupported: ${typeof content}`);
}

function decryptDmPayload(encrypted, key, context = {}) {
  if (!looksLikeBase64(encrypted)) {
    throw withDmDiagnostic(
      new Error("DM response is not encrypted base64/base64url text"),
      context,
      encrypted,
    );
  }

  try {
    return sm4DecryptFromBase64Url(encrypted, key);
  } catch (error) {
    throw withDmDiagnostic(error, context, encrypted);
  }
}

function withDmDiagnostic(error, context, encrypted) {
  error.diagnostic = {
    responseContentType: context.response?.headers?.get?.("content-type") || "",
    responsePreview: previewText(context.text),
    extractedPayloadPreview: previewText(encrypted),
    extractedPayloadLength: typeof encrypted === "string" ? encrypted.length : null,
    responseShape: describeShape(context.content),
  };
  return error;
}

function looksLikeJson(value) {
  return (value.startsWith("{") && value.endsWith("}"))
    || (value.startsWith("[") && value.endsWith("]"))
    || (value.startsWith('"') && value.endsWith('"'));
}

function looksLikeBase64(value) {
  const text = String(value || "").trim();
  return Boolean(text) && /^[A-Za-z0-9+/_=\-\s]+$/.test(text);
}

function describeShape(value) {
  if (Array.isArray(value)) return `array(${value.length})`;
  if (value && typeof value === "object") return `object(${Object.keys(value).slice(0, 12).join(",")})`;
  return typeof value;
}

function previewText(value, limit = 300) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function sm4EncryptToBase64Url(plaintext, key) {
  const bytes = pkcs7Pad(utf8Encode(plaintext));
  const roundKeys = sm4RoundKeys(prepareSm4Key(key));
  const output = new Uint8Array(bytes.length);
  for (let offset = 0; offset < bytes.length; offset += 16) {
    output.set(sm4CryptBlock(bytes.subarray(offset, offset + 16), roundKeys), offset);
  }
  return base64UrlEncode(output);
}

function sm4DecryptFromBase64Url(value, key) {
  const bytes = base64UrlDecode(String(value || ""));
  if (!bytes.length || bytes.length % 16 !== 0) throw new Error("DM 返回密文长度不正确");
  const roundKeys = sm4RoundKeys(prepareSm4Key(key)).reverse();
  const output = new Uint8Array(bytes.length);
  for (let offset = 0; offset < bytes.length; offset += 16) {
    output.set(sm4CryptBlock(bytes.subarray(offset, offset + 16), roundKeys), offset);
  }
  return utf8Decode(pkcs7Unpad(output));
}

function prepareSm4Key(key) {
  const source = utf8Encode(String(key || ""));
  const result = new Uint8Array(16);
  result.set(source.slice(0, 16));
  return result;
}

function sm4RoundKeys(keyBytes) {
  const mk = [
    readUint32(keyBytes, 0),
    readUint32(keyBytes, 4),
    readUint32(keyBytes, 8),
    readUint32(keyBytes, 12),
  ];
  const k = [mk[0] ^ FK[0], mk[1] ^ FK[1], mk[2] ^ FK[2], mk[3] ^ FK[3]];
  const rk = [];
  for (let i = 0; i < 32; i += 1) {
    const next = (k[i] ^ sm4KeyTransform((k[i + 1] ^ k[i + 2] ^ k[i + 3] ^ CK[i]) >>> 0)) >>> 0;
    k.push(next);
    rk.push(next);
  }
  return rk;
}

function sm4CryptBlock(block, roundKeys) {
  const x = [
    readUint32(block, 0),
    readUint32(block, 4),
    readUint32(block, 8),
    readUint32(block, 12),
  ];
  for (let i = 0; i < 32; i += 1) {
    x.push((x[i] ^ sm4RoundTransform((x[i + 1] ^ x[i + 2] ^ x[i + 3] ^ roundKeys[i]) >>> 0)) >>> 0);
  }
  const output = new Uint8Array(16);
  writeUint32(output, 0, x[35]);
  writeUint32(output, 4, x[34]);
  writeUint32(output, 8, x[33]);
  writeUint32(output, 12, x[32]);
  return output;
}

function sm4RoundTransform(value) {
  const b = sm4Substitute(value);
  return (b ^ rotl32(b, 2) ^ rotl32(b, 10) ^ rotl32(b, 18) ^ rotl32(b, 24)) >>> 0;
}

function sm4KeyTransform(value) {
  const b = sm4Substitute(value);
  return (b ^ rotl32(b, 13) ^ rotl32(b, 23)) >>> 0;
}

function sm4Substitute(value) {
  return (
    (SBOX[(value >>> 24) & 0xff] << 24)
    | (SBOX[(value >>> 16) & 0xff] << 16)
    | (SBOX[(value >>> 8) & 0xff] << 8)
    | SBOX[value & 0xff]
  ) >>> 0;
}

function rotl32(value, bits) {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

function readUint32(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0)
    | (bytes[offset + 1] << 16)
    | (bytes[offset + 2] << 8)
    | bytes[offset + 3]
  ) >>> 0;
}

function writeUint32(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function pkcs7Pad(bytes) {
  const padding = 16 - (bytes.length % 16 || 16);
  const padLength = bytes.length % 16 === 0 ? 16 : padding;
  const result = new Uint8Array(bytes.length + padLength);
  result.set(bytes);
  result.fill(padLength, bytes.length);
  return result;
}

function pkcs7Unpad(bytes) {
  const padLength = bytes[bytes.length - 1];
  if (padLength < 1 || padLength > 16 || padLength > bytes.length) throw new Error("SM4 padding 不正确");
  for (let i = bytes.length - padLength; i < bytes.length; i += 1) {
    if (bytes[i] !== padLength) throw new Error("SM4 padding 不正确");
  }
  return bytes.slice(0, bytes.length - padLength);
}

function utf8Encode(value) {
  return new TextEncoder().encode(value);
}

function utf8Decode(bytes) {
  return new TextDecoder("utf-8").decode(bytes);
}

function base64UrlEncode(bytes) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value) {
  const padded = String(value || "").replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(padded, "base64"));
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const __test__ = {
  attributedShortNameCandidates,
  ratingDiagnostic,
  applyDmRatingDiscovery,
  dedicatedRatingMatch,
  attachLookupFieldProvenance,
  readD1AppState,
  discoverFullNameBond,
  fullNameIdentity,
  normalizeDmLookup,
  historicalPrimaryWindow,
  sm4RoundKeys,
  sm4CryptBlock,
  prepareSm4Key,
  sm4EncryptToBase64Url,
  sm4DecryptFromBase64Url,
  extractDmEncryptedPayload,
  decryptDmPayload,
  resolvePrimaryWindow,
  closestDmLookupSuggestions,
  applyWindImpliedRating,
  bytesToHex,
  signEnrichToken,
  verifyEnrichToken,
};
