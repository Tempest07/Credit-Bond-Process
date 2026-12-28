import { adminUser, apiHeaders, json, requireUser } from "./_auth.js";

const DEFAULT_SCOPE_YEAR = 2026;
const MAX_QUERY_LIMIT = 5000;
const DEFAULT_QUERY_LIMIT = 1000;

export async function ensureTradeLedgerSchema(db) {
  if (!db) throw new Error("Cloudflare D1 binding DB is not configured");
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS trade_ledger_rows (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      row_key TEXT NOT NULL,
      excel_row_num INTEGER NOT NULL DEFAULT 0,
      negotiation_date TEXT NOT NULL DEFAULT '',
      trade_date TEXT NOT NULL DEFAULT '',
      bond_code TEXT NOT NULL DEFAULT '',
      bond_name TEXT NOT NULL DEFAULT '',
      bond_type TEXT NOT NULL DEFAULT '',
      net_price TEXT NOT NULL DEFAULT '',
      yield_pct TEXT NOT NULL DEFAULT '',
      val_yield TEXT NOT NULL DEFAULT '',
      direction TEXT NOT NULL DEFAULT '',
      face_value_wan TEXT NOT NULL DEFAULT '',
      real_counterparty TEXT NOT NULL DEFAULT '',
      counterparty TEXT NOT NULL DEFAULT '',
      portfolio TEXT NOT NULL DEFAULT '',
      intermediary TEXT NOT NULL DEFAULT '',
      settlement_speed TEXT NOT NULL DEFAULT '0',
      cost TEXT NOT NULL DEFAULT '',
      spread TEXT NOT NULL DEFAULT '',
      settlement_speed_label TEXT NOT NULL DEFAULT '',
      settlement_method TEXT NOT NULL DEFAULT 'DVP',
      row_hash TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'excel_main',
      deleted INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (owner_user_id, row_key)
    )
  `).run();
  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_trade_ledger_owner_date
      ON trade_ledger_rows(owner_user_id, trade_date, excel_row_num)
  `).run();
  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_trade_ledger_owner_code
      ON trade_ledger_rows(owner_user_id, bond_code, trade_date)
  `).run();
}

export async function requireTradeLedgerAccess(context, { allowSyncToken = false } = {}) {
  const userAuth = await requireUser(context);
  if (!userAuth.response) return userAuth;

  if (allowSyncToken) {
    const expected = String(context.env?.TRADE_LEDGER_SYNC_TOKEN || "").trim();
    const provided = extractSyncToken(context.request);
    if (expected && provided && timingSafeEqual(provided, expected)) {
      return { user: adminUser(), via: "sync_token" };
    }
  }

  return { response: json({ error: "Unauthorized" }, 401) };
}

function extractSyncToken(request) {
  const auth = String(request.headers.get("Authorization") || "").trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1].trim();
  return String(request.headers.get("X-Sync-Token") || "").trim();
}

function timingSafeEqual(left, right) {
  const a = String(left || "");
  const b = String(right || "");
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

const WIND_PLACEHOLDER_RE = /^(?:#N\/A|#VALUE!|#REF!|#DIV\/0!|#NAME\?|#NUM!|#GETTING_DATA|Err:|Wind|正在读取|正在加载|读取中|获取中|计算中|Loading|Fetching|Refreshing|Updating|Calculating|Pending)/i;

function str(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function cleanWindField(value) {
  const s = str(value);
  if (!s || WIND_PLACEHOLDER_RE.test(s)) return "";
  return s;
}

function normDate(value) {
  const s = str(value).slice(0, 10).replace(/\//g, "-");
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (!m) return "";
  return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
}

export function normalizeLedgerInputRow(raw = {}) {
  const rowKey = str(raw.row_key ?? raw.rowKey);
  const tradeDate = normDate(raw.trade_date ?? raw.tradeDate ?? raw["交易日"]);
  const negDate = normDate(raw.negotiation_date ?? raw.negotiationDate ?? raw["谈判日"]);
  const speedRaw = str(raw.settlement_speed ?? raw.settlementSpeed ?? raw["清算速度(0/1)"]);
  const speed = speedRaw === "1" ? "1" : "0";
  const speedLabel = str(raw.settlement_speed_label ?? raw.settlementSpeedLabel ?? raw["清算速度"])
    || (speed === "1" ? "T+1" : "T+0");
  const method = str(raw.settlement_method ?? raw.settlementMethod ?? raw["结算方式"]) || "DVP";

  return {
    row_key: rowKey,
    excel_row_num: Number.isFinite(Number(raw.excel_row_num ?? raw.excelRowNum))
      ? Math.trunc(Number(raw.excel_row_num ?? raw.excelRowNum))
      : 0,
    negotiation_date: negDate,
    trade_date: tradeDate,
    bond_code: str(raw.bond_code ?? raw.bondCode ?? raw["债券代码"]).toUpperCase(),
    bond_name: cleanWindField(raw.bond_name ?? raw.bondName ?? raw["债券简称"]),
    bond_type: cleanWindField(raw.bond_type ?? raw.bondType ?? raw["债券类型"]),
    net_price: cleanWindField(raw.net_price ?? raw.netPrice ?? raw["净价"]),
    yield_pct: cleanWindField(raw.yield_pct ?? raw.yieldPct ?? raw["收益率(%)"]),
    val_yield: cleanWindField(raw.val_yield ?? raw.valYield ?? raw["估值收益率"]),
    direction: str(raw.direction ?? raw["我行方向"]),
    face_value_wan: str(raw.face_value_wan ?? raw.faceValueWan ?? raw["面值（万元）"]),
    real_counterparty: str(raw.real_counterparty ?? raw.realCounterparty ?? raw["真实交易对手"]),
    counterparty: str(raw.counterparty ?? raw["交易对手"]),
    portfolio: str(raw.portfolio ?? raw["组合"]),
    intermediary: str(raw.intermediary ?? raw["中介"]),
    settlement_speed: speed,
    cost: str(raw.cost ?? raw["成本"]),
    spread: str(raw.spread ?? raw["价差"]),
    settlement_speed_label: speedLabel,
    settlement_method: method,
    row_hash: str(raw.row_hash ?? raw.rowHash),
    source: str(raw.source) || "excel_main",
  };
}

export function dbRowToTradeRecordOutput(dbRow = {}) {
  const speed = str(dbRow.settlement_speed) === "1" ? "1" : "0";
  const speedLabel = str(dbRow.settlement_speed_label) || (speed === "1" ? "T+1" : "T+0");
  const record = {
    谈判日: str(dbRow.negotiation_date),
    交易日: str(dbRow.trade_date),
    债券代码: str(dbRow.bond_code),
    债券简称: str(dbRow.bond_name),
    债券类型: str(dbRow.bond_type),
    净价: str(dbRow.net_price),
    "收益率(%)": str(dbRow.yield_pct),
    估值收益率: str(dbRow.val_yield),
    我行方向: str(dbRow.direction),
    "面值（万元）": str(dbRow.face_value_wan),
    真实交易对手: str(dbRow.real_counterparty),
    交易对手: str(dbRow.counterparty),
    组合: str(dbRow.portfolio),
    中介: str(dbRow.intermediary),
    "清算速度(0/1)": speed,
    成本: str(dbRow.cost),
    价差: str(dbRow.spread),
    清算速度: speedLabel,
    结算方式: str(dbRow.settlement_method) || "DVP",
  };
  return {
    id: str(dbRow.id || dbRow.row_key),
    rowKey: str(dbRow.row_key),
    excelRowNum: Number(dbRow.excel_row_num || 0),
    source: str(dbRow.source || "excel_main"),
    rowHash: str(dbRow.row_hash),
    syncedAt: str(dbRow.synced_at),
    updatedAt: str(dbRow.updated_at),
    record,
    sent: false,
  };
}

export async function queryTradeLedgerRows(
  db,
  userId,
  { date = "", fromDate = "", toDate = "", code = "", limit = DEFAULT_QUERY_LIMIT } = {},
) {
  const clauses = ["owner_user_id = ?1", "deleted = 0"];
  const params = [userId];
  let idx = 2;

  const cleanDate = normDate(date);
  if (cleanDate) {
    clauses.push(`trade_date = ?${idx}`);
    params.push(cleanDate);
    idx += 1;
  }
  const cleanFrom = normDate(fromDate);
  if (cleanFrom) {
    clauses.push(`trade_date >= ?${idx}`);
    params.push(cleanFrom);
    idx += 1;
  }
  const cleanTo = normDate(toDate);
  if (cleanTo) {
    clauses.push(`trade_date <= ?${idx}`);
    params.push(cleanTo);
    idx += 1;
  }
  const cleanCode = str(code).toUpperCase();
  if (cleanCode) {
    clauses.push(`bond_code = ?${idx}`);
    params.push(cleanCode);
    idx += 1;
  }

  const safeLimit = Math.max(1, Math.min(MAX_QUERY_LIMIT, Number(limit) || DEFAULT_QUERY_LIMIT));
  const sql = `
    SELECT *
    FROM trade_ledger_rows
    WHERE ${clauses.join(" AND ")}
    ORDER BY trade_date ASC, excel_row_num ASC, row_key ASC
    LIMIT ${safeLimit}
  `;
  const res = await db.prepare(sql).bind(...params).all();
  const rows = (res?.results || []).map(dbRowToTradeRecordOutput);

  const meta = await db.prepare(`
    SELECT MAX(synced_at) AS last_synced_at, COUNT(*) AS total_active
    FROM trade_ledger_rows
    WHERE owner_user_id = ?1 AND deleted = 0
  `).bind(userId).first();

  return {
    rows,
    count: rows.length,
    totalActive: Number(meta?.total_active || 0),
    lastSyncedAt: str(meta?.last_synced_at),
  };
}

export async function upsertTradeLedgerBatch(
  db,
  userId,
  { rows = [], deleteKeys = [], scopeYear = DEFAULT_SCOPE_YEAR, mode = "upsert" } = {},
) {
  const yearNum = Number.isInteger(Number(scopeYear)) && Number(scopeYear) >= 2000
    ? Number(scopeYear)
    : DEFAULT_SCOPE_YEAR;
  const scopeStart = `${yearNum}-01-01`;
  const nowIso = new Date().toISOString();

  const BATCH_CHUNK_SIZE = 50;
  const runStatements = async (stmts) => {
    const results = [];
    for (let i = 0; i < stmts.length; i += BATCH_CHUNK_SIZE) {
      const chunk = stmts.slice(i, i + BATCH_CHUNK_SIZE);
      if (typeof db.batch === "function") {
        const batchRes = await db.batch(chunk);
        if (Array.isArray(batchRes)) results.push(...batchRes);
      } else {
        for (const stmt of chunk) {
          results.push(await stmt.run());
        }
      }
    }
    return results;
  };

  let upserted = 0;
  let skippedOutOfScope = 0;
  const incomingKeys = new Set();
  const upsertSql = `
      INSERT INTO trade_ledger_rows (
        id, owner_user_id, row_key, excel_row_num,
        negotiation_date, trade_date, bond_code, bond_name, bond_type,
        net_price, yield_pct, val_yield, direction, face_value_wan,
        real_counterparty, counterparty, portfolio, intermediary,
        settlement_speed, cost, spread, settlement_speed_label, settlement_method,
        row_hash, source, deleted, synced_at, updated_at
      )
      VALUES (
        ?1, ?2, ?3, ?4,
        ?5, ?6, ?7, ?8, ?9,
        ?10, ?11, ?12, ?13, ?14,
        ?15, ?16, ?17, ?18,
        ?19, ?20, ?21, ?22, ?23,
        ?24, ?25, 0, ?26, ?26
      )
      ON CONFLICT(owner_user_id, row_key) DO UPDATE SET
        excel_row_num = excluded.excel_row_num,
        negotiation_date = excluded.negotiation_date,
        trade_date = excluded.trade_date,
        bond_code = excluded.bond_code,
        bond_name = excluded.bond_name,
        bond_type = excluded.bond_type,
        net_price = excluded.net_price,
        yield_pct = excluded.yield_pct,
        val_yield = excluded.val_yield,
        direction = excluded.direction,
        face_value_wan = excluded.face_value_wan,
        real_counterparty = excluded.real_counterparty,
        counterparty = excluded.counterparty,
        portfolio = excluded.portfolio,
        intermediary = excluded.intermediary,
        settlement_speed = excluded.settlement_speed,
        cost = excluded.cost,
        spread = excluded.spread,
        settlement_speed_label = excluded.settlement_speed_label,
        settlement_method = excluded.settlement_method,
        row_hash = excluded.row_hash,
        source = excluded.source,
        deleted = 0,
        synced_at = excluded.synced_at,
        updated_at = excluded.updated_at
    `;
  const upsertStmts = [];

  for (const raw of Array.isArray(rows) ? rows : []) {
    const item = normalizeLedgerInputRow(raw);
    if (!item.row_key) continue;
    if (!item.trade_date || item.trade_date < scopeStart) {
      skippedOutOfScope += 1;
      continue;
    }
    incomingKeys.add(item.row_key);
    const id = `${userId}:${item.row_key}`;
    upsertStmts.push(db.prepare(upsertSql).bind(
      id, userId, item.row_key, item.excel_row_num,
      item.negotiation_date, item.trade_date, item.bond_code, item.bond_name, item.bond_type,
      item.net_price, item.yield_pct, item.val_yield, item.direction, item.face_value_wan,
      item.real_counterparty, item.counterparty, item.portfolio, item.intermediary,
      item.settlement_speed, item.cost, item.spread, item.settlement_speed_label, item.settlement_method,
      item.row_hash, item.source, nowIso,
    ));
    upserted += 1;
  }
  await runStatements(upsertStmts);

  const deleteSql = `
      UPDATE trade_ledger_rows
      SET deleted = 1, updated_at = ?3
      WHERE owner_user_id = ?1 AND row_key = ?2 AND deleted = 0
    `;
  const deleteStmts = [];
  for (const key of Array.isArray(deleteKeys) ? deleteKeys : []) {
    const cleanKey = str(key);
    if (!cleanKey) continue;
    deleteStmts.push(db.prepare(deleteSql).bind(userId, cleanKey, nowIso));
  }

  if (mode === "replace_scope") {
    const existingRes = await db.prepare(`
      SELECT row_key FROM trade_ledger_rows
      WHERE owner_user_id = ?1 AND trade_date >= ?2 AND deleted = 0
    `).bind(userId, scopeStart).all();
    for (const r of existingRes?.results || []) {
      const k = str(r.row_key);
      if (k && !incomingKeys.has(k)) {
        deleteStmts.push(db.prepare(deleteSql).bind(userId, k, nowIso));
      }
    }
  }
  const deleteResults = await runStatements(deleteStmts);
  const deleted = deleteResults.reduce((acc, r) => acc + Number(r?.meta?.changes || 0), 0);

  const countRow = await db.prepare(`
    SELECT COUNT(*) AS total_active
    FROM trade_ledger_rows
    WHERE owner_user_id = ?1 AND deleted = 0
  `).bind(userId).first();

  return {
    upserted,
    deleted,
    skippedOutOfScope,
    totalActive: Number(countRow?.total_active || 0),
    scopeYear: yearNum,
    syncedAt: nowIso,
  };
}

export { apiHeaders, DEFAULT_SCOPE_YEAR };
