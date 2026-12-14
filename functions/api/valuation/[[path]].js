import { requireUser, json } from '../_auth.js';
import { makeDmClient, validateDmConfig } from '../dm/lookup.js';
import { collectModelValuationEvidence } from '../dm/valuation.js';
import { validateValuationOutput, VALUATION_PROMPT_VERSION } from '../../../valuation-model.js';
import {
  DEFAULT_VALUATION_DEEPSEEK_MODEL,
  deepseekValuationConfig,
  isDeepseekValuationConfigured,
  analyzeValuationWithDeepseek,
  proposeExperienceWithDeepseek,
} from '../_valuation-deepseek.js';
import { createD1ValuationStore } from '../_valuation-store.js';

export async function onRequest(context) {
  const auth = await requireUser(context);
  if (auth.response) return auth.response;
  const { request, env } = context;
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin && origin !== 'https://tempest07.com') {
    return json({ error: '不允许跨站调用。' }, 403);
  }
  const action = Array.isArray(context.params?.path) ? context.params.path.join('/') : String(context.params?.path || '');
  const method = request.method;
  if (!(method === 'GET' && /^(status|history|runs\/[a-f0-9-]+)$/.test(action))
    && !(method === 'POST' && /^(analyze|feedback|experience)$/.test(action))) {
    return json({ error: '接口不存在。' }, 404);
  }

  let body = {};
  if (method === 'POST') {
    if (request.headers.get('Content-Type')?.split(';')[0].toLowerCase() !== 'application/json') {
      return json({ error: '请使用 JSON。' }, 415);
    }
    try {
      const input = await readJson(request, 16000);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
      // Do not accept browser-supplied identity, evidence, sample flag, model or historical results.
      if (action === 'analyze') {
        const target = {};
        for (const k of ['issuerName', 'societyCode', 'shortName', 'fullName', 'durationText', 'offeringType', 'venue', 'hiddenRating', 'subjectRating', 'enterpriseType']) {
          const value = input.target?.[k] ?? '';
          if (typeof value !== 'string' || value.length > 300) throw new Error();
          target[k] = value.trim();
        }
        if (input.target?.issuerAliases !== undefined) {
          if (!Array.isArray(input.target.issuerAliases) || input.target.issuerAliases.length > 20) throw new Error();
          const aliases = [];
          for (const rawAlias of input.target.issuerAliases) {
            if (typeof rawAlias !== 'string' || rawAlias.length > 120) throw new Error();
            const trimmed = rawAlias.trim();
            if (trimmed && !aliases.includes(trimmed)) aliases.push(trimmed);
          }
          target.issuerAliases = aliases;
        } else {
          target.issuerAliases = [];
        }
        if (!target.issuerName || !target.shortName || !target.durationText) throw new Error();
        body = { target };
      } else if (action === 'feedback') {
        body = { runId: input.runId, targetIndex: input.targetIndex, finalYield: input.finalYield, reason: input.reason };
      } else {
        body = { id: input.id, revision: input.revision, text: input.text, status: input.status };
      }
    } catch {
      return json({ error: '请求资料无效或过长。' }, 400);
    }
  }

  const store = context.valuationStore || (env?.DB ? createD1ValuationStore(env.DB, auth.user.id) : null);

  if (action === 'status') {
    const config = isDeepseekValuationConfigured(env);
    return json({
      provider: 'deepseek',
      dmConfigured: !validateDmConfig(env, request),
      models: config ? [{ name: config.model }] : [],
      defaultModel: config ? config.model : DEFAULT_VALUATION_DEEPSEEK_MODEL,
      modelError: config ? '' : 'DeepSeek 估值密钥尚未配置',
      busy: false,
      storage: store ? 'd1' : 'unavailable',
    });
  }

  if (!store) {
    return json({ error: '云端估值记录存储暂不可用。' }, 503);
  }

  try {
    if (action === 'history') {
      return json(await store.history());
    }
    if (action.startsWith('runs/')) {
      return json({ run: await store.getRun(action.slice(5)) });
    }
    if (action === 'experience') {
      return json({ experience: await store.setExperience(body.id, body) });
    }

    const timeout = AbortSignal.timeout(120000);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

    if (action === 'feedback') {
      const { run, feedback } = await store.addFeedback(body.runId, body);
      let experience = null;
      let proposalError = '';
      if (feedback.reason) {
        try {
          const proposal = await proposeExperienceWithDeepseek(run, feedback, env, {
            fetchImpl: context.fetchImpl,
            signal,
          });
          if (proposal) experience = await store.addProposal(run, feedback, proposal);
        } catch {
          proposalError = '修正已保存，DeepSeek 暂未生成经验建议；可稍后再补充修正理由。';
        }
      }
      return json({ feedback, experience, proposalError });
    }

    // action === 'analyze'
    const config = deepseekValuationConfig(env);
    const missing = validateDmConfig(env, request);
    if (missing) return missing;
    const client = makeDmClient(env, request);
    let evidence;
    try {
      evidence = await (context.collectEvidence || collectModelValuationEvidence)(
        { post: (p, b, opts = {}) => client.post(p, b, { ...opts, signal }), sourceInfo: () => client.sourceInfo?.() },
        body.target,
      );
    } catch (error) {
      const isTimeout = ['TimeoutError', 'AbortError'].includes(error?.name);
      return json({ error: isTimeout ? '读取估值材料超时，请稍后重试。' : '行情取数失败，请核对数据源配置及债券资料。' }, isTimeout ? 504 : 502);
    }

    const learning = await store.learning(evidence);
    const run = await store.addRun(evidence, learning, config.model);
    try {
      const result = await analyzeValuationWithDeepseek(evidence, learning, env, {
        fetchImpl: context.fetchImpl,
        signal,
      });
      if (result.promptVersion !== VALUATION_PROMPT_VERSION || !validateValuationOutput(result.output, evidence).ok) {
        throw Object.assign(new Error('模型结果未通过核验。'), {
          code: 'DEEPSEEK_VALUATION_VALIDATION',
          status: 502,
          publicMessage: '模型结果未通过核验，请稍后重试。',
        });
      }
      const completed = await store.finishRun(run.id, result);
      return json({ run: completed });
    } catch (error) {
      const safeMessage = formatSafeError(error);
      await store.finishRun(run.id, null, safeMessage).catch(() => {});
      return json({ error: safeMessage }, errorStatus(error));
    }
  } catch (error) {
    return json({ error: formatSafeError(error) }, errorStatus(error));
  }
}

function formatSafeError(error) {
  if (typeof error?.publicMessage === 'string' && error.publicMessage) return error.publicMessage;
  if (['TimeoutError', 'AbortError'].includes(error?.name)) return '实验估值超时，请稍后查看记录或重试。';
  return '实验估值暂时不可用，请稍后重试。';
}

function errorStatus(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) return error.status;
  if (['TimeoutError', 'AbortError'].includes(error?.name)) return 504;
  return 503;
}

async function readJson(message, limit) {
  if (Number(message.headers.get('Content-Length')) > limit) throw new Error('Too large');
  const reader = message.body?.getReader();
  if (!reader) throw new Error('Empty');
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new Error('Too large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(data));
}
