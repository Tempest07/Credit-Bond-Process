import { requireUser, json } from "../_auth.js";
import { recognizeIssuanceWithProviders } from "../_issuance-provider.js";
import { validateRecognitionRequest } from "../../../issuance-recognition.js";

export async function onRequestPost(context) {
  const auth = await requireUser(context);
  if (auth.response) return auth.response;
  const origin = context.request.headers.get("Origin");
  if (origin && origin !== new URL(context.request.url).origin && origin !== "https://tempest07.com") return json({ error: "不允许跨站调用。" }, 403);
  if (!context.request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) return json({ error: "请使用 JSON 请求。" }, 415);
  let request;
  try { request = validateRecognitionRequest(await readBoundedJson(context.request)); }
  catch (error) { return json({ error: error.message }, 400); }
  // The model and evidence validator read the same visible lines. The review
  // queue retains the original paste, including any Markdown hard breaks.
  request.text = request.text.replace(/\\[ \t]*(?=\r?\n)/g, "");
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  const requestSignal = context.request.signal;
  if (requestSignal?.aborted) controller.abort();
  else requestSignal?.addEventListener("abort", onAbort, { once: true });
  const started = Date.now();
  try {
    const result = await recognizeIssuanceWithProviders(request, context.env, { signal: controller.signal });
    return json({ ...result, noticeDate: request.noticeDate, elapsedMs: Date.now() - started });
  } catch (error) {
    // Do not log source notices, model output, credentials or upstream response bodies.
    console.warn(JSON.stringify({ event: "issuance_recognition_failed", name: error?.name || "Error", code: error?.code || "UNKNOWN", elapsedMs: Date.now() - started }));
    const known = /^(识别超时|模型)/.test(error?.message || "");
    const unavailable = error?.code === "NO_CLOUD_FALLBACK";
    const routed = /^(DEEPSEEK_|ISSUANCE_PROVIDER_CONFIG$)/.test(error?.code || "") && typeof error.publicMessage === "string";
    if (routed) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
      const retryAfter = Number.isInteger(error.retryAfter) && error.retryAfter > 0 && error.retryAfter <= 86400 ? error.retryAfter : null;
      return json({ error: error.publicMessage, code: error.code,
        ...(Number.isInteger(error.upstreamStatus) && error.upstreamStatus >= 100 && error.upstreamStatus <= 599 ? { upstreamStatus: error.upstreamStatus } : {}),
        ...(retryAfter ? { retryAfter } : {}) }, status, retryAfter ? { 'Retry-After': String(retryAfter) } : {});
    }
    return json({ error: known || unavailable ? error.message : "语义识别暂时不可用，请稍后重试；本次未改动项目。" }, unavailable ? 503 : error?.code === "CLOUD_TIMEOUT" ? 504 : 502);
  } finally {
    requestSignal?.removeEventListener("abort", onAbort);
  }
}

async function readBoundedJson(request) {
  if (Number(request.headers.get("Content-Length")) > 64000) throw new Error("请求内容过长。");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("请求内容为空。");
  const chunks = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 64000) { await reader.cancel(); throw new Error("请求内容过长。"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new Error("请求 JSON 格式无效。"); }
}
