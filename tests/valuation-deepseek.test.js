import assert from "node:assert/strict";
import test from "node:test";
import {
  DEEPSEEK_VALUATION_ENDPOINT,
  DEFAULT_VALUATION_DEEPSEEK_MODEL,
  deepseekValuationConfig,
  isDeepseekValuationConfigured,
  analyzeValuationWithDeepseek,
  proposeExperienceWithDeepseek,
} from "../functions/api/_valuation-deepseek.js";
import { VALUATION_PROMPT_VERSION } from "../valuation-model.js";
import { valuationSample } from "../tools/valuation-sample.mjs";

const apiKey = "sk-test-valuation-deepseek-key-0123456789";
const baseEnv = { DEEPSEEK_API_KEY: apiKey };

function completion(output, { finishReason = "stop", usage = { prompt_tokens: 1200, completion_tokens: 450, completion_tokens_details: { reasoning_tokens: 200 } } } = {}) {
  const content = typeof output === "string" ? output : JSON.stringify(output);
  return Response.json({
    choices: [{ finish_reason: finishReason, message: { content } }],
    usage,
  });
}

function validOutputForSample(evidence) {
  return {
    results: evidence.targets.map((target, targetIndex) => {
      const candidate = evidence.candidates.find((c) => target.candidateSecurityIds?.includes(c.securityId)) || evidence.candidates[0];
      return {
        targetIndex,
        center: candidate.rate,
        low: null,
        high: null,
        reasons: ["采用同主体最近期限可比券"],
        limitations: Math.abs(candidate.years - target.years) > 1e-8 ? ["未做期限调整，仅作未调整参考"] : [],
        comparables: [{
          securityId: candidate.securityId,
          weight: 1,
          tenorAdjustmentBp: 0,
          marketAdjustmentBp: 0,
          adjustedYield: candidate.rate,
          rationale: "同主体同市场同发行方式可比券",
          tenorBasis: { method: "none", securityIds: [] },
        }],
        excluded: [],
      };
    }),
  };
}

test("DeepSeek valuation config prefers VALUATION_DEEPSEEK_API_KEY, falls back to DEEPSEEK_API_KEY, and never reads OCR key", () => {
  const dedicatedKey = "sk-dedicated-valuation-key-9876543210";
  assert.equal(deepseekValuationConfig({ DEEPSEEK_API_KEY: apiKey, VALUATION_DEEPSEEK_API_KEY: dedicatedKey }).apiKey, dedicatedKey);
  assert.equal(deepseekValuationConfig(baseEnv).apiKey, apiKey);
  assert.equal(deepseekValuationConfig(baseEnv).model, DEFAULT_VALUATION_DEEPSEEK_MODEL);
  assert.equal(deepseekValuationConfig(baseEnv).thinking, "disabled");
  assert.equal(deepseekValuationConfig(baseEnv).timeoutMs, 90000);
  assert.equal(isDeepseekValuationConfigured({ DEEPSEEK_OCR_API_KEY: "sk-ocr-only-key-0123456789abcdef" }), null);

  for (const bad of [
    {},
    { DEEPSEEK_OCR_API_KEY: "sk-ocr-only-key-0123456789abcdef" },
    { DEEPSEEK_API_KEY: "short" },
    { DEEPSEEK_API_KEY: `${apiKey}\n` },
    { ...baseEnv, VALUATION_DEEPSEEK_MODEL: "gpt-oss:20b" },
    { ...baseEnv, VALUATION_DEEPSEEK_THINKING: "high" },
    { ...baseEnv, VALUATION_DEEPSEEK_TIMEOUT_MS: 4999 },
    { ...baseEnv, VALUATION_DEEPSEEK_TIMEOUT_MS: 120001 },
  ]) {
    assert.throws(
      () => deepseekValuationConfig(bad),
      (error) => error.code === "DEEPSEEK_VALUATION_CONFIG" && error.status === 503 && Boolean(error.publicMessage),
    );
  }
  for (const model of ["deepseek-v4-pro", "deepseek-flash", "deepseek-chat", "deepseek-reasoner"]) {
    assert.equal(deepseekValuationConfig({ ...baseEnv, VALUATION_DEEPSEEK_MODEL: model }).model, model);
  }
});

test("evidence gate skips DeepSeek calls when candidates are empty or offeringType is unknown", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error("should not call DeepSeek"); };
  const empty = {
    sample: false,
    target: { issuerName: "测试主体", shortName: "测试债", offeringType: "public", profile: {} },
    targets: [{ years: 3, durationText: "3Y", hasExercise: false }],
    candidates: [],
    excluded: [],
  };
  const result1 = await analyzeValuationWithDeepseek(empty, { experiences: [], cases: [] }, baseEnv, { fetchImpl });
  assert.equal(calls, 0);
  assert.equal(result1.provider, "deepseek");
  assert.equal(result1.model, "deepseek-flash");
  assert.equal(result1.decisionSource, "evidence-gate");
  assert.equal(result1.attempts, 0);
  assert.equal(result1.output.results[0].center, null);

  const unknownOffering = { ...valuationSample(), target: { ...valuationSample().target, offeringType: "" } };
  const result2 = await analyzeValuationWithDeepseek(unknownOffering, { experiences: [], cases: [] }, baseEnv, { fetchImpl });
  assert.equal(calls, 0);
  assert.equal(result2.decisionSource, "evidence-gate");
  assert.equal(result2.output.results[0].center, null);
});

test("analyzeValuationWithDeepseek invokes official endpoint with fast disabled thinking by default, supports enabled override, and hydrates Decision-First JSON", async () => {
  const evidence = valuationSample();
  const expectedOutput = validOutputForSample(evidence);
  const candidate = evidence.candidates.find((c) => evidence.targets[0].candidateSecurityIds?.includes(c.securityId)) || evidence.candidates[0];
  const decisionOutput = {
    results: [{
      targetIndex: 0,
      analysis: "采用同主体最近期限可比券，无曲线与斜率时按未调整参考处理。",
      abstain: false,
      comparables: [{
        securityId: candidate.securityId,
        weight: 1,
        tenorBasis: { method: "none", securityIds: [] },
        marketBasis: { method: "none", securityIds: [] },
        rationale: "同主体同市场同发行方式可比券",
      }],
      excluded: [],
      reasons: ["采用同主体最近期限可比券"],
      limitations: Math.abs(candidate.years - evidence.targets[0].years) > 1e-8 ? ["未做期限调整，仅作未调整参考"] : [],
    }],
  };
  let captured;
  const result = await analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, baseEnv, {
    fetchImpl: async (url, init) => {
      captured = { url, init, body: JSON.parse(init.body) };
      return completion(decisionOutput);
    },
  });
  assert.equal(captured.url, DEEPSEEK_VALUATION_ENDPOINT);
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.redirect, "manual");
  assert.equal(captured.init.headers.Authorization, `Bearer ${apiKey}`);
  assert.equal(captured.body.model, "deepseek-flash");
  assert.equal(captured.body.stream, false);
  assert.deepEqual(captured.body.thinking, { type: "disabled" });
  assert.equal(captured.body.temperature, 0);
  assert.deepEqual(captured.body.response_format, { type: "json_object" });
  assert.match(captured.body.messages[0].content, /JSON Schema/);
  assert.equal(result.provider, "deepseek");
  assert.equal(result.model, "deepseek-flash");
  assert.equal(result.promptVersion, VALUATION_PROMPT_VERSION);
  assert.equal(result.attempts, 1);
  assert.equal(result.calls[0].inputTokens, 1200);
  assert.equal(result.calls[0].reasoningTokens, 200);
  assert.equal(result.output.results[0].center, candidate.rate);
  assert.equal(result.output.results[0].comparables[0].adjustedYield, candidate.rate);

  // Explicit thinking enabled omits temperature and allows 16384 max_tokens
  let enabledBody;
  await analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, {
    ...baseEnv,
    VALUATION_DEEPSEEK_MODEL: "deepseek-v4-pro",
    VALUATION_DEEPSEEK_THINKING: "enabled",
  }, {
    fetchImpl: async (_url, init) => {
      enabledBody = JSON.parse(init.body);
      return completion(expectedOutput);
    },
  });
  assert.equal(enabledBody.model, "deepseek-v4-pro");
  assert.deepEqual(enabledBody.thinking, { type: "enabled" });
  assert.equal(enabledBody.temperature, undefined);
  assert.equal(enabledBody.max_tokens, 16384);
});

test("analyzeValuationWithDeepseek performs one bounded repair on validation failure or malformed JSON and redacts keys", async () => {
  const evidence = valuationSample();
  const good = validOutputForSample(evidence);
  const bad = structuredClone(good);
  bad.results[0].comparables[0].adjustedYield = 9.99;

  let calls = 0;
  const repaired = await analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, baseEnv, {
    fetchImpl: async (_url, init) => {
      calls++;
      if (calls === 1) return completion(bad);
      const body = JSON.parse(init.body);
      assert.equal(body.messages.length, 4);
      assert.match(body.messages[3].content, /调整算术错误/);
      return completion(good);
    },
  });
  assert.equal(calls, 2);
  assert.equal(repaired.attempts, 2);

  // Truncated / malformed JSON gets one retry and succeeds
  calls = 0;
  const afterTruncated = await analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, baseEnv, {
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return completion("{", { finishReason: "length" });
      return completion(good);
    },
  });
  assert.equal(calls, 2);
  assert.equal(afterTruncated.attempts, 2);

  // Two failed attempts fail closed with 502 and never echo API key
  calls = 0;
  const leaked = structuredClone(bad);
  leaked.results[0].comparables[0].securityId = apiKey;
  await assert.rejects(
    analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, baseEnv, {
      fetchImpl: async () => { calls++; return completion(leaked); },
    }),
    (error) => error.status === 502 && !String(error.message).includes(apiKey),
  );
  assert.equal(calls, 2);
});

test("analyzeValuationWithDeepseek rejects redirects, echoed keys, and maps upstream HTTP errors safely", async () => {
  const evidence = valuationSample();
  await assert.rejects(
    analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, baseEnv, {
      fetchImpl: async () => new Response(null, { status: 302, headers: { Location: "https://evil.example" } }),
    }),
    (error) => error.code === "DEEPSEEK_VALUATION_REDIRECT" && error.status === 502,
  );
  await assert.rejects(
    analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, baseEnv, {
      fetchImpl: async () => completion(JSON.stringify({ secret: apiKey })),
    }),
    (error) => error.code === "DEEPSEEK_VALUATION_PROTOCOL" && !String(error.message).includes(apiKey),
  );
  for (const [upstreamStatus, expectedStatus, expectedCode] of [
    [401, 503, "DEEPSEEK_VALUATION_AUTH"],
    [402, 503, "DEEPSEEK_VALUATION_BALANCE"],
    [429, 429, "DEEPSEEK_VALUATION_RATE_LIMIT"],
    [502, 503, "DEEPSEEK_VALUATION_UNAVAILABLE"],
  ]) {
    await assert.rejects(
      analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, baseEnv, {
        fetchImpl: async () => new Response("sensitive upstream details", {
          status: upstreamStatus,
          headers: upstreamStatus === 429 ? { "Retry-After": "12" } : {},
        }),
      }),
      (error) => error.code === expectedCode
        && error.status === expectedStatus
        && !String(error.message).includes("sensitive upstream details")
        && (upstreamStatus !== 429 || error.retryAfter === 12),
    );
  }
});

test("proposeExperienceWithDeepseek disables thinking and enforces verbatim copy or empty string", async () => {
  const evidence = valuationSample();
  const run = { evidence };
  const reason = "该主体优先采用同市场中债推荐估值，不参考成交偏离过大的孤立报价。";
  let seenBody;
  const kept = await proposeExperienceWithDeepseek(run, { targetIndex: 0, reason }, baseEnv, {
    fetchImpl: async (_url, init) => {
      seenBody = JSON.parse(init.body);
      return completion({ proposal: reason });
    },
  });
  assert.equal(kept, reason);
  assert.deepEqual(seenBody.thinking, { type: "disabled" });
  assert.equal(seenBody.temperature, 0);

  const empty = await proposeExperienceWithDeepseek(run, { targetIndex: 0, reason }, baseEnv, {
    fetchImpl: async () => completion({ proposal: "" }),
  });
  assert.equal(empty, "");

  await assert.rejects(
    proposeExperienceWithDeepseek(run, { targetIndex: 0, reason }, baseEnv, {
      fetchImpl: async () => completion({ proposal: "已改写的总结规则" }),
    }),
    (error) => error.code === "DEEPSEEK_VALUATION_PROTOCOL" && error.status === 502,
  );
});

test("analyzeValuationWithDeepseek compacts verbose dataSources and providerInfo audit logs before budget check", async () => {
  const evidence = valuationSample();
  evidence.dataSources = { mode: "qb", events: Array.from({ length: 1200 }, (_, i) => ({ path: "/test", idx: i, fields: ["a", "b", "c", "d", "e"] })) };
  evidence.candidates = evidence.candidates.map((c) => ({ ...c, providerInfo: { apiNames: ["cdcBondValuation"], fieldMap: { rate: "val_yield" } } }));
  const expectedOutput = validOutputForSample(evidence);
  let sentContent = "";
  const result = await analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, baseEnv, {
    fetchImpl: async (_url, init) => {
      sentContent = JSON.parse(init.body).messages[1].content;
      return completion(expectedOutput);
    },
  });
  assert.equal(result.attempts, 1);
  assert.equal(sentContent.includes('"dataSources"'), false);
  assert.equal(sentContent.includes('"providerInfo"'), false);
});

test("analyzeValuationWithDeepseek prunes 30-bond issuers to top-12 balanced candidates while preserving observedPair refs", async () => {
  const evidence = valuationSample();
  const base = evidence.candidates[0];
  const many = Array.from({ length: 30 }, (_, i) => ({
    ...base,
    securityId: `10250${String(i).padStart(4, "0")}.IB`,
    shortName: `25测试MTN${i}`,
    years: Number((1 + i * 0.4).toFixed(2)),
    rate: Number((1.5 + i * 0.03).toFixed(4)),
  }));
  evidence.candidates = many;
  evidence.targets[0].candidateSecurityIds = many.map((c) => c.securityId);
  let sentMaterial;
  await analyzeValuationWithDeepseek(evidence, { experiences: [], cases: [] }, baseEnv, {
    fetchImpl: async (_url, init) => {
      sentMaterial = JSON.parse(JSON.parse(init.body).messages[1].content);
      const first = sentMaterial.evidence.candidates[0];
      return completion({
        results: [{
          targetIndex: 0,
          analysis: "采用最近期限同桶券。",
          abstain: false,
          comparables: [{
            securityId: first.securityId,
            weight: 1,
            tenorBasis: { method: "none", securityIds: [] },
            marketBasis: { method: "none", securityIds: [] },
            rationale: "最近券",
          }],
          excluded: [],
          reasons: ["采用最近券"],
          limitations: ["未做期限调整"],
        }],
      });
    },
  });
  assert.ok(sentMaterial.evidence.candidates.length <= 12);
  assert.equal(sentMaterial.calculationEvidence.length, sentMaterial.evidence.candidates.length);
});
