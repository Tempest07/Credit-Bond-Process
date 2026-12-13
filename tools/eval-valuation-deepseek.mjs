#!/usr/bin/env node
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createQbClient } from "../functions/api/qb/client.js";
import { createFallbackClient } from "../functions/api/qb/fallback.js";
import { collectModelValuationEvidence } from "../functions/api/dm/valuation.js";
import { analyzeValuationWithDeepseek } from "../functions/api/_valuation-deepseek.js";
import { normalizeMarketImpliedRating } from "../bond-ratings.js";

const DEFAULT_SCRATCH_DIR = process.env.VALUATION_EVAL_DIR
  || "C:\\Users\\weiqi\\.gemini\\antigravity\\brain\\8e8dea0e-b45c-4732-b30b-8184ca719c97\\scratch";

const DEFAULT_EVAL_NOW_ISO = "2026-12-13T09:00:00Z";
const DEFAULT_EVAL_TODAY = "2026-12-13";
const DEFAULT_VAL_DATE = "2026-12-11";

const ISSUER_CANDIDATES = [
  "国家电网有限公司",
  "中国华能集团有限公司",
  "中国中铁股份有限公司",
  "江苏交通控股有限公司",
  "山东高速集团有限公司",
  "广州地铁集团有限公司",
  "陕西煤业化工集团有限责任公司",
  "成都兴城投资集团有限公司",
  "武汉城市建设集团有限公司",
  "青岛城市建设投资（集团）有限责任公司",
  "西安城市基础设施建设投资集团有限公司",
  "常州市城市建设（集团）有限公司",
  "湖州市城市投资发展集团有限公司",
  "镇江城市建设产业集团有限公司",
  "无锡产业发展集团有限公司",
  "南京扬子国资投资集团有限责任公司",
];

function parseArgs(argv) {
  const opts = {
    scratchDir: DEFAULT_SCRATCH_DIR,
    envFile: "",
    collect: false,
    runTag: "",
    compare: null,
    concurrency: 3,
    limit: 0,
    model: "deepseek-flash",
    thinking: "enabled",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--collect") opts.collect = true;
    else if (a === "--run") opts.runTag = argv[++i] || "run";
    else if (a === "--compare") opts.compare = [argv[++i], argv[++i]];
    else if (a === "--env-file") opts.envFile = argv[++i] || "";
    else if (a === "--scratch-dir") opts.scratchDir = argv[++i] || DEFAULT_SCRATCH_DIR;
    else if (a === "--concurrency") opts.concurrency = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--limit") opts.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--model") opts.model = argv[++i] || "deepseek-flash";
    else if (a === "--thinking") opts.thinking = argv[++i] || "enabled";
  }
  return opts;
}

function loadEnvInMemory(envFile) {
  const loaded = {};
  if (envFile && existsSync(envFile)) {
    const text = readFileSync(envFile, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && val) loaded[key] = val;
    }
  }
  return {
    QB_ACCESS_KEY: process.env.QB_ACCESS_KEY || loaded.QB_ACCESS_KEY || "",
    DEEPSEEK_API_KEY: process.env.VALUATION_DEEPSEEK_API_KEY
      || process.env.DEEPSEEK_API_KEY
      || loaded.VALUATION_DEEPSEEK_API_KEY
      || loaded.DEEPSEEK_API_KEY
      || "",
  };
}

class DiskCachedQbStore {
  constructor(cachePath, qbAccessKey, today = DEFAULT_EVAL_TODAY) {
    this.cachePath = cachePath;
    this.qbAccessKey = qbAccessKey;
    this.today = today;
    this.data = {};
    this.dirty = false;
    this.hits = 0;
    this.misses = 0;
    if (existsSync(cachePath)) {
      try {
        this.data = JSON.parse(readFileSync(cachePath, "utf8")) || {};
      } catch {
        this.data = {};
      }
    }
  }

  cacheKey(apiName, params = {}) {
    const clean = Object.fromEntries(
      Object.entries(params).filter(([, v]) => v !== null && v !== undefined && v !== ""),
    );
    return `${apiName}|${JSON.stringify(Object.entries(clean).sort(([a], [b]) => a.localeCompare(b)))}`;
  }

  save() {
    if (!this.dirty) return;
    mkdirSync(dirname(this.cachePath), { recursive: true });
    writeFileSync(this.cachePath, JSON.stringify(this.data, null, 2), "utf8");
    this.dirty = false;
  }

  createRequestQbClient() {
    const store = this;
    const baseScope = () => ({
      codes: new Set(),
      names: new Set(),
      basicByCode: new Map(),
      issuerNameBySocietyCode: new Map(),
    });
    return {
      today: store.today,
      fetchedAt: DEFAULT_EVAL_NOW_ISO,
      scope: baseScope(),
      throwIfBlocked() {},
      async query(apiName, params = {}, options = {}) {
        const key = store.cacheKey(apiName, params);
        if (Object.prototype.hasOwnProperty.call(store.data, key)) {
          store.hits += 1;
          return structuredClone(store.data[key]);
        }
        if (!store.qbAccessKey) {
          throw new Error(`Cache miss for ${apiName} and QB_ACCESS_KEY is missing`);
        }
        const live = createQbClient({ QB_ACCESS_KEY: store.qbAccessKey }, {
          edgeCache: null,
          deadline: Date.now() + 30000,
        });
        live.today = store.today;
        const rows = await live.query(apiName, params, options);
        store.misses += 1;
        store.data[key] = rows;
        store.dirty = true;
        return structuredClone(rows);
      },
    };
  }
}

function makeEvalDmClient(store) {
  const qbClient = store.createRequestQbClient();
  return createFallbackClient(
    { DATA_SOURCE_MODE: "qb", QB_ACCESS_KEY: "cached-in-memory" },
    null,
    null,
    { qbClient },
  );
}

function parseIsoDate(s) {
  const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function yearsBetween(start, end) {
  const a = parseIsoDate(start);
  const b = parseIsoDate(end);
  if (!a || !b) return null;
  return (b.getTime() - a.getTime()) / (365 * 24 * 60 * 60 * 1000);
}

function parseResidualYears(text = "") {
  const s = String(text || "").trim().toUpperCase();
  if (!s) return null;
  let m = s.match(/^(\d+(?:\.\d+)?)\s*(D|天|日)$/);
  if (m) return Number(m[1]) / 365;
  m = s.match(/^(\d+(?:\.\d+)?)\s*(M|月)$/);
  if (m) return Number(m[1]) / 12;
  m = s.match(/^([\d.+/]+)\s*(Y|年)$/);
  if (m) {
    const vals = m[1].split("/").map((p) => Number(p.split("+")[0])).filter(Number.isFinite);
    return vals.length ? Math.max(...vals) : null;
  }
  m = s.match(/(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?/);
  if (m && m[0]) return Number(m[1] || 0) + Number(m[2] || 0) / 12 + Number(m[3] || 0) / 365;
  return null;
}

function inferOfferingLabel(row) {
  const text = [
    row.ofr_typ,
    row.sec_shrt_nm,
    row.sec_full_nm,
    row.bond_typ,
    row.bond_subtyp,
  ].filter(Boolean).join(" ").toUpperCase();
  if (/PPN|定向|私募|非公开|PRV/.test(text)) return "私募";
  if (/公开|公募|PUB|MTN|SCP|CP|公司债|企业债/.test(text)) return "公募";
  return "";
}

function venueFromCode(code) {
  if (code.endsWith(".IB")) return "银行间";
  if (code.endsWith(".SH")) return "上交所";
  if (code.endsWith(".SZ")) return "深交所";
  return "";
}

function isSimpleBond(row) {
  const text = [row.sec_shrt_nm, row.sec_full_nm, row.trm_strc, row.bond_typ, row.bond_subtyp]
    .filter(Boolean).join(" ").toUpperCase();
  if (row.is_perpetual_bond === "Y" || /永续|可续期|\+N/.test(text)) return false;
  if (/次级|二级资本|资本补充|TLAC|劣后/.test(text)) return false;
  if (/ABS|ABN|资产支持|可转债|可交换|REIT/.test(text)) return false;
  return true;
}

function isExercisable(row, valDate) {
  if (row.nxt_strike_dt) {
    const d = String(row.nxt_strike_dt).slice(0, 10);
    if (d > valDate) return true;
  }
  const text = [row.trm_strc, row.sec_trm].filter(Boolean).join(" ");
  return /\d\s*\+\s*\d/.test(text) || row.embeddedopt === "Y";
}

function isTechBond(row) {
  const text = [row.sec_shrt_nm, row.sec_full_nm].filter(Boolean).join(" ");
  return /科创|科技创新|创新创业|双创/.test(text);
}

function bondClassOf(row) {
  const text = [row.sec_shrt_nm, row.sec_full_nm, row.bond_typ, row.bond_subtyp, row.ss_sec_code]
    .filter(Boolean).join(" ").toUpperCase();
  if (/SCP|超短期融资券/.test(text)) return "SCP";
  if (/(^|[^S])CP|短期融资券/.test(text)) return "CP";
  if (/MTN|中期票据/.test(text)) return "MTN";
  if (/PPN|定向/.test(text)) return "PPN";
  if (/企业债/.test(text)) return "企业债";
  if (/公司债|\.SH|\.SZ/.test(text)) return "公司债";
  return "";
}

async function collectDataset(store, scratchDir) {
  console.log("Collecting real-market LOO dataset from QB (zero secrets written)...");
  const qb = store.createRequestQbClient();
  const issuerSummaries = [];

  for (const issuerName of ISSUER_CANDIDATES) {
    try {
      const issuers = await qb.query("issuerInfo", { issuer_name: issuerName });
      const exact = issuers.filter((r) => String(r.issuer_name || "").replace(/\s+/g, "") === issuerName.replace(/\s+/g, ""));
      const insCode = exact[0]?.institution_code;
      if (!insCode) {
        console.log(`  [skip] ${issuerName}: no exact institution_code`);
        continue;
      }
      const active = await qb.query("activeBondInfoByIssuer", { ins_code: insCode });
      const filtered = active.filter((r) => /^\d{6,12}\.(IB|SH|SZ)$/.test(String(r.ss_sec_code || "").toUpperCase()) && isSimpleBond(r));
      if (filtered.length < 4) {
        console.log(`  [skip] ${issuerName}: only ${filtered.length} simple active bonds`);
        continue;
      }

      // Fetch ChinaBond valuations in chunks of 20 on DEFAULT_VAL_DATE
      const codes = [...new Set(filtered.map((r) => String(r.ss_sec_code).toUpperCase()))].slice(0, 60);
      const valByCode = new Map();
      for (let i = 0; i < codes.length; i += 20) {
        const batch = codes.slice(i, i + 20);
        const rows = await qb.query("cdcBondValuation", { bond_code_par: batch.join(","), date: DEFAULT_VAL_DATE, page: 1, pageSize: 100 });
        for (const r of rows) {
          const c = String(r.sec_code || "").toUpperCase();
          if (String(r.val_type ?? "") !== "1") continue;
          if (!valByCode.has(c)) valByCode.set(c, []);
          valByCode.get(c).push(r);
        }
      }

      const priced = [];
      for (const b of filtered) {
        const code = String(b.ss_sec_code).toUpperCase();
        const vRows = valByCode.get(code) || [];
        if (!vRows.length) continue;
        const ex = isExercisable(b, DEFAULT_VAL_DATE);
        const targetFlag = ex ? "行权" : "到期";
        const matched = vRows.filter((r) =>
          (r.optionflag === targetFlag || (!ex && !r.optionflag))
          && r.credibility === "推荐"
          && Number.isFinite(Number(r.val_yield))
          && Number(r.val_yield) > 0
          && Number(r.val_yield) < 20,
        );
        if (matched.length !== 1) continue;
        const v = matched[0];
        const implied = normalizeMarketImpliedRating(v.implied_rating);
        let years = null;
        if (ex && b.nxt_strike_dt) {
          years = yearsBetween(DEFAULT_VAL_DATE, String(b.nxt_strike_dt).slice(0, 10));
        } else {
          years = parseResidualYears(b.residual_maturity);
        }
        if (!Number.isFinite(years) || years < 0.25 || years > 15) continue;
        const offeringType = inferOfferingLabel(b);
        if (!offeringType) continue;
        const venue = venueFromCode(code);
        const market = venue === "银行间" ? "interbank" : "exchange";
        const tech = market === "exchange" && isTechBond(b);
        const bClass = bondClassOf(b);
        priced.push({
          securityId: code,
          shortName: String(b.sec_shrt_nm || "").trim(),
          fullName: String(b.sec_full_nm || b.sec_shrt_nm || "").trim(),
          issuerName,
          offeringType,
          venue,
          market,
          exchangeTech: tech,
          bondClass: bClass,
          exercisable: ex,
          years: Number(years.toFixed(4)),
          durationText: ex ? `${years.toFixed(4)}+1Y` : `${years.toFixed(4)}Y`,
          trueYield: Number(v.val_yield),
          yieldBasis: ex ? "行权收益率" : "到期收益率",
          valuationDate: DEFAULT_VAL_DATE,
          impliedRating: implied || "",
          credibility: v.credibility,
        });
      }

      if (priced.length >= 4) {
        const ratings = [...new Set(priced.map((p) => p.impliedRating).filter(Boolean))];
        const markets = [...new Set(priced.map((p) => `${p.market}:${p.exchangeTech ? "tech" : "std"}`))];
        console.log(`  [ok] ${issuerName}: ${priced.length} priced rec bonds | ratings=${ratings.join(",")} | buckets=${markets.join(",")}`);
        issuerSummaries.push({ issuerName, priced });
      } else {
        console.log(`  [skip] ${issuerName}: only ${priced.length} recommended priced bonds`);
      }
    } catch (err) {
      console.log(`  [err] ${issuerName}: ${err.message}`);
    }
    store.save();
  }

  // Select balanced 20-24 LOO holdout cases across 5 buckets
  const cases = [];
  const usedIds = new Set();

  function addCase(bond, bucket, { hideRating = false } = {}) {
    if (usedIds.has(bond.securityId)) return false;
    usedIds.add(bond.securityId);
    cases.push({
      id: `${bucket}_${cases.length + 1}`,
      bucket,
      issuerName: bond.issuerName,
      holdoutSecurityId: bond.securityId,
      shortName: bond.shortName,
      trueYield: bond.trueYield,
      yieldBasis: bond.yieldBasis,
      valuationDate: bond.valuationDate,
      trueImpliedRating: bond.impliedRating,
      hideRating,
      targetInput: {
        securityId: bond.securityId,
        issuerName: bond.issuerName,
        shortName: bond.shortName,
        fullName: bond.fullName,
        durationText: bond.durationText,
        offeringType: bond.offeringType,
        venue: bond.venue,
        hiddenRating: hideRating ? "" : bond.impliedRating,
      },
    });
    return true;
  }

  function comparablePeers(all, target) {
    return all.filter((b) =>
      b.securityId !== target.securityId
      && b.offeringType === target.offeringType
      && b.exercisable === target.exercisable
      && (
        b.bondClass === target.bondClass
        || (["MTN", "公司债", "企业债"].includes(b.bondClass) && ["MTN", "公司债", "企业债"].includes(target.bondClass))
      ),
    );
  }

  // Bucket C: Cross-market / exchange-tech cases (target in one market/tech bucket, issuer has BOTH buckets)
  for (const { priced } of issuerSummaries) {
    if (cases.filter((c) => c.bucket === "C_cross_market").length >= 5) break;
    const pubPlain = priced.filter((b) => b.offeringType === "公募" && !b.exercisable && ["MTN", "公司债", "企业债"].includes(b.bondClass));
    const exTech = pubPlain.filter((b) => b.market === "exchange" && b.exchangeTech);
    const exStd = pubPlain.filter((b) => b.market === "exchange" && !b.exchangeTech);
    const ib = pubPlain.filter((b) => b.market === "interbank");
    // Prefer exchange-tech when interbank/exchange-std also exist; else exchange-std when interbank exists
    const pick = (exTech.length >= 2 && (ib.length >= 2 || exStd.length >= 2))
      ? exTech.sort((a, b) => Math.abs(a.years - 3) - Math.abs(b.years - 3))[0]
      : (exStd.length >= 2 && ib.length >= 2)
        ? exStd.sort((a, b) => Math.abs(a.years - 3) - Math.abs(b.years - 3))[0]
        : null;
    if (pick && comparablePeers(priced, pick).length >= 3) {
      addCase(pick, "C_cross_market");
    }
  }

  // Bucket D: Exercisable or Private (PPN / 私募)
  for (const { priced } of issuerSummaries) {
    if (cases.filter((c) => c.bucket === "D_exercisable_or_private").length >= 4) break;
    const privOrEx = priced.filter((b) => (b.exercisable || b.offeringType === "私募") && comparablePeers(priced, b).length >= 2);
    if (privOrEx.length) {
      const sorted = privOrEx.sort((a, b) => comparablePeers(priced, b).length - comparablePeers(priced, a).length);
      addCase(sorted[0], "D_exercisable_or_private");
    }
  }

  // Bucket B: Sparse edge (shortest or longest tenor, especially AA+ / AA / AA(2) issuers!)
  const sortedForB = [...issuerSummaries].sort((a, b) => {
    const score = (s) => s.priced.some((p) => p.impliedRating === "AA(2)") ? 0
      : s.priced.some((p) => p.impliedRating === "AA+") ? 1
      : s.priced.some((p) => p.impliedRating === "AA") ? 2 : 3;
    return score(a) - score(b);
  });
  for (const { priced } of sortedForB) {
    if (cases.filter((c) => c.bucket === "B_sparse_edge").length >= 5) break;
    const pubPlain = priced.filter((b) => b.offeringType === "公募" && !b.exercisable && !usedIds.has(b.securityId) && comparablePeers(priced, b).length >= 3);
    if (pubPlain.length < 3) continue;
    const byY = [...pubPlain].sort((a, b) => a.years - b.years);
    const longest = byY.at(-1);
    const secondLongest = byY.at(-2);
    // Pick longest edge if gap to nearest peer is >= 0.4Y (tests extrapolation & curve calibration)
    const candidate = (longest.years - secondLongest.years >= 0.35) ? longest : byY[0];
    addCase(candidate, "B_sparse_edge");
  }

  // Bucket E: Missing hiddenRating input (real bonds with unanimous candidate impliedRating, deliberately hiding hiddenRating)
  for (const { priced } of sortedForB) {
    if (cases.filter((c) => c.bucket === "E_missing_hidden_rating").length >= 4) break;
    const ratings = [...new Set(priced.map((p) => p.impliedRating).filter(Boolean))];
    if (ratings.length !== 1) continue;
    const pubPlain = priced.filter((b) => b.offeringType === "公募" && !b.exercisable && !usedIds.has(b.securityId) && comparablePeers(priced, b).length >= 3);
    if (!pubPlain.length) continue;
    const mid = [...pubPlain].sort((a, b) => Math.abs(a.years - 3) - Math.abs(b.years - 3))[0];
    addCase(mid, "E_missing_hidden_rating", { hideRating: true });
  }

  // Bucket A: Dense interior (peers on both sides within ~1.2Y)
  for (const { priced } of issuerSummaries) {
    if (cases.filter((c) => c.bucket === "A_dense_interior").length >= 6) break;
    const pubPlain = priced.filter((b) => b.offeringType === "公募" && !b.exercisable && !usedIds.has(b.securityId));
    for (const b of pubPlain.sort((x, y) => Math.abs(x.years - 3) - Math.abs(y.years - 3))) {
      const peers = comparablePeers(priced, b).filter((p) => p.market === b.market && p.exchangeTech === b.exchangeTech);
      const shorter = peers.filter((p) => p.years < b.years - 0.1 && b.years - p.years <= 1.5);
      const longer = peers.filter((p) => p.years > b.years + 0.1 && p.years - b.years <= 1.5);
      if (shorter.length && longer.length) {
        if (addCase(b, "A_dense_interior")) break;
      }
    }
  }

  // Verify each selected case has valid non-empty evidence when run through collectModelValuationEvidence
  const verifiedCases = [];
  for (const item of cases) {
    const dm = makeEvalDmClient(store);
    try {
      const ev = await collectModelValuationEvidence(dm, item.targetInput, { now: new Date(DEFAULT_EVAL_NOW_ISO) });
      const hasHoldout = ev.candidates.some((c) => c.securityId === item.holdoutSecurityId);
      if (hasHoldout) {
        console.log(`  [drop-leak] ${item.id} ${item.shortName}: holdout still in candidates`);
        continue;
      }
      if (ev.candidates.length < 2) {
        console.log(`  [drop-sparse] ${item.id} ${item.shortName}: only ${ev.candidates.length} candidates`);
        continue;
      }
      verifiedCases.push({
        ...item,
        initialCandidateCount: ev.candidates.length,
        initialHasCurve: Boolean(ev.curve),
      });
    } catch (err) {
      console.log(`  [drop-err] ${item.id} ${item.shortName}: ${err.message}`);
    }
    store.save();
  }

  mkdirSync(scratchDir, { recursive: true });
  const outPath = join(scratchDir, "valuation-loo-cases.json");
  const payload = {
    createdAt: new Date().toISOString(),
    evalNowIso: DEFAULT_EVAL_NOW_ISO,
    evalToday: DEFAULT_EVAL_TODAY,
    valuationDate: DEFAULT_VAL_DATE,
    source: "QB / 中债估值 (cdcBondValuation, activeBondInfoByIssuer, issuerInfo)",
    unit: "% (errors in bp)",
    count: verifiedCases.length,
    cases: verifiedCases,
  };
  writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
  store.save();

  console.log(`\nSaved ${verifiedCases.length} verified LOO cases to ${outPath}`);
  const byBucket = {};
  for (const c of verifiedCases) byBucket[c.bucket] = (byBucket[c.bucket] || 0) + 1;
  console.log("Bucket distribution:", byBucket);
  console.log("Ratings distribution:", countBy(verifiedCases, (c) => c.trueImpliedRating || "NONE"));
}

function countBy(arr, fn) {
  const out = {};
  for (const x of arr) {
    const k = fn(x);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function mean(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
}

function r2(n) {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function summarizeRecords(records) {
  const total = records.length;
  const predicted = records.filter((r) => r.status === "predicted");
  const abstained = records.filter((r) => r.status === "abstained");
  const failed = records.filter((r) => r.status === "failed");
  const absErrs = predicted.map((r) => r.absErrBp).sort((a, b) => a - b);
  const signedErrs = predicted.map((r) => r.signedErrBp);
  const naiveAbsErrs = predicted.map((r) => r.naiveAbsErrBp).filter(Number.isFinite).sort((a, b) => a - b);
  const firstPass = records.filter((r) => r.status !== "failed" && r.attempts === 1).length;
  const finalPass = records.filter((r) => r.status !== "failed").length;

  return {
    total,
    predicted: predicted.length,
    abstained: abstained.length,
    failed: failed.length,
    firstAttemptPassRatePct: total ? r2((firstPass / total) * 100) : null,
    finalPassRatePct: total ? r2((finalPass / total) * 100) : null,
    abstentionRatePct: total ? r2((abstained.length / total) * 100) : null,
    maeBp: r2(mean(absErrs)),
    medianAbsErrBp: r2(quantile(absErrs, 0.5)),
    p90AbsErrBp: r2(quantile(absErrs, 0.9)),
    maxAbsErrBp: absErrs.length ? r2(absErrs.at(-1)) : null,
    signedBiasBp: r2(mean(signedErrs)),
    within2bpPct: predicted.length ? r2((absErrs.filter((e) => e <= 2).length / predicted.length) * 100) : null,
    within3bpPct: predicted.length ? r2((absErrs.filter((e) => e <= 3).length / predicted.length) * 100) : null,
    within5bpPct: predicted.length ? r2((absErrs.filter((e) => e <= 5).length / predicted.length) * 100) : null,
    naiveMaeBp: r2(mean(naiveAbsErrs)),
    naiveMedianAbsErrBp: r2(quantile(naiveAbsErrs, 0.5)),
    avgLatencyMs: Math.round(mean(records.map((r) => r.latencyMs).filter(Number.isFinite)) || 0),
    avgReasoningTokens: Math.round(mean(records.map((r) => r.reasoningTokens).filter(Number.isFinite)) || 0),
  };
}

async function runEvaluation(store, opts, secrets) {
  if (!secrets.DEEPSEEK_API_KEY) {
    throw new Error("DEEPSEEK_API_KEY is missing. Pass --env-file or set DEEPSEEK_API_KEY.");
  }
  const casesPath = join(opts.scratchDir, "valuation-loo-cases.json");
  if (!existsSync(casesPath)) {
    throw new Error(`Frozen dataset not found at ${casesPath}. Run --collect first.`);
  }
  const dataset = JSON.parse(readFileSync(casesPath, "utf8"));
  const list = opts.limit > 0 ? dataset.cases.slice(0, opts.limit) : dataset.cases;
  console.log(`Running eval tag="${opts.runTag}" on ${list.length} frozen LOO cases (model=${opts.model}, thinking=${opts.thinking}, concurrency=${opts.concurrency})...`);

  const records = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) break;
      const item = list[idx];
      const dm = makeEvalDmClient(store);
      const started = Date.now();
      let evidence;
      try {
        evidence = await collectModelValuationEvidence(dm, item.targetInput, { now: new Date(dataset.evalNowIso) });
      } catch (err) {
        records[idx] = {
          id: item.id, bucket: item.bucket, issuerName: item.issuerName, shortName: item.shortName,
          holdoutSecurityId: item.holdoutSecurityId, trueYield: item.trueYield, trueImpliedRating: item.trueImpliedRating,
          status: "failed", error: `evidence: ${err.message}`, latencyMs: Date.now() - started,
        };
        console.log(`  [${idx + 1}/${list.length}] FAIL(evidence) ${item.id} ${item.shortName}: ${err.message}`);
        continue;
      }

      if (evidence.candidates.some((c) => c.securityId === item.holdoutSecurityId)) {
        throw new Error(`DATA LEAKAGE DETECTED: holdout ${item.holdoutSecurityId} present in candidates for ${item.id}`);
      }

      const targetYears = evidence.targets[0]?.years;
      const samePool = evidence.candidates.filter((c) => evidence.targets[0]?.candidateSecurityIds?.includes(c.securityId));
      const nearest = [...samePool].sort((a, b) => Math.abs(a.years - targetYears) - Math.abs(b.years - targetYears))[0];
      const naivePred = nearest?.rate ?? null;
      const naiveAbsErrBp = Number.isFinite(naivePred) ? Number((Math.abs(naivePred - item.trueYield) * 100).toFixed(2)) : null;

      try {
        const res = await analyzeValuationWithDeepseek(
          evidence,
          { experiences: [], cases: [] },
          {
            DEEPSEEK_API_KEY: secrets.DEEPSEEK_API_KEY,
            VALUATION_DEEPSEEK_MODEL: opts.model,
            VALUATION_DEEPSEEK_THINKING: opts.thinking,
            VALUATION_DEEPSEEK_TIMEOUT_MS: 90000,
          },
        );
        const r0 = res.output.results[0];
        const totalMs = res.calls.reduce((s, c) => s + (c.totalMs || 0), 0);
        const reasoningTokens = res.calls.reduce((s, c) => s + (c.reasoningTokens || 0), 0);
        const methods = [...new Set((r0.comparables || []).map((c) => c.tenorBasis?.method).filter(Boolean))];
        const marketMethods = [...new Set((r0.comparables || []).map((c) => c.marketBasis?.method || (c.marketAdjustmentBp ? "adj" : "none")))];
        if (r0.center === null) {
          records[idx] = {
            id: item.id, bucket: item.bucket, issuerName: item.issuerName, shortName: item.shortName,
            holdoutSecurityId: item.holdoutSecurityId, trueYield: item.trueYield, trueImpliedRating: item.trueImpliedRating,
            hideRating: item.hideRating, hasCurve: Boolean(evidence.curve), curveName: evidence.curve?.name || "",
            candidateCount: evidence.candidates.length, naivePred, naiveAbsErrBp,
            status: "abstained", pred: null, signedErrBp: null, absErrBp: null,
            attempts: res.attempts, latencyMs: totalMs, reasoningTokens,
            methods, marketMethods, reasons: r0.reasons, limitations: r0.limitations,
            comparables: [],
          };
          console.log(`  [${idx + 1}/${list.length}] ABSTAIN ${item.id} ${item.shortName} (curve=${Boolean(evidence.curve)}, att=${res.attempts}, ${totalMs}ms)`);
        } else {
          const signedErrBp = Number(((r0.center - item.trueYield) * 100).toFixed(2));
          const absErrBp = Number(Math.abs(signedErrBp).toFixed(2));
          records[idx] = {
            id: item.id, bucket: item.bucket, issuerName: item.issuerName, shortName: item.shortName,
            holdoutSecurityId: item.holdoutSecurityId, trueYield: item.trueYield, trueImpliedRating: item.trueImpliedRating,
            hideRating: item.hideRating, hasCurve: Boolean(evidence.curve), curveName: evidence.curve?.name || "",
            candidateCount: evidence.candidates.length, naivePred, naiveAbsErrBp,
            status: "predicted", pred: r0.center, signedErrBp, absErrBp,
            attempts: res.attempts, latencyMs: totalMs, reasoningTokens,
            methods, marketMethods,
            selectedCount: r0.comparables.length,
            comparables: r0.comparables.map((c) => ({
              id: c.securityId, w: c.weight, tenorBp: c.tenorAdjustmentBp, mktBp: c.marketAdjustmentBp,
              adj: c.adjustedYield, method: c.tenorBasis?.method, mktMethod: c.marketBasis?.method || "none",
            })),
            reasons: r0.reasons, limitations: r0.limitations,
          };
          const flag = absErrBp > 3 ? " [!>3bp]" : "";
          console.log(`  [${idx + 1}/${list.length}] ${item.id} ${item.shortName}: true=${item.trueYield.toFixed(4)} pred=${r0.center.toFixed(4)} err=${signedErrBp >= 0 ? "+" : ""}${signedErrBp}bp (naive=${naiveAbsErrBp}bp, curve=${Boolean(evidence.curve)}, m=${methods.join("/")}, att=${res.attempts}, ${totalMs}ms)${flag}`);
        }
      } catch (err) {
        records[idx] = {
          id: item.id, bucket: item.bucket, issuerName: item.issuerName, shortName: item.shortName,
          holdoutSecurityId: item.holdoutSecurityId, trueYield: item.trueYield, trueImpliedRating: item.trueImpliedRating,
          hideRating: item.hideRating, hasCurve: Boolean(evidence.curve), curveName: evidence.curve?.name || "",
          candidateCount: evidence.candidates.length, naivePred, naiveAbsErrBp,
          status: "failed", error: err.message, attempts: 2, latencyMs: Date.now() - started,
        };
        console.log(`  [${idx + 1}/${list.length}] FAIL ${item.id} ${item.shortName}: ${err.message}`);
      }
      store.save();
    }
  }

  await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));
  store.save();

  const overall = summarizeRecords(records);
  const buckets = {};
  for (const b of [...new Set(records.map((r) => r.bucket))].sort()) {
    buckets[b] = summarizeRecords(records.filter((r) => r.bucket === b));
  }
  const issues = records.filter((r) => r.status !== "predicted" || r.absErrBp > 3 || r.attempts > 1);

  const report = {
    tag: opts.runTag,
    ranAt: new Date().toISOString(),
    model: opts.model,
    thinking: opts.thinking,
    valuationDate: dataset.valuationDate,
    source: dataset.source,
    qbCacheStats: { hits: store.hits, misses: store.misses },
    overall,
    buckets,
    issuesCount: issues.length,
    records,
  };

  const outPath = join(opts.scratchDir, `valuation-eval-${opts.runTag}.json`);
  writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`\n=== SUMMARY: ${opts.runTag} ===`);
  console.log(JSON.stringify(overall, null, 2));
  console.log("Per-bucket MAE (bp):");
  for (const [b, s] of Object.entries(buckets)) {
    console.log(`  ${b}: pred=${s.predicted}/${s.total}, MAE=${s.maeBp}bp, Med=${s.medianAbsErrBp}bp, Max=${s.maxAbsErrBp}bp, Naive=${s.naiveMaeBp}bp, Pass@1=${s.firstAttemptPassRatePct}%`);
  }
  if (issues.length) {
    console.log(`\nCases with |err|>3bp, retries, abstentions, or failures (${issues.length}):`);
    for (const r of issues) {
      console.log(`  ${r.id} [${r.bucket}] ${r.shortName} (${r.trueImpliedRating || "?"}): status=${r.status}, true=${r.trueYield}, pred=${r.pred}, err=${r.signedErrBp}bp, curve=${r.hasCurve}, att=${r.attempts}, m=${(r.methods || []).join("/")}, errMsg=${r.error || ""}`);
    }
  }
  console.log(`\nSaved report to ${outPath} (QB cache hits=${store.hits}, misses=${store.misses})`);
}

function compareReports(aArg, bArg, scratchDir) {
  const resolveFile = (x) => existsSync(x) ? x : join(scratchDir, `valuation-eval-${x}.json`);
  const a = JSON.parse(readFileSync(resolveFile(aArg), "utf8"));
  const b = JSON.parse(readFileSync(resolveFile(bArg), "utf8"));
  console.log(`\n=== COMPARE: ${a.tag}  vs  ${b.tag} ===`);
  const keys = [
    "predicted", "abstained", "failed",
    "maeBp", "medianAbsErrBp", "p90AbsErrBp", "maxAbsErrBp", "signedBiasBp",
    "within2bpPct", "within3bpPct", "within5bpPct",
    "naiveMaeBp", "firstAttemptPassRatePct", "finalPassRatePct", "avgLatencyMs",
  ];
  for (const k of keys) {
    const va = a.overall[k];
    const vb = b.overall[k];
    const delta = (Number.isFinite(va) && Number.isFinite(vb)) ? Number((vb - va).toFixed(2)) : "";
    console.log(`  ${k.padEnd(25)} ${String(va).padStart(10)}  ->  ${String(vb).padStart(10)}   (delta=${delta})`);
  }
  console.log("\nPer-bucket MAE (bp):");
  for (const bk of Object.keys(a.buckets)) {
    const ba = a.buckets[bk];
    const bb = b.buckets[bk];
    console.log(`  ${bk.padEnd(25)} ${String(ba?.maeBp).padStart(7)}bp (pred ${ba?.predicted}/${ba?.total}) -> ${String(bb?.maeBp).padStart(7)}bp (pred ${bb?.predicted}/${bb?.total})`);
  }
  const mapA = new Map(a.records.map((r) => [r.id, r]));
  const diffs = [];
  for (const rb of b.records) {
    const ra = mapA.get(rb.id);
    if (!ra) continue;
    const ea = ra.absErrBp;
    const eb = rb.absErrBp;
    if (Number.isFinite(ea) && Number.isFinite(eb)) {
      diffs.push({ id: rb.id, shortName: rb.shortName, bucket: rb.bucket, ea, eb, delta: Number((eb - ea).toFixed(2)) });
    } else if (ra.status !== rb.status) {
      diffs.push({ id: rb.id, shortName: rb.shortName, bucket: rb.bucket, ea: ra.status, eb: rb.status, delta: 0 });
    }
  }
  diffs.sort((x, y) => x.delta - y.delta);
  console.log("\nBiggest improvements:");
  for (const d of diffs.slice(0, 6)) console.log(`  ${d.id} ${d.shortName}: ${d.ea}bp -> ${d.eb}bp (${d.delta}bp)`);
  console.log("Biggest regressions:");
  for (const d of diffs.slice(-4).reverse()) console.log(`  ${d.id} ${d.shortName}: ${d.ea}bp -> ${d.eb}bp (+${d.delta}bp)`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.compare) {
    compareReports(opts.compare[0], opts.compare[1], opts.scratchDir);
    return;
  }
  const secrets = loadEnvInMemory(opts.envFile);
  const cachePath = join(opts.scratchDir, "qb-eval-cache.json");
  const store = new DiskCachedQbStore(cachePath, secrets.QB_ACCESS_KEY);
  if (opts.collect) {
    await collectDataset(store, opts.scratchDir);
  }
  if (opts.runTag) {
    await runEvaluation(store, opts, secrets);
  }
  if (!opts.collect && !opts.runTag) {
    console.log("Usage: node tools/eval-valuation-deepseek.mjs [--env-file PATH] [--collect] [--run TAG] [--compare A B]");
  }
}

main().catch((err) => {
  console.error("Eval failed:", err.message);
  process.exit(1);
});
