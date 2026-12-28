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
const SECONDARY_LEDGER_TEST_KIND = "secondary-trade-ledger-test";
const SECONDARY_LEDGER_ALERT_KIND = "secondary-trade-ledger-alert";
const SECONDARY_LEDGER_CRON = "15 9 * * 1-5";
const DEFAULT_SECONDARY_MAIL_FROM = "交易明细 <trade_details@tempest07.com>";
const DEFAULT_SECONDARY_PROD_TO = "yuweiqian@cib.com.cn, chenxuzhang@cib.com.cn";
const DEFAULT_SECONDARY_TEST_TO = "weiqian.yu@outlook.com";
const DEFAULT_TRADER_NAME = "俞维谦";
const BID_PENDING_STATUSES = new Set(["未投标", "待投标"]);
export const EMAIL_TEMPLATE_COLUMNS = [
  "债券代码",
  "债券简称",
  "债券类型",
  "净价",
  "收益率",
  "估值收益率",
  "交易方向",
  "交易金额",
  "交易对手",
  "清算速度",
  "结算方式",
  "类别",
  "交易日",
  "结算日",
  "备注",
  "交易员",
];
const PORTFOLIO_CATEGORY_MAP = {
  SDR: "可售类",
  CL1: "可售类",
  A01: "可售类",
  TX: "可售类",
  TDLD: "可售类",
  XTTZ: "可售类",
  ABS: "可售类",
  THR: "应收类",
  I9: "交易类",
};
const FORMULA_ERROR_RE = /^(?:#N\/A|#VALUE!|#REF!|#DIV\/0!|#NAME\?|#NUM!|#GETTING_DATA|Err:|Wind|正在读取|正在加载|读取中|获取中|计算中|Loading|Fetching|Refreshing|Updating|Calculating|Pending)/i;

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      return jsonResponse(errorPayload(error), 500);
    }
  },

  async scheduled(event, env, context) {
    const now = new Date(event.scheduledTime || Date.now());
    const cron = String(event?.cron || "").trim();
    if (cron === SECONDARY_LEDGER_CRON) {
      context.waitUntil(
        sendSecondaryLedgerReport(env, {
          source: "scheduled",
          mode: "prod",
          now,
        }).catch((error) => {
          console.error("Scheduled secondary ledger mail failed", error);
        }),
      );
      return;
    }
    context.waitUntil(
      sendTodayReport(env, {
        source: "scheduled",
        now,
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
      mode: url.searchParams.get("mode") || "prod",
      now: new Date(),
    });
    return jsonResponse(report, 200, request);
  }

  if (url.pathname === "/send-secondary-ledger" && request.method === "POST") {
    const mode = url.searchParams.get("mode") === "test" ? "test" : "prod";
    const force = stringFlag(url.searchParams.get("force"));
    const result = await sendSecondaryLedgerReport(env, {
      source: "manual",
      mode,
      force,
      date: url.searchParams.get("date") || "",
      now: new Date(),
    });
    const statusCode = result.status === "sent" ? 200 : (result.status === "blocked" ? 422 : 202);
    return jsonResponse(result, statusCode, request);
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
  validateSecondaryMailEnv(env);
  await ensureMailLogSchema(env.DB);

  const mode = options.mode === "test" ? "test" : "prod";
  const source = options.source || "manual";
  const force = Boolean(options.force);
  const secondaryFrom = String(env.SECONDARY_MAIL_FROM || DEFAULT_SECONDARY_MAIL_FROM).trim();
  const prodTo = String(env.SECONDARY_MAIL_TO || DEFAULT_SECONDARY_PROD_TO).trim();
  const testTo = String(env.SECONDARY_TEST_MAIL_TO || DEFAULT_SECONDARY_TEST_TO).trim();
  const targetTo = mode === "test" ? testTo : prodTo;

  const report = await buildSecondaryLedgerReportFromDb(env, { ...options, mode });
  const sendEmpty = stringFlag(env.MAIL_SEND_EMPTY);
  if (!report.rows.length && !sendEmpty) {
    return {
      status: "skipped",
      reason: "当日没有二级成交台账记录",
      date: report.date,
      mode,
      rowCount: 0,
    };
  }

  // Same-day deduplication for scheduled prod sends (test sends never block prod)
  if (source === "scheduled" && mode === "prod") {
    const existing = await env.DB.prepare(`
      SELECT id, sent_at FROM mail_log
      WHERE id LIKE ?1
      LIMIT 1
    `).bind(`${SECONDARY_LEDGER_REPORT_KIND}:${report.date}:%`).first();
    if (existing?.id) {
      return {
        status: "skipped",
        reason: "当日交易明细已发送，跳过重复定时发送",
        date: report.date,
        mode,
        rowCount: report.rows.length,
        previousSentAt: existing.sent_at || "",
      };
    }
  }

  // Safety valve for missing / formula-error cells
  const issues = report.validation?.issues || [];
  if (issues.length > 0 && !force) {
    if (source === "scheduled" && mode === "prod") {
      const alertReport = buildSecondaryLedgerAlertMail(report.date, issues, report.rows.length);
      const alertSent = await sendWithResend(env, alertReport, { fromOverride: secondaryFrom, toOverride: testTo });
      const alertId = `${SECONDARY_LEDGER_ALERT_KIND}:${report.date}:${crypto.randomUUID()}`;
      const alertAt = new Date().toISOString();
      await env.DB.prepare(`
        INSERT INTO mail_log (id, report_date, sent_at, subject, project_count, resend_id, source)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      `).bind(alertId, report.date, alertAt, alertReport.subject, report.rows.length, alertSent.id || "", "scheduled_alert").run();
      return {
        status: "blocked_alert_sent",
        reason: "存在缺失或公式错误项，已拦截正式发送并向测试邮箱发送提醒",
        date: report.date,
        mode,
        rowCount: report.rows.length,
        issues,
        alertTo: testTo,
        resendId: alertSent.id || "",
        sentAt: alertAt,
      };
    }
    return {
      status: "blocked",
      reason: "存在缺失或公式错误项，已拦截发送",
      date: report.date,
      mode,
      rowCount: report.rows.length,
      issues,
    };
  }

  const sent = await sendWithResend(env, report, { fromOverride: secondaryFrom, toOverride: targetTo });
  const kindPrefix = mode === "test" ? SECONDARY_LEDGER_TEST_KIND : SECONDARY_LEDGER_REPORT_KIND;
  const logId = `${kindPrefix}:${report.date}:${crypto.randomUUID()}`;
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
    `${source}:${mode}`,
  ).run();

  return {
    status: "sent",
    date: report.date,
    mode,
    to: targetTo,
    subject: report.subject,
    rowCount: report.rows.length,
    tradeCount: report.tradeCount,
    protocolCount: report.protocolCount,
    issues,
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
      mode: options.mode === "test" ? "test" : "prod",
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

export function syncedRowToEmailTemplateRow(row = {}) {
  const rec = row?.record || row || {};
  const code = String(rec["债券代码"] || "").trim().toUpperCase();
  const bondName = String(rec["债券简称"] || "").trim();
  const bondType = String(rec["债券类型"] || "").trim();
  const rawNet = String(rec["净价"] ?? "").trim();
  const netNum = numberOrNull(rawNet);
  const netPrice = rawNet && !FORMULA_ERROR_RE.test(rawNet) && netNum !== null
    ? netNum.toFixed(4)
    : rawNet;
  const rawYield = String(rec["收益率(%)"] ?? rec["收益率"] ?? "").trim();
  const rawValYield = String(rec["估值收益率"] ?? "").trim();
  const valYield = rawValYield ? rawValYield : "-";
  const direction = String(rec["我行方向"] || rec["交易方向"] || "").trim();
  const faceVal = String(rec["面值（万元）"] ?? rec["交易金额"] ?? "").trim();
  const rawCp = String(rec["交易对手"] || "").trim();
  const isPrivate = bondType === "私募债";
  const isSH = code.endsWith(".SH");
  const isSZ = code.endsWith(".SZ");
  const counterparty = (isPrivate || (!isSH && !isSZ))
    ? rawCp
    : (isSH ? "中证登上海" : "中证登深圳");
  const speedRaw = String(rec["清算速度(0/1)"] ?? rec["清算速度"] ?? "0").trim();
  const isT1 = speedRaw === "1" || speedRaw.toUpperCase() === "T+1";
  const speedLabel = isT1 ? "T+1" : "T+0";
  const settleMethod = String(rec["结算方式"] || "DVP").trim() || "DVP";
  const portfolio = String(rec["组合"] || "").trim().toUpperCase();
  const category = PORTFOLIO_CATEGORY_MAP[portfolio] || "";
  const isoTradeDate = normalizeDate(String(rec["交易日"] || "").slice(0, 10).replace(/\//g, "-"));
  const tradeDate = isoTradeDate ? isoTradeDate.replace(/-/g, "/") : String(rec["交易日"] || "").trim();
  const settlementDate = isoTradeDate
    ? formatSettlementDateSlash(isoTradeDate, isT1 ? 1 : 0)
    : "";
  const remark = direction === "买入" ? "二级买入" : (direction === "卖出" ? "低收益减持" : "");
  return {
    债券代码: code,
    债券简称: bondName,
    债券类型: bondType,
    净价: netPrice,
    收益率: rawYield,
    估值收益率: valYield,
    交易方向: direction,
    交易金额: faceVal,
    交易对手: counterparty,
    清算速度: speedLabel,
    结算方式: settleMethod,
    类别: category,
    交易日: tradeDate,
    结算日: settlementDate,
    备注: remark,
    交易员: DEFAULT_TRADER_NAME,
  };
}

export function validateEmailTemplateRows(templateRows = []) {
  const issues = [];
  templateRows.forEach((tr, index) => {
    const rowNo = index + 1;
    const code = String(tr["债券代码"] || "").trim();
    const name = String(tr["债券简称"] || "").trim();
    const pushIssue = (field, reason) => {
      issues.push({ rowIndex: rowNo, bondCode: code, bondName: name, field, reason });
    };

    for (const col of EMAIL_TEMPLATE_COLUMNS) {
      const val = String(tr[col] ?? "").trim();
      if (val && FORMULA_ERROR_RE.test(val)) {
        pushIssue(col, `公式/读取错误: ${val}`);
      }
    }

    if (!code) pushIssue("债券代码", "为空");
    if (!name) pushIssue("债券简称", "为空（可能 Wind 尚未刷新）");
    if (!String(tr["债券类型"] || "").trim()) pushIssue("债券类型", "为空（可能 Wind 尚未刷新）");

    const netStr = String(tr["净价"] || "").trim();
    const netNum = numberOrNull(netStr);
    if (!netStr) {
      pushIssue("净价", "为空（可能 Wind 尚未刷新）");
    } else if (!FORMULA_ERROR_RE.test(netStr) && (netNum === null || netNum < 50 || netNum > 150)) {
      pushIssue("净价", `数值异常: ${netStr}`);
    }

    const dir = String(tr["交易方向"] || "").trim();
    if (dir !== "买入" && dir !== "卖出") {
      pushIssue("交易方向", dir ? `无效方向: ${dir}` : "为空");
    }

    const amtNum = numberOrNull(tr["交易金额"]);
    if (amtNum === null || amtNum <= 0) {
      pushIssue("交易金额", `数值异常: ${tr["交易金额"] || "空"}`);
    }

    const cp = String(tr["交易对手"] || "").trim();
    if (!cp || cp === "0") {
      pushIssue("交易对手", cp === "0" ? "值为 0（缺失）" : "为空");
    }

    if (!String(tr["类别"] || "").trim()) {
      pushIssue("类别", "为空（组合未填写或未映射）");
    }
  });
  return { ok: issues.length === 0, issues };
}

function formatSettlementDateSlash(isoDate, addBusinessDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  let left = addBusinessDays;
  while (left > 0) {
    dt.setUTCDate(dt.getUTCDate() + 1);
    const day = dt.getUTCDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}/${mo}/${d}`;
}

function formatFaceAmountSummary(wan) {
  if (!Number.isFinite(wan) || wan <= 0) return "0 万";
  if (wan >= 1000) return `${(wan / 10000).toFixed(2)} 亿`;
  return `${formatNumber(wan)} 万`;
}

export function buildEmailPreheader(templateRows = [], date = "") {
  const dateLabel = String(date || "").replace(/-/g, "/");
  if (!templateRows.length) return `${dateLabel} 暂无成交记录`;
  let sellCount = 0;
  let sellWan = 0;
  let buyCount = 0;
  let buyWan = 0;
  for (const tr of templateRows) {
    const dir = String(tr?.["交易方向"] || "").trim();
    const amt = numberOrNull(tr?.["交易金额"]) || 0;
    if (dir === "卖出") {
      sellCount += 1;
      sellWan += amt;
    } else if (dir === "买入") {
      buyCount += 1;
      buyWan += amt;
    }
  }
  const parts = [];
  if (sellCount > 0) parts.push(`卖出 ${sellCount} 笔 ${formatFaceAmountSummary(sellWan)}`);
  if (buyCount > 0) parts.push(`买入 ${buyCount} 笔 ${formatFaceAmountSummary(buyWan)}`);
  const detail = parts.length ? `（${parts.join(" / ")}）` : "";
  return `${dateLabel} 共 ${templateRows.length} 笔成交${detail}`;
}

export function buildSecondaryLedgerMailFromRows(rows = [], options = {}) {
  const date = normalizeDate(options.date) || localDate(options.now || new Date(), options.timeZone || DEFAULT_TIME_ZONE);
  const mode = options.mode === "test" ? "test" : "prod";
  const templateRows = rows.map(syncedRowToEmailTemplateRow);
  const validation = validateEmailTemplateRows(templateRows);
  const subject = `${mode === "test" ? "[测试] " : ""}交易明细${formatSubjectDate(date)}`;
  const preheader = buildEmailPreheader(templateRows, date);
  return {
    date,
    mode,
    subject,
    preheader,
    rowCount: rows.length,
    tradeCount: rows.length,
    protocolCount: 0,
    rows,
    templateRows,
    validation,
    text: buildEmailTemplateText(templateRows, date, subject, preheader),
    html: buildEmailTemplateHtml(templateRows, date, subject, validation, preheader),
  };
}

function buildEmailTemplateText(templateRows, date, subject, preheader = "") {
  if (!templateRows.length) return `${date} 暂无交易明细。`;
  const lines = [
    subject,
    ...(preheader ? [preheader] : []),
    EMAIL_TEMPLATE_COLUMNS.join("\t"),
    ...templateRows.map((tr) => EMAIL_TEMPLATE_COLUMNS.map((c) => String(tr[c] ?? "")).join("\t")),
  ];
  return lines.join("\n");
}

function measureCellDisplayWidthPx(text) {
  let px = 0;
  for (const ch of String(text ?? "")) {
    const code = ch.codePointAt(0) || 0;
    if (
      (code >= 0x2E80 && code <= 0x9FFF)
      || (code >= 0xF900 && code <= 0xFAFF)
      || (code >= 0xFF00 && code <= 0xFFEF)
      || (code >= 0x3000 && code <= 0x303F)
    ) {
      px += 15.5;
    } else {
      px += 8.6;
    }
  }
  return px;
}

function computeExcelColumnWidths(templateRows = []) {
  const minWidths = {
    债券代码: 112,
    债券简称: 150,
    债券类型: 112,
    净价: 76,
    收益率: 66,
    估值收益率: 86,
    交易方向: 72,
    交易金额: 76,
    交易对手: 108,
    清算速度: 72,
    结算方式: 72,
    类别: 66,
    交易日: 96,
    结算日: 96,
    备注: 86,
    交易员: 68,
  };
  return EMAIL_TEMPLATE_COLUMNS.map((col) => {
    let maxPx = measureCellDisplayWidthPx(col) + 20;
    for (const tr of templateRows) {
      const w = measureCellDisplayWidthPx(tr?.[col] ?? "") + 20;
      if (w > maxPx) maxPx = w;
    }
    return Math.ceil(Math.max(minWidths[col] || 68, maxPx));
  });
}

function buildEmailTemplateHtml(templateRows, date, subject, validation, preheader = "") {
  const summaryText = preheader || buildEmailPreheader(templateRows, date);
  const preheaderSpacer = "&#847;&zwnj;&nbsp;&#8199;&shy;".repeat(90);
  const preheaderHtml = `<div style="display:none !important;visibility:hidden;mso-hide:all;font-size:1px;color:#ffffff;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;">${escapeHtml(summaryText)}</div><div style="display:none !important;visibility:hidden;mso-hide:all;font-size:1px;color:#ffffff;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;">${preheaderSpacer}</div>`;
  const warnBanner = validation && !validation.ok
    ? `<div style="margin:0 0 8px;padding:6px 10px;border:1px solid #fca5a5;background:#fef2f2;color:#b91c1c;font-size:12px;">
        <strong>⚠ 安全阀提示：</strong>检测到 ${validation.issues.length} 处缺失或公式错误（强制发送/测试预览）。
      </div>`
    : "";
  const colWidths = computeExcelColumnWidths(templateRows);
  const totalWidth = colWidths.reduce((sum, w) => sum + w, 0);
  const colgroup = `<colgroup>${colWidths.map((w) => `<col width="${w}" style="width:${w}px;">`).join("")}</colgroup>`;
  const tableStyle = `width:${totalWidth}px;min-width:${totalWidth}px;table-layout:fixed;border-collapse:collapse;border:1px solid #d4d4d4;background:#ffffff;font-family:DengXian,"等线",Calibri,"Microsoft YaHei",sans-serif;font-size:10.5pt;color:#000000;`;
  const thBase = "font-weight:700;text-align:center;vertical-align:middle;padding:4px 8px;border:1px solid #d4d4d4;border-bottom:1.5px solid #8c8c8c;background:#f2f2f2;color:#000000;white-space:nowrap;word-break:keep-all;line-height:1.35;";
  const tdBase = "font-weight:400;text-align:center;vertical-align:middle;padding:4px 8px;border:1px solid #d4d4d4;background:#ffffff;color:#000000;white-space:nowrap;word-break:keep-all;line-height:1.35;";
  const body = templateRows.length
    ? `<div style="width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;"><table width="${totalWidth}" cellpadding="0" cellspacing="0" border="0" style="${tableStyle}">
        ${colgroup}
        <thead>
          <tr>${EMAIL_TEMPLATE_COLUMNS.map((c, i) => `<th width="${colWidths[i]}" nowrap="nowrap" style="width:${colWidths[i]}px;min-width:${colWidths[i]}px;${thBase}">${escapeHtml(c)}</th>`).join("")}</tr>
        </thead>
        <tbody>
          ${templateRows.map((tr) => `
            <tr>${EMAIL_TEMPLATE_COLUMNS.map((c, i) => `<td width="${colWidths[i]}" nowrap="nowrap" style="width:${colWidths[i]}px;min-width:${colWidths[i]}px;${tdBase}">${escapeHtml(String(tr[c] ?? ""))}</td>`).join("")}</tr>
          `).join("")}
        </tbody>
      </table></div>`
    : '<p style="margin:0;font-family:DengXian,&quot;等线&quot;,Calibri,sans-serif;font-size:10.5pt;color:#000000;">当日暂无交易明细。</p>';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
</head>
<body style="margin:0;padding:0;background:#ffffff;font-family:DengXian,&quot;等线&quot;,Calibri,&quot;Microsoft YaHei&quot;,sans-serif;font-size:10.5pt;color:#000000;">
${preheaderHtml}${warnBanner}${body}
</body>
</html>`;
}

function buildSecondaryLedgerAlertMail(date, issues, rowCount) {
  const subject = `【拦截提醒】交易明细${formatSubjectDate(date)} 存在缺失/错误项未自动发送`;
  const lines = [
    `交易日期 ${date} 共 ${rowCount} 笔成交，检测到 ${issues.length} 处缺失或公式错误，已拦截自动发往正式收件人。`,
    "",
    ...issues.map((it) => `- 第 ${it.rowIndex} 行 [${it.bondCode} ${it.bondName}] ${it.field}：${it.reason}`),
    "",
    "请在本机 QTrade 助手 / Excel 台账中修正并重新同步后，手动点击「发正式交易明细」发出。",
  ];
  const htmlItems = issues.map(
    (it) => `<li><strong>第 ${it.rowIndex} 行</strong> [${escapeHtml(it.bondCode)} ${escapeHtml(it.bondName)}] <code>${escapeHtml(it.field)}</code>：${escapeHtml(it.reason)}</li>`,
  ).join("");
  return {
    date,
    subject,
    text: lines.join("\n"),
    html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>
<body style="font-family:'Microsoft YaHei',sans-serif;padding:20px;color:#1f2937;">
  <h2 style="color:#b91c1c;margin:0 0 8px;">${escapeHtml(subject)}</h2>
  <p>交易日期 <strong>${escapeHtml(date)}</strong> 共 ${rowCount} 笔成交，检测到 <strong>${issues.length}</strong> 处问题，<strong>未向正式收件人发送</strong>：</p>
  <ul style="line-height:1.8;">${htmlItems}</ul>
  <p style="color:#4b5563;font-size:13px;">请在本机 QTrade 助手 / Excel 台账修正并同步云端后，手动点击「发正式交易明细」重新发送。</p>
</body></html>`,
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

async function sendWithResend(env, report, options = {}) {
  const timeoutMs = positiveInteger(env.RESEND_TIMEOUT_MS) || 15000;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const fromValue = options.fromOverride || env.MAIL_FROM;
  const toValue = options.toOverride || env.MAIL_TO;
  let response;

  try {
    response = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromValue,
        to: splitEmails(toValue),
        cc: options.toOverride ? undefined : splitEmails(env.MAIL_CC),
        bcc: options.toOverride ? undefined : splitEmails(env.MAIL_BCC),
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

function validateSecondaryMailEnv(env) {
  if (!env.RESEND_API_KEY) throw new Error("Secret RESEND_API_KEY 尚未配置");
  if (!env.MAIL_FROM) throw new Error("Variable MAIL_FROM 尚未配置");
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
