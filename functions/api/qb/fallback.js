import { createQbClient, isQbStopError } from './client.js';
import { basicFallback } from './basic.js';
import { marketFallback, CFETS_TRADE_PATH } from './market.js';
import { ratingsCurvesFallback } from './ratings-curves.js';
import { resolveDataSourceMode } from '../_data-source.js';
import { VALUATION_DATA_PATH, classifyValuationType, parseValuationSource } from '../dm/_valuation-data.js';

const isValuationDataPath = path => String(path || '') === VALUATION_DATA_PATH;
const present = value => value !== null && value !== undefined && !(typeof value === 'string' && (!value.trim() || /^(?:--?|—|N\/?A|NULL|NONE|NAN)$/i.test(value.trim()))) && !(typeof value === 'number' && !Number.isFinite(value));
const canonical = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
const snake = key => key.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
const numericFields = new Set(['newcouprate','isscouprate','couponrate','planissueamount','actuissueamount','actuissamut',
  'cbytm','cbyte','cbnptm','cbnpte','csytm','csyte','csnptm','csnpte','yield',
  'valuationyield','valuationnetprice','remainingtenoryear','dayvaluationfullprice','enddayvaluationfullprice']);
const OPTIONAL_DM_FIELDS = new Set(['cbYte', 'csYte', 'cbNpte', 'csNpte', 'spiderYield', 'ratingOutlook']);
const validField = (value, key) => present(value) && (!numericFields.has(key.replaceAll('_','').toLowerCase())
  || typeof value === 'number' || typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()) && Number.isFinite(Number(value)));
const get = (row, key) => validField(row?.[key], key) ? row[key] : validField(row?.[snake(key)], key) ? row[snake(key)] : undefined;
const code = row => canonical(get(row, 'securityId'));
const name = row => canonical(get(row, 'secShortName') || get(row, 'comFullName') || get(row, 'comChiName'));
function isoDay(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 19000101 && value <= 29991231) {
      const text = String(Math.trunc(value));
      return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
    }
    const ms = value >= 1e12 ? value : value >= 1e9 ? value * 1000 : NaN;
    return Number.isFinite(ms) ? new Date(ms + 8 * 3600000).toISOString().slice(0, 10) : '';
  }
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (/^\d{10,13}$/.test(text)) return isoDay(Number(text));
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const stamp = Date.parse(text);
    return Number.isFinite(stamp) ? new Date(stamp + 8 * 3600000).toISOString().slice(0, 10) : '';
  }
  const match = text.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : text.slice(0, 10);
}
function primaryDayDistance(a, b) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || !/^\d{4}-\d{2}-\d{2}$/.test(b)) return NaN;
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000;
}
const day = row => isoDay(get(row, 'valuationDate') ?? get(row, 'ratingDate') ?? get(row, 'issueStartDate') ?? get(row, 'issueDate') ?? '');
const fieldsOf = row => Object.keys(row || {}).filter(key => !key.startsWith('_') && present(row[key]));
const list = value => Array.isArray(value) ? value : value ? [value] : [];

export function rows(value) {
  if (Array.isArray(value)) return value.filter(row => row && typeof row === 'object' && !Array.isArray(row));
  if (!value || typeof value !== 'object') return [];
  for (const key of ['data', 'result', 'rows', 'list', 'records', 'content']) if (key in value) return rows(value[key]);
  return fieldsOf(value).length ? [value] : [];
}

function isDmTransportFailure(error) {
  const name = String(error?.name || '');
  const message = String(error?.message || '');
  return name === 'TimeoutError'
    || name === 'AbortError'
    || /Timeout|timed? ?out|HTTP 5\d\d|fetch failed|network|ECONN|ENOTFOUND|ETIMEDOUT|socket/i.test(message);
}

// A client and its identity cache belong to one incoming request, never a user-
// independent Worker global. QB is attempted only after the DM result is known.
export function createFallbackClient(env, request, dm, { qbClient, dmTimeoutMs = 2500, edgeCache, waitUntil } = {}) {
  const mode = resolveDataSourceMode(env, request);
  if (mode === 'dm' || mode !== 'qb' && !env.QB_ACCESS_KEY && !qbClient) return dm;
  const qb = qbClient || createQbClient(env, {
    signal: request?.signal,
    ...(edgeCache !== undefined ? { edgeCache } : {}),
    ...(waitUntil !== undefined ? { waitUntil } : {}),
  });
  const used = new Set(), events = [], unavailable = new Map();
  let dmTransportError = null;
  function remember(input, result = []) {
    for (const target of list(input.securityIdList)) qb.scope.codes.add(canonical(target));
    for (const target of list(input.secShortNameList)) qb.scope.names.add(String(target).trim());
    for (const row of result) {
      const id = code(row), shortName = get(row, 'secShortName');
      if (id) { qb.scope.codes.add(id); qb.scope.basicByCode.set(id, { ...qb.scope.basicByCode.get(id), ...row }); }
      if (shortName) qb.scope.names.add(shortName);
      const society = get(row, 'societyCode'), issuer = get(row, 'issuerName') || get(row, 'comFullName') || get(row, 'comChiName');
      if (society && issuer) qb.scope.issuerNameBySocietyCode.set(canonical(society), issuer);
    }
  }
  return {
    sourceInfo() { return { mode, primary: mode === 'qb' ? 'QB' : 'DM', fallback: mode === 'auto' ? 'QB' : null,
      used: [...used], fallbackUsed: mode === 'auto' && used.has('QB'), events: events.slice() }; },
    async post(path, input = {}, options = {}) {
      const signal = options.signal || request?.signal;
      signal?.throwIfAborted();
      remember(input);
      let original, dmRows = [], dmError;
      const unavailableKey = isValuationDataPath(path) && input?.valuationSource !== undefined
        ? `${path}#${parseValuationSource(input.valuationSource) ?? input.valuationSource}`
        : path;
      if (mode === 'qb' || path === CFETS_TRADE_PATH) { /* Explicit QB mode or QB-only CFETS trade path never calls DM. */ }
      else if (dmTransportError) dmError = dmTransportError;
      else if (unavailable.has(unavailableKey)) dmError = unavailable.get(unavailableKey);
      else try {
        const timeout = AbortSignal.timeout(dmTimeoutMs);
        const dmSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        original = await dm.post(path, input, { ...options, signal: dmSignal });
        dmRows = rows(original);
        if (dmRows.length) used.add('DM');
      } catch (error) {
        signal?.throwIfAborted();
        dmError = error;
        if (isDmTransportFailure(error)) dmTransportError = error;
        else if (/HTTP (?:401|403|429)|无订阅/i.test(String(error?.message))) unavailable.set(unavailableKey, error);
      }
      remember(input, dmRows);
      if (!dmError && complete(dmRows, input, path)) return original;
      const adaptedInput = { ...input };
      if (!adaptedInput.comChiNameList && list(input.societyCodeList).length) {
        adaptedInput.comChiNameList = list(input.societyCodeList).map(value => qb.scope.issuerNameBySocietyCode.get(canonical(value))).filter(Boolean);
      }
      // Per-call cancellation also cancels the upstream QB fetches. The request
      // cache deduplicates identical, concurrent reads across consumers.
      const client = Object.assign(Object.create(qb), { query: (api, params) => qb.query(api, params, { signal }) });
      let qbRows;
      try {
        qbRows = await dispatch(path, adaptedInput, client, options);
        qb.throwIfBlocked?.();
      }
      catch (error) {
        signal?.throwIfAborted();
        if (isQbStopError(error) && (mode === 'qb' || dmError || !dmRows.length)) throw error;
        if (mode === 'qb') throw new Error('QB 查询暂时失败，请稍后重试。');
        if (dmError) throw new Error('DM 与 QB 均未取得可用数据，请稍后重试。');
        return original;
      }
      signal?.throwIfAborted();
      if (!qbRows?.length) {
        if (mode === 'qb') {
          if (qbRows === null) throw new Error('QB 暂无该功能的同口径数据。');
          return [];
        }
        if (dmError) throw new Error('DM 未取得数据，QB 暂无同口径数据。');
        return original;
      }
      const merged = mergeRows(path, dmRows, qbRows);
      const qbFields = merged.filter(row => row._qb && fieldsOf(row).some(field => row._fieldSources?.[field] === 'QB'));
      if (!qbFields.length) { if (mode === 'qb') return []; if (dmError) throw new Error('DM 未取得数据，QB 返回的数据身份或口径不明确。'); return original; }
      used.add('QB');
      for (const row of qbFields) events.push({ path, apiNames: row._qb.apiNames || [], date: row._qb.date || '',
        fields: fieldsOf(row).filter(field => row._fieldSources?.[field] === 'QB') });
      remember(input, merged);
      return replaceRows(original, merged);
    },
  };
}

function replaceRows(original, merged) {
  if (!original || Array.isArray(original) || typeof original !== 'object') return merged;
  for (const key of ['list', 'data', 'result', 'rows', 'records', 'content']) {
    if (Array.isArray(original[key])) return { ...original, [key]: merged };
    if (original[key] && typeof original[key] === 'object') return { ...original, [key]: replaceRows(original[key], merged) };
  }
  return merged;
}

function targetGroups(dmRows, input) {
  const codes = list(input.securityIdList).map(canonical);
  if (codes.length) return codes.map(id => dmRows.filter(row => code(row) === id));
  const names = list(input.secShortNameList).map(canonical);
  if (names.length) return names.map(target => dmRows.filter(row => name(row) === target));
  return [dmRows];
}

function complete(dmRows, input, path = '') {
  if (!dmRows.length) return false;
  if (isValuationDataPath(path)) {
    const targets = targetGroups(dmRows, input);
    const needsNetPrice = list(input.fieldNames).includes('valuationNetPrice');
    return targets.every(group => group.length && group.some(row =>
      present(get(row, 'valuationDate'))
      && present(get(row, 'valuationYield'))
      && (!needsNetPrice || present(get(row, 'valuationNetPrice')))
    ));
  }
  const fields = list(input.fieldNames);
  if (!fields.length) {
    if (/\/bond\/basic-info\/(?:info|outstanding-bonds)$/.test(String(path || ''))) {
      const targets = targetGroups(dmRows, input);
      return targets.every(group => group.length && group.every(row =>
        present(get(row, 'securityId'))
        && (present(get(row, 'secShortName')) || present(get(row, 'issuerName')))
        && present(get(row, 'newCoupRate'))
      ));
    }
    return false;
  }
  const requiredFields = fields.filter(field => !OPTIONAL_DM_FIELDS.has(field));
  const checkedFields = requiredFields.length ? requiredFields : fields;
  const targets = targetGroups(dmRows, input);
  return targets.every(group => group.length && checkedFields.every(field => group.some(row => present(get(row, field)))));
}

async function dispatch(path, input, client, options = {}) {
  // Adapters cap a batch, while the shared request budget bounds the complete
  // page. Split larger quote lists rather than silently dropping later bonds.
  const key = ['securityIdList', 'secShortNameList'].find(key => list(input[key]).length > 20);
  if (key) {
    const output = [];
    for (let i = 0; i < input[key].length; i += 20) output.push(...(await dispatch(path, { ...input, [key]: input[key].slice(i, i + 20) }, client, options) || []));
    return output;
  }
  for (const adapter of [basicFallback, marketFallback, ratingsCurvesFallback]) {
    const result = await adapter(path, input, client, options);
    if (result !== null) return result;
  }
  return null;
}

function valuationSourceKey(row) {
  const parsed = parseValuationSource(get(row, 'valuationSource') ?? row?._requestedValuationSource);
  return parsed ? String(parsed) : canonical(get(row, 'valuationSource'));
}

function valuationTypeKey(row) {
  const classified = classifyValuationType(get(row, 'valuationType'));
  return classified === 'exercise' || classified === 'maturity' ? classified : canonical(get(row, 'valuationType'));
}

function keyFor(path, row) {
  if (/curve/.test(path)) return [get(row, 'curveChName'), day(row), get(row, 'curveTerm'), get(row, 'curveType'), get(row, 'dataSource')].join('|');
  const identity = code(row) || name(row);
  if (!identity) return '';
  if (isValuationDataPath(path)) return [identity, day(row), valuationSourceKey(row), valuationTypeKey(row)].join('|');
  if (/market-data\/date|rating\/data|implied-rating|default-rate/.test(path)) return [identity, day(row), canonical(get(row, 'ratingInstitutionShortName'))].join('|');
  if (/primary\/data/.test(path)) return [identity, day(row)].join('|');
  return identity;
}

function ambiguousBasic(rows) {
  const bad = new Set(), byCode = new Map();
  for (const row of rows) {
    const id = code(row) || (get(row, 'qbPreIssueCode') ? `pre:${name(row)}` : ''); if (!id) continue;
    if (!byCode.has(id)) byCode.set(id, new Map());
    const evidence = byCode.get(id);
    for (const field of ['secShortName', 'issuerName', 'issuerFullName', 'issueStatusDesc', 'qbPreIssueCode']) {
      const value = get(row, field); if (!present(value)) continue;
      if (!evidence.has(field)) evidence.set(field, new Set());
      evidence.get(field).add(canonical(value));
      if (evidence.get(field).size > 1) bad.add(id);
    }
  }
  return bad;
}

export function mergeRows(path, dmRows, qbRows) {
  const output = dmRows.map(row => ({ ...row }));
  const invalid = /basic-info\/info|primary\/data/.test(path) ? ambiguousBasic(qbRows) : new Set();
  const pairs = { cbYtm: 'cbNptm', cbNptm: 'cbYtm', cbYte: 'cbNpte', cbNpte: 'cbYte',
    csYtm: 'csNptm', csNptm: 'csYtm', csYte: 'csNpte', csNpte: 'csYte',
    valuationYield: 'valuationNetPrice', valuationNetPrice: 'valuationYield' };
  const valuationData = isValuationDataPath(path);
  const metaFields = ['securityId', 'secShortName', 'valuationDate', 'ratingDate', 'issueDate', 'dataSource', 'valuationSource', 'valuationType'];
  for (const row of qbRows) {
    if (invalid.has(code(row) || (get(row, 'qbPreIssueCode') ? `pre:${name(row)}` : ''))) continue;
    const key = keyFor(path, row); if (!key) continue;
    let target = output.find(candidate => keyFor(path, candidate) === key);
    if (!target && /primary\/data/.test(path) && code(row)) {
      const rowDay = day(row);
      const matches = output.filter(candidate => {
        if (code(candidate) !== code(row)) return false;
        const candidateDay = day(candidate);
        if (!candidateDay || !rowDay) return true;
        const diff = primaryDayDistance(candidateDay, rowDay);
        return Number.isFinite(diff) && diff <= 2;
      });
      if (matches.length === 1) target = matches[0];
    }
    // An unrequested alternate date must not supersede any already available DM
    // observation. Keep institution, date, yield and price together.
    const relatedDm = dmRows.filter(candidate => {
      if (!(code(row) ? code(candidate) === code(row) : name(candidate) === name(row))) return false;
      if (!valuationData) return true;
      return valuationSourceKey(candidate) === valuationSourceKey(row)
        && valuationTypeKey(candidate) === valuationTypeKey(row);
    });
    // A pre-issue name is not a formal security identifier. Never fill one
    // issuer's DM row with another issuer's same-name QB issuance evidence.
    if (/basic-info\/info|primary\/data/.test(path) && !code(row)) {
      const issuer = canonical(get(row, 'issuerName') || get(row, 'issuerFullName'));
      if (issuer && relatedDm.some(candidate => {
        const other = canonical(get(candidate, 'issuerName') || get(candidate, 'issuerFullName'));
        return other && other !== issuer;
      })) continue;
    }
    const ratingObservation = /\/(?:company|bond)\/rating\/data$/.test(path);
    const completeRating = candidate => present(get(candidate, 'rating')) && present(get(candidate, 'ratingInstitutionShortName')) && Boolean(day(candidate));
    if (ratingObservation && !target && relatedDm.some(completeRating)) continue;
    const independentRating = ratingObservation && !target && completeRating(row);
    const additional = {};
    for (const field of fieldsOf(row)) {
      if (present(get(target, field))) continue;
      if (!independentRating && relatedDm.some(candidate => present(get(candidate, field))) && !metaFields.includes(field)) continue;
      if (!independentRating && !target && relatedDm.some(candidate => present(get(candidate, field))) && !['securityId', 'secShortName', 'valuationDate', 'ratingDate', 'valuationSource', 'valuationType'].includes(field)) continue;
      const partner = pairs[field];
      if (partner && target && present(get(target, partner)) && (!present(get(row, partner)) || Number(get(target, partner)) !== Number(get(row, partner)))) continue;
      additional[field] = row[field];
      if (target && snake(field) !== field && snake(field) in target && !validField(target[snake(field)], field)) additional[snake(field)] = row[field];
    }
    for (const [price, yieldField] of Object.entries({ cbNptm: 'cbYtm', cbNpte: 'cbYte', csNptm: 'csYtm', csNpte: 'csYte', valuationNetPrice: 'valuationYield' })) {
      if (price in additional && !present(get(target, yieldField)) && !present(additional[yieldField])) delete additional[price];
    }
    if (!Object.keys(additional).some(field => !metaFields.includes(field))) continue;
    if (!target) { target = {}; output.push(target); }
    const fieldSources = { ...Object.fromEntries(fieldsOf(target).map(field => [field, target._fieldSources?.[field] || 'DM'])),
      ...Object.fromEntries(Object.keys(additional).map(field => [field, 'QB'])) };
    const hadDm = Object.values(fieldSources).includes('DM');
    Object.assign(target, additional, { _provider: hadDm ? 'DM+QB' : 'QB', _fieldSources: fieldSources,
      _qb: { ...row._qb, fieldMap: { ...target._qb?.fieldMap, ...row._qb?.fieldMap },
        apiNames: [...new Set([...(target._qb?.apiNames || []), ...(row._qb?.apiNames || [])])] } });
  }
  return output;
}

export function withDataSources(payload, client) {
  const info = client?.sourceInfo?.();
  if (!info?.fallbackUsed && info?.mode !== 'qb') return payload;
  const source = info.mode === 'qb' ? 'QB' : info.used.includes('DM') ? 'DM+QB' : 'QB';
  const apis = [...new Set((info.events || []).flatMap(event => event.apiNames || []))];
  return { ...payload, source, dataSources: info,
    ...('sourcePath' in payload ? { sourcePath: source === 'QB' ? apis.join(', ') : payload.sourcePath,
      sourcePaths: [payload.sourcePath, ...apis].filter(Boolean) } : {}) };
}
