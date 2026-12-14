// Shared by the lookup API and every browser consumer. Similarity is not identity.
export function bondName(value = "") {
  return String(value).normalize("NFKC").toUpperCase().replace(/\s+/g, "")
    .replace(/\([^)]*\)/g, "").replace(/_BC$/, "");
}

export function bondCode(value = "") {
  return String(value).trim().toUpperCase();
}

export function sameSecurityCode(a, b) {
  a = bondCode(a); b = bondCode(b);
  return Boolean(a && b && (a === b || ((!a.includes(".") || !b.includes(".")) && a.split(".")[0] === b.split(".")[0])));
}

export function sameBondIdentity(a = {}, b = {}) {
  if (a.securityId && b.securityId) return sameSecurityCode(a.securityId, b.securityId);
  return Boolean(bondName(a.shortName) && bondName(a.shortName) === bondName(b.shortName));
}

export function splitBondNames(value = "") {
  const parts = String(value).normalize("NFKC").toUpperCase().replace(/\s+/g, "").split("/").filter(Boolean);
  const first = parts[0] || "";
  const suffix = first.match(/\([^)]*\)$/)?.[0] || parts.at(-1)?.match(/\([^)]*\)$/)?.[0] || "";
  const base = bondName(first);
  return parts.map((part, i) => {
    const name = bondName(part);
    if (i && /^\d+$/.test(name)) return base.replace(/\d+$/, name.padStart(base.match(/\d+$/)?.[0].length || 0, "0")) + suffix;
    const tagMatch = i ? name.match(/^([A-Z]{1,2})\d+$/) : null;
    if (tagMatch && new RegExp(`${tagMatch[1]}\\d+$`).test(base)) return base.replace(new RegExp(`${tagMatch[1]}\\d+$`), name) + suffix;
    if (i && /^[A-Z]\d+$/.test(name) && /[A-Z]\d+$/.test(base)) return base.replace(/[A-Z]\d+$/, name) + suffix;
    if (i && /^[A-Z]$/.test(name)) {
      if (/[A-Z]\d+$/.test(base)) return base.replace(/[A-Z]\d+$/, name) + suffix;
      return base.replace(/[A-Z]$/, name) + suffix;
    }
    if (i && /^(?:次|次级|劣|劣后|SUB)$/.test(name) && /[A-Z]\d*$/.test(base)) {
      return base.replace(/[A-Z]\d*$/, name) + suffix;
    }
    return name + suffix;
  });
}

function absTrancheSeriesBase(value = "") {
  const name = bondName(value);
  if (!name || /(?:MTN|SCP|PPN|PRN|CP|GN)\d/i.test(name)) return "";
  const match = name.match(/^(.+?\d)(?:[ABC]\d+|次|次级|劣|劣后|SUB)$/i);
  return match?.[1] || "";
}

export function sameTrancheSeries(a, b) {
  a = bondName(a); b = bondName(b);
  if (!a || !b || a === b) return false;
  // Only explicit letter variants of the same complete base, never adjacent issue numbers.
  if (/\d[A-Z]?$/.test(a) && /\d[A-Z]?$/.test(b)
    && a.replace(/(\d)[A-Z]$/, "$1") === b.replace(/(\d)[A-Z]$/, "$1")) return true;
  const absA = absTrancheSeriesBase(a);
  const absB = absTrancheSeriesBase(b);
  if (absA && absB && absA === absB) return true;
  if (absA && /\d[A-Z]$/.test(b) && b.replace(/(\d)[A-Z]$/, "$1") === absA) return true;
  if (absB && /\d[A-Z]$/.test(a) && a.replace(/(\d)[A-Z]$/, "$1") === absB) return true;
  return false;
}

function dateDayNumber(value) {
  const text = String(value || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return NaN;
  const stamp = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === text
    ? Math.round(stamp / 86400000)
    : NaN;
}

export function compatibleIssuanceDates(aDate, bDate, { sameSeries = false } = {}) {
  if (!aDate || !bDate) return true;
  if (aDate === bDate) return true;
  if (!sameSeries) return false;
  const left = dateDayNumber(aDate);
  const right = dateDayNumber(bDate);
  return Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= 2;
}

function issueName(value) {
  // Preserve the year and issuance number; strip only the individual tranche label.
  return String(value || "").normalize("NFKC").toUpperCase()
    .replace(/\(?品种(?:[一二三四五六七八九十\d]+|[A-Z])\)?/g, "")
    .replace(/\bTRANCHE\s+[A-Z0-9]+\b/g, "")
    .replace(/\s+/g, "")
    .replace(/\(\d+(?:\.\d+)?(?:\+(?:\d+(?:\.\d+)?|N))*(?:Y|M|D|年|月|天)期?\)/g, "")
    .replace(/\([A-Z]\)$/, "");
}

function compatibleBondIssuanceDates(a = {}, b = {}, { sameSeries = false } = {}) {
  if (compatibleIssuanceDates(a.subscribeDate, b.subscribeDate, { sameSeries })) return true;
  if (a.issueStartDate && b.issueStartDate && a.issueStartDate === b.issueStartDate) return true;
  return false;
}

export function sameIssuance(a = {}, b = {}) {
  if (a.issuerName && b.issuerName && bondName(a.issuerName) !== bondName(b.issuerName)) return false;
  const letterSeries = sameTrancheSeries(a.shortName, b.shortName);
  if (!compatibleBondIssuanceDates(a, b, { sameSeries: letterSeries })) return false;
  if (letterSeries) return true;
  const hasDateA = Boolean(a.subscribeDate || a.issueStartDate);
  const hasDateB = Boolean(b.subscribeDate || b.issueStartDate);
  return Boolean(a.issuerName && b.issuerName && hasDateA && hasDateB
    && a.fullName && b.fullName && issueName(a.fullName) === issueName(b.fullName));
}

function targetMatches(entry, target) {
  if (sameBondIdentity(entry, target)) return true;
  if (target.securityId) return false;
  const base = bondName(target.shortName);
  return /\d$/.test(base) && sameTrancheSeries(entry.shortName, base);
}

function absPlanIdentity(value = "") {
  const digits = { "〇": "0", "零": "0", "一": "1", "二": "2", "两": "2", "三": "3", "四": "4", "五": "5", "六": "6", "七": "7", "八": "8", "九": "9" };
  let text = String(value || "").normalize("NFKC").trim();
  if (!text) return "";
  text = text
    .replace(/\s+/g, "")
    .replace(/[（(]\s*(?:优先|次级|劣后|夹层)[^)）]*[)）]$/u, "")
    .replace(/(?:优先[ABC]?\d*级?|优先级|次级|劣后级?|夹层级?)(?:资产支持(?:证券|票据))?$/u, "")
    .replace(/(?:资产支持证券|资产支持票据)(?:优先[ABC]?\d*级?|优先级|次级|劣后级?|夹层级?)$/u, "资产支持证券")
    .replace(/[〇零一二三四五六七八九两]{4}(?=年)/gu, (match) => [...match].map((ch) => digits[ch] ?? ch).join(""))
    .replace(/第([一二三四五六七八九十百零两]+)(期|号|次)/gu, (_, raw, unit) => {
      let total = 0;
      let cur = 0;
      for (const ch of raw) {
        if (ch === "百") { total += (cur || 1) * 100; cur = 0; }
        else if (ch === "十") { total += (cur || 1) * 10; cur = 0; }
        else cur = Number(digits[ch] ?? 0);
      }
      return `第${total + cur}${unit}`;
    })
    .replace(/[（(][^()（）]{1,24}[)）]/gu, "")
    .toUpperCase()
    .replace(/[()（）\[\]{}"'`.,，。;；:：、\-_]/g, "")
    .replace(/(20\d{2})年度/gu, "$1年")
    .replace(/第(\d+)(期|号|次)/gu, "$1$2")
    .replace(/资产支持专项计划资产支持(?:证券|票据)$/u, "资产支持专项计划")
    .replace(/资产支持票据资产支持票据$/u, "资产支持票据");
  return text;
}

export function validateIssueGroup(group, normalized = {}, query = {}) {
  if (!group?.tranches?.length) return null;
  // ABS plan/class membership is established by the dedicated plan matcher.
  const abs = normalized.isAbs || normalized.absInfo || /^(ABS|ABN)$/i.test(group.instrumentType || "");
  const queryNames = splitBondNames(query.shortName);
  const target = normalized.shortName || normalized.securityId ? normalized : query;
  const anchors = group.tranches.filter(entry => targetMatches(entry, target)
    || (!normalized.securityId && queryNames.some(shortName => targetMatches(entry, { shortName }))));
  if (!anchors.length) return abs && !query.securityId && !query.shortName ? group : null;
  const anchorAbsPlan = abs
    ? (absPlanIdentity(normalized.absInfo?.planName || normalized.fullName || anchors[0]?.fullName)
      || absPlanIdentity(anchors[0]?.planIdentity))
    : "";
  let allowed = group.tranches.filter(entry => {
    // A name claiming to be the target may not carry a conflicting known code.
    if (bondName(entry.shortName) === bondName(target.shortName) && entry.securityId && target.securityId
      && !sameSecurityCode(entry.securityId, target.securityId)) return false;
    if (entry.issuerName && normalized.issuerName && bondName(entry.issuerName) !== bondName(normalized.issuerName)) return false;
    const sameSeriesWithTarget = sameTrancheSeries(entry.shortName, target.shortName)
      || bondName(entry.shortName) === bondName(target.shortName);
    if (!compatibleBondIssuanceDates(entry, normalized, { sameSeries: sameSeriesWithTarget })) return false;
    if (!abs && entry.fullName && normalized.fullName && issueName(entry.fullName) !== issueName(normalized.fullName)) return false;
    if (abs && anchorAbsPlan) {
      const entryAbsPlan = absPlanIdentity(entry.fullName) || absPlanIdentity(entry.planIdentity);
      if (entryAbsPlan && entryAbsPlan !== anchorAbsPlan) return false;
    }
    if (anchors.includes(entry)) return true;
    if (queryNames.length > 1 && queryNames.some(shortName => sameBondIdentity(entry, { shortName }))) return true;
    return anchors.some(anchor => sameIssuance(entry, { ...normalized, ...anchor,
      fullName: normalized.fullName || anchor.fullName,
      issuerName: normalized.issuerName || anchor.issuerName,
      subscribeDate: normalized.subscribeDate || anchor.subscribeDate,
      issueStartDate: normalized.issueStartDate || anchor.issueStartDate,
    })
      || (abs && entry.planIdentity && entry.planIdentity === anchor.planIdentity));
  });
  // A reallocation must point to a retained, identified destination, not merely a missing result.
  allowed = allowed.filter(entry => entry.status !== "reallocated" || allowed.some(target => target !== entry
    && target.status === "issued" && sameBondIdentity(target, {
      shortName: entry.reallocationTargetShortName, securityId: entry.reallocationTargetSecurityId,
    })));
  if (!anchors.some(anchor => allowed.includes(anchor))) return null;
  if (allowed.length === group.tranches.length) return group;
  return allowed.length ? { ...group, tranches: allowed, issueName: abs ? group.issueName : allowed.map(entry => entry.shortName).filter(Boolean).join("/"), totalScale: null } : null;
}

export function normalizeLookupPayload(payload = {}) {
  const normalized = payload.normalized || {};
  const query = payload.query || {};
  const issueGroup = validateIssueGroup(payload.issueGroup || normalized.issueGroup, normalized, query);
  const explicitAlias = (normalized.identityAliases || []).some(alias =>
    (!query.securityId || sameSecurityCode(alias.securityId, query.securityId))
    && (!query.shortName || splitBondNames(query.shortName).some(name => bondName(name) === bondName(alias.shortName)))
    && Boolean(query.securityId || query.shortName));
  let identityError = payload.identityError || "";
  if (!explicitAlias && query.securityId && normalized.securityId && !sameSecurityCode(query.securityId, normalized.securityId)) {
    identityError = "返回债券代码与查询不一致，已停止带入，请核对债券代码。";
  } else if (!explicitAlias && query.shortName && normalized.shortName && !splitBondNames(query.shortName).some(shortName =>
    sameBondIdentity({ shortName }, normalized) || (/\d$/.test(bondName(shortName)) && sameTrancheSeries(shortName, normalized.shortName)))) {
    const redirected = issueGroup?.tranches.some(entry => splitBondNames(query.shortName).some(shortName => sameBondIdentity(entry, { shortName }))
      && entry.status === "reallocated" && sameBondIdentity(normalized, { shortName: entry.reallocationTargetShortName, securityId: entry.reallocationTargetSecurityId }));
    if (!redirected) identityError = "返回债券简称与查询不一致，已停止带入，请选择准确债券。";
  }
  return { ...payload, normalized: { ...normalized, issueGroup }, issueGroup, identityError,
    ...(identityError ? { ok: false, error: identityError, requiresSelection: true } : {}) };
}
