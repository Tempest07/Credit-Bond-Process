import {
  DEFAULT_SCOPE_YEAR,
  apiHeaders,
  ensureTradeLedgerSchema,
  queryTradeLedgerRows,
  requireTradeLedgerAccess,
} from "./_trade-ledger.js";
import { json } from "./_auth.js";

export async function onRequestGet(context) {
  const auth = await requireTradeLedgerAccess(context, { allowSyncToken: true });
  if (auth.response) return auth.response;
  if (!context.env?.DB) {
    return json({ ok: false, error: "Cloudflare D1 binding DB 尚未配置" }, 503);
  }
  try {
    await ensureTradeLedgerSchema(context.env.DB);
    const url = new URL(context.request.url);
    const result = await queryTradeLedgerRows(context.env.DB, auth.user.id, {
      date: url.searchParams.get("date") || "",
      fromDate: url.searchParams.get("fromDate") || "",
      toDate: url.searchParams.get("toDate") || "",
      code: url.searchParams.get("code") || "",
      limit: url.searchParams.get("limit") || "",
    });
    return json({
      ok: true,
      ...result,
      scopeYear: DEFAULT_SCOPE_YEAR,
    });
  } catch (error) {
    return json({ ok: false, error: error.message || "读取同步台账失败" }, 500);
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: apiHeaders() });
}
