import {
  DEFAULT_SCOPE_YEAR,
  apiHeaders,
  ensureTradeLedgerSchema,
  requireTradeLedgerAccess,
  upsertTradeLedgerBatch,
} from "../_trade-ledger.js";
import { json } from "../_auth.js";

const MAX_ROWS_PER_BATCH = 2000;

export async function onRequestPost(context) {
  const auth = await requireTradeLedgerAccess(context, { allowSyncToken: true });
  if (auth.response) return auth.response;
  if (!context.env?.DB) {
    return json({ ok: false, error: "Cloudflare D1 binding DB 尚未配置" }, 503);
  }

  let body;
  try {
    body = await context.request.json();
  } catch {
    return json({ ok: false, error: "请求内容不是有效 JSON" }, 400);
  }

  const rows = Array.isArray(body?.rows) ? body.rows : [];
  const deleteKeys = Array.isArray(body?.deleteKeys) ? body.deleteKeys : [];
  if (rows.length > MAX_ROWS_PER_BATCH) {
    return json({ ok: false, error: `单批最多同步 ${MAX_ROWS_PER_BATCH} 行` }, 413);
  }

  try {
    await ensureTradeLedgerSchema(context.env.DB);
    const result = await upsertTradeLedgerBatch(context.env.DB, auth.user.id, {
      rows,
      deleteKeys,
      scopeYear: body?.scopeYear ?? DEFAULT_SCOPE_YEAR,
      mode: body?.mode === "replace_scope" ? "replace_scope" : "upsert",
    });
    return json({ ok: true, ...result });
  } catch (error) {
    return json({ ok: false, error: error.message || "同步台账失败" }, 500);
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: apiHeaders() });
}
