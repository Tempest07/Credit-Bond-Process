import { apiHeaders, json } from "../_auth.js";
import { requireTradeLedgerAccess } from "../_trade-ledger.js";
import { isSameOriginMutation } from "../_same-origin.js";

const DEFAULT_MAILER_URL = "https://credit-bond-mailer.weiqian-yu.workers.dev";

export async function onRequestPost(context) {
  const auth = await requireTradeLedgerAccess(context, { allowSyncToken: true });
  if (auth.response) return auth.response;
  if (auth.via !== "sync_token" && !isSameOriginMutation(context.request)) {
    return json({ ok: false, error: "不允许跨站发送邮件。" }, 403);
  }

  const password = String(context.env.MAILER_APP_PASSWORD || context.env.ADMIN_PASSWORD || context.env.APP_PASSWORD || "").trim();
  if (!password) return json({ ok: false, error: "Mailer Secret APP_PASSWORD 尚未配置" }, 503);

  const source = new URL(context.request.url);
  const mailerUrl = String(context.env.MAILER_URL || DEFAULT_MAILER_URL).replace(/\/+$/, "");
  const target = new URL(`${mailerUrl}/send-secondary-ledger`);
  for (const key of ["date", "mode", "force"]) {
    const val = source.searchParams.get(key);
    if (val) target.searchParams.set(key, val);
  }

  try {
    const upstream = await fetch(target.toString(), {
      method: "POST",
      headers: { Authorization: `Bearer ${password}`, "Cache-Control": "no-cache" },
      redirect: "manual",
      signal: AbortSignal.timeout(20000),
    });
    if (upstream.redirected || (upstream.status >= 300 && upstream.status < 400)) {
      await upstream.body?.cancel?.().catch(() => {});
      return json({ ok: false, error: "Mailer Worker 返回异常跳转。" }, 502);
    }
    const text = await upstream.text();
    const rawType = String(upstream.headers.get("Content-Type") || "").toLowerCase();
    const safeType = rawType.startsWith("application/json")
      ? "application/json; charset=utf-8"
      : "text/plain; charset=utf-8";
    return new Response(text, {
      status: upstream.status,
      headers: {
        ...apiHeaders(),
        "Content-Type": safeType,
      },
    });
  } catch (error) {
    return json({
      ok: false,
      error: error.message || "Mailer Worker 请求失败",
      hint: "请确认 credit-bond-mailer Worker 已部署，且 Pages Secret 中保留 APP_PASSWORD。",
    }, 502);
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: apiHeaders() });
}
