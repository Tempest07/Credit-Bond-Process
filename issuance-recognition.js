// Shared by the API and browser: model output is untrusted until validated.
import { paymentReceiptCodeIdentity as codeIdentity, samePaymentReceiptCode as sameCode,
  paymentReceiptSourceCodes as sourceCodes } from './payment-receipt-security.js?v=20261214v555312142218';

export const ISSUANCE_FIELDS = {
  securityCode: "债券代码", durationText: "期限", issueScale: "发行规模（亿元）",
  couponRate: "票面利率（%）", fullMarketMultiple: "全场倍数", marginalMultiple: "边际倍数",
  paymentDate: "缴款日期", startDate: "起息日期",
};
export const ISSUANCE_OUTCOMES = { issued: "正常发行", cancelled: "取消发行", reallocated: "全部回拨", unknown: "尚未确认发行结果" };

const compact = (value) => String(value ?? "").normalize("NFKC").replace(/\s+/g, "");
const compactWithNumberBreaks = (value) => compact(String(value ?? "").normalize("NFKC").replace(/(\d)\s+(?=\d)/g, "$1;"));
const relativeDatePattern = "(?:今天|今日|明天|明日|次日|后天|后日|(?:(?:本|这|下)?周|星期)[一二三四五六日天])";
const explicitDatePattern = "(?:(?:\\d{4})[年/.-])?\\d{1,2}[月/.-]\\d{1,2}日?";
const relativeFirstDatePattern = `${relativeDatePattern}(?:${explicitDatePattern}|\\(${explicitDatePattern}\\))`;
const explicitFirstDatePattern = `${explicitDatePattern}(?:${relativeDatePattern}|\\(${relativeDatePattern}\\))`;
const combinedDatePattern = `(?:${relativeFirstDatePattern}|${explicitFirstDatePattern})`;
const paymentVerbPattern = "(?:配售)?(?:缴款|缴付|付款|到账)";
const dateVerbConnector = "(?:并|及|与|和|[、/／,，])?";
const dateActionSuffix = `(?:(?:${paymentVerbPattern}|起息)(?:${dateVerbConnector}(?:${paymentVerbPattern}|起息))*)?(?:日期?|时间)?`;
const TRANCHE_TAG_GUARD = /[A-Z0-9]|品种|期|档|优先|夹层|次级|^[第]?[一二三四五六七八九十甲乙丙丁]+$/;
const stripBondLabelTags = (value) => value.replace(/[（(]([\p{Script=Han}·/+、-]{2,20})[）)]/gu, (full, inner) => (
  TRANCHE_TAG_GUARD.test(inner) ? full : ""
));
const nameKey = (value) => stripBondLabelTags(compact(value).toUpperCase());
const separateCodeTokens = (value) => String(value ?? "")
  .normalize("NFKC")
  .replace(/\s+(?=(?:\d{6}|\d{9})(?:\s*\.\s*[A-Z]{2})?(?![A-Z\d]))/gi, ";")
  .replace(/((?:^|[^A-Z\d])(?:\d{6}|\d{9})(?:\s*\.\s*[A-Z]{2})?)\s+(?!\s*\.\s*[A-Z]{2}(?![A-Z\d]))/gi, "$1;");
const codeKey = (value) => compact(value).toUpperCase().replace(/\.(?:SH|SZ|IB)$/, "");
const hasQuote = (text, quote) => Boolean(compact(quote)) && compact(text).includes(compact(quote));
const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function mentionsTranche(text, tranche) {
  const scoped = nameKey(separateCodeTokens(text));
  return trancheNames(tranche).some(name => new RegExp(`${escapePattern(name)}(?![A-Z0-9])`).test(scoped))
    || Boolean(tranche.securityCode && new RegExp(`(?<!\\d)${escapePattern(codeKey(tranche.securityCode))}(?!\\d)`).test(compact(separateCodeTokens(text)).toUpperCase()));
}
const trancheNames = tranche => [tranche.shortName, ...(tranche.noticeAliases || [])].map(nameKey).filter(Boolean);

function expandCombinedShortNames(value = "") {
  const text = String(value || "").trim().replace(/／/g, "/");
  if (!text || !text.includes("/")) return text ? [text] : [];
  const label = text.match(/(\([^()]*\)|（[^（）]*）)$/)?.[1] || "";
  const core = label ? text.slice(0, -label.length) : text;
  if (!core.includes("/")) return [text];
  const parts = core.split("/").map((part) => part.trim()).filter(Boolean);
  if (parts.length <= 1) return [text];
  const first = parts[0];
  const numberBase = first.match(/^(.*?)(\d{1,3})$/);
  if (numberBase && /[\p{Script=Han}A-Z]/iu.test(numberBase[1]) && parts.slice(1).every((part) => /^\d{1,3}$/.test(part))) {
    const width = numberBase[2].length;
    return [first, ...parts.slice(1).map((part) => `${numberBase[1]}${part.padStart(width, "0")}`)]
      .map((name) => name + label);
  }
  const letterBase = first.match(/^(.*?)([A-Z])$/i);
  if (letterBase && /[\p{Script=Han}A-Z]/iu.test(letterBase[1]) && parts.slice(1).every((part) => /^[A-Z]$/i.test(part))) {
    return [first, ...parts.slice(1).map((part) => `${letterBase[1]}${part.toUpperCase()}`)]
      .map((name) => name + label);
  }
  if (parts.every((part) => /^\d{2}[\p{Script=Han}A-Z].*\d[A-Z]*$/iu.test(part))) {
    return parts.map((name) => name + label);
  }
  return [text];
}

function normalizeCombinedRequestTranches(tranches = [], projectShortName = "") {
  if (!Array.isArray(tranches) || tranches.length <= 1) return tranches;
  const first = String(tranches[0]?.shortName || "").trim();
  if (!first || !tranches.every((item) => nameKey(item?.shortName) === nameKey(first))) return tranches;
  const candidates = [first, projectShortName].filter(Boolean);
  for (const combined of candidates) {
    const expanded = expandCombinedShortNames(combined);
    if (expanded.length !== tranches.length || new Set(expanded.map(nameKey)).size !== tranches.length) continue;
    if (nameKey(combined) === nameKey(first) || expanded.some((name) => nameKey(name) === nameKey(first))) {
      return tranches.map((item, index) => ({ ...item, shortName: expanded[index] }));
    }
  }
  return tranches;
}

// Only the selected project's public issuance identity is sent to the model.
// Bids, approvals, valuations and existing investment results are not context.
export function issuanceRecognitionContext(project) {
  const context = { tranches: normalizeCombinedRequestTranches(project.tranches || [], project.shortName) };
  if (!['ABS', 'ABN'].includes(project.instrumentType) || !project.absInfo?.planName) return context;
  context.project = { instrumentType: project.instrumentType, planName: project.absInfo.planName };
  context.tranches = context.tranches.map(tranche => {
    const layers = (project.absInfo.tranches || []).filter(layer => nameKey(layer.shortName) === nameKey(tranche.shortName));
    const layer = layers.length === 1 ? layers[0] : null;
    return { ...tranche, absClassName: tranche.absClassName || layer?.className || '',
      issueScale: tranche.issueScale ?? layer?.scale };
  });
  return context;
}
function hasValueQuote(text, raw) {
  const value = compact(raw);
  if (!hasQuote(text, value)) return false;
  // A complete relative-date word remains valid next to its explicit date ("明日9.18").
  if (new RegExp(`^${relativeDatePattern}$`).test(value)) return true;
  // A model cannot justify "1" using the token "1.99" (or "5亿" using "25亿").
  const escaped = escapePattern(value);
  const pattern = new RegExp(`(?<![\\d.])${escaped}(?![\\d.])`);
  return pattern.test(compact(text)) || pattern.test(compactWithNumberBreaks(text));
}

export function validateRecognitionRequest(input) {
  if (!input || typeof input !== "object") throw new Error("请求格式错误。");
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text || text.length > 12000) throw new Error("请提供 1–12000 字的发行通知。");
  const noticeDate = typeof input.noticeDate === "string" ? input.noticeDate : "";
  if (noticeDate && !validDate(noticeDate)) throw new Error("通知日期无效。");
  if (!Array.isArray(input.tranches) || !input.tranches.length || input.tranches.length > 10) throw new Error("请选择含 1–10 个品种的项目。");
  const project = ['ABS', 'ABN'].includes(input.project?.instrumentType) && typeof input.project?.planName === 'string'
    && input.project.planName.trim() && input.project.planName.length <= 300
    ? { instrumentType: input.project.instrumentType, planName: input.project.planName.trim() } : null;
  const rawTranches = input.tranches.map((item) => {
    if (!item || typeof item.id !== "string" || !item.id || item.id.length > 100
      || typeof item.shortName !== "string" || !item.shortName.trim() || item.shortName.length > 120) throw new Error("项目品种标识不完整。");
    return { id: item.id, shortName: item.shortName.trim(), securityCode: String(item.securityCode || "").slice(0, 30), durationText: String(item.durationText || "").slice(0, 60),
      ...(project ? { absClassName: String(item.absClassName || '').slice(0, 40),
        issueScale: typeof item.issueScale === 'number' && Number.isFinite(item.issueScale) && item.issueScale > 0 ? item.issueScale : null } : {}) };
  });
  const tranches = normalizeCombinedRequestTranches(rawTranches);
  if (new Set(tranches.map((item) => item.id)).size !== tranches.length) throw new Error("项目品种标识重复。");
  return { text, noticeDate, tranches, ...(project ? { project } : {}) };
}

const isBondHeadingName = (value) => /[\p{Script=Han}A-Z].*\d[A-Z]*\d*(?:[（(][^）()]{1,12}[）)])?$/iu.test(nameKey(value));

function headingCode(value) {
  const cleaned = String(value || "").trim().replace(/^(?:(?:债券|证券)?代码|编码)[：:\s]*/, "");
  const code = codeIdentity(cleaned);
  return code && !code.invalid ? code : null;
}

function parseNoticeHeading(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  const paren = text.match(/^(.+?)[（(]([^（）()]+)[）)]$/);
  if (paren) {
    const code = headingCode(paren[2]);
    if (code && isBondHeadingName(paren[1])) return { name: paren[1].trim(), code };
  }
  for (const separator of [/[,，/／]/, /\s+/]) {
    const parts = text.split(separator).map((part) => part.trim()).filter(Boolean);
    if (parts.length !== 2) continue;
    const firstCode = headingCode(parts[0]);
    if (firstCode && isBondHeadingName(parts[1])) return { name: parts[1], code: firstCode };
    const secondCode = headingCode(parts[1]);
    if (secondCode && isBondHeadingName(parts[0])) return { name: parts[0], code: secondCode };
  }
  return isBondHeadingName(text) ? { name: text, code: null } : null;
}

function noticeHeadings(text) {
  const headings = [];
  for (const match of text.matchAll(/^[\t ]*【([^】\r\n]{2,120})】/gm)) {
    const parsed = parseNoticeHeading(match[1]);
    if (parsed) {
      headings.push({ ...parsed, index: match.index, end: match.index + match[0].length });
    }
  }
  return headings.map((heading, index) => ({ ...heading,
    text: text.slice(heading.index, headings[index + 1]?.index ?? text.length) }));
}

const absSlot = name => nameKey(name).match(/^(.+?)(\d+)([A-Z]+\d+)$/);
const tenorKey = value => compact(value).toUpperCase().replace(/年期?|Y$/, 'Y').replace(/个月|月|M$/, 'M').replace(/天|日|D$/, 'D');
function withNoticeAliases(request) {
  if (!request.project || !['ABS', 'ABN'].includes(request.project.instrumentType)) return request;
  const plan = nameKey(request.project.planName), period = plan.match(/第?(\d+)期/)?.[1];
  const family = plan.split(/[-—]/)[0].replace(/第?\d+期.*$/, '');
  const headings = noticeHeadings(request.text), title = nameKey(String(request.text).slice(0, headings[0]?.index ?? 0));
  if (!period || family.length < 4 || !title.includes(family) || !new RegExp(`第?${period}期`).test(title)) return request;
  const matches = headings.flatMap(heading => {
    const slot = absSlot(heading.name);
    const labelled = heading.text.match(/(?:债券|证券)简称[：:]\s*([^\r\n]+)/)?.[1];
    const scale = heading.text.match(/(?:发行|募集)规模[：:]\s*([\d.]+\s*(?:亿元?|万元?|元))/)?.[1];
    const tenor = heading.text.match(/(?:债券)?期限[：:]\s*([^\r\n]+)/)?.[1];
    if (!slot || slot[2] !== period || !family.startsWith(slot[1]) || slot[1].length < 2
      || !labelled || nameKey(labelled) !== nameKey(heading.name) || !scale || !tenor) return [];
    let issueScale;
    try { issueScale = normalizeExtractedValue('issueScale', scale, request.noticeDate); } catch { return []; }
    const candidates = request.tranches.filter(tranche => {
      const target = absSlot(tranche.shortName);
      const className = compact(tranche.absClassName).toUpperCase().match(/([A-Z]+\d+)(?:级)?$/)?.[1];
      return target && target[2] === period && target[3] === slot[3] && (!className || className === slot[3])
        && typeof tranche.issueScale === 'number' && Math.abs(tranche.issueScale - issueScale) < 1e-8
        && tenorKey(tranche.durationText) === tenorKey(tenor);
    });
    return candidates.length === 1 ? [{ id: candidates[0].id, name: heading.name }] : [];
  });
  return { ...request, tranches: request.tranches.map(tranche => {
    const aliases = matches.filter(match => match.id === tranche.id);
    return { ...tranche, noticeAliases: aliases.length === 1 ? [aliases[0].name] : [] };
  }) };
}

export function issuanceRecognitionCandidates(request) {
  return withNoticeAliases(request).tranches.map(({ shortName, securityCode, durationText, absClassName, issueScale, noticeAliases }) => ({
    shortName, securityCode, durationText, ...(request.project ? { absClassName, issueScale, noticeAliases: noticeAliases || [] } : {}) }));
}

export function validateSemanticResult(request, result) {
  request = withNoticeAliases({ ...request, tranches: normalizeCombinedRequestTranches(request.tranches) });
  const errors = [];
  const warnings = [];
  const items = [];
  let needsModelRepair = false;
  if (!result || !Array.isArray(result.items) || result.items.length > 10) throw new Error("模型返回的结构不完整，请重新识别。");
  const shared = Array.isArray(result.sharedEvidence) ? result.sharedEvidence.filter((quote) => typeof quote === "string" && hasQuote(request.text, quote)) : [];
  const paymentFooter = commonPaymentFooter(request);
  const startFooter = commonPaymentFooter(request, 'startDate');
  const used = new Set();
  for (const extracted of result.items) {
    const name = typeof extracted.shortName === "string" ? extracted.shortName : "";
    const source = typeof extracted.sourceText === "string" ? extracted.sourceText : "";
    const code = extracted.fields?.securityCode?.raw || "";
    const named = request.tranches.filter((t) => trancheNames(t).includes(nameKey(name)));
    const coded = code ? request.tranches.filter((t) => sameCode(codeIdentity(t.securityCode), codeIdentity(code))) : [];
    const target = named.length === 1 ? named[0] : coded.length === 1 ? coded[0] : null;
    if (!target || (named.length && coded.length && named[0].id !== coded[0].id)) {
      needsModelRepair = true;
      errors.push(`${name || "通知中的品种"}：无法唯一匹配当前项目，未采用。`);
      continue;
    }
    const prefix = `${target.shortName}：`;
    if (used.has(target.id)) { needsModelRepair = true; errors.push(`${prefix}同一品种返回多组结果，请拆分或核对通知。`); continue; }
    used.add(target.id);
    const sourceIdentifiesTarget = mentionsTranche(source, target)
      || Boolean(sameCode(codeIdentity(target.securityCode), codeIdentity(code)) && hasQuote(source, code));
    if (!hasQuote(request.text, source) || !sourceIdentifiesTarget) {
      needsModelRepair = true;
      errors.push(`${prefix}品种原文依据无法核对（摘录“${source.slice(0, 250)}”）。`);
      continue;
    }
    const outcome = extracted.outcome;
    if (!Object.hasOwn(ISSUANCE_OUTCOMES, outcome)) { errors.push(`${prefix}发行状态无效。`); continue; }
    const noIssue = outcome === "cancelled" || outcome === "reallocated";
    const outcomeEvidence = typeof extracted.outcomeEvidence === "string" ? extracted.outcomeEvidence : "";
    if (noIssue && !hasQuote(source, outcomeEvidence)) errors.push(`${prefix}取消/回拨缺少本品种原文依据。`);
    const outcomePattern = outcome === "cancelled" ? /取消发行|暂缓发行|终止发行|不发行|不发了|不再发行/
      : /全(?:部|数|额).{0,12}(?:回拨|转|拨|划)/;
    if (noIssue && (!outcomePattern.test(outcomeEvidence) || /(?:未|不|不会|并非).{0,3}(?:取消发行|回拨)/.test(source))) errors.push(`${prefix}缺少明确的取消发行/全部回拨事实，不能清空结果。`);
    if (noIssue && /部分回拨|回拨部分|剩余.{0,15}(?:发行|保留)|仍(?:将|然)?发行/.test(source)) errors.push(`${prefix}原文仍有实际发行安排，不能按取消/全部回拨清空结果。`);
    // Keep the identity inside the outcome evidence. Only a stated transfer
    // destination may mention another tranche; it is never the issuing subject.
    const ownSource = outcome === "reallocated" ? withoutTransferDestinations(source, target, request.tranches) : source;
    const sourceContexts = evidenceContexts(request.text, source);
    // Check the full named-owner scope as well as the quoted sentence. Codes on
    // separate lines still belong to their named tranche, even when the model crops its source.
    sourceContexts.push(request.text);
    const identityConflict = context => contextCodeConflict(outcome === 'reallocated'
      ? withoutTransferDestinations(context, target, request.tranches) : context, target, request.tranches, code);
    const documentCodes = sourceCodes(request.text);
    const targetCode = codeIdentity(target.securityCode);
    const retainsDocumentIdentity = sourceCodes(ownSource).some(identity => !identity.invalid
      && (!targetCode || sameCode(targetCode, identity))
      && documentCodes.some(original => !original.invalid && original.body === identity.body && original.market === identity.market));
    if (documentCodes.length && !retainsDocumentIdentity) {
      needsModelRepair = true;
      errors.push(`${prefix}品种原文摘录未保留可核验的完整证券代码，请补齐身份上下文后人工核对。`);
    }
    if (identityConflict(ownSource) || sourceContexts.some(identityConflict)) {
      needsModelRepair = true;
      errors.push(`${prefix}券码或交易市场与本品种原文／项目已有券码冲突，不能采用。`);
    }
    if (noticeHeadingConflict(ownSource, target, request.tranches)
      || request.tranches.some((t) => t.id !== target.id && referencesTranche(ownSource, t, request.tranches))
      || otherBondNames(ownSource, [target])) { needsModelRepair = true; errors.push(`${prefix}源片段混入其他品种，请拆分后重新识别。`); }
    const item = { trancheId: target.id, shortName: target.shortName, outcome, evidence: {}, sourceText: source,
      allocationNote: noIssue ? `${ISSUANCE_OUTCOMES[outcome]}：${outcomeEvidence.replace(/^[-—]+|[-—]+$/g, "").trim()}` : "" };
    for (const [field, label] of Object.entries(ISSUANCE_FIELDS)) {
      const cell = extracted.fields?.[field];
      item[field] = ["securityCode", "durationText", "paymentDate", "startDate"].includes(field) ? "" : null;
      if (cell?.raw == null || cell.raw === "") continue;
      if (typeof cell.raw !== "string" || typeof cell.evidence !== "string" || cell.raw.length > 100 || cell.evidence.length > 2000
        || !hasValueQuote(cell.evidence, cell.raw) || !hasQuote(request.text, cell.evidence)
        || evidenceContexts(request.text, cell.evidence).some(identityConflict)
        || (!hasQuote(source, cell.evidence) && evidenceHeadingConflict(request.text, cell.evidence, target, request.tranches)
          && !(['paymentDate', 'startDate'].includes(field) && isPaymentFooterEvidence(cell.evidence,
            field === 'startDate' ? startFooter : paymentFooter, request.noticeDate, field)))
        || (!hasQuote(source, cell.evidence) && !shared.some((quote) => hasQuote(quote, cell.evidence) && isSharedFor(cell.evidence, target, request.tranches, request.text))
          && !(['paymentDate', 'startDate'].includes(field) && isPaymentFooterEvidence(cell.evidence,
            field === 'startDate' ? startFooter : paymentFooter, request.noticeDate, field)))) {
        needsModelRepair = true;
        errors.push(`${prefix}${label}的摘录与原文不符，未采用（值“${String(cell?.raw || "").slice(0, 60)}”；依据“${String(cell?.evidence || "").slice(0, 120)}”）。`); continue;
      }
      // A field mentioning another explicit tranche cannot silently cross over.
      const mentionsOther = request.tranches.some((t) => t.id !== target.id && referencesTranche(cell.evidence, t, request.tranches));
      if (mentionsOther && !shared.some((quote) => hasQuote(quote, cell.evidence) && isSharedFor(cell.evidence, target, request.tranches, request.text))) {
        needsModelRepair = true;
        errors.push(`${prefix}${label}引用了其他品种的内容。`); continue;
      }
      if (noIssue && !["securityCode", "durationText"].includes(field)) {
        errors.push(`${prefix}取消/全部回拨品种不应带入${label}。`); continue;
      }
      try {
        validateEvidenceUnit(field, cell.raw, cell.evidence);
        if (field === "startDate" && !/起息/.test(cell.evidence)) throw new Error("原文未明确起息安排，不能用缴款日代替。");
        if (field === "paymentDate" && !/缴款|缴付|付款|到账/.test(cell.evidence)) throw new Error("缺少缴款安排的明确依据。");
        item[field] = normalizeExtractedValue(field, cell.raw, request.noticeDate);
        item.evidence[field] = cell.evidence;
      } catch (error) { errors.push(`${prefix}${label}：${error.message}`); }
    }
    if (!noIssue) {
      const scopedNoticeEvidence = request.text
        .split(/[\r\n。；;！？!?]+/)
        .map((quote) => quote.trim())
        .filter((quote) => quote && isSharedFor(quote, target, request.tranches, request.text)
          && !evidenceHeadingConflict(request.text, quote, target, request.tranches));
      const sharedForTarget = shared.filter((quote) => isSharedFor(quote, target, request.tranches, request.text));
      const inferredPayment = explicitPaymentDateFromEvidence(
        [source, ...sharedForTarget, ...scopedNoticeEvidence],
        request.noticeDate,
      ) || paymentFooter;
      const relativeOnlyRaw = (raw) => Boolean(raw) && new RegExp(`^(?:于)?${relativeDatePattern}${dateActionSuffix}$`).test(compact(raw));
      if (inferredPayment?.error) {
        errors.push(`${prefix}缴款日期：${inferredPayment.error}`);
        item.paymentDate = "";
        delete item.evidence.paymentDate;
      } else if (inferredPayment?.date && (!item.paymentDate || (item.paymentDate !== inferredPayment.date && relativeOnlyRaw(extracted.fields?.paymentDate?.raw)))) {
        item.paymentDate = inferredPayment.date;
        item.evidence.paymentDate = inferredPayment.evidence;
      }
      const inferredStart = explicitPaymentDateFromEvidence(
        [source, ...sharedForTarget, ...scopedNoticeEvidence],
        request.noticeDate,
        { field: "startDate" },
      ) || startFooter;
      if (inferredStart?.error) {
        errors.push(`${prefix}起息日期：${inferredStart.error}`);
        item.startDate = "";
        delete item.evidence.startDate;
      } else if (inferredStart?.date && (!item.startDate || (item.startDate !== inferredStart.date && relativeOnlyRaw(extracted.fields?.startDate?.raw)))) {
        item.startDate = inferredStart.date;
        item.evidence.startDate = inferredStart.evidence;
      }
    }
    if (outcome === "unknown" || (!noIssue && item.couponRate == null)) errors.push(`${prefix}尚无明确最终票息，不能确认中标结果。`);
    if (!noIssue && !item.paymentDate) warnings.push(`${prefix}未识别出明确缴款日，应用后将按默认 T+1/交易所规则补齐，请复核。`);
    if (!noIssue && item.issueScale == null) warnings.push(`${prefix}未识别出实际发行规模，保留现有值，请核对。`);
    items.push(item);
  }
  if (!items.length) errors.push("没有可应用到当前项目的发行结果。");
  for (const target of request.tranches) if (!used.has(target.id)) warnings.push(`${target.shortName}：本次未识别，保持原结果不变。`);
  return { items, errors: [...new Set(errors)], warnings: [...new Set(warnings)], canApply: errors.length === 0 && items.length > 0, needsModelRepair };
}

function trancheAlias(tranche, tranches) {
  const alias = nameKey(tranche.shortName).match(/([A-Z])$/)?.[1];
  return alias && tranches.filter(t => nameKey(t.shortName).endsWith(alias)).length === 1 ? alias : "";
}

function referencesTranche(text, tranche, tranches) {
  const alias = trancheAlias(tranche, tranches);
  return mentionsTranche(text, tranche) || Boolean(alias && new RegExp(`(?<![A-Z0-9])${alias}(?![A-Z0-9])`).test(nameKey(separateCodeTokens(text))));
}

function otherBondNames(text, tranches) {
  // Keep the boundary after a quoted multiple: "1.45倍\n两个品种统一于11月30日"
  // must not turn the fractional digits and the next line into a bond name.
  const value = nameKey(separateCodeTokens(String(text).replace(/(\d+\.\d+倍)[\t ]*(?=\r?\n)/g, '$1;')));
  const patterns = [/(?<!\d)\d{2}[\p{Script=Han}A-Z·]{1,32}?(?:ABCP|SCP|MTN|PPN|ABN|CP|GN|CD)\d{1,5}[A-Z]*(?![A-Z\d])/gu,
    /(?<!\d)\d{2}[\p{Script=Han}·]{2,24}[A-Z]?\d{1,4}[A-Z]*(?![A-Z\d])/gu];
  return patterns.some(pattern => [...value.matchAll(pattern)].some(match =>
    !/^\d{2}(?:年|月|日|天|亿元|万元)/.test(match[0])
    && !tranches.some(t => trancheNames(t).some(name => (
      name === match[0]
      || (name.startsWith(match[0]) && /^[（(]/.test(name.slice(match[0].length)) && value.startsWith(name, match.index))
    )))));
}

function withoutTransferDestinations(source, target, tranches) {
  return String(source).normalize("NFKC").replace(/[^\S\r\n]/g, "")
    .replace(/((?:回拨|转|拨|划)(?:至|到|给|入))([^，,。；;\r\n]+)/g, (_all, direction, destination) => {
      let remainder = destination;
      for (const other of tranches.filter(t => t.id !== target.id)) {
        remainder = remainder.replace(new RegExp(escapePattern(nameKey(other.shortName)), "gi"), "");
        if (other.securityCode) remainder = remainder.replace(new RegExp(`(?<!\\d)${escapePattern(codeKey(other.securityCode))}(?:\\.(?:SH|SZ|IB))?(?!\\d)`, "gi"), "");
        const alias = trancheAlias(other, tranches);
        if (alias) remainder = remainder.replace(new RegExp(`(?<![A-Z0-9])${alias}(?![A-Z0-9])`, "g"), "");
      }
      return direction + remainder;
    });
}

function evidenceContexts(text, quote) {
  const normalized = String(text).normalize("NFKC");
  const notice = compact(normalized), needle = compact(quote);
  if (!needle) return [];
  const units = [];
  let previousEnd = 0, offset = 0;
  for (const match of normalized.matchAll(/[^\r\n。；;！？!?]+[。；;！？!?]?/g)) {
    offset += compact(normalized.slice(previousEnd, match.index)).length;
    const start = offset;
    offset += compact(match[0]).length;
    units.push({ text: match[0], start, end: offset });
    previousEnd = match.index + match[0].length;
  }
  const contexts = [];
  for (let index = notice.indexOf(needle); index >= 0; index = notice.indexOf(needle, index + 1)) {
    contexts.push(...units.filter(unit => unit.end > index && unit.start < index + needle.length).map(unit => unit.text));
  }
  return contexts;
}

const noticeScope = text => nameKey(separateCodeTokens(text).replace(/[\r\n]+/g, ';'));
function noticeOwners(context, tranches) {
  const scope = noticeScope(context), headingOwners = [];
  const owners = tranches.flatMap(tranche => {
    const names = trancheNames(tranche).flatMap(name => [...scope.matchAll(new RegExp(`${escapePattern(name)}(?![A-Z0-9])`, 'g'))]);
    const alias = trancheAlias(tranche, tranches);
    if (alias) names.push(...scope.matchAll(new RegExp(`(?<![A-Z0-9])${alias}(?![A-Z0-9])`, 'g')));
    return names.map(match => ({ index: match.index, id: tranche.id }));
  });
  // Explicit notice headings also bound unselected varieties. An A3 section
  // cannot donate its code to the selected A2 simply because A3 is not a bid.
  for (const heading of noticeHeadings(context)) {
    const named = tranches.filter(tranche => trancheNames(tranche).includes(nameKey(heading.name)));
    const codes = heading.code ? [heading.code] : sourceCodes(heading.text);
    const coded = tranches.filter(tranche => {
      const headerSlot = absSlot(heading.name), targetSlot = absSlot(tranche.shortName);
      return !(headerSlot && targetSlot && (headerSlot[2] !== targetSlot[2] || headerSlot[3] !== targetSlot[3]))
        && codes.some(code => sameCode(codeIdentity(tranche.securityCode), code));
    });
    const owner = named.length === 1 ? named[0] : coded.length === 1 ? coded[0] : null;
    // Ownership starts at the opening bracket, including a code printed before the name.
    const marker = { index: noticeScope(context.slice(0, heading.index)).length, id: owner?.id || `notice:${heading.index}` };
    owners.push(marker);
    headingOwners.push(marker);
  }
  return { scope, owners: owners.sort((a, b) => a.index - b.index), headingOwners };
}

function noticeHeadingConflict(text, target, tranches) {
  return noticeOwners(text, tranches).headingOwners.some(owner => owner.id !== target.id);
}

function evidenceHeadingConflict(text, quote, target, tranches) {
  if (!noticeHeadings(text).length) return false;
  const { scope, owners } = noticeOwners(text, tranches), needle = noticeScope(quote);
  for (let index = scope.indexOf(needle); index >= 0; index = scope.indexOf(needle, index + 1)) {
    const owner = owners.filter(item => item.index < index).at(-1);
    if (owner && owner.id !== target.id) return true;
  }
  return false;
}

function contextCodeConflict(context, target, tranches, extractedCode = '') {
  const { scope, owners } = noticeOwners(context, tranches);
  const scopedCodes = sourceCodes(context).filter(identity => {
    if (identity.invalid) return true;
    const occurrences = [...scope.matchAll(new RegExp(`(?<![A-Z0-9])${escapePattern(identity.text)}(?![A-Z0-9])`, 'g'))];
    return occurrences.some(match => {
      const owner = owners.filter(item => item.index < match.index).at(-1) || owners[0];
      return !owner || owner.id === target.id;
    });
  });
  const identities = [codeIdentity(target.securityCode), codeIdentity(extractedCode), ...scopedCodes].filter(Boolean);
  const reference = identities.find(identity => identity.market) || identities[0];
  return identities.some(identity => identity.invalid || !sameCode(identity, reference));
}

function isSharedFor(quote, target, tranches, notice = quote) {
  const contexts = evidenceContexts(notice, quote);
  if (!contexts.length) return false;
  return contexts.every(context => {
    if (contextCodeConflict(context, target, tranches)) return false;
    if (otherBondNames(context, tranches)) return false;
    const common = /均|共同|统一|同为|都是|各|两个品种|全部品种/.test(context) && !/分别|依次/.test(context);
    const names = tranches.filter(t => referencesTranche(context, t, tranches));
    if (names.length && !names.some(t => t.id === target.id)) return false;
    if (names.length === 1) return true;
    if (tranches.length === 1) return common || /缴款|缴付|付款|到账|起息/.test(quote);
    if (!common) return false;
    // Common applicability must follow the named scope. A later tranche name
    // indicates a new private statement, not the scope of an earlier "均".
    const scope = compact(context);
    const marker = [...scope.matchAll(/均|共同|统一|同为|都是|各/g)].at(-1)?.index
      ?? scope.search(/两个品种|全部品种/);
    return !tranches.some(t => referencesTranche(scope.slice(marker + 1), t, tranches));
  });
}

// Only payment dates can use an unlabelled closing arrangement. Other fields
// still require the explicit ownership rules in isSharedFor.
function commonPaymentFooter({ text, tranches, noticeDate }, field = 'paymentDate') {
  const headings = noticeHeadings(text);
  if ((tranches.length < 2 && headings.length < 2) || otherBondNames(text, tranches)) return null;
  const notice = noticeScope(text);
  const headingNames = headings.map(heading => nameKey(heading.name));
  const headingAliases = headingNames.map(name => absSlot(name)?.[3] || name.match(/([A-Z])$/)?.[1]).filter(Boolean);
  const hasNoticeOwner = context => [...headingNames, ...headingAliases].some(name =>
    new RegExp(`(?<![A-Z0-9])${escapePattern(name)}(?![A-Z0-9])`).test(nameKey(separateCodeTokens(context))));
  let lastIdentityEnd = 0;
  for (const tranche of tranches) {
    const named = trancheNames(tranche).flatMap(name => [...notice.matchAll(new RegExp(`${escapePattern(name)}(?![A-Z0-9])`, "g"))]);
    const code = codeKey(tranche.securityCode);
    const identified = named.length ? named : code
      ? [...notice.matchAll(new RegExp(`(?<!\\d)${escapePattern(code)}(?!\\d)`, "g"))] : [];
    if (!identified.length) return null;
    lastIdentityEnd = Math.max(lastIdentityEnd, ...identified.map(match => match.index + match[0].length));
  }
  const ownership = noticeOwners(text, tranches), ownedCodes = new Map();
  for (const identity of sourceCodes(text)) {
    if (identity.invalid) return null;
    const occurrence = [...ownership.scope.matchAll(new RegExp(`(?<![A-Z0-9])${escapePattern(identity.text)}(?![A-Z0-9])`, 'g'))];
    for (const match of occurrence) {
      const owner = ownership.owners.filter(item => item.index < match.index).at(-1) || ownership.owners[0];
      if (!owner) return null;
      const header = ownership.headingOwners.filter(item => item.index < match.index).at(-1);
      const namedContext = evidenceContexts(text, identity.text).every(context =>
        tranches.filter(tranche => referencesTranche(context, tranche, tranches)).length === 1);
      if (!namedContext && (!header || header.id !== owner.id)) return null;
      const codes = ownedCodes.get(owner.id) || [];
      if (codes.some(code => !sameCode(code, identity))) return null;
      const target = tranches.find(tranche => tranche.id === owner.id);
      if (target?.securityCode && !sameCode(codeIdentity(target.securityCode), identity)) return null;
      ownedCodes.set(owner.id, [...codes, identity]);
      lastIdentityEnd = Math.max(lastIdentityEnd, match.index + match[0].length);
    }
  }
  const lastHeading = headings.at(-1);
  if (lastHeading) lastIdentityEnd = Math.max(lastIdentityEnd, noticeScope(text.slice(0, lastHeading.end)).length);
  // A loose code or private owner label after the last variety can turn what
  // looks like a footer into a statement belonging to only that variety.
  const privateScope = /本品种|该品种|此品种|仅|只适用|分别|依次|长端|短端|品种[一二三四五六七八九十0-9A-Z]|[A-Z]品种/;
  const tail = notice.slice(lastIdentityEnd);
  if (privateScope.test(tail) || hasNoticeOwner(tail) || tranches.some(tranche => {
    const alias = trancheAlias(tranche, tranches);
    return alias && new RegExp(`(?<![A-Z0-9])${alias}(?![A-Z0-9])`).test(tail);
  })) return null;
  const datePattern = field === 'startDate' ? /起息(?:日期|日|时间)?/ : /缴款|缴付|付款|到账/;
  // A labelled date inside a code/name block is private. Only a separated footer
  // or an explicitly common arrangement can supply another bond's date.
  const lastBlock = lastHeading?.code ? lastHeading.text : '';
  const divider = /^[\t ]*\\?[-—_=]{3,}[\t ]*$/m.exec(lastBlock);
  const footerText = divider ? lastBlock.slice(divider.index) : lastBlock || text;
  const contexts = footerText.match(/[^\r\n。；;！？!?]+[。；;！？!?]?/g) || [];
  const closing = contexts.filter(context => {
    if (lastBlock && !divider && !/均|共同|统一|各品种|两个品种|全部品种/.test(context)) return false;
    if (!datePattern.test(context) || privateScope.test(context) || hasNoticeOwner(context)
      || sourceCodes(context).length || tranches.some(tranche => referencesTranche(context, tranche, tranches))) return false;
    return notice.lastIndexOf(noticeScope(context)) >= lastIdentityEnd;
  });
  if (!closing.length) return null;
  const closingDates = closing.map(context => ({ context,
    parsed: explicitPaymentDateFromEvidence([context], noticeDate, { includeAbsolute: true, strict: true, field }) }));
  const unresolved = closingDates.find(item => item.parsed?.error);
  if (unresolved) return unresolved.parsed;
  if (!closingDates.some(item => item.parsed?.date)) return null;
  const complete = explicitPaymentDateFromEvidence([text], noticeDate, { includeAbsolute: true, strict: true, field });
  // A conflicting date elsewhere vetoes sharing; it must not invalidate an
  // already verified private date belonging to a particular variety.
  if (!complete || complete.error) return null;
  const eligible = closingDates.filter(item => item.parsed?.date === complete.date).map(item => item.context);
  if (!eligible.length) return null;
  return { date: complete.date, contexts: eligible, evidence: eligible[0].trim() };
}

function isPaymentFooterEvidence(quote, footer, noticeDate, field = 'paymentDate') {
  return Boolean(footer && !footer.error && footer.contexts.some(context => hasQuote(context, quote))
    && explicitPaymentDateFromEvidence([quote], noticeDate, { includeAbsolute: true, strict: true, field })?.date === footer.date);
}

function explicitPaymentDateFromEvidence(sources, noticeDate, { includeAbsolute = false, strict = false, field = 'paymentDate' } = {}) {
  const relative = relativeDatePattern;
  const payment = field === 'startDate'
    ? `(?:${paymentVerbPattern}${dateVerbConnector})?起息(?:${dateVerbConnector}${paymentVerbPattern})?`
    : `(?:起息${dateVerbConnector})?${paymentVerbPattern}(?:${dateVerbConnector}起息)?`;
  const combinedPatterns = [
    new RegExp(`(${combinedDatePattern})(?:为|是|进行|安排)?${payment}`, "g"),
    new RegExp(`${payment}(?:日期|时间|日)?(?:为|是|安排在|定于|于)?[：:]?(${combinedDatePattern})`, "g"),
  ];
  const patterns = [
    new RegExp(`(${relative})(?:为|是|进行|安排)?${payment}`, "g"),
    new RegExp(`${payment}(?:日|日期|时间)?(?:为|是|安排在|定于)?(${relative})`, "g"),
    ...(includeAbsolute ? [new RegExp(`(${explicitDatePattern})(?:为|是|进行|安排)?${payment}`, "g"),
      new RegExp(`${payment}(?:日期|时间|日)?(?:为|是|安排在|定于|于)?[：:]?(${explicitDatePattern})`, "g")] : []),
  ];
  const matches = [];
  for (const source of [...new Set(sources.filter(Boolean))]) {
    const normalized = compact(source).replace(/[【】\[\]]/g, '');
    // Check both parts even when the model extracts only "明日" or "9.18".
    for (const pattern of combinedPatterns) {
      for (const match of normalized.matchAll(pattern)) {
        try {
          matches.push({ date: resolveNoticeDate(match[1], noticeDate), evidence: match[0] });
        } catch (error) { return { error: error.message }; }
      }
    }
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      for (const match of (includeAbsolute ? normalized : source).matchAll(pattern)) {
        try {
          matches.push({ date: resolveNoticeDate(match[1], noticeDate), evidence: match[0] });
        } catch (error) { if (strict) return { error: error.message }; }
      }
    }
  }
  const dates = [...new Set(matches.map((item) => item.date))];
  return dates.length === 1 ? matches.find((item) => item.date === dates[0]) : null;
}

function validateEvidenceUnit(field, raw, evidence) {
  if (!["couponRate", "fullMarketMultiple", "marginalMultiple"].includes(field)) return;
  const value = compact(raw);
  const rawCompact = compact(evidence);
  const pattern = new RegExp(`(?<![\\d.])${escapePattern(value)}(?![\\d.])(%|倍|亿元?|万元?|元)`, "g");
  const adjacent = [...new Set([
    ...[...rawCompact.matchAll(pattern)].map((match) => match[1]),
    ...[...compactWithNumberBreaks(evidence).matchAll(pattern)].map((match) => match[1]),
  ])];
  if (field === "couponRate" && adjacent.some((unit) => unit !== "%")) throw new Error("原文对应值是倍数或金额，不能作为票息。");
  if (field !== "couponRate" && (adjacent.some((unit) => unit !== "倍") || rawCompact.includes(`百分之${value}`))) throw new Error("原文对应值是利率或金额，不能作为认购倍数。");
}

function normalizeExtractedValue(field, raw, noticeDate) {
  const value = compact(raw);
  if (field === "securityCode") {
    if (!/^\d{6,9}(?:\.(?:SH|SZ|IB))?$/i.test(value)) throw new Error("代码格式无法确认。");
    return value.toUpperCase();
  }
  if (field === "durationText") {
    if (!/^(?:[\d.零〇一二两三四五六七八九十百]+[年月天日YMD]?)(?:[+＋/][\d.年月天日YMD]+)*(?:年|月|天|日|Y|M|D|年期|个月|年永续)?$/i.test(value)) throw new Error("期限需人工核对。");
    const chineseTenor = value.match(/^([零〇一二两三四五六七八九十百]+)(年期?|个月|月|天|日)$/);
    return chineseTenor ? `${chineseNumber(chineseTenor[1])}${chineseTenor[2]}` : value;
  }
  if (field === "paymentDate" || field === "startDate") return resolveNoticeDate(value, noticeDate);
  if (field === "couponRate" && /倍|亿|万|元/.test(value)) throw new Error("票息不能使用倍数或金额单位。");
  if (["fullMarketMultiple", "marginalMultiple"].includes(field) && /%|百分之|亿|万|元/.test(value)) throw new Error("认购倍数不能使用利率或金额单位。");
  let numeric = value.replace(/^百分之/, "").replace(/(?:亿元?|万元?|元|%|倍)$/, "");
  let number = /^\d+(?:\.\d+)?$/.test(numeric) ? Number(numeric) : chineseNumber(numeric);
  if (field === "issueScale") {
    if (/万元?$/.test(value)) number /= 10000;
    else if (/亿元?$/.test(value)) { /* Already in 亿元. */ }
    else if (/元$/.test(value)) number /= 100000000;
    else throw new Error("缺少明确金额单位。");
  }
  const max = field === "couponRate" ? 100 : field === "issueScale" ? 100000 : 10000;
  if (!Number.isFinite(number) || number < 0 || number > max) throw new Error("数字或单位无法确认。");
  return Math.round(number * 1e8) / 1e8;
}

function chineseNumber(text) {
  const digits = "零一二三四五六七八九";
  const [integer, decimals] = text.replace(/〇/g, "零").replace(/两/g, "二").split("点");
  let total = 0; let pending = 0;
  if (!integer || !/^[零一二三四五六七八九十百千]+$/.test(integer) || (decimals != null && !/^[零一二三四五六七八九]+$/.test(decimals))) return NaN;
  for (const char of integer) {
    const digit = digits.indexOf(char);
    if (digit >= 0) pending = digit;
    else { total += (pending || 1) * ({ 十: 10, 百: 100, 千: 1000 }[char]); pending = 0; }
  }
  return total + pending + (decimals ? Number(`0.${[...decimals].map((d) => digits.indexOf(d)).join("")}`) : 0);
}

export function resolveNoticeDate(raw, reference) {
  const value = compact(raw);
  const combined = value.match(new RegExp(`^(?:于)?(${relativeDatePattern})(?:(${explicitDatePattern})|\\((${explicitDatePattern})\\))${dateActionSuffix}$`));
  if (combined) {
    const relativeDate = resolveNoticeDate(combined[1], reference);
    const explicit = combined[2] || combined[3];
    // The relative date also determines the year for a paired yearless date at New Year.
    const explicitDate = resolveNoticeDate(explicit, relativeDate);
    if (relativeDate !== explicitDate) throw new Error(`“${combined[1]}”按原通知日期应为${relativeDate}，与原文“${explicit}”不一致，请核对原通知日期或缴款安排。`);
    return relativeDate;
  }
  const explicitFirst = value.match(new RegExp(`^(?:于)?(${explicitDatePattern})(?:(${relativeDatePattern})|\\((${relativeDatePattern})\\))${dateActionSuffix}$`));
  if (explicitFirst) {
    const explicit = explicitFirst[1];
    const relative = explicitFirst[2] || explicitFirst[3];
    const pureWeekday = relative.match(/^(?:周|星期)([一二三四五六日天])$/);
    if (pureWeekday) {
      const explicitDate = resolveNoticeDate(explicit, reference);
      const targetIsoDay = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }[pureWeekday[1]];
      const actualIsoDay = new Date(`${explicitDate}T00:00:00Z`).getUTCDay() || 7;
      if (actualIsoDay !== targetIsoDay) {
        const labels = ["", "一", "二", "三", "四", "五", "六", "日"];
        throw new Error(`“${explicit}”（${explicitDate}）实际为周${labels[actualIsoDay]}，与原文“${relative}”不一致，请核对原通知日期或缴款安排。`);
      }
      return explicitDate;
    }
    const relativeDate = resolveNoticeDate(relative, reference);
    const explicitDate = resolveNoticeDate(explicit, relativeDate);
    if (relativeDate !== explicitDate) throw new Error(`“${relative}”按原通知日期应为${relativeDate}，与原文“${explicit}”不一致，请核对原通知日期或缴款安排。`);
    return relativeDate;
  }
  const relativeValue = value.match(new RegExp(`^(?:于)?(今天|今日|明天|明日|次日|后天|后日)${dateActionSuffix}$`))?.[1] || value;
  const offset = { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 次日: 1, 后天: 2, 后日: 2 }[relativeValue];
  if (offset != null) {
    if (!validDate(reference)) throw new Error("请先填写原通知日期，不能按录入日猜测。");
    const date = new Date(`${reference}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  }
  const weekday = value.match(new RegExp(`^(?:于)?((?:本|这|下)?周|星期)([一二三四五六日天])${dateActionSuffix}$`));
  if (weekday) {
    if (!validDate(reference)) throw new Error("请先填写原通知日期，不能按录入日猜测。");
    const targetIsoDay = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }[weekday[2]];
    const date = new Date(`${reference}T00:00:00Z`);
    const currentIsoDay = date.getUTCDay() || 7;
    const prefix = weekday[1];
    const dayOffset = prefix === "下周"
      ? 7 - currentIsoDay + targetIsoDay
      : ["本周", "这周"].includes(prefix)
        ? targetIsoDay - currentIsoDay
        : (targetIsoDay - currentIsoDay + 7) % 7;
    date.setUTCDate(date.getUTCDate() + dayOffset);
    return date.toISOString().slice(0, 10);
  }
  const match = value.match(new RegExp(`^(?:(\\d{4})[年/.-])?(\\d{1,2})[月/.-](\\d{1,2})日?${dateActionSuffix}$`));
  if (!match || (!match[1] && !validDate(reference))) throw new Error("请补充可确认的完整日期或通知日期。");
  const date = `${match[1] || reference.slice(0, 4)}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  if (!validDate(date)) throw new Error("日期不存在。");
  if (!match[1] && Date.parse(date) < Date.parse(reference) - 31 * 86400000) throw new Error("省略年份的日期早于通知日期，请补充完整年份，避免跨年误判。");
  return date;
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

// One review session owns one request. Late responses never replace a newer draft.
export function createIssuanceReviewSession() {
  let sequence = 0; let controller = null; let preview = null;
  function invalidate() { sequence += 1; controller?.abort(); controller = null; preview = null; }
  return {
    invalidate,
    async recognize(snapshot, request) {
      invalidate();
      const id = sequence;
      const key = JSON.stringify(snapshot);
      controller = new AbortController();
      try {
        const result = await request(controller.signal);
        if (id !== sequence) return null;
        preview = { key, result };
        return result;
      } catch (error) { if (id !== sequence) return null; throw error; }
      finally { if (id === sequence) controller = null; }
    },
    take(snapshot) {
      if (!preview || preview.key !== JSON.stringify(snapshot) || !preview.result.canApply) return null;
      const result = preview.result;
      invalidate();
      return result;
    },
  };
}
