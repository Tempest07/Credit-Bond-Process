import { isLocalRequest } from "./_auth.js";

const SIMPLE_NON_JSON_TYPES = new Set([
  "text/plain",
  "application/x-www-form-urlencoded",
  "multipart/form-data",
]);

export function isSameOriginMutation(request) {
  if (request.headers.get("Sec-Fetch-Site") === "cross-site") return false;
  const origin = request.headers.get("Origin");
  return origin
    ? [new URL(request.url).origin, "https://tempest07.com"].includes(origin)
    : request.headers.get("Sec-Fetch-Site") === "same-origin";
}

export function isProtectedMutationAllowed(request, { requireJson = false } = {}) {
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite === "cross-site") return false;
  const hasOrigin = Boolean(request.headers.get("Origin"));
  const hasCookie = Boolean(request.headers.get("Cookie"));
  const hasAuthHeader = Boolean(request.headers.get("Authorization") || request.headers.get("X-Tempest-Auth"));
  const isLocal = isLocalRequest(request);
  const needsOriginCheck = hasOrigin || hasCookie || (!isLocal && !hasAuthHeader);
  if (needsOriginCheck && !isSameOriginMutation(request)) return false;
  if (requireJson && (hasCookie || (!isLocal && !hasAuthHeader) || Boolean(secFetchSite))) {
    const contentType = String(request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (contentType && SIMPLE_NON_JSON_TYPES.has(contentType)) return false;
    if (contentType && contentType !== "application/json") return false;
  }
  return true;
}
