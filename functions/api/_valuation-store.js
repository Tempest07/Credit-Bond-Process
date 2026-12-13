const MAX_STORED_RUNS = 50;
const MAX_STORED_EXPERIENCES = 100;
const MAX_CAS_RETRIES = 3;

export function experienceScope(evidence) {
  const t = evidence.target;
  return JSON.stringify([
    Boolean(evidence.sample),
    t.issuerName,
    t.profile?.bondClass,
    t.offeringType,
    t.profile?.market,
    Boolean(t.profile?.perpetual),
    Boolean(t.profile?.subordinated),
    Boolean(t.profile?.structured),
    Boolean(t.profile?.exercisable),
    evidence.targets.map((item) => [item.years, item.hasExercise]),
  ]);
}

export function issuerExperienceScope(evidence) {
  const t = evidence.target;
  return JSON.stringify([
    Boolean(evidence.sample),
    t.issuerName,
    t.offeringType,
    Boolean(t.profile?.perpetual),
    Boolean(t.profile?.subordinated),
    Boolean(t.profile?.structured),
    Boolean(t.profile?.exercisable),
  ]);
}

export async function ensureValuationSchema(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS valuation_user_state (
    user_id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`).run();
}

export function createD1ValuationStore(db, userId) {
  if (!db) throw storeError("云端估值记录存储暂不可用。", 503);
  if (typeof userId !== "string" || !userId || userId.length > 200) {
    throw storeError("无效的用户身份。", 401);
  }

  let schemaReady = false;
  async function ensureReady() {
    if (schemaReady) return;
    await ensureValuationSchema(db);
    schemaReady = true;
  }

  async function readState() {
    await ensureReady();
    const row = await db.prepare("SELECT data, revision FROM valuation_user_state WHERE user_id = ?1")
      .bind(userId)
      .first();
    if (!row) {
      return { data: emptyState(), revision: null };
    }
    let parsed;
    try {
      parsed = JSON.parse(row.data);
    } catch {
      throw storeError("估值记录格式不兼容，已停止写入。", 503);
    }
    if (parsed?.version !== 1 || !Array.isArray(parsed.runs) || !Array.isArray(parsed.experiences)) {
      throw storeError("估值记录格式不兼容，已停止写入。", 503);
    }
    return { data: parsed, revision: Number(row.revision) || 0 };
  }

  async function mutate(fn) {
    await ensureReady();
    const initial = JSON.stringify(emptyState());
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      const now = new Date().toISOString();
      await db.prepare(
        "INSERT INTO valuation_user_state (user_id, data, revision, updated_at) VALUES (?1, ?2, 0, ?3) ON CONFLICT(user_id) DO NOTHING",
      ).bind(userId, initial, now).run();
      const current = await readState();
      const result = fn(current.data);
      if (current.data.runs.length > MAX_STORED_RUNS) {
        current.data.runs = current.data.runs.slice(-MAX_STORED_RUNS);
      }
      if (current.data.experiences.length > MAX_STORED_EXPERIENCES) {
        current.data.experiences = current.data.experiences.slice(-MAX_STORED_EXPERIENCES);
      }
      const saved = await db.prepare(
        "UPDATE valuation_user_state SET data = ?1, revision = revision + 1, updated_at = ?2 WHERE user_id = ?3 AND revision = ?4",
      ).bind(JSON.stringify(current.data), new Date().toISOString(), userId, current.revision).run();
      if (saved?.meta?.changes === 1) return result;
    }
    throw storeError("记录已被其他操作修改，请刷新后重试。", 409);
  }

  return {
    async read() {
      return (await readState()).data;
    },

    async history() {
      const data = (await readState()).data;
      return {
        runs: data.runs.slice(-MAX_STORED_RUNS).reverse().map((r) => ({
          id: r.id,
          createdAt: r.createdAt,
          status: r.status,
          shortName: r.evidence.target.shortName,
          sample: r.evidence.sample,
          model: r.model,
          feedbackCount: r.feedback.length,
        })),
        experiences: data.experiences.slice(-MAX_STORED_EXPERIENCES).reverse(),
      };
    },

    async getRun(id) {
      const data = (await readState()).data;
      const run = data.runs.find((r) => r.id === id);
      if (!run) throw storeError("记录不存在。", 404);
      return run;
    },

    async learning(evidence) {
      const data = (await readState()).data;
      const scope = experienceScope(evidence);
      const issuerScope = issuerExperienceScope(evidence);
      const isSample = Boolean(evidence.sample);
      const runsById = new Map(data.runs.map((r) => [r.id, r]));
      const resolveIssuerScope = (e) => e.issuerScope || (runsById.get(e.runId)?.evidence ? issuerExperienceScope(runsById.get(e.runId).evidence) : "");

      const exactScoped = data.experiences.filter((e) => e.scope === scope && e.status === "confirmed");
      const reviewRequired = exactScoped.filter((e) => e.learningVersion !== 2).length;
      const exactActive = exactScoped.filter((e) => e.learningVersion === 2).map((e) => ({ ...e, _scopeLevel: "exact" }));

      const issuerActive = data.experiences
        .filter((e) =>
          e.status === "confirmed"
          && e.learningVersion === 2
          && e.scope !== scope
          && Boolean(e.sample) === isSample
          && resolveIssuerScope(e) === issuerScope,
        )
        .map((e) => ({ ...e, _scopeLevel: "issuer" }));

      const globalActive = isSample
        ? []
        : data.experiences
          .filter((e) =>
            e.status === "confirmed"
            && e.learningVersion === 2
            && !e.sample
            && e.scopeLevel === "global"
            && e.scope !== scope
            && resolveIssuerScope(e) !== issuerScope,
          )
          .map((e) => ({ ...e, _scopeLevel: "global" }));

      const combined = [...exactActive.slice(-5), ...issuerActive.slice(-4), ...globalActive.slice(-3)].slice(0, 8);
      const confirmedFeedback = new Set(combined.map((e) => e.feedbackId));
      return {
        ...(reviewRequired ? { reviewRequired } : {}),
        experiences: combined.map((e) => ({
          id: e.id,
          text: e.text,
          scopeLevel: e._scopeLevel,
          confirmedAt: e.updatedAt,
        })),
        cases: data.runs
          .filter((r) =>
            r.status === "complete"
            && Boolean(r.evidence?.sample) === isSample
            && (experienceScope(r.evidence) === scope || issuerExperienceScope(r.evidence) === issuerScope)
            && r.feedback?.some((f) => confirmedFeedback.has(f.id)),
          )
          .slice(-3)
          .map((r) => ({
            id: r.id,
            date: r.createdAt,
            historicalOnly: true,
            corrections: r.feedback
              .filter((f) => confirmedFeedback.has(f.id))
              .map((f) => ({ target: r.evidence.targets[f.targetIndex], reason: f.reason })),
          })),
      };
    },

    addRun(evidence, learning, model) {
      return mutate((data) => {
        const run = {
          id: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
          status: "running",
          evidence,
          learning,
          model,
          feedback: [],
        };
        data.runs.push(run);
        return run;
      });
    },

    finishRun(id, result, error) {
      return mutate((data) => {
        const run = data.runs.find((r) => r.id === id);
        if (!run) throw storeError("分析不存在。", 404);
        Object.assign(run, {
          status: error ? "failed" : "complete",
          result,
          error,
          completedAt: new Date().toISOString(),
        });
        return run;
      });
    },

    addFeedback(id, { targetIndex, finalYield, reason }) {
      return mutate((data) => {
        const run = data.runs.find((r) => r.id === id);
        if (!run || run.status !== "complete") throw storeError("分析尚未完成。", 400);
        if (!Number.isInteger(targetIndex) || !run.evidence.targets[targetIndex]) {
          throw storeError("目标期限无效。", 400);
        }
        if (typeof finalYield !== "number" || !Number.isFinite(finalYield) || finalYield <= 0 || finalYield > 50) {
          throw storeError("人工估值必须为0—50之间的百分数。", 400);
        }
        if (typeof reason !== "string" || reason.length > 2000) {
          throw storeError("修正理由过长。", 400);
        }
        const feedback = {
          id: crypto.randomUUID(),
          targetIndex,
          finalYield,
          reason: reason.trim(),
          createdAt: new Date().toISOString(),
        };
        run.feedback.push(feedback);
        return { run, feedback };
      });
    },

    addProposal(run, feedback, text) {
      return mutate((data) => {
        const experience = {
          id: crypto.randomUUID(),
          runId: run.id,
          feedbackId: feedback.id,
          scope: experienceScope(run.evidence),
          issuerScope: issuerExperienceScope(run.evidence),
          issuerName: run.evidence.target.issuerName,
          sample: run.evidence.sample,
          text,
          feedbackReason: feedback.reason,
          learningVersion: 2,
          status: "pending",
          revision: 1,
          updatedAt: new Date().toISOString(),
          audit: [],
        };
        data.experiences.push(experience);
        return experience;
      });
    },

    setExperience(id, { status, text, revision }) {
      return mutate((data) => {
        const experience = data.experiences.find((e) => e.id === id);
        if (!experience) throw storeError("经验不存在。", 404);
        if (experience.revision !== revision) throw storeError("经验已变化，请刷新后重试。", 409);
        if (!["confirmed", "disabled"].includes(status) || typeof text !== "string" || !text.trim() || text.length > 1000) {
          throw storeError("经验内容或状态无效。", 400);
        }
        experience.audit.push({
          status: experience.status,
          text: experience.text,
          learningVersion: experience.learningVersion ?? 1,
          at: experience.updatedAt,
        });
        Object.assign(experience, {
          status,
          text: text.trim(),
          ...(status === "confirmed" ? { learningVersion: 2 } : {}),
          revision: revision + 1,
          updatedAt: new Date().toISOString(),
        });
        return experience;
      });
    },
  };
}

function emptyState() {
  return { version: 1, runs: [], experiences: [] };
}

function storeError(message, status = 400) {
  return Object.assign(new Error(message), { status, publicMessage: message });
}
