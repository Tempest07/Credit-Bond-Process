import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { localBetaSyncText } from "../local-beta-policy.js";

const source = await readFile(new URL("../app.js", import.meta.url), "utf8");

function loadFunctions(context, names) {
  for (const name of names) {
    const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.ok(start >= 0, `missing function ${name}`);
    const rest = source.slice(start);
    const end = rest.slice(1).search(/\n(?:async )?function /);
    vm.runInContext(end < 0 ? rest : rest.slice(0, end + 1), context);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(count = 6) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

function jsonResponse(status, data) {
  const text = JSON.stringify(data);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => text,
  };
}

function harness(options = {}) {
  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) {
      const classes = new Set();
      const element = {
        textContent: "",
        hidden: false,
        disabled: false,
        dataset: {},
        classList: {
          add: (...names) => names.forEach((name) => classes.add(name)),
          remove: (...names) => names.forEach((name) => classes.delete(name)),
          toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
          contains: (name) => classes.has(name),
        },
        closest: () => element,
      };
      elements.set(selector, element);
    }
    return elements.get(selector);
  };

  const requests = [];
  const toasts = [];
  const outputs = [];
  const secondaryOutputs = [];
  const storage = new Map();
  let draftFlushes = 0;
  let fetchHandler = options.fetchHandler || (async () => jsonResponse(200, { revision: 8, updatedAt: "2026-12-08T10:00:00.000Z" }));

  const initial = {
    version: 5,
    issuers: [],
    absCreditApprovals: [],
    projects: [{ id: "p1", shortName: "老项目1", status: "未投标", cutoffAt: "2026-12-08T18:00" }],
    secondaryTrades: [],
    protocolTransfers: [],
    ftpCurve: {},
    reminderState: {},
  };

  const context = vm.createContext({
    $,
    URLSearchParams,
    structuredClone,
    localBetaSyncText,
    LOCAL_BETA: null,
    LOCAL_KEY: "test-state",
    LOCAL_CACHE_VERSION: 2,
    API_URL: "./api/state",
    MAILER_URL: "./api/mail/today",
    SECONDARY_MAILER_URL: "./api/mail/secondary-ledger",
    state: structuredClone(initial),
    cloudAvailable: options.cloudAvailable ?? true,
    localStateDirty: options.localStateDirty ?? false,
    localCacheWriteFailed: false,
    localBaseRevision: 7,
    cloudRevision: 7,
    cloudUpdatedAt: null,
    localChangeGeneration: options.localStateDirty ? 1 : 0,
    localDirtyAt: null,
    syncConflictActive: false,
    activeStateSnapshotId: "",
    cloudSaveQueue: Promise.resolve(true),
    projectAutoSaveTimer: null,
    projectTargetNotes: { flush: () => true },
    saveProjectDraftNow: () => {
      draftFlushes += 1;
      context.projectAutoSaveTimer = null;
      context.state.projects.push({
        id: "p-draft",
        shortName: "草稿新项目",
        opinion: "草稿流程意见",
        status: "未投标",
        cutoffAt: "2026-12-08T18:00",
      });
      context.persistState();
    },
    localStorage: {
      setItem(key, value) { storage.set(key, value); },
    },
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), init });
      return fetchHandler(String(url), init);
    },
    getCurrentUser: () => ({ id: "admin", username: "admin", nickname: "管理员", role: "admin" }),
    isLocalApiMode: () => false,
    redirectToGatewayLogin: () => {},
    clearAuthSession: () => {},
    authHeaders: () => ({}),
    stateSaveMeta: (saveSource) => ({ source: saveSource, clientId: "mail-sync-test" }),
    formatStateSnapshotTime: (value) => value || "",
    showToast: (message) => toasts.push(message),
    markDailyMailSent: (reminderState, date) => ({ ...(reminderState || {}), lastDailyMailDate: date }),
    localDate: () => "2026-12-08",
    renderUnifiedReminders: () => {},
    updateCloudGateCopy: () => {},
    syncBondListCloudGate: () => {},
    document: { dispatchEvent: () => {} },
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    secondaryLedgerDateValue: () => "2026-12-08",
    ensureSecondaryLedgerDraft: () => options.secondaryRows || [{ id: "row-1", dirty: false }],
    saveSecondaryLedgerDraft: async () => true,
    showSecondaryLedgerOutput: (title, status, text) => secondaryOutputs.push({ title, status, text }),
    buildSecondaryLedgerPreviewText: () => "preview",
    buildSecondaryLedgerSuccessMessage: () => "sent",
    secondaryTradesForLedger: () => [],
    markSecondaryTradesLedgerSent: (trades) => trades,
    renderSecondaryInventoryWorkspace: () => {},
  });

  loadFunctions(context, [
    "persistLocal",
    "setSyncStatus",
    "setCloudGate",
    "markLocalStateDirty",
    "persistState",
    "saveCloudState",
    "saveCloudStateSnapshot",
    "handleStateConflict",
    "flushProjectDraftToLocal",
    "ensureCloudStateSyncedForMail",
    "callMailer",
    "showMailOutput",
    "buildMailSuccessMessage",
    "parseJson",
    "callSecondaryLedgerMailer",
  ]);

  const origShowMailOutput = context.showMailOutput;
  context.showMailOutput = (title, status, text) => {
    outputs.push({ title, status, text });
    return origShowMailOutput(title, status, text);
  };

  return {
    context,
    $,
    requests,
    toasts,
    outputs,
    secondaryOutputs,
    setFetchHandler(fn) { fetchHandler = fn; },
    get draftFlushes() { return draftFlushes; },
  };
}

test("saveCloudState coalesces rapid edits while a PUT is in flight and preserves non-autosave source", async () => {
  const h = harness();
  const firstPut = deferred();
  const secondPut = deferred();
  let putIndex = 0;

  h.setFetchHandler(async (url, init) => {
    assert.equal(url, "./api/state");
    assert.equal(init.method, "PUT");
    putIndex += 1;
    if (putIndex === 1) return firstPut.promise;
    return secondPut.promise;
  });

  // Trigger PUT #1 and let it start in flight.
  h.context.state.projects.push({ id: "p2", shortName: "项目2" });
  const p1 = h.context.saveCloudState({ source: "autosave", markChange: true });
  await flushMicrotasks();
  assert.equal(h.requests.length, 1);

  // Trigger 3 more edits while PUT #1 is still in flight (including a non-autosave source).
  h.context.state.projects.push({ id: "p3", shortName: "项目3" });
  const p2 = h.context.saveCloudState({ source: "import", markChange: true });
  h.context.state.projects.push({ id: "p4", shortName: "项目4" });
  h.context.persistState();
  h.context.state.projects.push({ id: "p6", shortName: "项目6" });
  const p4 = h.context.saveCloudState({ source: "autosave", markChange: true });

  assert.strictEqual(p2, p4, "coalesced callers share the same pending cloudSaveQueue promise");
  assert.equal(h.requests.length, 1, "no second PUT starts until first finishes");

  firstPut.resolve(jsonResponse(200, { revision: 8, updatedAt: "2026-12-08T10:01:00.000Z" }));
  assert.equal(await p1, true);
  await flushMicrotasks();

  assert.equal(h.requests.length, 2, "only one coalesced follow-up PUT is sent");
  const secondPayload = JSON.parse(h.requests[1].init.body);
  assert.equal(secondPayload.expectedRevision, 8);
  assert.equal(secondPayload.meta.source, "import", "non-autosave source is preserved across coalesced autosaves");
  assert.deepEqual(
    secondPayload.data.projects.map((item) => item.id),
    ["p1", "p2", "p3", "p4", "p6"],
  );

  let settled = false;
  p4.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, "awaiting cloudSaveQueue waits until the coalesced PUT completes");

  secondPut.resolve(jsonResponse(200, { revision: 9, updatedAt: "2026-12-08T10:02:00.000Z" }));
  assert.equal(await p4, true);
  assert.equal(h.requests.length, 2);
  assert.equal(h.context.localStateDirty, false);
  assert.equal(h.context.cloudRevision, 9);
});

test("callMailer preview waits for in-flight project save before querying mailer with cache no-store", async () => {
  const h = harness();
  const putGate = deferred();
  let dbProjects = structuredClone(h.context.state.projects);

  h.setFetchHandler(async (url, init) => {
    if (url === "./api/state" && init.method === "PUT") {
      const response = await putGate.promise;
      if (response.ok) dbProjects = JSON.parse(init.body).data.projects;
      return response;
    }
    if (url.startsWith("./api/mail/today")) {
      return jsonResponse(200, {
        projectCount: dbProjects.length,
        text: dbProjects.map((item, idx) => `${idx + 1}. ${item.shortName}`).join("\n"),
      });
    }
    throw new Error(`Unexpected URL ${url}`);
  });

  // Simulate adding a new project via saveCurrentProject -> persistState()
  h.context.state.projects.push({
    id: "p6",
    shortName: "26新增项目01",
    status: "未投标",
    cutoffAt: "2026-12-08T18:00",
  });
  h.context.persistState();

  // Immediately click 预览邮件 while PUT /api/state is still in flight.
  const previewPromise = h.context.callMailer("preview");
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.$("#previewMailButton").disabled, true);
  assert.equal(h.$("#sendMailButton").disabled, true);
  assert.equal(
    h.requests.some((req) => req.url.startsWith("./api/mail/today")),
    false,
    "mailer must not be queried before the in-flight state PUT finishes",
  );
  assert.equal(h.outputs[0].title, "正在同步最新项目");

  // Complete the D1 PUT.
  putGate.resolve(jsonResponse(200, { revision: 8, updatedAt: "2026-12-08T10:05:00.000Z" }));
  await previewPromise;

  const mailReq = h.requests.find((req) => req.url.startsWith("./api/mail/today"));
  assert.ok(mailReq, "mailer preview request runs after state PUT resolves");
  assert.equal(mailReq.init.method, "GET");
  assert.equal(mailReq.init.cache, "no-store");
  assert.match(h.$("#mailOutput").textContent, /2\. 26新增项目01/);
  assert.equal(h.$("#previewMailButton").disabled, false);
  assert.equal(h.$("#sendMailButton").disabled, false);
});

test("callMailer flushes pending projectAutoSaveTimer before syncing and previewing/sending", async () => {
  for (const action of ["preview", "send"]) {
    const h = harness();
    let dbProjects = [];

    h.setFetchHandler(async (url, init) => {
      if (url === "./api/state" && init.method === "PUT") {
        dbProjects = JSON.parse(init.body).data.projects;
        return jsonResponse(200, { revision: 8, updatedAt: "2026-12-08T10:06:00.000Z" });
      }
      if (url.startsWith("./api/mail/today")) {
        return jsonResponse(200, action === "send"
          ? { status: "sent", date: "2026-12-08", subject: "流程意见261208", projectCount: dbProjects.length }
          : { projectCount: dbProjects.length, text: dbProjects.map((p) => p.shortName).join(",") });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    h.context.projectAutoSaveTimer = 12345;
    await h.context.callMailer(action);

    assert.equal(h.draftFlushes, 1, `${action} flushes pending project draft`);
    assert.ok(dbProjects.some((p) => p.id === "p-draft"), `${action} synced flushed draft before calling mailer`);
    const putIdx = h.requests.findIndex((r) => r.url === "./api/state" && r.init.method === "PUT");
    const mailIdx = h.requests.findIndex((r) => r.url.startsWith("./api/mail/today"));
    assert.ok(putIdx >= 0 && mailIdx > putIdx, `${action} ran state PUT before mailer request`);
  }
});

test("callMailer aborts preview and send when D1 sync fails (503) or conflicts (409)", async () => {
  for (const [status, action] of [[503, "send"], [409, "send"], [503, "preview"], [409, "preview"]]) {
    const h = harness();
    h.setFetchHandler(async (url) => {
      if (url === "./api/state") {
        return jsonResponse(status, { error: status === 409 ? "conflict" : "db down", revision: 12 });
      }
      throw new Error("mailer should never be called when sync fails");
    });

    h.context.state.projects.push({ id: "p-unsynced", shortName: "未同步项目" });
    h.context.persistState();

    await h.context.callMailer(action);

    assert.equal(h.requests.filter((r) => r.url.startsWith("./api/mail/today")).length, 0);
    assert.equal(h.$("#mailOutputPanel").dataset.status, "warning");
    assert.equal(h.$("#previewMailButton").disabled, false);
    assert.equal(h.$("#sendMailButton").disabled, false);
  }
});

test("dirty disconnected state retries PUT before preview, while clean disconnected state refuses without stray PUT", async () => {
  // Case 1: cloudAvailable=false & localStateDirty=true -> retries PUT and proceeds on success
  const dirtyHarness = harness({ cloudAvailable: false, localStateDirty: true });
  dirtyHarness.setFetchHandler(async (url, init) => {
    if (url === "./api/state" && init.method === "PUT") {
      return jsonResponse(200, { revision: 8, updatedAt: "2026-12-08T10:10:00.000Z" });
    }
    if (url.startsWith("./api/mail/today")) {
      return jsonResponse(200, { projectCount: 1, text: "1. 老项目1" });
    }
    throw new Error(`Unexpected URL ${url}`);
  });

  await dirtyHarness.context.callMailer("preview");
  assert.equal(dirtyHarness.requests.filter((r) => r.url === "./api/state").length, 1);
  assert.equal(dirtyHarness.requests.filter((r) => r.url.startsWith("./api/mail/today")).length, 1);
  assert.equal(dirtyHarness.context.cloudAvailable, true);
  assert.equal(dirtyHarness.context.localStateDirty, false);

  // Case 2: cloudAvailable=false & localStateDirty=false -> refuses without sending any PUT or mail fetch
  const cleanHarness = harness({ cloudAvailable: false, localStateDirty: false });
  cleanHarness.setFetchHandler(async () => {
    throw new Error("should not make any network request when disconnected and clean");
  });

  await cleanHarness.context.callMailer("preview");
  assert.equal(cleanHarness.requests.length, 0);
  assert.equal(cleanHarness.$("#mailOutputPanel").dataset.status, "warning");
  assert.match(cleanHarness.$("#mailOutput").textContent, /尚未连接/);
});

test("callMailer ignores overlapping preview/send invocations while a mail request is in flight", async () => {
  const h = harness();
  const mailGate = deferred();
  h.setFetchHandler(async (url) => {
    if (url.startsWith("./api/mail/today")) return mailGate.promise;
    return jsonResponse(200, { revision: 8 });
  });

  const first = h.context.callMailer("preview");
  const second = h.context.callMailer("send");
  await second;
  await flushMicrotasks();
  assert.equal(h.requests.filter((r) => r.url.startsWith("./api/mail/today")).length, 1);

  mailGate.resolve(jsonResponse(200, { projectCount: 1, text: "1. 老项目1" }));
  await first;
  assert.equal(h.requests.filter((r) => r.url.startsWith("./api/mail/today")).length, 1);
  assert.equal(h.$("#previewMailButton").disabled, false);
  assert.equal(h.$("#sendMailButton").disabled, false);
});

test("callSecondaryLedgerMailer send waits for in-flight state PUT and aborts if cloud sync fails", async () => {
  // Part A: waits for in-flight PUT even when secondary ledger rows are not dirty
  const h = harness();
  const putGate = deferred();
  h.setFetchHandler(async (url, init) => {
    if (url === "./api/state" && init.method === "PUT") return putGate.promise;
    if (url.startsWith("./api/mail/secondary-ledger")) {
      return jsonResponse(200, { status: "sent", date: "2026-12-08", rowCount: 1 });
    }
    throw new Error(`Unexpected URL ${url}`);
  });

  h.context.state.protocolTransfers.push({ id: "pt-1", shortName: "26测试债" });
  h.context.persistState();

  const sendPromise = h.context.callSecondaryLedgerMailer("send");
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.$("#secondaryLedgerSendButton").disabled, true);
  assert.equal(h.requests.some((r) => r.url.startsWith("./api/mail/secondary-ledger")), false);

  putGate.resolve(jsonResponse(200, { revision: 8, updatedAt: "2026-12-08T10:15:00.000Z" }));
  await sendPromise;

  const ledgerReq = h.requests.find((r) => r.url.startsWith("./api/mail/secondary-ledger"));
  assert.ok(ledgerReq);
  assert.equal(ledgerReq.init.method, "POST");
  assert.equal(ledgerReq.init.cache, "no-store");
  assert.equal(h.$("#secondaryLedgerSendButton").disabled, false);

  // Part B: aborts send when PUT fails
  const failHarness = harness();
  failHarness.setFetchHandler(async (url) => {
    if (url === "./api/state") return jsonResponse(503, { error: "unavailable" });
    throw new Error("secondary mailer should not be called when sync fails");
  });

  failHarness.context.state.protocolTransfers.push({ id: "pt-2", shortName: "未同步债" });
  failHarness.context.persistState();
  await failHarness.context.callSecondaryLedgerMailer("send");

  assert.equal(failHarness.requests.filter((r) => r.url.startsWith("./api/mail/secondary-ledger")).length, 0);
  assert.equal(failHarness.secondaryOutputs.at(-1).status, "warning");
  assert.equal(failHarness.$("#secondaryLedgerSendButton").disabled, false);
});
