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

import {
  EMAIL_TEMPLATE_COLUMNS,
  default as mailerWorkerDefault,
  sendSecondaryLedgerReport,
  syncedRowToEmailTemplateRow,
  validateEmailTemplateRows,
} from "../mailer-worker.js";
import { onRequestPost as onSecondaryMailProxyPost } from "../functions/api/mail/secondary-ledger.js";

function createMailerTestDb(initialRows = []) {
  const base = createInMemoryLedgerDb();
  const mailLogs = [];
  for (const r of initialRows) {
    base.rows.set(`admin:${r.row_key}`, {
      id: `admin:${r.row_key}`,
      owner_user_id: "admin",
      deleted: 0,
      synced_at: "2026-12-24T09:00:00Z",
      updated_at: "2026-12-24T09:00:00Z",
      ...r,
    });
  }
  const origPrepare = base.prepare.bind(base);
  base.mailLogs = mailLogs;
  base.prepare = (sql) => {
    let args = [];
    if (/INSERT INTO mail_log/i.test(sql)) {
      const s = {
        bind(...p) { args = p; return s; },
        async run() {
          mailLogs.push({ id: args[0], report_date: args[1], sent_at: args[2], subject: args[3], count: args[4], resend_id: args[5], source: args[6] });
          return { meta: { changes: 1 } };
        },
      };
      return s;
    }
    if (/SELECT id, sent_at FROM mail_log/i.test(sql)) {
      const s = {
        bind(...p) { args = p; return s; },
        async first() {
          const prefix = String(args[0] || "").replace(/%$/, "");
          const hit = mailLogs.find((m) => m.id.startsWith(prefix));
          return hit ? { id: hit.id, sent_at: hit.sent_at } : null;
        },
      };
      return s;
    }
    return origPrepare(sql);
  };
  return base;
}

test("maps synced rows to exact 16-column 邮件模板 schema with exchange CSDC & T+1 rollover", () => {
  assert.equal(EMAIL_TEMPLATE_COLUMNS.length, 16);

  // .SH public -> 中证登上海, XTTZ -> 可售类, T+1 on Friday 2026-12-25 -> Monday 2026/12/28
  const pubSh = syncedRowToEmailTemplateRow({
    record: {
      交易日: "2026-12-25",
      债券代码: "246393.SH",
      债券简称: "26泉城02",
      债券类型: "一般公司债",
      净价: "99.5447123",
      "收益率(%)": "1.83",
      估值收益率: "",
      我行方向: "卖出",
      "面值（万元）": "5000",
      交易对手: "华创证券",
      组合: "XTTZ",
      "清算速度(0/1)": "1",
      结算方式: "DVP",
    },
  });
  assert.equal(pubSh["交易对手"], "中证登上海");
  assert.equal(pubSh["净价"], "99.5447");
  assert.equal(pubSh["估值收益率"], "-");
  assert.equal(pubSh["类别"], "可售类");
  assert.equal(pubSh["清算速度"], "T+1");
  assert.equal(pubSh["结算日"], "2026/12/28");
  assert.equal(pubSh["备注"], "低收益减持");
  assert.equal(pubSh["交易员"], "俞维谦");

  // .SZ public -> 中证登深圳, THR -> 应收类
  const pubSz = syncedRowToEmailTemplateRow({
    record: {
      交易日: "2026-12-24",
      债券代码: "148685.SZ",
      债券简称: "24中航K2",
      债券类型: "一般公司债",
      净价: "100.1",
      "收益率(%)": "2.1",
      我行方向: "买入",
      "面值（万元）": "1000",
      交易对手: "国融证券",
      组合: "THR",
      "清算速度(0/1)": "0",
    },
  });
  assert.equal(pubSz["交易对手"], "中证登深圳");
  assert.equal(pubSz["类别"], "应收类");
  assert.equal(pubSz["备注"], "二级买入");

  // Private bond keeps L counterparty even on .SH, i9 -> 交易类
  const privSh = syncedRowToEmailTemplateRow({
    record: {
      交易日: "2026-12-24",
      债券代码: "284328.SH",
      债券简称: "26私募01",
      债券类型: "私募债",
      净价: "100",
      "收益率(%)": "2.0",
      我行方向: "卖出",
      "面值（万元）": "3000",
      交易对手: "联储证券",
      组合: "i9",
      "清算速度(0/1)": "0",
    },
  });
  assert.equal(privSh["交易对手"], "联储证券");
  assert.equal(privSh["类别"], "交易类");

  // Validation allows "-" valuation yield, flags #N/A / missing net price / 0 counterparty
  assert.equal(validateEmailTemplateRows([pubSh, pubSz, privSh]).ok, true);
  const bad = validateEmailTemplateRows([
    { ...privSh, 净价: "", 估值收益率: "#N/A", 交易对手: "0", 类别: "" },
  ]);
  assert.equal(bad.ok, false);
  const badFields = bad.issues.map((i) => i.field);
  assert.ok(badFields.includes("净价"));
  assert.ok(badFields.includes("估值收益率"));
  assert.ok(badFields.includes("交易对手"));
  assert.ok(badFields.includes("类别"));
});

test("safety valve blocks manual 422, alerts test inbox on 17:15 cron, test mail never blocks prod, cron dedups", async () => {
  const originalFetch = globalThis.fetch;
  const sentEmails = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("api.resend.com")) {
      sentEmails.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `resend-${sentEmails.length}` }), { status: 200 });
    }
    return originalFetch(url, init);
  };

  try {
    // 1. Dirty row -> manual returns blocked (422), scheduled sends alert ONLY to outlook
    const dirtyDb = createMailerTestDb([
      {
        row_key: "bad-1", excel_row_num: 1, trade_date: "2026-12-24", bond_code: "102684820.IB",
        bond_name: "26豫投资MTN002", bond_type: "一般中期票据", net_price: "#N/A", yield_pct: "1.85",
        val_yield: "1.86", direction: "卖出", face_value_wan: "2000", real_counterparty: "鹏扬基金",
        counterparty: "0", portfolio: "", settlement_speed: "0",
      },
    ]);
    const envDirty = {
      DB: dirtyDb,
      APP_PASSWORD: "pw",
      RESEND_API_KEY: "re_test",
      MAIL_FROM: "Bond <notify@tempest07.com>",
      TIME_ZONE: "Asia/Shanghai",
    };

    const manualBlockedRes = await mailerWorkerDefault.fetch(
      new Request("https://mailer.test/send-secondary-ledger?date=2026-12-24&mode=prod", {
        method: "POST",
        headers: { Authorization: "Bearer pw" },
      }),
      envDirty,
    );
    assert.equal(manualBlockedRes.status, 422);
    const blockedBody = await manualBlockedRes.json();
    assert.equal(blockedBody.status, "blocked");
    assert.ok(blockedBody.issues.length >= 3);
    assert.equal(sentEmails.length, 0);

    const cronBlocked = await sendSecondaryLedgerReport(envDirty, {
      source: "scheduled", mode: "prod", date: "2026-12-24",
    });
    assert.equal(cronBlocked.status, "blocked_alert_sent");
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].from, "交易明细 <trade_details@tempest07.com>");
    assert.deepEqual(sentEmails[0].to, ["weiqian.yu@outlook.com"]);
    assert.match(sentEmails[0].subject, /【拦截提醒】交易明细261224/);

    // 2. Clean row -> test mail goes to outlook, does NOT block scheduled prod send to CIB emails, 2nd cron skips!
    sentEmails.length = 0;
    const cleanDb = createMailerTestDb([
      {
        row_key: "ok-1", excel_row_num: 1, trade_date: "2026-12-24", bond_code: "102684820.IB",
        bond_name: "26豫投资MTN002", bond_type: "一般中期票据", net_price: "99.5447", yield_pct: "1.85",
        val_yield: "", direction: "卖出", face_value_wan: "2000", real_counterparty: "鹏扬基金",
        counterparty: "鹏扬基金", portfolio: "XTTZ", settlement_speed: "0",
      },
    ]);
    const envClean = { ...envDirty, DB: cleanDb };

    const testSent = await sendSecondaryLedgerReport(envClean, {
      source: "manual", mode: "test", date: "2026-12-24",
    });
    assert.equal(testSent.status, "sent");
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].from, "交易明细 <trade_details@tempest07.com>");
    assert.deepEqual(sentEmails[0].to, ["weiqian.yu@outlook.com"]);
    assert.equal(sentEmails[0].subject, "[测试] 交易明细261224");
    assert.doesNotMatch(sentEmails[0].html, /<h1>/);
    assert.match(sentEmails[0].html, /border-collapse:collapse/);
    assert.match(sentEmails[0].html, /border-bottom:1\.5px solid #8c8c8c/);
    assert.match(sentEmails[0].html, /background:#f2f2f2/);
    assert.match(sentEmails[0].html, /<colgroup>/);
    assert.match(sentEmails[0].html, /table-layout:fixed/);
    assert.match(sentEmails[0].html, /nowrap="nowrap"/);
    assert.match(sentEmails[0].html, /word-break:keep-all/);
    assert.match(sentEmails[0].html, /mso-hide:all/);
    assert.match(sentEmails[0].html, /2026\/12\/24 共 1 笔成交（卖出 1 笔 0\.20 亿）/);
    assert.match(sentEmails[0].html, /&#847;&zwnj;&nbsp;&#8199;&shy;/);
    assert.ok(sentEmails[0].html.indexOf("mso-hide:all") < sentEmails[0].html.indexOf("<table"));

    const prodSent = await sendSecondaryLedgerReport(envClean, {
      source: "scheduled", mode: "prod", date: "2026-12-24",
    });
    assert.equal(prodSent.status, "sent");
    assert.equal(sentEmails.length, 2);
    assert.equal(sentEmails[1].from, "交易明细 <trade_details@tempest07.com>");
    assert.deepEqual(sentEmails[1].to, ["yuweiqian@cib.com.cn", "chenxuzhang@cib.com.cn"]);
    assert.equal(sentEmails[1].subject, "交易明细261224");

    const prodDup = await sendSecondaryLedgerReport(envClean, {
      source: "scheduled", mode: "prod", date: "2026-12-24",
    });
    assert.equal(prodDup.status, "skipped");
    assert.equal(sentEmails.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("secondary mail proxy accepts TRADE_LEDGER_SYNC_TOKEN and forwards date/mode/force", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = async (url) => {
    capturedUrl = String(url);
    return new Response(JSON.stringify({ status: "blocked", issues: [{ field: "净价" }] }), {
      status: 422,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const res = await onSecondaryMailProxyPost({
      env: { TRADE_LEDGER_SYNC_TOKEN: TOKEN, MAILER_APP_PASSWORD: "mpw" },
      request: new Request("https://credit-bond-process.pages.dev/api/mail/secondary-ledger?date=2026-12-24&mode=test&force=1", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
      }),
    });
    assert.equal(res.status, 422);
    assert.match(capturedUrl, /date=2026-12-24/);
    assert.match(capturedUrl, /mode=test/);
    assert.match(capturedUrl, /force=1/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("strips Wind Fetching... placeholders on sync ingest and blocks Fetching... in mail safety valve", async () => {
  const DB = createInMemoryLedgerDb();
  const env = { DB, TRADE_LEDGER_SYNC_TOKEN: TOKEN };
  const syncRes = await onTradeLedgerSyncPost({
    env,
    request: new Request("https://tempest07.com/api/trade-ledger/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        scopeYear: 2026,
        rows: [
          {
            row_key: "k-fetch-1",
            excel_row_num: 3600,
            trade_date: "2026-12-28",
            bond_code: "102585369.IB",
            bond_name: "Fetching...",
            bond_type: "Fetching...",
            net_price: "Fetching...",
            yield_pct: "1.65",
            val_yield: "Fetching...",
            direction: "买入",
            face_value_wan: "1000",
            real_counterparty: "国联民生证券",
            counterparty: "国联民生证券",
            portfolio: "XTTZ",
            settlement_speed: "0",
            row_hash: "hf1",
          },
        ],
      }),
    }),
  });
  assert.equal(syncRes.status, 200);
  const getRes = await onTradeLedgerGet({
    env,
    request: new Request("https://tempest07.com/api/trade-ledger?date=2026-12-28", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    }),
  });
  const gp = await getRes.json();
  assert.equal(gp.rows[0].record["债券简称"], "");
  assert.equal(gp.rows[0].record["债券类型"], "");
  assert.equal(gp.rows[0].record["净价"], "");
  assert.equal(gp.rows[0].record["估值收益率"], "");

  // Even if Fetching... is already stored in D1 (legacy rows), mailer safety valve MUST block it!
  const legacyDb = createMailerTestDb([
    {
      row_key: "f-1", excel_row_num: 1, trade_date: "2026-12-28", bond_code: "102585369.IB",
      bond_name: "Fetching...", bond_type: "Fetching...", net_price: "101.7654", yield_pct: "1.65",
      val_yield: "Fetching...", direction: "买入", face_value_wan: "1000", real_counterparty: "国联民生证券",
      counterparty: "国联民生证券", portfolio: "XTTZ", settlement_speed: "0",
    },
  ]);
  const resBlk = await sendSecondaryLedgerReport(
    { DB: legacyDb, RESEND_API_KEY: "re_test", MAIL_FROM: "Bond <noreply@tempest07.com>" },
    { source: "manual", mode: "prod", date: "2026-12-28" },
  );
  assert.equal(resBlk.status, "blocked");
  assert.ok(resBlk.issues.some((i) => i.field === "债券简称" && /Fetching/.test(i.reason)));
  assert.ok(resBlk.issues.some((i) => i.field === "债券类型" && /Fetching/.test(i.reason)));
  assert.ok(resBlk.issues.some((i) => i.field === "估值收益率" && /Fetching/.test(i.reason)));
});
