import { dataProviderLabel } from './market-data-source.js?v=20261214v555412142322';

const DEFAULT_API = './api/valuation/';
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const rate = value => typeof value === 'number' ? `${value.toFixed(4).replace(/0+$/,'').replace(/\.$/,'')}%` : '—';
const roundThreeFour = value => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const tenThousandths = Math.round(value * 10000);
  const rem = ((tenThousandths % 100) + 100) % 100;
  const bp = Math.floor(tenThousandths / 100) + (rem >= 40 ? 1 : 0);
  return Math.round(bp) / 100;
};
const validSpreadBp = value => (value === 1 || value === 2 ? value : null);

let config = {
  apiBase: DEFAULT_API,
  getHeaders: () => ({}),
  onAutoFill: null,
  onApplyValuation: null,
  getTrancheValuationState: null,
};
let target = {}, key = '', run = null, pending = false, status = null, statusPromise = null, message = '', generation = 0, visible = false;
let autoTimer = null, analyzeController = null;
let history = { runs: [], experiences: [] };
let historyOpen = false;
const drafts = new Map();
const expandedReasons = new Set();

const box = () => typeof document !== 'undefined'
  ? (document.getElementById('valuationAssist') || document.getElementById('experimentalValuationAssist'))
  : null;

export function configureModelValuationAssist(options = {}) {
  config = { ...config, ...options };
}

async function request(path, body, signal) {
  const baseHeaders = typeof config.getHeaders === 'function' ? (config.getHeaders() || {}) : {};
  const headers = body === undefined ? { ...baseHeaders } : { ...baseHeaders, 'Content-Type': 'application/json' };
  const r = await fetch((config.apiBase || DEFAULT_API) + path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
  let p;
  try { p = await r.json(); } catch { throw new Error('估值服务暂时不可用，请稍后重试'); }
  if (!r.ok || p.ok === false) throw new Error(p.error || '估值请求失败');
  return p;
}

async function ensureStatus(force = false) {
  if (!force && status) return status;
  if (!force && statusPromise) return statusPromise;
  statusPromise = request('status')
    .then(p => { status = p; return p; })
    .finally(() => { statusPromise = null; });
  return statusPromise;
}

export function resetModelValuationAssist(options = {}) {
  clearTimeout(autoTimer);
  autoTimer = null;
  if (analyzeController) analyzeController.abort();
  analyzeController = null;
  generation++;
  visible = false;
  pending = false;
  key = '';
  target = {};
  run = null;
  message = '';
  historyOpen = false;
  expandedReasons.clear();
  if (options?.clearStatus) {
    status = null;
    statusPromise = null;
  }
  const el = box();
  if (el) {
    el.hidden = true;
    el.classList.remove('va-assistant');
    el.innerHTML = '';
  }
}

export function updateModelValuationAssist(project = {}, issuer = {}, options = {}) {
  const normKey = value => String(value || '').replace(/[^\p{Letter}\p{Number}]/gu, '').toLowerCase();
  const projectIssuerName = String(project?.issuerName || '').trim();
  const issuerLegalName = String(issuer?.legalName || '').trim();
  const issuerAliasKeys = new Set((issuer?.aliases || []).map(normKey).filter(Boolean));
  const preferProjectIssuerName = Boolean(
    projectIssuerName
    && !issuerAliasKeys.has(normKey(projectIssuerName))
    && /(公司|集团|银行|中心|局|院|社|行|协会|委员会|合伙企业)$/u.test(projectIssuerName),
  );
  const issuerAliases = [...new Set(
    [projectIssuerName, issuerLegalName, ...(issuer?.aliases || [])]
      .map(value => String(value || '').trim())
      .filter(Boolean),
  )].slice(0, 20);
  const next = {
    issuerName: (preferProjectIssuerName ? projectIssuerName : '') || issuerLegalName || projectIssuerName || '',
    societyCode: project?.societyCode || issuer?.societyCode || '',
    issuerAliases,
    ...Object.fromEntries(['shortName', 'fullName', 'durationText', 'offeringType', 'venue'].map(k => [k, project?.[k] || ''])),
    hiddenRating: project?.hiddenRating || issuer?.hiddenRating || '',
    subjectRating: project?.subjectRating || issuer?.subjectRating || '',
    enterpriseType: issuer?.enterpriseType || project?.enterpriseType || '',
  };
  if (!next.issuerName || !next.shortName || !next.durationText) {
    resetModelValuationAssist();
    return;
  }
  const nextKey = JSON.stringify({ ...next, dataSourceGeneration: options.dataSourceGeneration ?? 0 });
  if (key === nextKey) return;

  clearTimeout(autoTimer);
  autoTimer = null;
  if (analyzeController) analyzeController.abort();
  analyzeController = null;

  key = nextKey;
  target = next;
  run = null;
  message = '';
  historyOpen = false;
  expandedReasons.clear();
  visible = true;
  const currentGeneration = ++generation;

  if (options.autoRun === false) {
    pending = false;
    render();
    ensureStatus().then(() => { if (generation === currentGeneration) render(); }).catch(e => {
      if (generation === currentGeneration) { message = e.message; render(); }
    });
    return;
  }

  pending = true;
  render();
  const debounceMs = Number.isFinite(options.debounceMs) ? options.debounceMs : 420;
  autoTimer = setTimeout(() => {
    autoTimer = null;
    void runAnalysis(currentGeneration, { auto: true });
  }, debounceMs);
}

async function runAnalysis(currentGeneration, { auto = false } = {}) {
  if (generation !== currentGeneration) return;
  try {
    await ensureStatus();
  } catch (e) {
    if (generation !== currentGeneration) return;
    pending = false;
    message = e.message || '无法连接 AI 估值服务';
    render();
    return;
  }
  if (generation !== currentGeneration) return;
  if (!status?.dmConfigured || !status?.models?.length) {
    pending = false;
    render();
    return;
  }
  if (analyzeController) analyzeController.abort();
  analyzeController = typeof AbortController === 'function' ? new AbortController() : null;
  const signal = analyzeController?.signal;
  pending = true;
  message = auto ? '' : '正在重新读取存续债并由 DeepSeek AI 测算估值…';
  render();
  try {
    const p = await request('analyze', { target, model: status.defaultModel }, signal);
    if (generation !== currentGeneration) return;
    run = p.run;
    pending = false;
    message = '';
    expandedReasons.clear();
    if (run?.status === 'complete' && Array.isArray(run?.result?.output?.results)) {
      const entries = run.result.output.results.map(r => ({
        targetIndex: r.targetIndex,
        center: r.center,
        roundedValuation: roundThreeFour(r.center),
        guidanceSpreadBp: validSpreadBp(r.guidanceSpreadBp),
        low: r.low,
        high: r.high,
        durationText: run.evidence?.targets?.[r.targetIndex]?.durationText || '',
        runId: run.id,
      }));
      config.onAutoFill?.(entries);
    }
    render();
  } catch (e) {
    if (e?.name === 'AbortError' || generation !== currentGeneration) return;
    pending = false;
    message = e?.message || 'AI 估值请求失败';
    render();
  } finally {
    if (generation === currentGeneration) analyzeController = null;
  }
}

function renderSyncControls(r) {
  if (r.center === null || r.center === undefined) {
    return '<span class="va-tag">AI 研判</span>';
  }
  const expectedVal = roundThreeFour(r.center);
  const spreadBp = validSpreadBp(r.guidanceSpreadBp);
  const trancheState = typeof config.getTrancheValuationState === 'function'
    ? config.getTrancheValuationState(r.targetIndex)
    : null;
  const currentNum = trancheState && trancheState.value !== null && trancheState.value !== ''
    ? Number(trancheState.value)
    : NaN;
  const valSynced = trancheState?.source === 'ai' && Number.isFinite(currentNum) && expectedVal !== null && Math.abs(currentNum - expectedVal) < 1e-6;
  const guidanceManual = trancheState?.guidanceSource === 'manual';
  const effectiveSpread = spreadBp ?? validSpreadBp(trancheState?.aiGuidanceSpreadBp);
  const spreadTag = effectiveSpread ? ` · 综合 +${effectiveSpread}bp` : '';
  if (valSynced && !guidanceManual) {
    return `<span class="va-sync-pill is-synced">AI 已填入 ${rate(expectedVal)}${spreadTag}</span><span class="va-tag">AI 研判</span>`;
  }
  if (trancheState && (Number.isFinite(currentNum) || guidanceManual)) {
    return `<span class="va-sync-pill is-manual">已人工修改</span><button type="button" class="va-apply-btn" data-action="apply" data-index="${r.targetIndex}">填入估值</button>`;
  }
  return `<button type="button" class="va-apply-btn" data-action="apply" data-index="${r.targetIndex}">填入估值</button><span class="va-tag">AI 研判</span>`;
}

export function refreshModelValuationUi() {
  const el = box();
  if (!el || !run || run.status !== 'complete' || !Array.isArray(run?.result?.output?.results)) return;
  for (const r of run.result.output.results) {
    const syncSlot = el.querySelector(`[data-va-sync="${r.targetIndex}"]`);
    if (syncSlot) syncSlot.innerHTML = renderSyncControls(r);
    const feedbackYield = el.querySelector(`.va-feedback[data-target="${r.targetIndex}"] [data-field="yield"]`);
    if (feedbackYield && document.activeElement !== feedbackYield && !drafts.has(`${run.id}:${r.targetIndex}`)) {
      const trancheState = typeof config.getTrancheValuationState === 'function'
        ? config.getTrancheValuationState(r.targetIndex)
        : null;
      const suggested = trancheState?.source === 'manual' && trancheState.value !== null && trancheState.value !== ''
        ? trancheState.value
        : (r.center ?? '');
      feedbackYield.value = suggested === '' || suggested === null || suggested === undefined ? '' : String(suggested);
    }
  }
}

function table(evidence, result) {
  const selected = new Map((result.comparables || []).map(c => [c.securityId, c]));
  const excluded = new Map((result.excluded || []).map(c => [c.securityId, c.reason]));
  const reasonRowIds = [];
  const rowsHtml = evidence.candidates.map((c, idx) => {
    const s = selected.get(c.securityId);
    const reasonText = s?.rationale || excluded.get(c.securityId) || '';
    const hasReason = Boolean(s || reasonText);
    const rowId = `va-r-${result.targetIndex}-${idx}`;
    if (hasReason) reasonRowIds.push(rowId);
    const isExpanded = expandedReasons.has(rowId);
    const rowAttrs = hasReason
      ? ` class="va-comp-row has-reason${isExpanded ? ' is-expanded' : ''}" data-reason-toggle="${rowId}" role="button" tabindex="0" aria-expanded="${isExpanded ? 'true' : 'false'}" title="点击展开或收起折算理由"`
      : ' class="va-comp-row"';
    const providerPrefix = dataProviderLabel(c) === 'DM' ? '' : `${escape(dataProviderLabel(c))} / `;
    return `<tr${rowAttrs}><td><div class="va-bond-name">${hasReason ? '<span class="va-row-chevron" aria-hidden="true"></span>' : ''}${escape(c.shortName)}</div><span>${providerPrefix}${escape(c.source)} · ${escape(c.yieldBasis)} · ${escape(c.valuationDate)}</span></td><td>${Number(c.years).toFixed(2)}Y</td><td>${rate(c.rate)}${s ? `<span class="va-adjusted">折算 ${rate(s.adjustedYield)}</span>` : ''}</td><td>${s ? `期限 ${s.tenorAdjustmentBp.toFixed(2)} bp<br>市场 ${s.marketAdjustmentBp.toFixed(2)} bp` : '未采用'}</td><td>${s ? `${(s.weight * 100).toFixed(1)}%` : '—'}</td></tr>${hasReason ? `<tr class="va-reason" data-reason-for="${rowId}"${isExpanded ? '' : ' hidden'}><td colspan="5">${escape(reasonText)}${s ? ` · 折算 ${rate(s.adjustedYield)}` : ''}</td></tr>` : ''}`;
  }).join('');
  const allExpanded = reasonRowIds.length > 0 && reasonRowIds.every(id => expandedReasons.has(id));
  const toolbarHtml = reasonRowIds.length
    ? `<div class="va-table-toolbar"><button type="button" class="va-reason-all-btn" data-action="toggle-all-reasons" data-target="${result.targetIndex}" aria-expanded="${allExpanded ? 'true' : 'false'}">${allExpanded ? '收起全部折算理由' : '展开全部折算理由'}</button></div>`
    : '';
  return `<div class="va-table" data-va-table="${result.targetIndex}">${toolbarHtml}<table><thead><tr><th>可比券</th><th>期限</th><th>估值</th><th>调整</th><th>权重</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>`;
}

function resultCard(r) {
  const e = run.evidence, t = e.targets[r.targetIndex];
  const draft = drafts.get(`${run.id}:${r.targetIndex}`);
  const trancheState = typeof config.getTrancheValuationState === 'function'
    ? config.getTrancheValuationState(r.targetIndex)
    : null;
  const feedbackDefaultYield = draft?.finalYield
    ?? (trancheState?.source === 'manual' && trancheState.value !== null && trancheState.value !== '' ? trancheState.value : null)
    ?? r.center
    ?? '';
  const offering = { public: '公募', private: '私募', '公募': '公募', '私募': '私募' }[e.target.offeringType] || '发行方式待确认';
  const isUnadjusted = r.comparables.length
    && r.comparables.every(c => c.tenorBasis?.method === 'none')
    && r.comparables.some(c => Math.abs((e.candidates.find(b => b.securityId === c.securityId)?.years ?? t.years) - t.years) > 1e-8);
  return `<article class="va-card"><div class="va-color"><div class="va-hero"><div><div>${escape(t.durationText)} ${isUnadjusted ? '未调整期限参考' : '参考估值'}</div><strong class="va-rate">${r.center === null ? '暂无可靠建议' : rate(r.center)}</strong></div><div class="va-range"><span>参考区间</span><strong>${r.low === null ? '依据不足，未给区间' : `${rate(r.low)} — ${rate(r.high)}`}</strong></div></div><div class="va-profile"><span>${escape(e.target.profile?.bondClass || '')} · ${escape(e.target.venue || e.target.profile?.market)} · ${offering}</span><div class="va-profile-actions" data-va-sync="${r.targetIndex}">${renderSyncControls(r)}</div></div></div>
    <div class="va-summary">采用 ${r.comparables.length} 只 / ${e.candidates.length} 只可用券<span>${e.sample ? '演示数据' : escape(e.source)} · ${escape(e.valuationDate || '无可用日期')}</span></div>
    ${(e.warnings || []).length ? `<div class="va-notice">${e.warnings.map(escape).join('；')}</div>` : ''}<details><summary>可比券</summary>${table(e, r)}${e.excluded.length ? `<div class="va-text">${e.excluded.map(c => `${escape(c.shortName)}：${escape(c.reason)}`).join('<br>')}</div>` : ''}</details>
    <details><summary>定价依据与调整</summary><div class="va-text"><ul>${r.reasons.map(s => `<li>${escape(s)}</li>`).join('')}</ul>${r.comparables.map(c => `<div class="va-adjust">${escape(e.candidates.find(b => b.securityId === c.securityId)?.shortName)}：期限 ${c.tenorAdjustmentBp.toFixed(2)} bp，市场 ${c.marketAdjustmentBp.toFixed(2)} bp${adjustmentEvidenceText(c, e, t)}</div>`).join('')}${r.limitations.length ? `<ul>${r.limitations.map(s => `<li>${escape(s)}</li>`).join('')}</ul>` : ''}<div>${['valuation-evidence-1', 'valuation-evidence-2'].includes(run.result.promptVersion) ? '已核验调整证据与计算；选券判断仍需复核，范围仅表示采用券的折算分歧。' : '历史结果仅核验引用和算术，未通过新版证据核验。'}</div></div></details>
    <details><summary>人工修正与学习</summary><div class="va-text va-feedback" data-target="${r.targetIndex}"><label>我的参考估值（%）<input data-field="yield" type="number" step="0.0001" min="0.0001" max="50" value="${escape(feedbackDefaultYield)}" ${pending ? 'disabled' : ''}></label><label>修正理由<textarea data-field="reason" rows="2" maxlength="2000" ${pending ? 'disabled' : ''} placeholder="说明选券或调整原因，模型会提出待确认经验">${escape(draft?.reason || '')}</textarea></label><button type="button" data-action="feedback" data-index="${r.targetIndex}" ${pending ? 'disabled' : ''}>保存修正</button></div></details></article>`;
}

function adjustmentEvidenceText(c, e, t) {
  const original = e.candidates.find(b => b.securityId === c.securityId), basis = c.tenorBasis;
  if (!basis || !original) return '';
  let tenorHtml = '';
  if (basis.method === 'none') tenorHtml = `<div>未做期限折算：原券 ${original.years.toFixed(2)}Y，目标 ${t.years.toFixed(2)}Y</div>`;
  else if (basis.method === 'curve') tenorHtml = `<div>${escape(e.curve?.name)} · ${escape(e.curve?.date)}：${[original.years, t.years].map(y => `${y.toFixed(2)}Y ${rate(e.curve?.nodes.find(n => Math.abs(n.years - y) < 1e-8)?.rate)}`).join(' → ')}</div>`;
  else tenorHtml = `<div>期限斜率依据：${basis.securityIds.map(id => { const b = e.candidates.find(x => x.securityId === id); return b ? `${escape(b.shortName)} ${b.years.toFixed(2)}Y ${rate(b.rate)}` : escape(id); }).join('；')}</div>`;
  let marketHtml = '';
  if (c.marketBasis?.method === 'observedPair' && c.marketAdjustmentBp !== 0 && Array.isArray(c.marketBasis.securityIds)) {
    marketHtml = `<div>跨市场观测券对：${c.marketBasis.securityIds.map(id => { const b = e.candidates.find(x => x.securityId === id); return b ? `${escape(b.shortName)} ${b.years.toFixed(2)}Y ${rate(b.rate)}` : escape(id); }).join(' → ')}</div>`;
  }
  return tenorHtml + marketHtml;
}

function render() {
  const el = box();
  if (!el) return;
  if (!visible) {
    el.hidden = true;
    el.classList.remove('va-assistant');
    return;
  }
  el.hidden = false;
  el.classList.add('va-assistant');
  const canAnalyze = Boolean(target.issuerName && target.shortName && target.durationText && (!status || (status.dmConfigured && status.models?.length)));
  const modelLabel = run?.model || status?.defaultModel || 'DeepSeek';
  const loadingHtml = pending && !run
    ? `<article class="va-card va-loading"><div class="va-color"><div class="va-loading-row"><span class="va-pulse" aria-hidden="true"></span><span>正在读取存续债并由 DeepSeek AI 测算估值…</span></div></div></article>`
    : '';
  el.innerHTML = `<div class="va-header"><strong>估值助手 <span class="va-ai-badge">AI</span></strong><div class="va-header-controls"><span class="va-model-mark">${escape(modelLabel)}</span><button type="button" class="va-head-btn" data-action="analyze" ${pending || !canAnalyze ? 'disabled' : ''}>${pending ? '测算中…' : '重新估值'}</button><button type="button" class="va-head-btn" data-action="history" ${pending ? 'disabled' : ''}>记录与经验</button></div></div>
  ${status && !status.dmConfigured ? '<div class="va-notice">行情数据源尚未配置，暂无法测算估值。</div>' : ''}
  ${status?.dmConfigured && !status?.models?.length ? '<div class="va-notice">DeepSeek 估值模型尚未配置，请检查服务端密钥。</div>' : ''}
  <div class="va-message" role="status" aria-live="polite">${escape(message)}</div>
  ${loadingHtml}
  ${run ? `${run.status === 'complete' ? run.result.output.results.map(resultCard).join('') : `<div class="va-notice">${escape(run.error || '记录未完成')}</div>`}<details><summary>本次采用的经验（${run.learning.experiences.length}）</summary><div class="va-text">${run.learning.experiences.map(e => `<p>${escape(e.text)}</p>`).join('') || '未采用历史经验'}${run.learning.reviewRequired ? `<div>有 ${run.learning.reviewRequired} 条旧经验待复核，本次未采用。</div>` : ''}<div>经验范围：同主体、品种、市场、发行方式及期限结构。</div></div></details>` : ''}
  <div id="vaHistory"></div>`;
  if (historyOpen) renderHistory();
  el.onclick = onClick;
  el.onkeydown = onKeyDown;
}

function renderHistory() {
  const area = document.getElementById('vaHistory');
  if (!area) return;
  area.innerHTML = `<details open><summary>估值记录</summary><div class="va-text">${history.runs.map(r => `<button type="button" class="va-history-row" data-action="load" data-id="${r.id}">${escape(r.shortName)} · ${escape(r.status)}${r.sample ? ' · 演示' : ''} · ${escape(new Date(r.createdAt).toLocaleString('zh-CN'))}</button>`).join('') || '暂无记录'}</div></details><details open><summary>待确认与已保存经验</summary><div class="va-text">${history.experiences.map(e => `<div class="va-experience" data-id="${e.id}"><div>${escape(e.issuerName)}${e.sample ? ' · 演示' : ''} · ${e.status === 'confirmed' && e.learningVersion !== 2 ? '旧经验待复核（暂不采用）' : { pending: '待确认', confirmed: '已确认', disabled: '已停用' }[e.status]}</div>${e.feedbackReason ? `<div>原始反馈：${escape(e.feedbackReason)}</div>` : ''}<textarea rows="3" maxlength="1000" ${pending ? 'disabled' : ''}>${escape(e.text)}</textarea><div class="va-actions"><button type="button" data-action="confirm" data-id="${e.id}" ${pending ? 'disabled' : ''}>${e.status === 'confirmed' ? '保存修改并确认' : '确认采用'}</button><button type="button" data-action="disable" data-id="${e.id}" ${pending || e.status === 'disabled' ? 'disabled' : ''}>${e.status === 'pending' ? '不采用' : '停用'}</button></div></div>`).join('') || '暂无经验'}</div></details>`;
}

function syncTableToggleAllButton(tableContainer) {
  if (!tableContainer) return;
  const toggleBtn = tableContainer.querySelector('button[data-action="toggle-all-reasons"]');
  if (!toggleBtn) return;
  const reasonRows = [...tableContainer.querySelectorAll('tr.va-reason[data-reason-for]')];
  const allOpen = reasonRows.length > 0 && reasonRows.every(row => !row.hidden);
  toggleBtn.textContent = allOpen ? '收起全部折算理由' : '展开全部折算理由';
  toggleBtn.setAttribute('aria-expanded', allOpen ? 'true' : 'false');
}

function toggleReasonRow(compRow) {
  const rowId = compRow?.dataset?.reasonToggle;
  if (!rowId) return;
  const tableContainer = compRow.closest('.va-table');
  const reasonRow = tableContainer?.querySelector(`tr.va-reason[data-reason-for="${rowId}"]`);
  if (!reasonRow) return;
  const willOpen = reasonRow.hidden;
  reasonRow.hidden = !willOpen;
  compRow.classList.toggle('is-expanded', willOpen);
  compRow.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  if (willOpen) expandedReasons.add(rowId);
  else expandedReasons.delete(rowId);
  syncTableToggleAllButton(tableContainer);
}

function toggleAllReasonRows(button) {
  const tableContainer = button?.closest('.va-table');
  if (!tableContainer) return;
  const compRows = [...tableContainer.querySelectorAll('tr.va-comp-row[data-reason-toggle]')];
  const reasonRows = [...tableContainer.querySelectorAll('tr.va-reason[data-reason-for]')];
  const willOpen = reasonRows.some(row => row.hidden);
  for (const row of reasonRows) {
    row.hidden = !willOpen;
    const id = row.dataset.reasonFor;
    if (willOpen) expandedReasons.add(id);
    else expandedReasons.delete(id);
  }
  for (const compRow of compRows) {
    compRow.classList.toggle('is-expanded', willOpen);
    compRow.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  }
  syncTableToggleAllButton(tableContainer);
}

function onKeyDown(event) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const compRow = event.target.closest('tr.va-comp-row.has-reason[data-reason-toggle]');
  if (!compRow) return;
  event.preventDefault();
  toggleReasonRow(compRow);
}

async function onClick(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) {
    const compRow = event.target.closest('tr.va-comp-row.has-reason[data-reason-toggle]');
    if (compRow) toggleReasonRow(compRow);
    return;
  }
  const action = button.dataset.action;
  if (action === 'toggle-all-reasons') {
    toggleAllReasonRows(button);
    return;
  }
  if (action === 'apply') {
    const idx = Number(button.dataset.index);
    const matched = run?.result?.output?.results?.find(r => r.targetIndex === idx);
    if (matched && matched.center !== null) {
      config.onApplyValuation?.({
        targetIndex: matched.targetIndex,
        center: matched.center,
        roundedValuation: roundThreeFour(matched.center),
        guidanceSpreadBp: validSpreadBp(matched.guidanceSpreadBp),
        includeGuidance: true,
        low: matched.low,
        high: matched.high,
        durationText: run.evidence?.targets?.[matched.targetIndex]?.durationText || '',
        runId: run.id,
      });
      refreshModelValuationUi();
    }
    return;
  }
  if (pending) return;

  if (['history', 'load', 'confirm', 'disable'].includes(action)) {
    if (action === 'history' && historyOpen) {
      historyOpen = false;
      const area = document.getElementById('vaHistory');
      if (area) area.innerHTML = '';
      return;
    }
    button.disabled = true;
    try {
      if (action === 'load') {
        const loadGeneration = ++generation;
        const loaded = (await request(`runs/${button.dataset.id}`)).run;
        if (generation !== loadGeneration || !visible) return;
        run = loaded;
        expandedReasons.clear();
        message = '已打开历史记录';
        render();
        return;
      }
      if (action === 'confirm' || action === 'disable') {
        const item = history.experiences.find(e => e.id === button.dataset.id);
        const text = button.closest('.va-experience').querySelector('textarea').value;
        await request('experience', { id: item.id, revision: item.revision, text, status: action === 'confirm' ? 'confirmed' : 'disabled' });
      }
      history = await request('history');
      historyOpen = true;
      renderHistory();
    } catch (e) {
      message = e.message;
      render();
    } finally {
      button.disabled = false;
    }
    return;
  }

  if (action === 'analyze') {
    clearTimeout(autoTimer);
    autoTimer = null;
    const currentGeneration = ++generation;
    await runAnalysis(currentGeneration, { auto: false });
    return;
  }

  if (action === 'feedback') {
    const currentGeneration = generation;
    const form = button.closest('.va-feedback');
    const payload = {
      runId: run.id,
      targetIndex: Number(button.dataset.index),
      finalYield: Number(form.querySelector('[data-field="yield"]').value),
      reason: form.querySelector('textarea').value,
    };
    drafts.set(`${run.id}:${payload.targetIndex}`, payload);
    pending = true;
    message = '保存修正并生成待确认经验…';
    render();
    try {
      const p = await request('feedback', payload);
      if (generation !== currentGeneration) {
        message = '原输入的修正已保存，请在记录中查看。';
      } else {
        message = p.proposalError || (p.experience ? '修正已保存，请核对并确认经验。' : '修正已保存。');
      }
    } catch (e) {
      message = e.message;
    } finally {
      pending = false;
      render();
    }
    try {
      history = await request('history');
      historyOpen = true;
      renderHistory();
    } catch {}
  }
}
