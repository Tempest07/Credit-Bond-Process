import { TRADE_RECORD_COLUMNS } from "./trade-record-converter.js";
import { readStoredStateRow } from "./state-storage.js";
import {
  buildTradeRecordRows,
  buildTradeRecordTableText,
} from "./trade-record-ledger.js";

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_TIME_ZONE = "Asia/Shanghai";
const REPORT_KIND = "today-bid-opinions";
const SECONDARY_LEDGER_REPORT_KIND = "secondary-trade-ledger";
const BID_PENDING_STATUSES = new Set(["未投标", "待投标"]);

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      return jsonResponse(errorPayload(error), 500);
    }
  },

  async scheduled(event, env, context) {
    context.waitUntil(
      sendTodayReport(env, {
        source: "scheduled",
        now: new Date(event.scheduledTime || Date.now()),
      }).catch((error) => {
        console.error("Scheduled mail failed", error);
      }),
    );
  },
};

export async function handleRequest(request, env) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  if (url.pathname === "/" && request.method === "GET") {
    return htmlResponse(controlPage());
  }

  if (url.pathname === "/health" && request.method === "GET") {
    return jsonResponse({ status: "ok" }, 200, request);
  }

  const auth = await authorize(request, env);
  if (auth.response) return auth.response;

  if (url.pathname === "/preview-today" && request.method === "GET") {
    const report = await buildReportFromDb(env, {
      date: url.searchParams.get("date") || "",
      now: new Date(),
    });
    return jsonResponse(report, 200, request);
  }

  if (url.pathname === "/send-today" && request.method === "POST") {
    const result = await sendTodayReport(env, {
      source: "manual",
      date: url.searchParams.get("date") || "",
      now: new Date(),
    });
    return jsonResponse(result, result.status === "sent" ? 200 : 202, request);
  }

  if (url.pathname === "/preview-secondary-ledger" && request.method === "GET") {
    const report = await buildSecondaryLedgerReportFromDb(env, {
      date: url.searchParams.get("date") || "",
      now: new Date(),
    });
    return jsonResponse(report, 200, request);
  }

  if (url.pathname === "/send-secondary-ledger" && request.method === "POST") {
    const result = await sendSecondaryLedgerReport(env, {
      source: "manual",
      date: url.searchParams.get("date") || "",
      now: new Date(),
    });
    return jsonResponse(result, result.status === "sent" ? 200 : 202, request);
  }

  return jsonResponse({ error: "Not Found" }, 404, request);
}

export async function sendTodayReport(env, options = {}) {
  validateMailEnv(env);
  await ensureMailLogSchema(env.DB);

  const report = await buildReportFromDb(env, options);
  const sendEmpty = stringFlag(env.MAIL_SEND_EMPTY);
  if (!report.projects.length && !sendEmpty) {
    return {
      status: "skipped",
      reason: "今天没有待投标项目",
      date: report.date,
      projectCount: 0,
    };
  }

  const sent = await sendWithResend(env, report);
  const logId = `${REPORT_KIND}:${report.date}:${crypto.randomUUID()}`;
  const sentAt = new Date().toISOString();
  await env.DB.prepare(`
    INSERT INTO mail_log (id, report_date, sent_at, subject, project_count, resend_id, source)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
  `).bind(
    logId,
    report.date,
    sentAt,
    report.subject,
    report.projects.length,
    sent.id || "",
    options.source || "manual",
  ).run();

  return {
    status: "sent",
    date: report.date,
    subject: report.subject,
    projectCount: report.projects.length,
    ...(report.stateRevision != null ? { stateRevision: report.stateRevision } : {}),
    resendId: sent.id || "",
    sentAt,
  };
}

export async function buildReportFromDb(env, options = {}) {
  const { data: state, revision } = await loadStateWithMeta(env.DB);
  const report = buildTodayMail(state, {
    date: normalizeDate(options.date) || localDate(options.now || new Date(), env.TIME_ZONE || DEFAULT_TIME_ZONE),
    timeZone: env.TIME_ZONE || DEFAULT_TIME_ZONE,
    now: options.now || new Date(),
  });
  return revision === null ? report : { ...report, stateRevision: revision };
}

export async function sendSecondaryLedgerReport(env, options = {}) {
  validateMailEnv(env);
  await ensureMailLogSchema(env.DB);

  const report = await buildSecondaryLedgerReportFromDb(env, options);
  const sendEmpty = stringFlag(env.MAIL_SEND_EMPTY);
  if (!report.rows.length && !sendEmpty) {
    return {
      status: "skipped",
      reason: "当日没有二级成交台账记录",
      date: report.date,
      rowCount: 0,
    };
  }

  const sent = await sendWithResend(env, report);
  const logId = `${SECONDARY_LEDGER_REPORT_KIND}:${report.date}:${crypto.randomUUID()}`;
  const sentAt = new Date().toISOString();
  await env.DB.prepare(`
    INSERT INTO mail_log (id, report_date, sent_at, subject, project_count, resend_id, source)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
  `).bind(
    logId,
    report.date,
    sentAt,
    report.subject,
    report.rows.length,
    sent.id || "",
    options.source || "manual",
  ).run();

  return {
    status: "sent",
    date: report.date,
    subject: report.subject,
    rowCount: report.rows.length,
    tradeCount: report.tradeCount,
    protocolCount: report.protocolCount,
    resendId: sent.id || "",
    sentAt,
  };
}

export async function buildSecondaryLedgerReportFromDb(env, options = {}) {
  const targetDate = normalizeDate(options.date) || localDate(options.now || new Date(), env.TIME_ZONE || DEFAULT_TIME_ZONE);
  const syncedRows = await loadSyncedTradeLedgerRows(env.DB, targetDate);
  if (syncedRows.length) {
    return buildSecondaryLedgerMailFromRows(syncedRows, {
      date: targetDate,
      timeZone: env.TIME_ZONE || DEFAULT_TIME_ZONE,
      now: options.now || new Date(),
    });
  }
  const { data: state, revision } = await loadStateWithMeta(env.DB);
  const report = buildSecondaryLedgerMail(state, {
    date: targetDate,
    timeZone: env.TIME_ZONE || DEFAULT_TIME_ZONE,
    now: options.now || new Date(),
  });
  return revision === null ? report : { ...report, stateRevision: revision };
}

async function loadSyncedTradeLedgerRows(db, date) {
  if (!db || !date) return [];
  try {
    const res = await db.prepare(`
      SELECT *
      FROM trade_ledger_rows
      WHERE owner_user_id = 'admin' AND trade_date = ?1 AND deleted = 0
      ORDER BY excel_row_num ASC, row_key ASC
    `).bind(date).all();
    return (res?.results || []).map((r) => {
      const speed = String(r.settlement_speed || "0") === "1" ? "1" : "0";
      return {
        id: String(r.id || r.row_key || ""),
        source: "synced_excel",
        record: {
          谈判日: String(r.negotiation_date || ""),
          交易日: String(r.trade_date || ""),
          债券代码: String(r.bond_code || ""),
          债券简称: String(r.bond_name || ""),
          债券类型: String(r.bond_type || ""),
          净价: String(r.net_price || ""),
          "收益率(%)": String(r.yield_pct || ""),
          估值收益率: String(r.val_yield || ""),
          我行方向: String(r.direction || ""),
          "面值（万元）": String(r.face_value_wan || ""),
          真实交易对手: String(r.real_counterparty || ""),
          交易对手: String(r.counterparty || ""),
          组合: String(r.portfolio || ""),
          中介: String(r.intermediary || ""),
          "清算速度(0/1)": speed,
          成本: String(r.cost || ""),
          价差: String(r.spread || ""),
          清算速度: String(r.settlement_speed_label || (speed === "1" ? "T+1" : "T+0")),
          结算方式: String(r.settlement_method || "DVP"),
        },
        sent: false,
      };
    });
  } catch {
    return [];
  }
}

export function buildSecondaryLedgerMailFromRows(rows = [], options = {}) {
  const date = normalizeDate(options.date) || localDate(options.now || new Date(), options.timeZone || DEFAULT_TIME_ZONE);
  const subject = `二级成交台账${formatSubjectDate(date)}`;
  return {
    date,
    subject,
    rowCount: rows.length,
    tradeCount: rows.length,
    protocolCount: 0,
    rows,
    text: buildSecondaryLedgerText(rows, date),
    html: buildSecondaryLedgerHtml(rows, date),
  };
}

export function buildTodayMail(state, options = {}) {
  const date = normalizeDate(options.date) || localDate(options.now || new Date(), options.timeZone || DEFAULT_TIME_ZONE);
  const projects = selectTodayBidProjects(state.projects || [], date);
  const subject = buildSubject(date);
  const text = buildTextMail(projects);
  const html = buildHtmlMail(projects, date);
  return {
    date,
    subject,
    projectCount: projects.length,
    projects: projects.map((project) => ({
      id: project.id || "",
      shortName: project.shortName || "",
      cutoffAt: project.cutoffAt || "",
    })),
    text,
    html,
  };
}

export function buildSecondaryLedgerMail(state, options = {}) {
  const date = normalizeDate(options.date) || localDate(options.now || new Date(), options.timeZone || DEFAULT_TIME_ZONE);
  const rows = selectSecondaryLedgerRows(state, date);
  const subject = `二级成交台账${formatSubjectDate(date)}`;
  return {
    date,
    subject,
    rowCount: rows.length,
    tradeCount: rows.filter((row) => row.source === "secondary").length,
    protocolCount: rows.filter((row) => row.source === "protocol").length,
    rows,
    text: buildSecondaryLedgerText(rows, date),
    html: buildSecondaryLedgerHtml(rows, date),
  };
}

export function selectSecondaryLedgerRows(state = {}, date) {
  return buildTradeRecordRows(state, date);
}

export function selectTodayBidProjects(projects = [], date) {
  return projects
    .filter((project) =>
      BID_PENDING_STATUSES.has(String(project.status || "").trim())
      && String(project.cutoffAt || "").slice(0, 10) === date
    )
    .sort((left, right) =>
      String(left.cutoffAt || "").localeCompare(String(right.cutoffAt || ""))
      || String(left.shortName || "").localeCompare(String(right.shortName || ""))
    );
}

function buildSubject(date) {
  return `流程意见${formatSubjectDate(date)}`;
}

function formatSubjectDate(date) {
  const match = String(date || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return "";
  return `${match[1].slice(2)}${match[2]}${match[3]}`;
}

function buildTextMail(projects) {
  if (!projects.length) return "今日暂无待投标项目。";
  return projects.map((project, index) => [
    `${index + 1}. ${project.shortName || "未命名项目"}`,
    "项目简表：",
    formatProjectBrief(project),
    "",
    "流程意见：",
    formatOpinion(project),
  ].join("\n")).join("\n\n");
}

function buildHtmlMail(projects, date) {
  const body = projects.length
    ? projects.map((project, index) => `
      <section class="project">
        <h2>${index + 1}. ${escapeHtml(project.shortName || "未命名项目")}</h2>
        <h3>项目简表：</h3>
        <pre>${escapeHtml(formatProjectBrief(project))}</pre>
        <h3>流程意见：</h3>
        <pre>${escapeHtml(formatOpinion(project))}</pre>
      </section>
    `).join("")
    : "<p>今日暂无待投标项目。</p>";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <style>
    body { margin: 0; padding: 24px; color: #202124; background: #f6f7f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; line-height: 1.7; }
    main { max-width: 920px; margin: 0 auto; padding: 24px; border: 1px solid #e6e8ef; border-radius: 14px; background: #fff; }
    h1 { margin: 0 0 18px; font-size: 20px; }
    h2 { margin: 0 0 10px; color: #1f3a8a; font-size: 16px; }
    h3 { margin: 12px 0 6px; font-size: 13px; }
    .project { margin-top: 18px; padding-top: 18px; border-top: 1px solid #e6e8ef; }
    .project:first-of-type { border-top: 0; }
    pre { margin: 0; padding: 12px; border-radius: 10px; background: #f8fafc; white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: 13px; }
    .date { color: #64748b; font-size: 12px; }
  </style>
</head>
<body>
  <main>
    <h1>今日流程意见提示</h1>
    <p class="date">日期：${escapeHtml(date)}</p>
    ${body}
  </main>
</body>
</html>`;
}

function buildSecondaryLedgerText(rows, date) {
  if (!rows.length) return `${date} 暂无二级成交台账记录。`;
  return [`二级成交台账 ${date}`, buildTradeRecordTableText(rows)].join("\n");
}

function buildSecondaryLedgerHtml(rows, date) {
  const body = rows.length
    ? `
      <table>
        <thead>
          <tr>
            ${TRADE_RECORD_COLUMNS.map((column) => `<th>${escapeHtml(column)}</th>`).join("")}
          </tr>
        </thead>
        <tbody>
          ${rows.map((row) => `
            <tr>
              ${TRADE_RECORD_COLUMNS.map((column) => `<td>${escapeHtml(row.record?.[column] || "")}</td>`).join("")}
            </tr>
          `).join("")}
        </tbody>
      </table>`
    : "<p>当日暂无二级成交台账记录。</p>";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <style>
    body { margin: 0; padding: 24px; color: #202124; background: #f6f7f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; line-height: 1.7; }
    main { max-width: 1080px; margin: 0 auto; padding: 24px; border: 1px solid #e6e8ef; border-radius: 14px; background: #fff; }
    h1 { margin: 0 0 8px; font-size: 20px; }
    .date { margin: 0 0 18px; color: #64748b; font-size: 12px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { padding: 8px 9px; border: 1px solid #e5e7eb; text-align: left; vertical-align: top; }
    th { color: #1f3a8a; background: #f8fafc; }
    tbody tr:nth-child(even) { background: #fbfdff; }
  </style>
</head>
<body>
  <main>
    <h1>二级成交台账</h1>
    <p class="date">日期：${escapeHtml(date)}</p>
    ${body}
  </main>
</body>
</html>`;
}

function formatProjectBrief(project) {
  const sourceText = String(project.sourceText || "").trim();
  if (sourceText) return sourceText;

  const tranches = Array.isArray(project.tranches) ? project.tranches : [];
  const lines = [
    `简称：${project.shortName || "待补"}`,
    `主体：${project.issuerName || "待补"}`,
    `分行：${project.branch || "待补"}`,
    `发行场所：${project.venue || "待补"}`,
    `主承身份：${project.sponsorStatus || "待补"}`,
    `主承销商：${project.leadUnderwriter || "待补"}`,
    `截标时间：${formatDateTime(project.cutoffAt)}`,
  ];

  for (const tranche of tranches) {
    const inquiry = formatInquiry(tranche);
    lines.push([
      `品种：${tranche.shortName || project.shortName || "待补"}`,
      `期限：${tranche.durationText || "待补"}`,
      `询价区间：${inquiry}`,
      `比例限制：${formatPercentValue(tranche.suggestedRatio)}`,
      `表内投标：${formatBid(tranche)}`,
    ].join("；"));
  }

  return lines.join("\n");
}

function formatOpinion(project) {
  return String(project.opinion || "").trim() || "【暂无流程意见】";
}

async function loadStateWithMeta(db) {
  if (!db) throw new Error("D1 binding DB 尚未配置");
  let userRow;
  try {
    userRow = await readStoredStateRow(db, "current", ["admin"]);
  } catch (error) {
    if (!/no such table:\s*user_app_state\b/i.test(String(error?.message || error))) throw error;
  }
  if (userRow) {
    const revision = userRow.revision !== undefined && userRow.revision !== null && Number.isInteger(Number(userRow.revision))
      ? Number(userRow.revision)
      : null;
    return { data: userRow.data, revision };
  }
  const row = await readStoredStateRow(db, "legacy", []);
  return {
    data: row ? row.data : { version: 2, issuers: [], projects: [], updatedAt: null },
    revision: null,
  };
}

async function loadState(db) {
  return (await loadStateWithMeta(db)).data;
}

async function sendWithResend(env, report) {
  const timeoutMs = positiveInteger(env.RESEND_TIMEOUT_MS) || 15000;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let response;

  try {
    response = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: splitEmails(env.MAIL_TO),
        cc: splitEmails(env.MAIL_CC),
        bcc: splitEmails(env.MAIL_BCC),
        reply_to: env.MAIL_REPLY_TO || undefined,
        subject: report.subject,
        text: report.text,
        html: report.html,
      }),
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Resend 请求超过 ${Math.round(timeoutMs / 1000)} 秒仍未返回，请稍后重试或检查 RESEND_API_KEY / MAIL_FROM / MAIL_TO 配置`);
    }
    throw new Error(`无法连接 Resend：${error.message || error}`);
  } finally {
    clearTimeout(timeoutId);
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.message || payload.error || `Resend 发送失败：HTTP ${response.status}`);
  }
  return payload;
}

async function ensureMailLogSchema(db) {
  if (!db) throw new Error("D1 binding DB 尚未配置");
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS mail_log (
      id TEXT PRIMARY KEY,
      report_date TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      subject TEXT NOT NULL,
      project_count INTEGER NOT NULL,
      resend_id TEXT,
      source TEXT
    )
  `).run();
}

function validateMailEnv(env) {
  if (!env.RESEND_API_KEY) throw new Error("Secret RESEND_API_KEY 尚未配置");
  if (!env.MAIL_FROM) throw new Error("Variable MAIL_FROM 尚未配置");
  if (!env.MAIL_TO) throw new Error("Variable MAIL_TO 尚未配置");
}

async function authorize(request, env) {
  const password = String(env.ADMIN_PASSWORD || env.APP_PASSWORD || "").trim();
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!password && !token) return { response: jsonResponse({ error: "Secret APP_PASSWORD 尚未配置" }, 503, request) };
  if (token && password && await timingSafeEqualStrings(token, password)) return { userId: "admin" };
  if (!token) return { response: jsonResponse({ error: "Unauthorized" }, 401, request) };
  if (!env.DB && password) return { response: jsonResponse({ error: "Unauthorized" }, 401, request) };
  if (!env.DB) return { response: jsonResponse({ error: "D1 binding DB 尚未配置" }, 503, request) };

  try {
    const row = await env.DB.prepare(`
      SELECT u.id, u.username, u.nickname, u.role
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?1 AND s.expires_at > ?2 AND u.role = 'admin'
    `).bind(await sha256Hex(token), new Date().toISOString()).first();
    if (row?.id && row.role === "admin") return { userId: row.id };
  } catch {
    if (!password) return { response: jsonResponse({ error: "Secret APP_PASSWORD 尚未配置" }, 503, request) };
  }

  return { response: jsonResponse({ error: "Unauthorized" }, 401, request) };
}

async function timingSafeEqualStrings(left, right) {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(left || ""))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(right || ""))),
  ]);
  const bytesA = new Uint8Array(a);
  const bytesB = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) diff |= bytesA[i] ^ bytesB[i];
  return diff === 0 && String(left || "").length === String(right || "").length;
}

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function legacyAuthorize(request, env) {
  if (!env.APP_PASSWORD) return jsonResponse({ error: "Secret APP_PASSWORD 尚未配置" }, 503);
  const authorization = request.headers.get("Authorization") || "";
  if (authorization === `Bearer ${env.APP_PASSWORD}`) return null;
  return jsonResponse({ error: "Unauthorized" }, 401);
}

function controlPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>流程意见邮件发送</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; color: #1f2937; background: linear-gradient(135deg, #eef2ff, #f8fafc); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    main { width: min(920px, calc(100vw - 32px)); padding: 24px; border: 1px solid #e5e7eb; border-radius: 18px; background: rgba(255,255,255,.92); box-shadow: 0 24px 70px rgba(15,23,42,.12); }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p { margin: 0 0 18px; color: #64748b; }
    label { display: grid; gap: 8px; margin: 14px 0; font-size: 13px; font-weight: 700; }
    input { min-height: 40px; padding: 8px 10px; border: 1px solid #dbe1ea; border-radius: 10px; font: inherit; }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; margin: 16px 0; }
    button { min-height: 40px; padding: 0 14px; border: 1px solid #c7d2fe; border-radius: 999px; color: #1e3a8a; background: #eef2ff; font-weight: 800; cursor: pointer; }
    button.primary { color: #fff; background: #2563eb; border-color: #2563eb; }
    pre { min-height: 260px; max-height: 60vh; overflow: auto; padding: 14px; border: 1px solid #e5e7eb; border-radius: 12px; background: #0f172a; color: #e2e8f0; white-space: pre-wrap; word-break: break-word; }
  </style>
</head>
<body>
  <main>
    <h1>流程意见邮件发送</h1>
    <p>输入项目中心口令后，可预览或发送“今日待投标”项目的流程意见邮件。</p>
    <label>口令<input id="password" type="password" autocomplete="current-password" placeholder="APP_PASSWORD"></label>
    <label>日期（可留空，默认今天）<input id="date" type="date"></label>
    <div class="actions">
      <button id="preview">预览今日邮件</button>
      <button class="primary" id="send">发送今日邮件</button>
    </div>
    <pre id="output">等待操作...</pre>
  </main>
  <script>
    const output = document.querySelector("#output");
    const password = document.querySelector("#password");
    const date = document.querySelector("#date");
    function query() {
      const params = new URLSearchParams();
      if (date.value) params.set("date", date.value);
      const text = params.toString();
      return text ? "?" + text : "";
    }
    async function call(path, method = "GET") {
      output.textContent = "处理中...";
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 45000);
      try {
        const response = await fetch(path, {
          method,
          headers: { Authorization: "Bearer " + password.value },
          signal: controller.signal,
        });
        const text = await response.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch (error) {
          data = {
            status: "error",
            httpStatus: response.status,
            message: "Worker 返回了非 JSON 内容",
            body: text.slice(0, 1000),
          };
        }
        output.textContent = JSON.stringify({
          ok: response.ok,
          httpStatus: response.status,
          ...data,
        }, null, 2);
      } catch (error) {
        output.textContent = JSON.stringify({
          status: "error",
          message: controller.signal.aborted ? "请求超过 45 秒仍未返回" : String(error.message || error),
        }, null, 2);
      } finally {
        clearTimeout(timeoutId);
      }
    }
    document.querySelector("#preview").onclick = () => call("/preview-today" + query());
    document.querySelector("#send").onclick = () => call("/send-today" + query(), "POST");
  </script>
</body>
</html>`;
}

function jsonResponse(data, status = 200, request = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(request),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function errorPayload(error) {
  return {
    status: "error",
    error: error.message || String(error),
    hint: guessErrorHint(error),
  };
}

function guessErrorHint(error) {
  const message = String(error?.message || error || "");
  if (/RESEND_API_KEY/i.test(message)) return "请检查 Worker Secret RESEND_API_KEY 是否已填写并重新部署";
  if (/MAIL_FROM/i.test(message)) return "请检查 Worker Text 变量 MAIL_FROM；无自有域名测试时可用：流程意见提示 <onboarding@resend.dev>";
  if (/MAIL_TO/i.test(message)) return "请检查 Worker Text 变量 MAIL_TO；使用 onboarding@resend.dev 测试时，收件人通常必须是 Resend 账号邮箱";
  if (/403|domain|verify|sender|from/i.test(message)) return "这通常是 Resend 发件域名/发件人限制：无自有域名时 MAIL_FROM 用 onboarding@resend.dev，MAIL_TO 用 Resend 账号邮箱";
  if (/401|API key|Unauthorized/i.test(message)) return "这通常是 Resend API Key 不正确或没有保存为 Secret";
  return "请把这段 JSON 错误内容发给我，我可以继续定位";
}

function htmlResponse(html) {
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'",
    },
  });
}

function corsHeaders(request = null) {
  const origin = String(request?.headers?.get?.("Origin") || "").trim();
  const allowedOrigin = origin === "https://tempest07.com"
    || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin)
    ? origin
    : "";
  return {
    ...(allowedOrigin ? { "Access-Control-Allow-Origin": allowedOrigin, Vary: "Origin" } : {}),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
  };
}

function splitEmails(value = "") {
  const emails = String(value || "")
    .split(/[,\n;]/)
    .map((item) => item.trim())
    .filter(Boolean);
  return emails.length ? emails : undefined;
}

function localDate(value, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

function normalizeDate(value) {
  const text = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function formatDateTime(value) {
  const text = String(value || "").trim();
  if (!text) return "待补";
  return text.replace("T", " ");
}

function formatInquiry(tranche) {
  const low = numberOrNull(tranche?.inquiryLow);
  const high = numberOrNull(tranche?.inquiryHigh);
  return Number.isFinite(low) && Number.isFinite(high)
    ? `${formatNumber(low)}%-${formatNumber(high)}%`
    : "待补";
}

function formatPercentValue(value) {
  const number = numberOrNull(value);
  return Number.isFinite(number) ? `${formatNumber(number)}%` : "待补";
}

function formatBid(tranche) {
  const rate = numberOrNull(tranche?.bidRate);
  const amount = numberOrNull(tranche?.bidAmount);
  if (!Number.isFinite(rate) && !Number.isFinite(amount)) return "待补";
  return `${Number.isFinite(rate) ? `${formatNumber(rate)}%` : "利率待补"}投${Number.isFinite(amount) ? `${formatNumber(amount)}亿` : "金额待补"}`;
}

function numberOrNull(value) {
  if (value === "" || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function formatNumber(value) {
  return Number(value).toFixed(4).replace(/\.?0+$/, "");
}

function stringFlag(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
