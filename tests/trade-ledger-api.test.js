import test from "node:test";
import assert from "node:assert/strict";

import { onRequestGet as onTradeLedgerGet } from "../functions/api/trade-ledger.js";
import { onRequestPost as onTradeLedgerSyncPost } from "../functions/api/trade-ledger/sync.js";
import { buildSecondaryLedgerReportFromDb } from "../mailer-worker.js";

function createInMemoryLedgerDb() {
  const rows = new Map(); // id -> object

  const db = {
    rows,
    batchCalls: 0,
    async batch(stmts) {
      db.batchCalls += 1;
      const results = [];
      for (const stmt of stmts) {
        results.push(await stmt.run());
      }
      return results;
    },
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...params) {
          args = params;
          return stmt;
        },
        async run() {
          if (/CREATE TABLE|CREATE INDEX/i.test(sql)) {
            return { meta: { changes: 0 } };
          }
          if (/INSERT INTO trade_ledger_rows/i.test(sql)) {
            const [
              id, owner_user_id, row_key, excel_row_num,
              negotiation_date, trade_date, bond_code, bond_name, bond_type,
              net_price, yield_pct, val_yield, direction, face_value_wan,
              real_counterparty, counterparty, portfolio, intermediary,
              settlement_speed, cost, spread, settlement_speed_label, settlement_method,
              row_hash, source, synced_at,
            ] = args;
            rows.set(id, {
              id, owner_user_id, row_key, excel_row_num,
              negotiation_date, trade_date, bond_code, bond_name, bond_type,
              net_price, yield_pct, val_yield, direction, face_value_wan,
              real_counterparty, counterparty, portfolio, intermediary,
              settlement_speed, cost, spread, settlement_speed_label, settlement_method,
              row_hash, source, deleted: 0, synced_at, updated_at: synced_at,
            });
            return { meta: { changes: 1 } };
          }
          if (/UPDATE trade_ledger_rows\s+SET deleted = 1/i.test(sql)) {
            const [owner, rowKey, updatedAt] = args;
            const id = `${owner}:${rowKey}`;
            const cur = rows.get(id);
            if (cur && cur.deleted === 0) {
              cur.deleted = 1;
              cur.updated_at = updatedAt;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          return { meta: { changes: 0 } };
        },
        async first() {
          if (/COUNT\(\*\) AS total_active/i.test(sql)) {
            const owner = args[0];
            const active = [...rows.values()].filter((r) => r.owner_user_id === owner && r.deleted === 0);
            const last = active.map((r) => r.synced_at).sort().pop() || "";
            return { total_active: active.length, last_synced_at: last };
          }
          if (/FROM user_app_state/i.test(sql)) {
            return {
              data: JSON.stringify({ secondaryTrades: [], protocolTransfers: [] }),
              revision: 1,
            };
          }
          return null;
        },
        async all() {
          if (/SELECT row_key FROM trade_ledger_rows/i.test(sql)) {
            const [owner, scopeStart] = args;
            return {
              results: [...rows.values()]
                .filter((r) => r.owner_user_id === owner && r.deleted === 0 && r.trade_date >= scopeStart)
                .map((r) => ({ row_key: r.row_key })),
            };
          }
          if (/FROM trade_ledger_rows/i.test(sql)) {
            let list = [...rows.values()].filter((r) => r.deleted === 0);
            const ownerMatch = /owner_user_id = 'admin'/.test(sql) ? "admin" : args[0];
            list = list.filter((r) => r.owner_user_id === ownerMatch);
            if (/trade_date = \?(\d+)/.test(sql)) {
              const pIdx = Number(RegExp.$1) - 1;
              const dt = args[pIdx];
              list = list.filter((r) => r.trade_date === dt);
            }
            if (/trade_date >= \?(\d+)/.test(sql)) {
              const pIdx = Number(RegExp.$1) - 1;
              list = list.filter((r) => r.trade_date >= args[pIdx]);
            }
            if (/trade_date <= \?(\d+)/.test(sql)) {
              const pIdx = Number(RegExp.$1) - 1;
              list = list.filter((r) => r.trade_date <= args[pIdx]);
            }
            if (/bond_code = \?(\d+)/.test(sql)) {
              const pIdx = Number(RegExp.$1) - 1;
              list = list.filter((r) => r.bond_code === args[pIdx]);
            }
            list.sort((a, b) => a.trade_date.localeCompare(b.trade_date) || a.excel_row_num - b.excel_row_num);
            return { results: list };
          }
          return { results: [] };
        },
      };
      return stmt;
    },
  };
  return db;
}

const TOKEN = "test-sync-token-123456";

test("rejects unauthenticated GET and POST requests with 401", async () => {
  const DB = createInMemoryLedgerDb();
  const getRes = await onTradeLedgerGet({
    env: { DB, TRADE_LEDGER_SYNC_TOKEN: TOKEN },
    request: new Request("https://tempest07.com/api/trade-ledger"),
  });
  assert.equal(getRes.status, 401);

  const postRes = await onTradeLedgerSyncPost({
    env: { DB, TRADE_LEDGER_SYNC_TOKEN: TOKEN },
    request: new Request("https://tempest07.com/api/trade-ledger/sync", {
      method: "POST",
      body: JSON.stringify({ rows: [] }),
    }),
  });
  assert.equal(postRes.status, 401);

  const badTokRes = await onTradeLedgerSyncPost({
    env: { DB, TRADE_LEDGER_SYNC_TOKEN: TOKEN },
    request: new Request("https://tempest07.com/api/trade-ledger/sync", {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token" },
      body: JSON.stringify({ rows: [] }),
    }),
  });
  assert.equal(badTokRes.status, 401);
});

test("enforces 2026 scope, upserts idempotently, and handles replace_scope & deleteKeys", async () => {
  const DB = createInMemoryLedgerDb();
  const env = { DB, TRADE_LEDGER_SYNC_TOKEN: TOKEN };

  const syncRes1 = await onTradeLedgerSyncPost({
    env,
    request: new Request("https://tempest07.com/api/trade-ledger/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        scopeYear: 2026,
        rows: [
          {
            row_key: "k-2025",
            trade_date: "2025-12-30",
            bond_code: "102500001.IB",
            direction: "卖出",
            face_value_wan: "1000",
          },
          {
            row_key: "k-2026-1",
            excel_row_num: 3560,
            negotiation_date: "2026-12-23",
            trade_date: "2026-12-24",
            bond_code: "102684820.IB",
            bond_name: "26豫投资MTN002",
            bond_type: "一般中期票据",
            net_price: "99.5447",
            yield_pct: "1.85",
            val_yield: "1.860",
            direction: "卖出",
            face_value_wan: "2000",
            real_counterparty: "鹏扬基金",
            counterparty: "鹏扬基金",
            portfolio: "XTTZ",
            intermediary: "国利",
            settlement_speed: "0",
            row_hash: "h1",
          },
          {
            row_key: "k-2026-2",
            excel_row_num: 3561,
            negotiation_date: "2026-12-23",
            trade_date: "2026-12-24",
            bond_code: "042680413.IB",
            bond_name: "26南电CP003",
            direction: "卖出",
            face_value_wan: "5000",
            real_counterparty: "广发基金",
            counterparty: "广发基金",
            portfolio: "XTTZ",
            intermediary: "深圳",
            settlement_speed: "0",
            row_hash: "h2",
          },
        ],
      }),
    }),
  });
  assert.equal(syncRes1.status, 200);
  const p1 = await syncRes1.json();
  assert.equal(p1.upserted, 2);
  assert.equal(p1.skippedOutOfScope, 1);
  assert.equal(p1.totalActive, 2);
  assert.ok(DB.batchCalls >= 1, "Expected upsertTradeLedgerBatch to use db.batch()");

  // Query canonical 19-column output
  const getRes = await onTradeLedgerGet({
    env,
    request: new Request("https://tempest07.com/api/trade-ledger?date=2026-12-24", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    }),
  });
  assert.equal(getRes.status, 200);
  const gp = await getRes.json();
  assert.equal(gp.count, 2);
  assert.equal(Object.keys(gp.rows[0].record).length, 19);
  assert.equal(gp.rows[0].record["债券简称"], "26豫投资MTN002");
  assert.equal(gp.rows[0].record["净价"], "99.5447");
  assert.equal(gp.rows[0].record["组合"], "XTTZ");
  assert.equal(gp.rows[0].record["清算速度"], "T+0");

  // replace_scope removes missing 2026 row
  const syncRes2 = await onTradeLedgerSyncPost({
    env,
    request: new Request("https://tempest07.com/api/trade-ledger/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        scopeYear: 2026,
        mode: "replace_scope",
        rows: [
          {
            row_key: "k-2026-1",
            excel_row_num: 3560,
            trade_date: "2026-12-24",
            bond_code: "102684820.IB",
            bond_name: "26豫投资MTN002",
            net_price: "99.5500",
            direction: "卖出",
            face_value_wan: "2000",
            real_counterparty: "鹏扬基金",
            counterparty: "鹏扬基金",
            portfolio: "SDR",
            row_hash: "h1-updated",
          },
        ],
      }),
    }),
  });
  const p2 = await syncRes2.json();
  assert.equal(p2.upserted, 1);
  assert.equal(p2.deleted, 1);
  assert.equal(p2.totalActive, 1);

  // Explicit deleteKeys
  const syncRes3 = await onTradeLedgerSyncPost({
    env,
    request: new Request("https://tempest07.com/api/trade-ledger/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        deleteKeys: ["k-2026-1"],
      }),
    }),
  });
  const p3 = await syncRes3.json();
  assert.equal(p3.deleted, 1);
  assert.equal(p3.totalActive, 0);
});

test("mailer-worker prefers synced trade_ledger_rows and falls back when empty", async () => {
  const DB = createInMemoryLedgerDb();
  const env = { DB, TRADE_LEDGER_SYNC_TOKEN: TOKEN, TIME_ZONE: "Asia/Shanghai" };

  // Empty synced table -> falls back cleanly without throwing
  const emptyReport = await buildSecondaryLedgerReportFromDb(env, { date: "2026-12-24" });
  assert.equal(emptyReport.rowCount, 0);

  // Populate one synced row
  await onTradeLedgerSyncPost({
    env,
    request: new Request("https://tempest07.com/api/trade-ledger/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        rows: [
          {
            row_key: "m-1",
            excel_row_num: 3562,
            trade_date: "2026-12-24",
            bond_code: "102684820.IB",
            bond_name: "26豫投资MTN002",
            net_price: "99.5447",
            yield_pct: "1.85",
            direction: "卖出",
            face_value_wan: "2000",
            real_counterparty: "鹏扬基金",
            counterparty: "鹏扬基金",
            portfolio: "XTTZ",
            intermediary: "国利",
            settlement_speed: "0",
          },
        ],
      }),
    }),
  });

  const report = await buildSecondaryLedgerReportFromDb(env, { date: "2026-12-24" });
  assert.equal(report.rowCount, 1);
  assert.equal(report.rows[0].record["债券简称"], "26豫投资MTN002");
  assert.equal(report.rows[0].record["净价"], "99.5447");
  assert.match(report.html, /26豫投资MTN002/);
});
