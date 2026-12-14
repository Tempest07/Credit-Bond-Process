import test from "node:test";
import assert from "node:assert/strict";
import { prepareStoredState, StateStorageError } from "../state-storage.js";

import { onRequestGet, __test__ } from "../functions/api/dm/lookup.js";
import { onRequestGet as onValuationRequestGet, __test__ as valuationTest } from "../functions/api/dm/valuation.js";

test("DM state lookup reads user data before stale legacy data", async () => {
  const data = { issuers: [{ legalName: "当前发行人" }], projects: [] };
  const queries = [];
  const db = dmStateDb({ user: { data: JSON.stringify(data), updated_at: "2026-10-20T10:00:00Z", revision: 10 } }, queries);
  assert.deepEqual(await __test__.readD1AppState(db, "admin"), data);
  assert.equal(queries.some((sql) => /FROM app_state\b/i.test(sql)), false);
});

test("DM state lookup respects an intentionally empty user state", async () => {
  const data = { issuers: [], projects: [] };
  const queries = [];
  const db = dmStateDb({
    user: { data: JSON.stringify(data) },
    legacy: { data: JSON.stringify({ issuers: [{ legalName: "过期发行人" }] }) },
  }, queries);
  assert.deepEqual(await __test__.readD1AppState(db, "admin"), data);
  assert.equal(queries.some((sql) => /FROM app_state\b/i.test(sql)), false);
});

test("DM state lookup keeps legacy compatibility for a missing user row or table", async () => {
  const data = { issuers: [{ legalName: "旧发行人" }], projects: [] };
  for (const user of [null, new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR")]) {
    assert.deepEqual(await __test__.readD1AppState(dmStateDb({ user, legacy: { data: JSON.stringify(data) } }), "admin"), data);
  }
  assert.equal(await __test__.readD1AppState(dmStateDb({ legacy: new Error("D1_ERROR: no such table: app_state: SQLITE_ERROR") }), "admin"), null);
});

test("DM state lookup does not silently use stale data after corruption or a database error", async () => {
  for (const user of [{ data: "{broken" }, new Error("D1_ERROR: database unavailable")]) {
    const queries = [];
    await assert.rejects(__test__.readD1AppState(dmStateDb({ user }, queries), "admin"));
    assert.equal(queries.some((sql) => /FROM app_state\b/i.test(sql)), false);
  }
  await assert.rejects(__test__.readD1AppState(dmStateDb({ legacy: { data: "{broken" } }), "admin"));
  await assert.rejects(__test__.readD1AppState(dmStateDb({ legacy: new Error("D1_ERROR: database unavailable") }), "admin"), /database unavailable/);
});

test("DM state lookup reads multi-chunk user and legacy issuer histories", async () => {
  const data = { issuers: [{ legalName: "当前发行人", subjectRating: "AAA", sourceText: "原始资料".repeat(120_000) }], projects: [] };
  const storage = await prepareStoredState(JSON.stringify(data));
  assert.ok(storage.chunks.length > 1);
  for (const kind of ["user", "legacy"]) {
    assert.deepEqual(await __test__.readD1AppState(dmStateDb({ [kind]: { data: storage.serialized }, chunks: storage.chunks }), "admin"), data);
  }
});

test("DM state lookup rejects lost or corrupted chunks without using stale legacy ratings", async () => {
  const storage = await prepareStoredState(JSON.stringify({ issuers: [], sourceText: "原始资料".repeat(120_000) }));
  for (const chunks of [storage.chunks.slice(1), storage.chunks.map((chunk, index) => index === 0 ? chunk.replace("原", "旧") : chunk)]) {
    const queries = [];
    await assert.rejects(__test__.readD1AppState(dmStateDb({
      user: { data: storage.serialized }, legacy: { data: JSON.stringify({ issuers: [{ legalName: "过期发行人", subjectRating: "AAA" }] }) }, chunks,
    }, queries), "admin"), StateStorageError);
    assert.equal(queries.some((sql) => /FROM app_state\b/i.test(sql)), false);
  }
});

function dmStateDb({ user = null, legacy = null, chunks = [] }, queries = []) {
  return {
    prepare(sql) {
      queries.push(sql);
      return {
        bind() { return this; },
        async first() {
          const row = /FROM user_app_state\b/i.test(sql) ? user : legacy;
          if (row instanceof Error) throw row;
          return row;
        },
        async all() {
          assert.match(sql, /LEFT JOIN app_state_chunks/);
          const row = /FROM user_app_state\b/i.test(sql) ? user : legacy;
          return { results: chunks.map((chunk_data, chunk_index) => ({ ...row, chunk_index, chunk_data })) };
        },
      };
    },
  };
}

test("SM4 block encryption matches the official test vector", () => {
  const key = hexToBytes("0123456789abcdeffedcba9876543210");
  const plaintext = hexToBytes("0123456789abcdeffedcba9876543210");
  const ciphertext = __test__.sm4CryptBlock(plaintext, __test__.sm4RoundKeys(key));
  assert.equal(__test__.bytesToHex(ciphertext), "681edf34d206965e86b3e94f536e4246");
});

test("DM lookup normalizes mocked bond, primary and rating fields", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: init.body });
    const body = __test__.sm4DecryptFromBase64Url(init.body, secret);
    const request = JSON.parse(body);
    let data;
    if (url.includes("/bond/basic-info/info")) {
      assert.deepEqual(request.secShortNameList, ["26测试SCP001"]);
      data = [{
        security_id: "012681111.IB",
        sec_short_name: "26测试SCP001",
        sec_full_name: "测试集团有限公司2026年度第一期超短期融资券",
        issuer_name: "测试集团有限公司",
        society_code: "91320000123456789X",
        bond_matu: "270D",
        subject_rating: "AAA",
        rating_agency: "中诚信国际",
        implied_rating: "AA+",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [{
          security_id: "012681111.IB",
          sec_short_name: "26测试SCP001",
          issuer_full_name: "测试集团有限公司",
          bond_issue_tenor: "270D",
          plan_issue_amount: 70000,
          subscribe_rate: "1.300000 ~ 1.500000",
          tender_market_desc: null,
          public_offering_status: "公募",
          unde_name: "平安银行股份有限公司,兴业银行股份有限公司",
          subscribe_date: 1782662400000,
          subscribe_time: "18:00",
          pay_date: 1782748800000,
        }],
      };
    } else {
      assert.deepEqual(request.comFullNameList, ["测试集团有限公司"]);
      data = [{ com_full_name: "测试集团有限公司", society_code: "91320000123456789X", is_city_annex: 1 }];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E6%B5%8B%E8%AF%95SCP001", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.normalized.shortName, "26测试SCP001");
    assert.equal(payload.normalized.issuerName, "测试集团有限公司");
    assert.equal(payload.normalized.societyCode, "91320000123456789X");
    assert.equal(payload.normalized.issueScaleYi, 7);
    assert.equal(payload.normalized.inquiryRange, "1.3-1.5");
    assert.equal(payload.normalized.venue, "银行间");
    assert.equal(payload.normalized.leadUnderwriter, "平安银行股份有限公司,兴业银行股份有限公司");
    assert.equal(payload.normalized.sponsorStatus, "联席");
    assert.equal(payload.normalized.subscribeDate, "2026-06-29");
    assert.equal(payload.normalized.paymentDate, "2026-06-30");
    assert.equal(payload.normalized.subjectRating, "AAA");
    assert.equal(payload.normalized.ratingAgency, "中诚信国际");
    assert.equal(payload.normalized.impliedRating, "AA+");
    assert.ok(payload.fieldCandidates.some((item) => item.key === "implied_rating"));
    assert.equal(calls.length, 7);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup resolves a primary record by full bond name", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const fullName = "广州地铁集团有限公司2026年度第六期超短期融资券";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (String(url).includes("/bond/basic-info/info")) {
      assert.deepEqual(request.securityIdList, ["012681234.IB"]);
      data = [{security_id:"012681234.IB", sec_short_name:"26广州地铁SCP006", sec_full_name:fullName, issuer_name:"广州地铁集团有限公司"}];
    } else if (String(url).includes("/outstanding-bonds")) {
      assert.equal(request.issuerFullName, "广州地铁集团有限公司");
      data = [];
    } else if (String(url).includes("/bond/primary/data")) {
      assert.equal(request.bond_category, "1");
      assert.equal(request.issuerFullName, "广州地铁集团有限公司");
      data = {
        list: [
          {
            security_id: "012681234.IB",
            sec_short_name: "26广州地铁SCP006",
            sec_full_name: fullName,
            issuer_full_name: "广州地铁集团有限公司",
            bond_issue_tenor: "270D",
            plan_issue_amount: 210000,
            subscribe_rate: "1.300000 ~ 1.600000",
            subscribe_date: "2026-06-29",
            subject_rating: "AAA",
            rating_agency: "中诚信国际",
            implied_rating: "AAA",
          },
          {
            security_id: "012689999.IB",
            sec_short_name: "26其他SCP001",
            sec_full_name: "其他发行人2026年度第一期超短期融资券",
            issuer_full_name: "其他发行人",
          },
        ],
      };
    } else {
      assert.deepEqual(request.comFullNameList, ["广州地铁集团有限公司"]);
      data = [{ com_full_name: "广州地铁集团有限公司" }];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request(`http://127.0.0.1:8788/api/dm/lookup?fullName=${encodeURIComponent(fullName)}`, {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.query.fullName, fullName);
    assert.equal(payload.normalized.shortName, "26广州地铁SCP006");
    assert.equal(payload.normalized.fullName, fullName);
    assert.equal(payload.normalized.issuerName, "广州地铁集团有限公司");
    assert.equal(payload.normalized.issueScaleYi, 21);
    assert.ok(calls.some(url => url.includes("/outstanding-bonds")));
    assert.ok(calls.some(url => url.includes("/basic-info/info")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup discovers ABS tranches and ABS-specific fields", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const primaryRequests = [];
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (String(url).includes("/bond/basic-info/info")) {
      data = [{
        security_id: "260001.SZ",
        sec_short_name: "26创格2A",
        sec_full_name: "创格租赁悦升2025年第2期资产支持专项计划(普惠金融)优先A1级资产支持证券",
        issuer_name: "创格融资租赁有限公司",
        bond_type_desc: "资产支持证券",
      }];
    } else if (String(url).includes("/bond/primary/data")) {
      primaryRequests.push(request);
      data = request.bond_category === "2" ? {
        list: [
          {
            security_id: "260001.SZ",
            sec_short_name: "26创格2A",
            sec_full_name: "创格租赁悦升2025年第2期资产支持专项计划(普惠金融)",
            issuer_full_name: "创格融资租赁有限公司",
            bond_type_desc: "资产支持证券",
            total_issue_amount: 50000,
            plan_issue_amount: 34535,
            issue_ratio: 69.07,
            pre_maturity_date: "2027/04/16",
            bond_rating: "AAA",
            rating_agency: "联合资信",
            subscribe_rate: "1.5-2.0",
            underlying_asset: "租金请求权、附属担保权益及租赁车辆的尾付款",
            difference_payment_committer: "创格融资租赁有限公司",
          },
          {
            security_id: "260002.SZ",
            sec_short_name: "26创格2B",
            sec_full_name: "创格租赁悦升2025年第2期资产支持专项计划(普惠金融)",
            issuer_full_name: "创格融资租赁有限公司",
            bond_type_desc: "资产支持证券",
            total_issue_amount: 50000,
            plan_issue_amount: 5920,
            issue_ratio: 11.84,
            plan_maturity_date: "2027-10-25",
            bond_rating: "AAA",
            rating_agency: "联合资信",
            subscribe_rate: "1.8-2.3",
            underlying_asset: "租金请求权、附属担保权益及租赁车辆的尾付款",
            difference_payment_committer: "创格融资租赁有限公司",
          },
          {
            security_id: "260003.SZ",
            sec_short_name: "26创格2C",
            sec_full_name: "创格租赁悦升2025年第2期资产支持专项计划(普惠金融)次级资产支持证券",
            issuer_full_name: "创格融资租赁有限公司",
            bond_type_desc: "资产支持证券",
            total_issue_amount: 50000,
            plan_issue_amount: 9545,
            issue_ratio: 19.09,
          },
        ],
      } : { list: [] };
    } else {
      data = [{ com_full_name: "创格融资租赁有限公司" }];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%88%9B%E6%A0%BC2A", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.normalized.instrumentType, "ABS");
    assert.equal(payload.normalized.isAbs, true);
    assert.equal(payload.normalized.absInfo.totalScale, 5);
    assert.equal(payload.normalized.absInfo.underlyingAsset, "租金请求权、附属担保权益及租赁车辆的尾付款");
    assert.equal(payload.normalized.absInfo.creditEnhancementType, "差额支付承诺人");
    assert.equal(payload.issueGroup.instrumentType, "ABS");
    assert.equal(payload.issueGroup.tranches.length, 3);
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.trancheLevel), ["优先A1级", "优先A2级", "次级"]);
    assert.equal(payload.issueGroup.tranches[0].sharePct, 69.07);
    assert.equal(payload.issueGroup.tranches[0].expectedMaturityDate, "2027-04-16");
    assert.equal(payload.issueGroup.tranches[0].debtRating, "AAA");
    assert.equal(payload.issueGroup.tranches[0].debtRatingAgency, "联合资信");
    assert.ok(primaryRequests.some((request) => request.bond_category === "2"));
    assert.ok(primaryRequests.some((request) => !request.bond_category));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup prefers callable tenor from basic bond fields over final issue tenor", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/info")) {
      assert.deepEqual(request.secShortNameList, ["26含权MTN001", "26含权MTN001A", "26含权MTN001B"]);
      data = [{
        security_id: "102681234.IB",
        sec_short_name: "26含权MTN001",
        sec_full_name: "含权测试集团有限公司2026年度第一期中期票据",
        issuer_name: "含权测试集团有限公司",
        bond_matu: "3+2Y",
        special_item: "调整票面利率选择权、投资者回售选择权",
        next_option_date: "2029-06-27",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [{
          security_id: "102681234.IB",
          sec_short_name: "26含权MTN001",
          issuer_full_name: "含权测试集团有限公司",
          bond_issue_tenor: "5Y",
          plan_issue_amount: 50000,
          subscribe_rate: "1.500000 ~ 2.000000",
          subscribe_date: "2026-06-27",
        }],
      };
    } else {
      data = [{ com_full_name: "含权测试集团有限公司" }];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%90%AB%E6%9D%83MTN001", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.diagnostic.dmMatched, true);
    assert.equal(payload.normalized.durationText, "3+2Y");
    assert.equal(payload.normalized.durationSource, "bond_matu");
    assert.equal(payload.normalized.specialItem, "调整票面利率选择权、投资者回售选择权");
    assert.equal(payload.normalized.nextOptionDate, "2029-06-27");
    assert.ok(payload.fieldCandidates.some((item) => item.key === "special_item"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM valuation assistant uses current DM valuations and cross-market tech adjustments", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/outstanding-bonds")) {
      assert.equal(request.issuerFullName, "青岛城市建设投资集团有限公司");
      assert.deepEqual(request.bondStatusList, [2]);
      data = {
        list: [
          {
            security_id: "102600001.IB",
            sec_short_name: "25青岛城投MTN001",
            sec_full_name: "青岛城市建设投资集团有限公司2025年度第一期中期票据",
            issuer_name: "青岛城市建设投资集团有限公司",
            remaining_tenor: "4.9Y",
            bond_issue_tenor: "5+5Y",
            bond_type_desc: "中期票据",
          },
          {
            security_id: "2520001.SH",
            sec_short_name: "25青岛城投KJ01",
            sec_full_name: "青岛城市建设投资集团有限公司2025年面向专业投资者公开发行科技创新公司债券(第一期)",
            issuer_name: "青岛城市建设投资集团有限公司",
            remaining_tenor: "5.1Y",
            bond_issue_tenor: "5+5Y",
            bond_type_desc: "公司债券",
          },
          {
            security_id: "102600010.IB",
            sec_short_name: "25青岛城投MTN010",
            sec_full_name: "青岛城市建设投资集团有限公司2025年度第十期中期票据",
            issuer_name: "青岛城市建设投资集团有限公司",
            remaining_tenor: "4.61Y+10.00Y",
            bond_issue_tenor: "5+10Y",
            bond_type_desc: "中期票据",
          },
          {
            security_id: "2520002.SH",
            sec_short_name: "25青岛城投私募01",
            sec_full_name: "青岛城市建设投资集团有限公司2025年非公开发行公司债券(第一期)",
            issuer_name: "青岛城市建设投资集团有限公司",
            remaining_tenor: "5Y",
            bond_issue_tenor: "5Y",
            bond_type_desc: "公司债券",
          },
          {
            security_id: "102600999.IB",
            sec_short_name: "25青岛城投MTN002",
            sec_full_name: "青岛城市建设投资集团有限公司2025年度第二期永续中期票据",
            issuer_name: "青岛城市建设投资集团有限公司",
            remaining_tenor: "4.61Y+10.00Y",
            bond_issue_tenor: "5+NY",
            bond_type_desc: "中期票据",
          },
        ],
        maxOffset: null,
      };
    } else if (url.includes("/bond/basic-info/info")) {
      assert.ok(request.securityIdList.includes("102600001.IB"));
      data = request.securityIdList.map((securityId) => {
        if (securityId === "2520001.SH") {
          return {
            security_id: securityId,
            sec_short_name: "25青岛城投KJ01",
            sec_full_name: "青岛城市建设投资集团有限公司2025年面向专业投资者公开发行科技创新公司债券(第一期)",
            remaining_tenor: "5.1Y",
            bond_type_desc: "公司债券",
            payment_order: "普通债权",
            special_item: "",
          };
        }
        if (securityId === "102600010.IB") {
          return {
            security_id: securityId,
            sec_short_name: "25青岛城投MTN010",
            sec_full_name: "青岛城市建设投资集团有限公司2025年度第十期中期票据",
            remaining_tenor: "4.61Y+10.00Y",
            bond_issue_tenor: "5+10Y",
            bond_type_desc: "中期票据",
            payment_order: "普通债权",
            special_item: "调整票面利率选择权、投资者回售选择权",
          };
        }
        if (securityId === "102600999.IB") {
          return {
            security_id: securityId,
            sec_short_name: "25青岛城投MTN002",
            sec_full_name: "青岛城市建设投资集团有限公司2025年度第二期中期票据",
            remaining_tenor: "4.61Y+10.00Y",
            bond_type_desc: "中期票据",
            payment_order: "普通债权",
            special_item: "发行人续期选择权、递延支付利息选择权",
          };
        }
        return {
          security_id: securityId,
          sec_short_name: securityId === "102600001.IB" ? "25青岛城投MTN001" : "25青岛城投私募01",
          sec_full_name: securityId === "102600001.IB"
            ? "青岛城市建设投资集团有限公司2025年度第一期中期票据"
            : "青岛城市建设投资集团有限公司2025年非公开发行公司债券(第一期)",
          remaining_tenor: securityId === "102600001.IB" ? "4.9Y" : "5Y",
          bond_type_desc: securityId === "102600001.IB" ? "中期票据" : "公司债券",
          payment_order: "普通债权",
          special_item: "",
        };
      });
    } else if (url.includes("/bond/valuation/data")) {
      assert.deepEqual(request.startDate, "2026-06-19");
      assert.deepEqual(request.endDate, "2026-06-26");
      assert.ok(request.securityIdList.length <= 500);
      assert.ok(request.securityIdList.includes("102600010.IB"));
      assert.ok(!request.securityIdList.includes("102600999.IB"));
      if (request.valuationSource === 1) {
        data = request.securityIdList.flatMap((securityId) => {
          const shortName = securityId === "2520001.SH"
            ? "25青岛城投KJ01"
            : securityId === "102600010.IB"
              ? "25青岛城投MTN010"
              : "25青岛城投MTN001";
          const rate = securityId === "2520001.SH" ? 2.46 : securityId === "102600010.IB" ? 2.51 : 2.5;
          return [
            { security_id: securityId, sec_short_name: shortName, valuation_source: "1", valuation_date: "2026-06-26", valuation_type: "到期", valuation_yield: rate, reliability: "推荐" },
            { security_id: securityId, sec_short_name: shortName, valuation_source: "1", valuation_date: "2026-06-26", valuation_type: "行权", valuation_yield: rate, reliability: "推荐" },
          ];
        });
      } else {
        data = [];
      }
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onValuationRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/valuation?issuerName=%E9%9D%92%E5%B2%9B%E5%9F%8E%E5%B8%82%E5%BB%BA%E8%AE%BE%E6%8A%95%E8%B5%84%E9%9B%86%E5%9B%A2%E6%9C%89%E9%99%90%E5%85%AC%E5%8F%B8&durationText=5%2B5%2B5Y&offeringType=%E5%85%AC%E5%8B%9F&venue=%E9%93%B6%E8%A1%8C%E9%97%B4&shortName=26%E9%9D%92%E5%B2%9B%E5%9F%8E%E6%8A%95MTN001&valuationDate=2026-06-26", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.source, "DM bond/valuation/data");
    assert.equal(payload.trancheSuggestions[0].years, 5);
    assert.ok(payload.trancheSuggestions[0].method.includes("交易所科创债约4bp"));
    const techComparable = payload.trancheSuggestions[0].comparableItems.find((item) => item.shortName === "25青岛城投KJ01");
    assert.ok(techComparable);
    assert.ok(payload.trancheSuggestions[0].comparableItems.some((item) => item.shortName === "25青岛城投MTN010"));
    assert.ok(!payload.trancheSuggestions[0].comparableItems.some((item) => item.shortName === "25青岛城投MTN002"));
    assert.ok(techComparable.marketAdjustment > 0.03);
    assert.ok(payload.trancheSuggestions[0].center > 2.48 && payload.trancheSuggestions[0].center < 2.52);
    assert.ok(calls.some((url) => url.includes("/bond/valuation/data")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM valuation assistant prefers society code when loading issuer comparables", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const outstandingRequests = [];
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/outstanding-bonds")) {
      outstandingRequests.push(request);
      assert.equal(request.societyCode, "91320200123456789X");
      assert.equal(request.issuerFullName, undefined);
      data = {
        list: [{
          security_id: "256800002.SH",
          sec_short_name: "26锡城02",
          sec_full_name: "无锡城建发展集团有限公司2026年面向专业投资者非公开发行公司债券(第二期)",
          issuer_name: "无锡城建发展集团有限公司",
          remaining_tenor: "9.92Y",
          bond_issue_tenor: "10Y",
          bond_type_desc: "公司债券",
          public_offering_status: "私募",
        }],
        maxOffset: null,
      };
    } else if (url.includes("/bond/basic-info/info")) {
      data = request.securityIdList.map((securityId) => ({
        security_id: securityId,
        sec_short_name: "26锡城02",
        sec_full_name: "无锡城建发展集团有限公司2026年面向专业投资者非公开发行公司债券(第二期)",
        issuer_name: "无锡城建发展集团有限公司",
        remaining_tenor: "9.92Y",
        bond_issue_tenor: "10Y",
        bond_type_desc: "公司债券",
        payment_order: "普通债权",
        special_item: "",
      }));
    } else if (url.includes("/bond/valuation/data")) {
      assert.deepEqual(request.securityIdList, ["256800002.SH"]);
      assert.ok([1, 2].includes(request.valuationSource));
      assert.deepEqual(request.fieldNames, [
        "securityId",
        "secShortName",
        "valuationSource",
        "valuationDate",
        "valuationType",
        "reliability",
        "valuationYield",
      ]);
      data = request.valuationSource === 1 ? [{
        security_id: "256800002.SH",
        sec_short_name: "26锡城02",
        valuation_source: "1",
        valuation_date: "2026-06-30",
        valuation_type: "到期",
        valuation_yield: 2.4575,
        reliability: "推荐",
      }] : [];
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onValuationRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/valuation?issuerName=%E5%90%8D%E7%A7%B0%E5%8F%AF%E8%83%BD%E6%9C%89%E5%B7%AE%E5%BC%82&societyCode=91320200123456789X&durationText=10Y&offeringType=%E7%A7%81%E5%8B%9F&venue=%E4%B8%8A%E4%BA%A4%E6%89%80&shortName=26%E9%94%A1%E5%9F%8E03&valuationDate=2026-06-30", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.query.societyCode, "91320200123456789X");
    assert.equal(payload.trancheSuggestions[0].comparableItems[0].shortName, "26锡城02");
    assert.equal(outstandingRequests.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM valuation assistant retries without field projection when projected rows cannot be priced", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuerName = "投影回退测试发行人";
  const securityId = "102699901.IB";
  let marketDataCalls = 0;
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/outstanding-bonds")) {
      data = { list: [{
        security_id: securityId,
        sec_short_name: "25投影MTN001",
        sec_full_name: "投影回退测试发行人2025年度第一期中期票据",
        issuer_name: issuerName,
        remaining_tenor: "2.9Y",
        bond_issue_tenor: "3Y",
        bond_type_desc: "中期票据",
      }], maxOffset: null };
    } else if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: securityId,
        sec_short_name: "25投影MTN001",
        sec_full_name: "投影回退测试发行人2025年度第一期中期票据",
        issuer_name: issuerName,
        remaining_tenor: "2.9Y",
        bond_issue_tenor: "3Y",
        bond_type_desc: "中期票据",
        payment_order: "普通债权",
        special_item: "",
      }];
    } else if (url.includes("/bond/valuation/data")) {
      marketDataCalls += 1;
      if (request.valuationSource === 1) {
        if (request.fieldNames) {
          assert.ok(request.fieldNames.includes("valuationDate"));
          assert.ok(request.fieldNames.includes("valuationYield"));
          data = [{ security_id: securityId, sec_short_name: "25投影MTN001" }];
        } else {
          data = [{
            security_id: securityId,
            sec_short_name: "25投影MTN001",
            valuation_source: "1",
            valuation_date: "2026-07-17",
            valuation_type: "到期",
            valuation_yield: 1.8123,
            reliability: "推荐",
          }];
        }
      } else {
        data = [];
      }
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onValuationRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request(`http://127.0.0.1:8788/api/dm/valuation?issuerName=${encodeURIComponent(issuerName)}&durationText=3Y&offeringType=${encodeURIComponent("公募")}&venue=${encodeURIComponent("银行间")}&shortName=26投影MTN001&valuationDate=2026-07-17`, {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.pricedCandidateCount, 1);
    assert.equal(payload.actualValuationDate, "2026-07-17");
    assert.equal(payload.trancheSuggestions[0].comparableItems[0].shortName, "25投影MTN001");
    assert.equal(payload.diagnostic.marketDataFallbackRequests, 1);
    assert.equal(payload.diagnostic.marketDataFallbackSecurities, 1);
    assert.equal(payload.diagnostic.marketDataFallbackErrors, 0);
    assert.equal(marketDataCalls, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM valuation assistant centers on the nearest duration cluster", () => {
  const profile = {
    bondClass: "MTN",
    market: "interbank",
    exchangeTech: false,
    perpetual: false,
    subordinated: false,
    structured: false,
  };
  const candidates = [
    valuationCandidate("near-1", 4.61, 1.9546, profile),
    valuationCandidate("near-2", 4.59, 1.9525, profile),
    valuationCandidate("short-1", 3.78, 1.8381, profile),
    valuationCandidate("short-2", 3.72, 1.8361, profile),
    valuationCandidate("short-3", 3.69, 1.8351, profile),
  ];
  const suggestion = valuationTest.buildTrancheSuggestion(
    { durationText: "5+10Y", years: 5 },
    0,
    candidates,
    profile,
    true,
  );

  assert.equal(suggestion.center, 1.97);
  assert.equal(suggestion.clusterMode, "nearestCluster");
  assert.equal(suggestion.confidence, "中等");
  assert.deepEqual(suggestion.comparableItems.map((item) => item.shortName), ["near-1", "near-2"]);
  assert.ok(!suggestion.comparableItems.some((item) => item.shortName.startsWith("short-")));
});

test("DM valuation assistant falls back cautiously when target duration lacks nearby bonds", () => {
  const profile = {
    bondClass: "MTN",
    market: "interbank",
    exchangeTech: false,
    perpetual: false,
    subordinated: false,
    structured: false,
  };
  const candidates = [
    valuationCandidate("short-1", 3.78, 1.8381, profile),
    valuationCandidate("short-2", 3.72, 1.8361, profile),
    valuationCandidate("short-3", 3.69, 1.8351, profile),
  ];
  const suggestion = valuationTest.buildTrancheSuggestion(
    { durationText: "5+10Y", years: 5 },
    0,
    candidates,
    profile,
    true,
  );

  assert.equal(suggestion.clusterMode, "oneSidedExtrapolation");
  assert.equal(suggestion.confidence, "较低");
  assert.ok(suggestion.clusterNote.includes("单侧最近期限外推"));
  assert.deepEqual(suggestion.comparableItems.map((item) => item.shortName), ["short-1", "short-2", "short-3"]);
  assert.ok(suggestion.low < suggestion.center);
  assert.ok(suggestion.high > suggestion.center);
});

test("DM valuation assistant calibrates sparse tenors with implied-rating ChinaBond MTN curve", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const calls = [];
  const issuerName = "Curve Issuer";
  const securities = [
    { security_id: "102600101.IB", sec_short_name: "short-1", remaining_tenor: "3.78Y", bond_issue_tenor: "5Y", bond_type_desc: "MTN" },
    { security_id: "102600102.IB", sec_short_name: "short-2", remaining_tenor: "3.72Y", bond_issue_tenor: "5Y", bond_type_desc: "MTN" },
    { security_id: "102600103.IB", sec_short_name: "short-3", remaining_tenor: "3.69Y", bond_issue_tenor: "5Y", bond_type_desc: "MTN" },
  ];
  const rates = new Map([
    ["102600101.IB", 1.8381],
    ["102600102.IB", 1.8361],
    ["102600103.IB", 1.8351],
  ]);
  const curveYields = new Map([
    ["3", 1.69],
    ["4", 1.77],
    ["5", 1.88],
  ]);

  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    calls.push({ url: String(url), request });
    let data;
    if (url.includes("/bond/basic-info/outstanding-bonds")) {
      assert.equal(request.issuerFullName, issuerName);
      data = { list: securities.map((item) => ({ ...item, issuer_name: issuerName })), maxOffset: null };
    } else if (url.includes("/bond/basic-info/info")) {
      data = request.securityIdList.map((securityId) => ({
        ...securities.find((item) => item.security_id === securityId),
        issuer_name: issuerName,
        payment_order: "普通债权",
        special_item: "",
      }));
    } else if (url.includes("/bond/valuation/data")) {
      data = request.securityIdList.map((securityId) => ({
        security_id: securityId,
        sec_short_name: securities.find((item) => item.security_id === securityId)?.sec_short_name,
        valuation_source: String(request.valuationSource),
        valuation_date: "2026-06-26",
        valuation_type: "到期",
        valuation_yield: request.valuationSource === 1 ? rates.get(securityId) : rates.get(securityId) + 0.2,
        reliability: "推荐",
      }));
    } else if (url.includes("/bond/yield-curve/data")) {
      assert.equal(request.curveName, "中债中短期票据收益率曲线(AA+)");
      assert.equal(request.dataSource, "18");
      assert.equal(request.curveType, "1");
      assert.ok(!request.curveName.includes("AAA"));
      assert.deepEqual(request.curveTermList, ["5", "3", "4"]);
      data = request.curveTermList.map((term) => ({
        curve_ch_name: request.curveName,
        curve_term: Number(term),
        curve_type: 1,
        valuation_date: "2026-06-26",
        yield: curveYields.get(term),
      }));
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onValuationRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/valuation?issuerName=Curve%20Issuer&durationText=5Y&offeringType=%E5%85%AC%E5%8B%9F&venue=%E9%93%B6%E8%A1%8C%E9%97%B4&shortName=26CURVE001&hiddenRating=AA%2B&subjectRating=AAA&valuationDate=2026-06-26", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.trancheSuggestions[0].clusterMode, "curveResidualCalibration");
    assert.equal(payload.trancheSuggestions[0].curveCalibration.impliedRating, "AA+");
    assert.equal(payload.trancheSuggestions[0].curveCalibration.targetCurveYield, 1.88);
    assert.ok(payload.trancheSuggestions[0].curveCalibration.averageResidualBp > 8);
    assert.ok(payload.trancheSuggestions[0].center > 1.95 && payload.trancheSuggestions[0].center < 1.98);
    assert.ok(payload.trancheSuggestions[0].high - payload.trancheSuggestions[0].low >= 0.19);
    assert.equal(payload.trancheSuggestions[0].confidence, "较低");
    assert.ok(payload.trancheSuggestions[0].method.includes("不使用主体评级"));
    assert.ok(payload.trancheSuggestions[0].comparableItems.every((item) => Number.isFinite(item.curveResidualBp)));
    assert.ok(calls.some((call) => call.url.includes("/bond/yield-curve/data")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM valuation assistant interpolates standard ChinaBond nodes for the Wushang screenshot scenario", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuerName = "武商集团股份有限公司";
  const securityId = "102580001.IB";
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/outstanding-bonds")) {
      data = { list: [{
        security_id: securityId,
        sec_short_name: "25武商MTN001",
        sec_full_name: "武商集团股份有限公司2025年度第一期中期票据",
        issuer_name: issuerName,
        remaining_tenor: "2.11Y",
        bond_issue_tenor: "3Y",
        bond_type_desc: "中期票据",
      }], maxOffset: null };
    } else if (url.includes("/bond/basic-info/info")) {
      data = request.securityIdList.map(() => ({
        security_id: securityId,
        sec_short_name: "25武商MTN001",
        sec_full_name: "武商集团股份有限公司2025年度第一期中期票据",
        issuer_name: issuerName,
        remaining_tenor: "2.11Y",
        bond_issue_tenor: "3Y",
        bond_type_desc: "中期票据",
        payment_order: "普通债权",
        special_item: "",
      }));
    } else if (url.includes("/bond/valuation/data")) {
      assert.equal(request.startDate, "2026-07-03");
      assert.equal(request.endDate, "2026-07-10");
      data = request.valuationSource === 1 ? [{
        security_id: securityId,
        sec_short_name: "25武商MTN001",
        valuation_source: "1",
        valuation_date: "2026-07-10",
        valuation_type: "到期",
        valuation_yield: 1.7106,
        reliability: "推荐",
      }] : [];
    } else if (url.includes("/bond/yield-curve/data")) {
      assert.equal(request.curveName, "中债中短期票据收益率曲线(AA)");
      assert.deepEqual(request.curveTermList, ["3", "2"]);
      data = [
        { curve_term: 2, valuation_date: "2026-07-10", yield: 1.7 },
        { curve_term: 3, valuation_date: "2026-07-10", yield: 1.78 },
      ];
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onValuationRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request(`http://127.0.0.1:8788/api/dm/valuation?issuerName=${encodeURIComponent(issuerName)}&durationText=3Y&offeringType=${encodeURIComponent("公募")}&venue=${encodeURIComponent("银行间")}&shortName=26武商MTN001&hiddenRating=AA&valuationDate=2026-07-10`, {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.actualValuationDate, "2026-07-10");
    assert.equal(payload.trancheSuggestions[0].clusterMode, "curveResidualCalibration");
    assert.equal(payload.trancheSuggestions[0].center, 1.78);
    assert.equal(payload.trancheSuggestions[0].referenceOnly, undefined);
    assert.equal(payload.trancheSuggestions[0].comparableItems[0].adjustment, 0.0712);
    assert.ok(payload.trancheSuggestions[0].method.includes("标准节点线性插值"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM valuation assistant falls back to implied-rating curve when comparables have no valuation yield", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const calls = [];
  const issuerName = "中国葛洲坝集团有限公司";
  const securityId = "012580001.IB";
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    calls.push({ url: String(url), request });
    let data;
    if (url.includes("/bond/basic-info/outstanding-bonds")) {
      data = { list: [{
        security_id: securityId,
        sec_short_name: "25葛洲集SCP003",
        sec_full_name: "中国葛洲坝集团有限公司2025年度第三期超短期融资券",
        issuer_name: issuerName,
        remaining_tenor: "120D",
        bond_issue_tenor: "270D",
        bond_type_desc: "超短期融资券",
      }], maxOffset: null };
    } else if (url.includes("/bond/basic-info/info")) {
      data = request.securityIdList.map(() => ({
        security_id: securityId,
        sec_short_name: "25葛洲集SCP003",
        sec_full_name: "中国葛洲坝集团有限公司2025年度第三期超短期融资券",
        issuer_name: issuerName,
        remaining_tenor: "120D",
        bond_issue_tenor: "270D",
        bond_type_desc: "超短期融资券",
        payment_order: "普通债权",
        special_item: "",
      }));
    } else if (url.includes("/bond/valuation/data")) {
      assert.equal(request.startDate, "2026-07-06");
      assert.equal(request.endDate, "2026-07-13");
      data = request.valuationSource === 1 ? [{
        security_id: securityId,
        sec_short_name: "25葛洲集SCP003",
        valuation_source: "1",
        valuation_date: "2026-07-13",
        valuation_type: "到期",
        valuation_yield: null,
        reliability: "推荐",
      }] : [];
    } else if (url.includes("/bond/yield-curve/data")) {
      assert.equal(request.curveName, "中债中短期票据收益率曲线(AAA)");
      assert.deepEqual(request.curveTermList, ["0.25", "0.5"]);
      data = [
        { curve_ch_name: request.curveName, curve_term: 0.25, curve_type: 1, valuation_date: "2026-07-13", yield: 1.55 },
        { curve_ch_name: request.curveName, curve_term: 0.5, curve_type: 1, valuation_date: "2026-07-13", yield: 1.6 },
      ];
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onValuationRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request(`http://127.0.0.1:8788/api/dm/valuation?issuerName=${encodeURIComponent(issuerName)}&durationText=155D&offeringType=${encodeURIComponent("公募")}&venue=${encodeURIComponent("银行间")}&shortName=26葛洲集SCP004&hiddenRating=AAA&subjectRating=AAA&valuationDate=2026-07-13`, {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.pricedCandidateCount, 0);
    assert.equal(payload.actualValuationDate, "2026-07-13");
    assert.equal(payload.trancheSuggestions[0].clusterMode, "curveOnlyFallback");
    assert.equal(payload.trancheSuggestions[0].confidence, "较低");
    assert.equal(payload.trancheSuggestions[0].curveCalibration.fallbackOnly, true);
    assert.ok(payload.trancheSuggestions[0].center > 1.57 && payload.trancheSuggestions[0].center < 1.6);
    assert.ok(payload.trancheSuggestions[0].method.includes("不使用主体评级"));
    assert.ok(calls.some((call) => call.url.includes("/bond/yield-curve/data")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM valuation assistant does not publish a point estimate from one remote anchor without a curve", () => {
  const profile = {
    bondClass: "MTN",
    market: "interbank",
    exchangeTech: false,
    perpetual: false,
    subordinated: false,
    structured: false,
  };
  const rawSuggestion = valuationTest.buildTrancheSuggestion(
    { durationText: "3Y", years: 3 },
    0,
    [valuationCandidate("remote-only", 2.11, 1.7106, profile)],
    profile,
    false,
  );
  const suggestion = valuationTest.enforceSingleAnchorReliability(rawSuggestion);
  assert.equal(suggestion.referenceOnly, true);
  assert.equal(suggestion.center, null);
  assert.equal(suggestion.low, null);
  assert.equal(suggestion.high, null);
  assert.equal(suggestion.confidence, "不足");
});

test("DM valuation assistant uses each bond's own YTE or YTM basis and rejects unreliable sources", () => {
  const rows = [{
    valuation_date: "2026-07-10",
    data_source: 1,
    cb_yte: 1.72,
    cb_ytm: 1.91,
    cb_reliability: "不推荐",
    cs_yte: 1.74,
    cs_ytm: 1.93,
    cs_reliability: "推荐",
  }];
  const exercise = valuationTest.pickDmValuationRate(rows, true, "2026-07-10", "2026-07-10");
  const maturity = valuationTest.pickDmValuationRate(rows, false, "2026-07-10", "2026-07-10");
  assert.equal(exercise.rate, 1.74);
  assert.equal(exercise.sourceField, "csYte");
  assert.equal(exercise.yieldBasis, "行权收益率");
  assert.equal(maturity.rate, 1.93);
  assert.equal(maturity.sourceField, "csYtm");
  assert.equal(maturity.yieldBasis, "到期收益率");
  assert.deepEqual(valuationTest.targetDurationParts("3Y/5+5Y"), [
    { durationText: "3Y", years: 3, hasExercise: false },
    { durationText: "5+5Y", years: 5, hasExercise: true },
  ]);
  const aliasRows = [{
    valuation_date: "2026-07-10",
    cb_yield_to_maturity: 1.61,
    cb_reliability: "推荐",
  }];
  const aliasValuation = valuationTest.pickDmValuationRate(aliasRows, false, "2026-07-10", "2026-07-10");
  assert.equal(aliasValuation.rate, 1.61);

  // Dedicated bond/valuation/data multi-row handling: 非推荐 rejected, 可信 accepted, 推荐 preferred, SHCH source 3 supported.
  const dedicatedRows = [
    { valuation_date: "2026-07-10", valuation_source: "1", valuation_type: "行权", valuation_yield: 1.72, reliability: "非推荐" },
    { valuation_date: "2026-07-10", valuation_source: "2", valuation_type: "行权", valuation_yield: 1.75, reliability: "可信" },
    { valuation_date: "2026-07-10", valuation_source: "2", valuation_type: "到期", valuation_yield: 1.93, reliability: "推荐" },
    { valuation_date: "2026-07-10", valuation_source: "3", valuation_type: "到期", valuation_yield: 1.98, reliability: "" },
  ];
  const dedicatedExercise = valuationTest.pickDmValuationRate(dedicatedRows, true, "2026-07-10", "2026-07-10");
  assert.equal(dedicatedExercise.rate, 1.75);
  assert.equal(dedicatedExercise.sourceField, "csYte");
  assert.equal(dedicatedExercise.sourceCount, 1);
  const dedicatedMaturity = valuationTest.pickDmValuationRate(dedicatedRows, false, "2026-07-10", "2026-07-10");
  assert.equal(dedicatedMaturity.rate, 1.93);
  assert.equal(dedicatedMaturity.sourceField, "csYtm");
  assert.equal(dedicatedMaturity.sourceCount, 2);
  assert.equal(dedicatedMaturity.sourceSpreadBp, 5);
  const shchOnly = valuationTest.pickDmValuationRate([dedicatedRows[3]], false, "2026-07-10", "2026-07-10");
  assert.equal(shchOnly.rate, 1.98);
  assert.equal(shchOnly.sourceField, "spiderYield");
});

test("DM valuation assistant tracks cross-source spread and never treats issue date as valuation date", () => {
  const rows = [
    { valuation_date: "2026-07-09", data_source: 1, cb_ytm: 1.8, cb_reliability: "推荐" },
    { valuation_date: "2026-07-09", data_source: 2, cs_ytm: 1.86, cs_reliability: "推荐" },
    { issue_date: "2026-07-10", cb_ytm: 9.99, cb_reliability: "推荐" },
  ];
  assert.equal(valuationTest.latestValuationDate(rows, "2026-07-10"), "2026-07-09");
  const valuation = valuationTest.pickDmValuationRate(rows, false, "2026-07-09", "2026-07-10");
  assert.equal(valuation.rate, 1.8);
  assert.equal(valuation.sourceCount, 2);
  assert.equal(valuation.sourceSpreadBp, 6);
  assert.equal(valuation.ageDays, 1);
  assert.equal(valuation.stale, true);
  assert.equal(valuationTest.latestValuationDate([
    { security_id: "A.IB", valuation_date: "2026-07-10", cb_ytm: 1.81 },
    { security_id: "A.IB", valuation_date: "2026-07-09", cb_ytm: 1.8 },
    { security_id: "B.IB", valuation_date: "2026-07-09", cb_ytm: 1.9 },
  ], "2026-07-10"), "2026-07-09");
  const datedRows = new Map([["A.IB", [
    { security_id: "A.IB", valuation_date: "2026-07-10", cb_ytm: null, cb_reliability: "推荐" },
    { security_id: "A.IB", valuation_date: "2026-07-09", cb_ytm: 1.8, cb_reliability: "推荐" },
  ]]]);
  assert.equal(valuationTest.latestValuationDate(datedRows.get("A.IB"), "2026-07-10"), "2026-07-09");
  assert.equal(valuationTest.commonValuationDateForCandidates([
    { securityId: "A.IB", profile: { exercisable: false } },
  ], datedRows, "2026-07-10"), "2026-07-09");
});

test("DM valuation assistant removes a large comparable outlier before calculating the center", () => {
  const profile = {
    bondClass: "MTN",
    market: "interbank",
    exchangeTech: false,
    perpetual: false,
    subordinated: false,
    structured: false,
  };
  const suggestion = valuationTest.buildTrancheSuggestion(
    { durationText: "3Y", years: 3 },
    0,
    [
      valuationCandidate("normal-1", 2.8, 1.79, profile),
      valuationCandidate("normal-2", 2.9, 1.8, profile),
      valuationCandidate("normal-3", 3, 1.81, profile),
      valuationCandidate("outlier", 3.1, 2.3, profile),
    ],
    profile,
    false,
  );
  assert.equal(suggestion.excludedOutlierCount, 1);
  assert.equal(suggestion.comparableItems.some((item) => item.shortName === "outlier"), false);
  assert.ok(suggestion.center >= 1.79 && suggestion.center <= 1.82);

  const divergentCandidates = [
    valuationCandidate("divergence-1", 2.8, 1.79, profile),
    valuationCandidate("divergence-2", 2.9, 1.8, profile),
    valuationCandidate("divergence-3", 3, 1.81, profile),
    valuationCandidate("divergence-4", 3.1, 1.82, profile),
  ];
  divergentCandidates[0].valuation.sourceSpreadBp = 12;
  const divergentSuggestion = valuationTest.buildTrancheSuggestion(
    { durationText: "3Y", years: 3 },
    0,
    divergentCandidates,
    profile,
    false,
  );
  assert.equal(divergentSuggestion.confidence, "中等");
});

test("DM valuation curve interpolation does not extrapolate beyond returned standard nodes", () => {
  assert.deepEqual(valuationTest.normalizeCurveTerms([2.11, 3]), ["2", "3"]);
  const curve = valuationTest.curveRowsByTerm([
    { curve_term: 2, yield: 1.7 },
    { curve_term: 3, yield: 1.78 },
  ]);
  assert.equal(valuationTest.curveYieldForTerm(curve, 2.5), 1.74);
  assert.equal(valuationTest.curveYieldForTerm(curve, 1.5), null);
  assert.equal(valuationTest.curveYieldForTerm(curve, 3.5), null);
  const residuals = valuationTest.filterNumericOutliers([
    { curveResidual: 0.08 },
    { curveResidual: 0.09 },
    { curveResidual: 0.45 },
  ], "curveResidual", 0.05, 3);
  assert.equal(residuals.excludedCount, 1);
  assert.deepEqual(residuals.items.map((item) => item.curveResidual), [0.08, 0.09]);
});

test("DM lookup uses V2.5 dedicated rating APIs before compatibility fallbacks", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "102681555.IB",
        sec_short_name: "26RATE001",
        sec_full_name: "Rating Issuer 2026 MTN001",
        issuer_name: "Rating Issuer Co Ltd",
        society_code: "91330000123456789X",
        subject_rating: "AA",
        rating_agency: "Stale Agency",
        implied_rating: "A+",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = { list: [{
        security_id: "102681555.IB",
        sec_short_name: "26RATE001",
        issuer_full_name: "Rating Issuer Co Ltd",
        bond_issue_tenor: "5Y",
        plan_issue_amount: 50000,
        subscribe_date: "2026-07-14",
      }, {
        security_id: "102681556.IB",
        sec_short_name: "26RATE001B",
        issuer_full_name: "Rating Issuer Co Ltd",
        bond_issue_tenor: "10Y",
        plan_issue_amount: 30000,
        subscribe_date: "2026-07-14",
      }] };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "Rating Issuer Co Ltd", society_code: "91330000123456789X" }];
    } else if (url.includes("/company/rating/data")) {
      assert.deepEqual(request, { societyCodeList: ["91330000123456789X"] });
      data = [
        { society_code: "91330000123456789X", rating_date: "2026-07-14", rating: "AA+", rating_institution_short_name: "YY", data_source: "YY score" },
        { society_code: "999999999999999999", rating_date: "2026-07-14", rating: "BBB", rating_institution_short_name: "Wrong Agency", data_source: "external rating" },
        { society_code: "91330000123456789X", rating_date: "2026-07-14", rating: "AAA", rating_outlook: "Stable", rating_institution_short_name: "External Agency", data_source: "external rating" },
        { society_code: "91330000123456789X", rating_date: "2026-07-17", rating: "AA+", rating_institution_short_name: "Future Agency", data_source: "external rating" },
      ];
    } else if (url.includes("/bond/rating/data")) {
      assert.deepEqual(request, { securityIdList: ["102681555.IB"] });
      data = [
        { security_id: "999999999.IB", rating_date: "2026-07-14", rating: "BBB", rating_institution_short_name: "Wrong Bond Agency" },
        { security_id: "102681555.IB", rating_date: "2026-07-14", rating: "AAA", rating_outlook: "Stable", rating_institution_short_name: "Bond Agency" },
        { security_id: "102681555.IB", rating_date: "2026-07-17", rating: "AA", rating_institution_short_name: "Future Bond Agency" },
      ];
    } else if (url.includes("/bond/analysis/implied-rating")) {
      assert.deepEqual(request, {
        securityIdList: ["102681555.IB"],
        startDate: "2026-06-15",
        endDate: "2026-07-14",
      });
      data = [
        { security_id: "999999999.IB", rating_date: "2026-07-13", cb_implied_rating: "BBB", cs_implied_rating: "BBB" },
        { security_id: "102681555.IB", rating_date: "2026-07-13", cb_implied_rating: "AA+", cs_implied_rating: "AA" },
        { security_id: "102681555.IB", rating_date: "2026-07-15", cb_implied_rating: "AAA", cs_implied_rating: "AAA" },
      ];
    } else if (url.includes("/bond/default-rate/data")) {
      assert.deepEqual(request, {
        securityIdList: ["102681555.IB"],
        startDate: "2026-06-15",
        endDate: "2026-07-14",
      });
      data = [
        { security_id: "999999999.IB", rating_date: "2026-07-13", cb_implied_default_rate: 8.88 },
        {
          security_id: "102681555.IB",
          rating_date: "2026-07-13",
          cb_remaining_tenor_year: 4.91,
          cb_implied_default_rate: 0.12,
          cb_one_year_implied_default_rate: 0.03,
          cs_one_year_implied_default_rate: 0.04,
          yy_default_rate: 0.05,
        },
        { security_id: "102681555.IB", rating_date: "2026-07-15", cb_implied_default_rate: 9.99 },
      ];
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26RATE001&endDate=2026-07-14", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.normalized.subjectRating, "AAA");
    assert.equal(payload.normalized.ratingAgency, "External Agency");
    assert.equal(payload.normalized.subjectRatingAsOf, "2026-07-14");
    assert.equal(payload.normalized.subjectRatingOutlook, "Stable");
    assert.equal(payload.normalized.bondRating, "AAA");
    assert.equal(payload.normalized.bondRatingAgency, "Bond Agency");
    assert.equal(payload.normalized.bondRatingAsOf, "2026-07-14");
    assert.equal(payload.normalized.impliedRating, "AA+");
    assert.equal(payload.normalized.impliedRatingBasis, "中债");
    assert.equal(payload.normalized.impliedRatingAsOf, "2026-07-13");
    assert.equal(payload.normalized.cbImpliedRating, "AA+");
    assert.equal(payload.normalized.csImpliedRating, "AA");
    assert.equal(payload.normalized.defaultRateAsOf, "2026-07-13");
    assert.equal(payload.normalized.cbRemainingTenorYear, 4.91);
    assert.equal(payload.normalized.cbImpliedDefaultRate, 0.12);
    assert.equal(payload.normalized.cbOneYearImpliedDefaultRate, 0.03);
    assert.equal(payload.normalized.csOneYearImpliedDefaultRate, 0.04);
    assert.equal(payload.normalized.yyDefaultRate, 0.05);
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.shortName), ["26RATE001", "26RATE001B"]);
    assert.equal(payload.issueGroup.tranches[0].debtRating, "AAA");
    assert.equal(payload.issueGroup.tranches[0].debtRatingAgency, "Bond Agency");
    assert.equal(payload.issueGroup.tranches[1].debtRating, "");
    assert.equal(payload.normalized.ratingSource.subjectRating, "dm-rating-api");
    assert.equal(payload.normalized.ratingSource.ratingAgency, "dm-rating-api");
    assert.equal(payload.normalized.ratingSource.impliedRating, "dm-rating-api");
    assert.deepEqual(payload.diagnostic.rating.filledFromDmRatingApi, ["subjectRating", "ratingAgency", "impliedRating"]);
    assert.deepEqual(payload.diagnostic.rating.dmRatingApiSources, ["companyRating", "bondRating", "bondImpliedRating", "bondDefaultRate"]);
    assert.ok(!calls.some((url) => url.includes("/bond/basic-info/outstanding-bonds")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup fills an unissued bond implied rating from a non-perpetual issuer peer", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    calls.push({ url, request });
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "012681333.IB",
        sec_short_name: "26DMFIND001",
        sec_full_name: "DM Rating Issuer 2026 SCP001",
        issuer_name: "DM Rating Issuer",
        society_code: "91330000123456789X",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [{
          security_id: "012681333.IB",
          sec_short_name: "26DMFIND001",
          issuer_full_name: "DM Rating Issuer",
          bond_issue_tenor: "180D",
          plan_issue_amount: 50000,
          actu_issue_amount: 0,
          subscribe_date: "2026-07-22",
          issue_status_desc: "待发行",
        }],
      };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "DM Rating Issuer", society_code: "91330000123456789X" }];
    } else if (url.includes("/bond/basic-info/outstanding-bonds")) {
      data = {
        list: [
          {
            security_id: "102580999.IB",
            sec_short_name: "25DM永续MTN001",
            sec_full_name: "DM Rating Issuer 2025 Perpetual MTN001 永续中期票据",
            issuer_name: "DM Rating Issuer",
            bond_issue_tenor: "3+N",
            implied_rating: "AAA",
          },
          {
            security_id: "012681000.IB",
            sec_short_name: "26DMOTHER001",
            sec_full_name: "DM Rating Issuer 2026 SCP001",
            issuer_name: "DM Rating Issuer",
            bond_issue_tenor: "180D",
            subject_rating: "AA+",
            rating_agency: "DM Agency",
          },
        ],
      };
    } else if (url.includes("/bond/analysis/implied-rating")) {
      data = request.securityIdList?.includes("012681000.IB")
        ? [{
            security_id: "012681000.IB",
            rating_date: "2026-07-20",
            cb_implied_rating: "AA",
            cs_implied_rating: "AA-",
          }]
        : [];
    } else if (url.includes("/company/rating/data") || url.includes("/bond/rating/data") || url.includes("/bond/default-rate/data")) {
      data = [];
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = dmStateDb({ user: { data: JSON.stringify({
    issuers: [{ legalName: "DM Rating Issuer", subjectRating: "AAA", ratingAgency: "旧评级机构", hiddenRating: "AAA" }],
    projects: [],
  }) } });

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26DMFIND001&endDate=2026-07-21", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.normalized.subjectRating, "AA+");
    assert.equal(payload.normalized.ratingAgency, "DM Agency");
    assert.equal(payload.normalized.impliedRating, "AA");
    assert.deepEqual(payload.normalized.ratingSource, {
      subjectRating: "dm-discovery",
      ratingAgency: "dm-discovery",
      impliedRating: "dm-issuer-peer",
      cbImpliedRating: "dm-issuer-peer",
      csImpliedRating: "dm-issuer-peer",
      impliedRatingBasis: "dm-issuer-peer",
      impliedRatingAsOf: "dm-issuer-peer",
    });
    assert.equal(payload.normalized.impliedRatingBasis, "中债");
    assert.equal(payload.normalized.impliedRatingAsOf, "2026-07-20");
    assert.ok(payload.diagnostic.rating.dmDiscoverySources.includes("outstandingBondsByIssuer"));
    assert.deepEqual(payload.diagnostic.rating.filledFromIssuerPeer, ["impliedRating"]);
    assert.equal(payload.diagnostic.rating.issuerPeerImpliedRating.status, "filled");
    assert.equal(payload.diagnostic.rating.issuerPeerImpliedRating.peerShortName, "26DMOTHER001");
    assert.deepEqual(payload.diagnostic.rating.filledFromIssuerDb, []);
    assert.ok(calls.some((call) => call.url.includes("/bond/basic-info/outstanding-bonds")));
    const impliedCalls = calls.filter((call) => call.url.includes("/bond/analysis/implied-rating"));
    assert.equal(impliedCalls.length, 2);
    assert.deepEqual(impliedCalls[1].request.securityIdList, ["012681000.IB"]);
    assert.ok(!impliedCalls.some((call) => call.request.securityIdList?.includes("102580999.IB")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup does not borrow an issuer peer implied rating for an issued bond", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const impliedRequests = [];
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "012681444.IB",
        sec_short_name: "26ISSUED001",
        sec_full_name: "Issued Rating Issuer 2026 SCP001",
        issuer_name: "Issued Rating Issuer",
        society_code: "91330000987654321X",
        subject_rating: "AAA",
        rating_agency: "DM Agency",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = { list: [{
        security_id: "012681444.IB",
        sec_short_name: "26ISSUED001",
        issuer_full_name: "Issued Rating Issuer",
        bond_issue_tenor: "180D",
        plan_issue_amount: 50000,
        actu_issue_amount: 50000,
        coupon_rate: 1.68,
        issue_status_desc: "发行成功",
      }] };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "Issued Rating Issuer", society_code: "91330000987654321X" }];
    } else if (url.includes("/bond/basic-info/outstanding-bonds")) {
      data = { list: [{
        security_id: "012681400.IB",
        sec_short_name: "26ISSUED000",
        issuer_name: "Issued Rating Issuer",
        bond_issue_tenor: "270D",
        implied_rating: "AA+",
      }] };
    } else if (url.includes("/bond/analysis/implied-rating")) {
      impliedRequests.push(request);
      data = [];
    } else if (url.includes("/company/rating/data") || url.includes("/bond/rating/data") || url.includes("/bond/default-rate/data")) {
      data = [];
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26ISSUED001&endDate=2026-07-21", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.normalized.impliedRating, "");
    assert.equal(payload.diagnostic.rating.issuerPeerImpliedRating.eligible, false);
    assert.equal(payload.diagnostic.rating.issuerPeerImpliedRating.reason, "issue_result_present");
    assert.equal(impliedRequests.length, 1);
    assert.deepEqual(impliedRequests[0].securityIdList, ["012681444.IB"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup fills missing ratings from the issuer database", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url, init) => {
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "012681222.IB",
        sec_short_name: "26浦发集团MTN001",
        sec_full_name: "上海浦东发展集团股份有限公司2026年度第一期中期票据",
        issuer_name: "上海浦东发展集团股份有限公司",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [{
          security_id: "012681222.IB",
          sec_short_name: "26浦发集团MTN001",
          issuer_full_name: "上海浦东发展集团股份有限公司",
          bond_issue_tenor: "5Y",
          plan_issue_amount: 50000,
        }],
      };
    } else {
      data = [{ com_full_name: "上海浦东发展集团股份有限公司" }];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [{
                legalName: "上海浦东发展（集团）有限公司",
                aliases: ["浦发集团", "上海浦东发展集团股份有限公司"],
                subjectRating: "AAA",
                ratingAgency: "中诚信国际",
                hiddenRating: "AA+",
              }],
            }),
          };
        },
      };
    },
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E6%B5%A6%E5%8F%91%E9%9B%86%E5%9B%A2MTN001", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.normalized.subjectRating, "AAA");
    assert.equal(payload.normalized.ratingAgency, "中诚信国际");
    assert.equal(payload.normalized.impliedRating, "AA+");
    assert.deepEqual(payload.normalized.ratingSource, {
      subjectRating: "issuer-db",
      ratingAgency: "issuer-db",
      impliedRating: "issuer-db",
    });
    assert.equal(payload.diagnostic.rating.matchedIssuer, "上海浦东发展（集团）有限公司");
    assert.deepEqual(payload.diagnostic.rating.missing, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup refuses cloud ratings from a different or unidentified issuer", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuerName = "福州左海控股集团有限公司";
  const unrelatedIssuer = {
    legalName: "青岛西海岸新区海洋控股集团有限公司",
    // Synthetic aliases exercise the unsafe substring and short-name paths.
    aliases: ["海控股集", "左海"],
    subjectRating: "AA",
    ratingAgency: "联合资信",
    hiddenRating: "AA-",
  };
  let cloudState;
  globalThis.fetch = async (url) => {
    const data = url.includes("/bond/basic-info/info") ? [{
      security_id: "123456.SH",
      sec_short_name: "26左海02",
      sec_full_name: `${issuerName}2026年公司债券(第二期)`,
      issuer_name: issuerName,
    }] : [];
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };
  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() { return { data: JSON.stringify(cloudState) }; },
      };
    },
  };
  try {
    for (const historicalIssuer of [unrelatedIssuer.legalName, ""]) {
      cloudState = {
        issuers: [unrelatedIssuer],
        projects: [{
          securityId: "123456.SH",
          shortName: "26左海02",
          issuerName: historicalIssuer,
          subjectRating: "AA+",
          ratingAgency: "联合资信",
          hiddenRating: "AA",
        }],
      };
      const response = await onRequestGet({
        env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
        request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%B7%A6%E6%B5%B702", {
          headers: { Authorization: "Bearer pw" },
        }),
      });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.equal(payload.normalized.issuerName, issuerName);
      assert.equal(payload.normalized.subjectRating || "", "");
      assert.equal(payload.normalized.ratingAgency || "", "");
      assert.equal(payload.normalized.impliedRating || "", "");
      assert.equal(payload.diagnostic.rating.matchedIssuer, "");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup fills missing ratings from historical D1 project text", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "042680222.IB",
        sec_short_name: "26陕西建工CP005",
        sec_full_name: "陕西建工控股集团有限公司2026年度第五期短期融资券",
        issuer_name: "陕西建工控股集团有限公司",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [{
          security_id: "042680222.IB",
          sec_short_name: "26陕西建工CP005",
          issuer_full_name: "陕西建工控股集团有限公司",
          bond_issue_tenor: "365D",
          plan_issue_amount: 50000,
        }],
      };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "陕西建工控股集团有限公司" }];
    } else {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [],
              projects: [{
                shortName: "26陕西建工CP005",
                issuerName: "陕西建工控股集团有限公司",
                sourceText: "26陕西建工CP005 牵头 西安分行\n365D 规模5亿 AAA(中诚信国际)/隐含AA+\n询价区间2.95-3.95 银行间 兴业银行",
              }],
            }),
          };
        },
      };
    },
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E9%99%95%E8%A5%BF%E5%BB%BA%E5%B7%A5CP005", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.normalized.subjectRating, "AAA");
    assert.equal(payload.normalized.ratingAgency, "中诚信国际");
    assert.equal(payload.normalized.impliedRating, "AA+");
    assert.deepEqual(payload.normalized.ratingSource, {
      subjectRating: "issuer-db",
      ratingAgency: "issuer-db",
      impliedRating: "issuer-db",
    });
    assert.equal(payload.diagnostic.rating.matchedBy, "26陕西建工CP005");
    assert.equal(payload.diagnostic.rating.matchedIssuer, "陕西建工控股集团有限公司");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup builds an issue group from same-issue DM primary rows", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url, init) => {
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "260001.SH",
        sec_short_name: "26ACME01",
        sec_full_name: "ACME 2026 corporate bond issue 1",
        issuer_name: "ACME Group Co Ltd",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [
          {
            security_id: "260001.SH",
            sec_short_name: "26ACME01",
            sec_full_name: "ACME 2026 corporate bond issue 1",
        issuer_full_name: "ACME Group Co Ltd",
            bond_issue_tenor: "3Y",
            plan_issue_amount: 30000,
            subscribe_rate: "2.000000 ~ 2.500000",
            subscribe_date: "2026-06-27",
          },
          {
            security_id: "260002.SH",
            sec_short_name: "26ACME02",
            sec_full_name: "ACME 2026 corporate bond issue 1",
        issuer_full_name: "ACME Group Co Ltd",
            bond_issue_tenor: "5Y",
            plan_issue_amount: 50000,
            subscribe_rate: "2.300000 ~ 2.800000",
            subscribe_date: "2026-06-27",
          },
        ],
      };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "ACME Group Co Ltd" }];
    } else {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26ACME01", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.issueGroup.source, "dm");
    assert.equal(payload.issueGroup.tranches.length, 2);
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.shortName), ["26ACME01", "26ACME02"]);
    assert.equal(payload.issueGroup.tranches[0].isQueriedInput, true);
    assert.equal(payload.normalized.issueGroup.tranches[1].tenor, "5Y");
    assert.equal(payload.diagnostic.issueGroup.found, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM current 09/10 issue group never merges prior cloud 07/08 issues", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "245901.SH",
        sec_short_name: "26广越09",
        sec_full_name: "广州越秀集团股份有限公司2026年面向专业投资者公开发行公司债券（第五期）",
        issuer_name: "广州越秀集团股份有限公司",
        bond_matu: "2Y",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = { list: [{
        security_id: "245901.SH",
        sec_short_name: "26广越09",
        sec_full_name: "广州越秀集团股份有限公司2026年面向专业投资者公开发行公司债券（第五期）",
        issuer_full_name: "广州越秀集团股份有限公司",
        bond_issue_tenor: "2Y",
        plan_issue_amount: 75000,
        subscribe_rate: "1.200000 ~ 2.200000",
        subscribe_date: "2026-07-16",
      }, {
        security_id: "245902.SH",
        sec_short_name: "26广越10",
        sec_full_name: "广州越秀集团股份有限公司2026年面向专业投资者公开发行公司债券（第五期）",
        issuer_full_name: "广州越秀集团股份有限公司",
        bond_issue_tenor: "10Y",
        plan_issue_amount: 75000,
        subscribe_rate: "1.900000 ~ 2.900000",
        subscribe_date: "2026-07-16",
      }] };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "广州越秀集团股份有限公司" }];
    } else {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [],
              projects: [{
                id: "project-yuexiu-prior",
                shortName: "26广越07/08",
                shortNames: ["26广越07", "26广越08"],
                issuerName: "广州越秀集团股份有限公司",
                tranches: [{
                  shortName: "26广越07",
                  durationText: "10Y",
                  issueScale: 9,
                  inquiryLow: 1.2,
                  inquiryHigh: 2.2,
                }, {
                  shortName: "26广越08",
                  durationText: "10Y",
                  issueScale: 9,
                  inquiryLow: 1.7,
                  inquiryHigh: 2.7,
                }],
              }],
            }),
          };
        },
      };
    },
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%B9%BF%E8%B6%8A09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.diagnostic.dmMatched, true);
    assert.equal(payload.issueGroup.source, "dm");
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.shortName), ["26广越09", "26广越10"]);
    assert.ok(payload.issueGroup.tranches.every((item) => item.source === "dm"));
    assert.ok(payload.issueGroup.tranches.every((item) => item.status === "unknown"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM current tranches remain authoritative when a cloud project contains stale tranches", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "245901.SH",
        sec_short_name: "26ACME09",
        sec_full_name: "ACME 2026 corporate bond issue 5",
        issuer_name: "ACME Group Co Ltd",
        bond_matu: "2Y",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = { list: [{
        security_id: "245901.SH",
        sec_short_name: "26ACME09",
        sec_full_name: "ACME 2026 corporate bond issue 5",
        issuer_full_name: "ACME Group Co Ltd",
        bond_issue_tenor: "2Y",
        plan_issue_amount: 75000,
        subscribe_rate: "1.200000 ~ 2.200000",
        subscribe_date: "2026-07-16",
      }, {
        security_id: "",
        sec_short_name: "26ACME10",
        sec_full_name: "ACME 2026 corporate bond issue 5",
        issuer_full_name: "ACME Group Co Ltd",
        bond_issue_tenor: "10Y",
        plan_issue_amount: 75000,
        subscribe_rate: "1.900000 ~ 2.900000",
        subscribe_date: "2026-07-16",
      }] };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "ACME Group Co Ltd" }];
    } else {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [],
              projects: [{
                id: "polluted-current-project",
                shortName: "26ACME07/08/09/10",
                shortNames: ["26ACME07", "26ACME08", "26ACME09", "26ACME10"],
                issuerName: "ACME Group Co Ltd",
                tranches: [
                  { shortName: "26ACME07", durationText: "10Y", issueScale: 9, inquiryLow: 1.2, inquiryHigh: 2.2 },
                  { shortName: "26ACME08", durationText: "10Y", issueScale: 9, inquiryLow: 1.7, inquiryHigh: 2.7 },
                  { shortName: "26ACME09", durationText: "2Y", issueScale: 7.5, inquiryLow: 1.2, inquiryHigh: 2.2 },
                  { shortName: "26ACME10", securityCode: "245902.SH", durationText: "10Y", issueScale: 7.5, inquiryLow: 1.9, inquiryHigh: 2.9 },
                ],
              }],
            }),
          };
        },
      };
    },
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26ACME09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.diagnostic.dmMatched, true);
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.shortName), ["26ACME09", "26ACME10"]);
    assert.equal(payload.issueGroup.tranches.some((item) => ["26ACME07", "26ACME08"].includes(item.shortName)), false);
    assert.equal(payload.issueGroup.tranches[1].securityId, ""); // unverified cloud sibling may not supply a code
    assert.ok(payload.issueGroup.tranches.every((item) => item.status === "unknown"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup expands a base MTN short name and discovers equal A/B tranches", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/info")) {
      assert.deepEqual(request.secShortNameList, [
        "26广州产投MTN003",
        "26广州产投MTN003A",
        "26广州产投MTN003B",
      ]);
      data = [
        {
          security_id: "102682631.IB",
          sec_short_name: "26广州产投MTN003A",
          issuer_name: "广州产业投资控股集团有限公司",
          bond_matu: "3Y",
          subject_rating: "AAA",
          rating_agency: "中诚信国际",
          implied_rating: "AAA",
        },
        {
          security_id: "102682632.IB",
          sec_short_name: "26广州产投MTN003B",
          issuer_name: "广州产业投资控股集团有限公司",
          bond_matu: "5Y",
          subject_rating: "AAA",
          rating_agency: "中诚信国际",
          implied_rating: "AAA",
        },
      ];
    } else if (url.includes("/bond/primary/data")) {
      data = { list: [] };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "广州产业投资控股集团有限公司" }];
    } else {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%B9%BF%E5%B7%9E%E4%BA%A7%E6%8A%95MTN003", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.shortName), [
      "26广州产投MTN003A",
      "26广州产投MTN003B",
    ]);
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.tenor), ["3Y", "5Y"]);
    assert.equal(payload.issueGroup.tranches.every((item) => item.status !== "reallocated"), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup groups green MTN A/B tranches with issuer alias short-name variants", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "102682501.IB",
        sec_short_name: "26YUEXIUXINENGYUANMTN001A(GREEN)",
        sec_full_name: "Yuexiu new energy 2026 MTN tranche A",
        issuer_name: "Yuexiu New Energy Investment Co Ltd",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [
          {
            security_id: "102682502.IB",
            sec_short_name: "26YUEXIUXINENGMTN001B(GREEN)",
            sec_full_name: "Yuexiu new energy 2026 MTN tranche B",
            issuer_full_name: "Yuexiu New Energy Investment Co Ltd",
            bond_issue_tenor: "7Y",
            plan_issue_amount: 50000,
            subscribe_rate: "2.000000 ~ 2.600000",
            subscribe_date: "2026-07-08",
          },
          {
            security_id: "102682501.IB",
            sec_short_name: "26YUEXIUXINENGYUANMTN001A(GREEN)",
            sec_full_name: "Yuexiu new energy 2026 MTN tranche A",
            issuer_full_name: "Yuexiu New Energy Investment Co Ltd",
            bond_issue_tenor: "5Y",
            plan_issue_amount: 30000,
            subscribe_rate: "1.800000 ~ 2.110000",
            subscribe_date: "2026-07-08",
          },
        ],
      };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "Yuexiu New Energy Investment Co Ltd" }];
    } else {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26YUEXIUXINENGYUANMTN001A(GREEN)", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const payload = await response.json();
    assert.equal(payload.issueGroup.source, "dm");
    assert.equal(payload.issueGroup.tranches.length, 2);
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.shortName), [
      "26YUEXIUXINENGYUANMTN001A(GREEN)",
      "26YUEXIUXINENGMTN001B(GREEN)",
    ]);
    assert.equal(payload.issueGroup.tranches[0].isQueriedInput, true);
    assert.equal(payload.issueGroup.tranches[1].tenor, "7Y");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup ignores unrelated same-serial primary rows when resolving issuer aliases", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const primaryRequests = [];
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "102682599.IB",
        sec_short_name: "26LIYANGMTN001A(GREEN)",
        issuer_name: "Liyang City Investment Co Ltd",
      }];
    } else if (url.includes("/bond/primary/data")) {
      primaryRequests.push(request);
      data = {
        list: request.issuerFullName ? [] : [
          {
            security_id: "102682599.IB",
            sec_short_name: "26LIYANGMTN001",
            issuer_full_name: "Liyang City Investment Co Ltd",
            bond_issue_tenor: "3Y",
            plan_issue_amount: 80000,
            subscribe_rate: "1.400000 ~ 2.400000",
            subscribe_date: "2026-07-08",
          },
          {
            security_id: "102682598.IB",
            sec_short_name: "26XININGMTN001",
            issuer_full_name: "Xining Urban Development Co Ltd",
            bond_issue_tenor: "2Y",
            plan_issue_amount: 50000,
            subscribe_rate: "2.000000 ~ 3.500000",
            subscribe_date: "2026-07-08",
          },
          {
            security_id: "102682501.IB",
            sec_short_name: "26YUEXIUXINENGYUANMTN001A(GREEN)",
            sec_full_name: "Yuexiu new energy 2026 MTN tranche A",
            issuer_full_name: "Yuexiu New Energy Investment Co Ltd",
            bond_issue_tenor: "5Y",
            plan_issue_amount: 30000,
            subscribe_rate: "1.800000 ~ 2.110000",
            subscribe_date: "2026-07-08",
          },
          {
            security_id: "102682502.IB",
            sec_short_name: "26YUEXIUXINENGYUANMTN001B(GREEN)",
            sec_full_name: "Yuexiu new energy 2026 MTN tranche B",
            issuer_full_name: "Yuexiu New Energy Investment Co Ltd",
            bond_issue_tenor: "7Y",
            plan_issue_amount: 50000,
            subscribe_rate: "2.000000 ~ 2.600000",
            subscribe_date: "2026-07-08",
          },
        ],
      };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "Yuexiu New Energy Investment Co Ltd" }];
    } else {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26YUEXIUXINENGMTN001A", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(primaryRequests[0].issuerFullName, undefined);
    assert.equal(payload.normalized.shortName, "26YUEXIUXINENGYUANMTN001A(GREEN)");
    assert.equal(payload.normalized.issuerName, "Yuexiu New Energy Investment Co Ltd");
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.shortName), [
      "26YUEXIUXINENGYUANMTN001A(GREEN)",
      "26YUEXIUXINENGYUANMTN001B(GREEN)",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup keeps Chinese green MTN A/B tranches away from unrelated same-serial rows", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url, init) => {
    const request = init?.body ? JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret)) : {};
    let data;
    if (url.includes("/bond/basic-info/info")) {
      assert.deepEqual(request.secShortNameList, ["26越秀新能MTN001A"]);
      data = [{
        security_id: "102682599.IB",
        sec_short_name: "26溧阳城投MTN001",
        issuer_name: "溧阳市城市建设发展集团有限公司",
      }];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [
          {
            security_id: "102682599.IB",
            sec_short_name: "26溧阳城投MTN001",
            issuer_full_name: "溧阳市城市建设发展集团有限公司",
            bond_issue_tenor: "3Y",
            plan_issue_amount: 80000,
            subscribe_rate: "1.400000 ~ 2.400000",
            subscribe_date: "2026-07-08",
          },
          {
            security_id: "102682598.IB",
            sec_short_name: "26西宁城发MTN001",
            issuer_full_name: "西宁城市发展投资有限公司",
            bond_issue_tenor: "2Y",
            plan_issue_amount: 50000,
            subscribe_rate: "2.000000 ~ 3.500000",
            subscribe_date: "2026-07-08",
          },
          {
            security_id: "102682502.IB",
            sec_short_name: "26越秀新能源MTN001B(绿色)",
            sec_full_name: "广州越秀新能源投资有限公司2026年度第一期绿色中期票据品种二",
            issuer_full_name: "广州越秀新能源投资有限公司",
            bond_issue_tenor: "7Y",
            plan_issue_amount: 50000,
            subscribe_rate: "2.000000 ~ 2.600000",
            subscribe_date: "2026-07-08",
          },
          {
            security_id: "102682501.IB",
            sec_short_name: "26越秀新能MTN001A(绿色)",
            sec_full_name: "广州越秀新能源投资有限公司2026年度第一期绿色中期票据品种一",
            issuer_full_name: "广州越秀新能源投资有限公司",
            bond_issue_tenor: "5Y",
            plan_issue_amount: 30000,
            subscribe_rate: "1.800000 ~ 2.110000",
            subscribe_date: "2026-07-08",
          },
        ],
      };
    } else if (url.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "广州越秀新能源投资有限公司" }];
    } else {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E8%B6%8A%E7%A7%80%E6%96%B0%E8%83%BDMTN001A", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.normalized.shortName, "26越秀新能MTN001A(绿色)");
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.shortName), [
      "26越秀新能MTN001A(绿色)",
      "26越秀新能源MTN001B(绿色)",
    ]);
    assert.ok(!payload.issueGroup.tranches.some((item) => /溧阳|西宁/.test(item.shortName)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup does not build a cross-issuer group from a bare same serial match", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    const data = url.includes("/bond/primary/data")
      ? {
          list: [
            {
              security_id: "102682599.IB",
              sec_short_name: "26LIYANGMTN001",
              issuer_full_name: "Liyang City Investment Co Ltd",
              bond_issue_tenor: "3Y",
              subscribe_rate: "1.400000 ~ 2.400000",
            },
            {
              security_id: "102682598.IB",
              sec_short_name: "26XININGMTN001",
              issuer_full_name: "Xining Urban Development Co Ltd",
              bond_issue_tenor: "2Y",
              subscribe_rate: "2.000000 ~ 3.500000",
            },
          ],
        }
      : [];
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26YUEXIUXINENGMTN001A", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, false);
    assert.equal(payload.noResult, true);
    assert.equal(payload.issueGroup, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup collapses a cancelled record into the active reissue", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const query = "26南海控股MTN002";
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [
          {
            security_id: "102682991.IB",
            sec_short_name: "26南海控股MTN002(取消发行)",
            issuer_full_name: "广东南海控股集团有限公司",
            bond_issue_tenor: "5Y",
            plan_issue_amount: 200000,
            subscribe_rate: "1.500000 ~ 2.100000",
            subscribe_date: "2026-08-05",
            issue_status_desc: "取消发行",
          },
          {
            security_id: "102682992.IB",
            sec_short_name: "26南海控股MTN002",
            issuer_full_name: "广东南海控股集团有限公司",
            bond_issue_tenor: "5Y",
            plan_issue_amount: 200000,
            subscribe_rate: "1.700000 ~ 2.300000",
            subscribe_date: "2026-08-05",
            issue_status_desc: "待发行",
          },
        ],
      };
    } else if (url.includes("/company/basic-info/info")) {
      assert.deepEqual(request.comFullNameList, ["广东南海控股集团有限公司"]);
      data = [{ com_full_name: "广东南海控股集团有限公司" }];
    } else if (url.includes("/bond/basic-info/outstanding-bonds")) {
      data = { list: [] };
    } else {
      data = [];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request(`http://127.0.0.1:8788/api/dm/lookup?shortName=${encodeURIComponent(query)}`, {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.normalized.shortName, "26南海控股MTN002");
    assert.equal(payload.normalized.securityId, "102682992.IB");
    assert.equal(payload.normalized.inquiryRange, "1.7-2.3");
    assert.equal(payload.normalized.subscribeDate, "2026-08-05");
    assert.equal(payload.issueGroup, null);
    assert.equal(payload.diagnostic.issueGroup.found, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup reads documented guarantor fields and enriches guarantor ratings", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = [];
    if (String(url).includes("/bond/basic-info/info")) {
      data = [{
        security_id: "524999.SZ",
        sec_short_name: "26广越G2",
        sec_full_name: "广州越秀产业投资有限公司2026年面向专业投资者公开发行公司债券(第二期)",
        issuer_name: "广州越秀产业投资有限公司",
        guarantor: "广州越秀集团股份有限公司、广州越秀资本控股集团股份有限公司",
        bond_matu: "5Y",
      }];
    } else if (String(url).includes("/bond/primary/data")) {
      data = { list: [{
        security_id: "524999.SZ",
        sec_short_name: "26广越G2",
        issuer_full_name: "广州越秀产业投资有限公司",
        bond_issue_tenor: "5Y",
        plan_issue_amount: 50000,
        subscribe_rate: "1.4-2.4",
        gura_name: "广州越秀集团股份有限公司；广州越秀资本控股集团股份有限公司",
        unde_name: "中信证券",
      }] };
    } else if (String(url).includes("/company/basic-info/info")) {
      data = [{ com_full_name: "广州越秀产业投资有限公司" }];
    } else if (String(url).includes("/company/rating/data")) {
      const names = request.comChiNameList || [];
      data = names.includes("广州越秀集团股份有限公司")
        ? [
            { com_chi_name: "广州越秀集团股份有限公司", rating_date: "2026-08-01", rating: "AAA", rating_institution_short_name: "中诚信评级", data_source: "中诚信评级" },
            { com_chi_name: "广州越秀资本控股集团股份有限公司", rating_date: "2026-08-01", rating: "AAA", rating_institution_short_name: "联合资信评估股份有限公司", data_source: "联合资信评估股份有限公司" },
          ]
        : [];
    } else if (String(url).includes("/bond/basic-info/outstanding-bonds")) {
      data = [];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%B9%BF%E8%B6%8AG2", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.normalized.guaranteeInfo.source, "dm-primary");
    assert.equal(payload.normalized.guaranteeInfo.method, "不可撤销连带责任保证担保");
    assert.deepEqual(payload.normalized.guaranteeInfo.guarantors.map((item) => ({
      name: item.name,
      subjectRating: item.subjectRating,
      ratingAgency: item.ratingAgency,
    })), [
      { name: "广州越秀集团股份有限公司", subjectRating: "AAA", ratingAgency: "中诚信国际" },
      { name: "广州越秀资本控股集团股份有限公司", subjectRating: "AAA", ratingAgency: "联合资信" },
    ]);
    assert.equal(payload.diagnostic.guarantee.conflict, false);
    assert.equal(payload.diagnostic.guarantee.ratedGuarantorCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup preserves a documented exchange reallocation from D1", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    const data = url.includes("/bond/primary/data") ? { list: [] } : [];
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [],
              projects: [{
                id: "project-acme",
                shortName: "26ACME01/02",
                shortNames: ["26ACME01", "26ACME02"],
                issuerName: "ACME Group Co Ltd",
                cutoffAt: "2026-06-27T18:00",
                venue: "Exchange",
                leadUnderwriter: "Lead Bank",
                resultConfirmed: true,
                tranches: [
                  { shortName: "26ACME01", durationText: "3Y", fullName: "ACME 2026 issue 1", status: "reallocated", reallocationTargetShortName: "26ACME02" },
                  { shortName: "26ACME02", durationText: "5Y", fullName: "ACME 2026 issue 1", securityCode: "260002.SH", issueScale: 5, winningRate: 2.6 },
                ],
              }],
            }),
          };
        },
      };
    },
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26ACME01", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.diagnostic.dmMatched, false);
    assert.equal(payload.issueGroup.source, "cloud-db");
    assert.equal(payload.issueGroup.tranches.length, 2);
    assert.equal(payload.issueGroup.tranches[0].shortName, "26ACME01");
    assert.equal(payload.issueGroup.tranches[0].status, "reallocated");
    assert.equal(payload.issueGroup.tranches[0].isQueriedInput, true);
    assert.equal(payload.issueGroup.tranches[0].reallocationTargetShortName, "26ACME02");
    assert.equal(payload.issueGroup.tranches[0].reallocationTargetSecurityId, "260002.SH");
    assert.match(payload.issueGroup.tranches[0].statusReason, /已全部回拨至26ACME02/);
    assert.equal(payload.issueGroup.tranches[1].status, "issued");
    assert.equal(payload.issueGroup.tranches[1].actualScale, 5);
    assert.equal(payload.diagnostic.issueGroup.statuses[0].status, "reallocated");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup uses prior short-name family only to identify the cloud issuer", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    const data = url.includes("/bond/primary/data") ? { list: [] } : [];
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [{
                legalName: "广州越秀集团股份有限公司",
                linkedBranch: "广州分行",
                subjectRating: "AAA",
                ratingAgency: "中诚信国际",
                hiddenRating: "AAA-",
              }],
              projects: [{
                id: "project-yuexiu",
                shortName: "26广越07/08",
                shortNames: ["26广越07", "26广越08"],
                issuerName: "广州越秀集团股份有限公司",
                venue: "银行间",
                leadUnderwriter: "中信证券",
                tranches: [
                  { shortName: "26广越07", durationText: "10Y", issueScale: 9, inquiryLow: 1.2, inquiryHigh: 2.2 },
                  { shortName: "26广越08", durationText: "10Y", issueScale: 9, inquiryLow: 1.7, inquiryHigh: 2.7 },
                ],
              }, {
                id: "project-unrelated",
                shortName: "26黑龙江09",
                issuerName: "黑龙江省人民政府",
                tranches: [{ shortName: "26黑龙江09", durationText: "5Y", issueScale: 8.8203 }],
              }],
            }),
          };
        },
      };
    },
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%B9%BF%E8%B6%8A09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.noDmBondResult, true);
    assert.equal(payload.diagnostic.dmMatched, false);
    assert.equal(payload.issueGroup, null);
    assert.equal(payload.normalized.shortName, "26广越09");
    assert.equal(payload.normalized.issuerName, "广州越秀集团股份有限公司");
    assert.equal(payload.normalized.subjectRating, "AAA");
    assert.equal(payload.normalized.ratingAgency, "中诚信国际");
    assert.equal(payload.normalized.impliedRating, "AAA-");
    assert.equal(payload.normalized.fieldSource.issuerName, "issuer-db");
    assert.deepEqual(payload.normalized.ratingSource, {
      subjectRating: "issuer-db",
      ratingAgency: "issuer-db",
      impliedRating: "issuer-db",
    });
    assert.equal(payload.diagnostic.issuerIdentity.issuerName, "广州越秀集团股份有限公司");
    assert.equal(payload.diagnostic.issuerIdentity.matchType, "same-short-name-family");
    assert.equal(payload.diagnostic.issuerIdentity.confidence, 90);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM no-bond fallback returns selectable outstanding bonds from the matched cloud issuer", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuerName = "广东粤海水务环境控股集团股份有限公司";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    calls.push({ url, request });
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [];
    } else if (url.includes("/bond/primary/data")) {
      data = { list: [] };
    } else if (url.includes("/bond/basic-info/outstanding-bonds")) {
      assert.equal(request.issuerFullName, issuerName);
      data = {
        list: [
          {
            security_id: "102681901.IB",
            sec_short_name: "26佛水环境MTN001(绿色)",
            issuer_name: issuerName,
            bond_issue_tenor: "3Y",
          },
          {
            security_id: "102681902.IB",
            sec_short_name: "26佛水环境MTN002(绿色)",
            issuer_name: issuerName,
            bond_issue_tenor: "5Y",
          },
        ],
      };
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [{
                legalName: issuerName,
                linkedBranch: "广州分行",
                subjectRating: "AAA",
                ratingAgency: "中诚信国际",
              }],
              projects: [{
                id: "project-foshan-water",
                shortName: "26佛水环境GN002",
                issuerName,
                tranches: [{ shortName: "26佛水环境GN002", durationText: "3Y" }],
              }],
            }),
          };
        },
      };
    },
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E4%BD%9B%E6%B0%B4%E7%8E%AF%E5%A2%83GN002", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.noDmBondResult, true);
    assert.equal(payload.normalized.issuerName, issuerName);
    assert.deepEqual(
      new Set(payload.suggestions.map((item) => item.shortName)),
      new Set(["26佛水环境MTN001(绿色)", "26佛水环境MTN002(绿色)"]),
    );
    assert.ok(payload.suggestions.every((item) => /同发行人/.test(item.matchReason)));
    assert.ok(payload.suggestions.every((item) => item.score >= 78));
    assert.equal(payload.diagnostic.nearMatches.issuerName, issuerName);
    assert.ok(payload.diagnostic.nearMatches.sources.some((item) => item.name === "outstandingBondsByIssuer" && item.rowCount === 2));
    assert.equal(calls.filter((call) => call.url.includes("/bond/basic-info/outstanding-bonds")).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM no-result lookup never borrows ratings from an unrelated historical project", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    const data = url.includes("/bond/primary/data") ? { list: [] } : [];
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [],
              projects: [{
                shortName: "26溧阳城投MTN001",
                issuerName: "溧阳市城市建设发展集团有限公司",
                subjectRating: "AA+",
                ratingAgency: "中诚信国际",
                hiddenRating: "AA",
              }],
            }),
          };
        },
      };
    },
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%B9%BF%E8%B6%8A09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, false);
    assert.equal(payload.noResult, true);
    assert.equal(payload.normalized, null);
    assert.equal(payload.issueGroup, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup points A/B reallocated tranches to the final issued MTN tranche", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    const data = url.includes("/bond/primary/data") ? { list: [] } : [];
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = {
    prepare(sql) {
      if (/FROM user_app_state\b/i.test(sql)) throw new Error("D1_ERROR: no such table: user_app_state: SQLITE_ERROR");
      assert.match(sql, /SELECT data, updated_at FROM app_state/);
      return {
        bind() { return this; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [],
              projects: [{
                id: "project-jinchuan",
                shortName: "26金川MTN001A/B",
                shortNames: ["26金川MTN001", "26金川MTN001A", "26金川MTN001B"],
                issuerName: "金川集团股份有限公司",
                resultConfirmed: true,
                tranches: [
                  { shortName: "26金川MTN001", durationText: "5Y", securityCode: "102681001.IB", issueScale: 10, winningRate: 1.96 },
                  { shortName: "26金川MTN001A", durationText: "3Y", status: "reallocated", reallocationTargetShortName: "26金川MTN001" },
                  { shortName: "26金川MTN001B", durationText: "5Y", status: "reallocated", reallocationTargetShortName: "26金川MTN001" },
                ],
              }],
            }),
          };
        },
      };
    },
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E9%87%91%E5%B7%9DMTN001A", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.issueGroup.tranches.map((item) => item.shortName), ["26金川MTN001", "26金川MTN001A", "26金川MTN001B"]);
    assert.equal(payload.issueGroup.tranches[0].status, "issued");
    assert.equal(payload.issueGroup.tranches[1].status, "reallocated");
    assert.equal(payload.issueGroup.tranches[1].isQueriedInput, true);
    assert.equal(payload.issueGroup.tranches[1].reallocationTargetShortName, "26金川MTN001");
    assert.equal(payload.issueGroup.tranches[1].reallocationTargetSecurityId, "102681001.IB");
    assert.match(payload.issueGroup.tranches[1].statusReason, /已全部回拨至26金川MTN001/);
    assert.equal(payload.issueGroup.tranches[2].status, "reallocated");
    assert.equal(payload.issueGroup.tranches[2].reallocationTargetShortName, "26金川MTN001");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup matches primary cross-market aliases before normalization", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data;
    if (url.includes("/bond/basic-info/info")) {
      assert.deepEqual(request.secShortNameList, ["26ALIAS07"]);
      data = [];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [
          {
            security_id: "999999.IB",
            sec_short_name: "26WRONG01",
            issuer_full_name: "Wrong Issuer",
            subscribe_rate: "9.000000 ~ 9.100000",
          },
          {
            security_id: "2600007.IB",
            sec_short_name: "26MAIN07",
            cros_mar_bond: "26ALIAS07(123456.SH),MAIN2607(654321.SZ),26MAIN07(2600007.BJ)",
            issuer_full_name: "Target Issuer",
            bond_issue_tenor: "10Y",
            plan_issue_amount: 20000,
            subscribe_rate: "1.800000 ~ 2.100000",
            unde_name: "Target Bank",
          },
        ],
      };
    } else if (url.includes("/company/basic-info/info")) {
      assert.deepEqual(request.comFullNameList, ["Target Issuer"]);
      data = [{ com_full_name: "Target Issuer" }];
    } else if (url.includes("/bond/basic-info/outstanding-bonds")) {
      assert.equal(request.issuerFullName, "Target Issuer");
      data = { list: [] };
    } else {
      throw new Error(`unexpected DM path: ${url}`);
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26ALIAS07&startDate=2026-06-12&endDate=2026-07-11", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.identityError, "");
    assert.equal(payload.normalized.securityId, "2600007.IB");
    assert.equal(payload.normalized.shortName, "26MAIN07");
    assert.equal(payload.normalized.issuerName, "Target Issuer");
    assert.equal(payload.normalized.issueScaleYi, 2);
    assert.equal(payload.normalized.inquiryRange, "1.8-2.1");
    assert.equal(payload.raw.primaryData.list.length, 2);
    assert.ok(payload.fieldCandidates.some((item) => item.key === "subscribe_rate" && item.value === "1.800000 ~ 2.100000"));
    assert.ok(!payload.fieldCandidates.some((item) => item.value === "9.000000 ~ 9.100000"));
    assert.equal(calls.length, 8);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup does not fall back to the first primary row when no row matches", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [{
          security_id: "999999.IB",
          sec_short_name: "26WRONG01",
          issuer_full_name: "Wrong Issuer",
          subscribe_rate: "9.000000 ~ 9.100000",
        }],
      };
    } else {
      throw new Error("company lookup should not run without a matched issuer");
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26MISSING&startDate=2026-06-12&endDate=2026-07-11", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, false);
    assert.equal(payload.noResult, true);
    assert.equal(payload.error, "未查询到匹配债券");
    assert.equal(payload.normalized, null);
    assert.deepEqual(payload.fieldCandidates, []);
    assert.equal(payload.raw.primaryData.list[0].sec_short_name, "26WRONG01");
    assert.equal(payload.diagnostic.noResult.rawPrimaryRows, 1);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM no-result response includes close short-name suggestions", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url) => {
    let data;
    if (url.includes("/bond/basic-info/info")) {
      data = [];
    } else if (url.includes("/bond/primary/data")) {
      data = {
        list: [
          {
            security_id: "012689999.IB",
            sec_short_name: "26MISSNG",
            issuer_full_name: "Missing Letter Issuer",
            bond_issue_tenor: "270D",
            plan_issue_amount: 30000,
            subscribe_rate: "1.200000 ~ 1.800000",
            subscribe_date: 1782662400000,
          },
          {
            security_id: "012680000.IB",
            sec_short_name: "18UNRELATED",
            issuer_full_name: "Unrelated Issuer",
          },
        ],
      };
    } else {
      throw new Error("company lookup should not run without a matched issuer");
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26MISSING&startDate=2026-06-12&endDate=2026-07-11", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, false);
    assert.equal(payload.noResult, true);
    assert.equal(payload.suggestions.length, 1);
    assert.equal(payload.suggestions[0].shortName, "26MISSNG");
    assert.equal(payload.suggestions[0].issuerName, "Missing Letter Issuer");
    assert.equal(payload.suggestions[0].issueScaleYi, 3);
    assert.equal(payload.suggestions[0].inquiryRange, "1.2-1.8");
    assert.match(payload.suggestions[0].matchReason, /简称/);
    assert.ok(payload.suggestions[0].score >= 80);
    assert.equal(payload.diagnostic.noResult.suggestionCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM no-result suggestions prefer same issuer alias over unrelated same issue number", () => {
  const suggestions = __test__.closestDmLookupSuggestions({
    shortName: "26广越09",
    rows: [
      {
        security_id: "809370.IB",
        sec_short_name: "26黑龙江09",
        issuer_full_name: "黑龙江省人民政府",
        bond_issue_tenor: "5Y",
        plan_issue_amount: 882030,
      },
      {
        security_id: "260659.SH",
        sec_short_name: "26安徽债59",
        issuer_full_name: "安徽省人民政府",
        bond_issue_tenor: "10Y",
        plan_issue_amount: 46400,
      },
      {
        security_id: "260608.SH",
        sec_short_name: "26广越08",
        issuer_full_name: "广州越秀集团股份有限公司",
        bond_issue_tenor: "10Y",
        plan_issue_amount: 90000,
        subscribe_rate: "1.700000 ~ 2.700000",
      },
      {
        security_id: "260610.SH",
        sec_short_name: "26广越10",
        issuer_full_name: "广州越秀集团股份有限公司",
        bond_issue_tenor: "5Y",
        plan_issue_amount: 60000,
      },
    ],
  });

  assert.deepEqual(suggestions.map((item) => item.shortName), ["26广越08", "26广越10"]);
  assert.ok(suggestions.every((item) => /同主体简称/.test(item.matchReason)));
  assert.ok(!suggestions.some((item) => /黑龙江|安徽/.test(item.shortName)));
});

test("DM lookup still accepts direct encrypted string responses", () => {
  const secret = "1234567890abcdef";
  const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data: { ok: true } }), secret);
  assert.equal(__test__.extractDmEncryptedPayload(encrypted), encrypted);
});

test("DM lookup unwraps double-encoded encrypted response payloads", () => {
  const secret = "1234567890abcdef";
  const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data: { ok: true } }), secret);
  const content = { data: JSON.stringify(encrypted) };
  assert.equal(__test__.extractDmEncryptedPayload(content), encrypted);
  assert.equal(JSON.parse(__test__.decryptDmPayload(encrypted, secret)).data.ok, true);
});

test("DM lookup reports diagnostics for unencrypted upstream responses", () => {
  assert.throws(
    () => __test__.decryptDmPayload("这不是密文", "1234567890abcdef", { text: '{"data":"这不是密文"}', content: { data: "这不是密文" } }),
    (error) => {
      assert.match(error.message, /not encrypted/);
      assert.equal(error.diagnostic.responseShape, "object(data)");
      assert.match(error.diagnostic.extractedPayloadPreview, /不是密文/);
      return true;
    },
  );
});

test("DM primary default window stays within the 30 calendar day limit", () => {
  const window = __test__.resolvePrimaryWindow("", "");
  const start = Date.parse(`${window.startDate}T00:00:00Z`);
  const end = Date.parse(`${window.endDate}T00:00:00Z`);
  const inclusiveDays = Math.floor((end - start) / 86400000) + 1;
  assert.ok(inclusiveDays <= 30);
});

function hexToBytes(hex) {
  return new Uint8Array(hex.match(/.{2}/g).map((part) => parseInt(part, 16)));
}

function valuationCandidate(shortName, years, rate, profile) {
  return {
    shortName,
    securityId: `${shortName}.IB`,
    durationText: `${years.toFixed(2)}Y`,
    years,
    profile,
    valuation: {
      rate,
      source: "中债行权估值",
      reliability: "推荐度推荐",
      valuationDate: "2026-06-26",
    },
  };
}


test("implied rating skips numeric risk metrics and keeps a later valid rating", () => {
  const result = __test__.normalizeDmLookup({
    shortName: "26测试SCP001", securityId: "012681111.IB", fullName: "",
    basic: { rows: [{ security_id: "012681111.IB", sec_short_name: "26测试SCP001",
      cb_implied_default_rate: 7.173443, implied_tenor: 7.173443, cb_implied_rating: "AA+" }] },
    primary: [], company: [],
  });
  assert.equal(result.impliedRating, "AA+");
});

test("numeric implied values remain missing instead of becoming a rating", () => {
  for (const value of [7.173443, "7.173443", "7.173443%", "--"]) {
    const result = __test__.normalizeDmLookup({
      shortName: "26测试SCP001", securityId: "012681111.IB", fullName: "",
      basic: { rows: [{ security_id: "012681111.IB", sec_short_name: "26测试SCP001",
        implied_rating: value, subject_rating: "AAA" }] }, primary: [], company: [],
    });
    assert.equal(result.impliedRating, "");
    assert.equal(result.subjectRating, "AAA");
  }
});


test("compatible implied fields use an explicit contract and ChinaBond priority", () => {
  for (const fields of [
    { implied_rating_note: "AAA", implied_score: "AAA", cs_implied_rating: "AA", cb_implied_rating: "AA+" },
    { cbImpliedRating: "AA+", csImpliedRating: "AAA", impliedRating: "AAA" },
  ]) {
    const result = __test__.normalizeDmLookup({ shortName: "26测试SCP001", basic: { rows: [fields] } });
    assert.equal(result.impliedRating, "AA+");
  }
  const invalid = __test__.normalizeDmLookup({ basic: { rows: [{ implied_rating_note: "AAA", implied_score: "AA+" }] } });
  assert.equal(invalid.impliedRating, "");
});

test("lookup response does not recycle unfiltered dedicated ratings or default rates", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  try {
    for (const valid of [true, false]) {
      globalThis.fetch = async (url) => {
        let data = [];
        if (url.includes("/bond/basic-info/info")) {
          data = [{ security_id: "012681111.IB", sec_short_name: "26测试SCP001", issuer_name: "测试公司",
            subject_rating: "AAA", rating_agency: "中诚信国际", cb_implied_default_rate: 7.173443,
            implied_rating_description: "AAA", implied_rating: 7.173443 }];
        } else if (url.includes("/bond/analysis/implied-rating")) {
          data = [
            { security_id: "999999999.IB", rating_date: "2026-09-08", cb_implied_rating: "AAA" },
            { security_id: "012681111.IB", rating_date: "2026-09-09", cb_implied_rating: "AAA" },
            ...(valid ? [{ security_id: "012681111.IB", rating_date: "2026-09-08", cb_implied_rating: "AA+", cs_implied_rating: "AA" }] : []),
          ];
        } else if (url.includes("/bond/default-rate/data")) {
          data = [{ security_id: "012681111.IB", rating_date: "2026-09-08", cb_implied_default_rate: 7.173443 }];
        }
        const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
        return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
      };
      const response = await onRequestGet({
        env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
        request: new Request("http://localhost/api/dm/lookup?shortName=26测试SCP001&endDate=2026-09-08", { headers: { Authorization: "Bearer pw" } }),
      });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.equal(payload.normalized.impliedRating, valid ? "AA+" : "");
      if (valid) {
        assert.equal(payload.normalized.impliedRatingBasis, "中债");
        assert.equal(payload.normalized.impliedRatingAsOf, "2026-09-08");
        assert.equal(payload.normalized.ratingSource.impliedRating, "dm-rating-api");
      }
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("basic-only lookup converts issuance units and recovers whole-day tenors without inventing inquiry", () => {
  const normalize = (row) => __test__.normalizeDmLookup({ shortName: "26南电MTN004", basic: { rows: [row] }, primary: { rows: [] }, company: { rows: [] } });
  const actual = normalize({ actu_iss_amut: 600000, bond_matu: "4.986301" });
  assert.equal(actual.issueScaleYi, 60);
  assert.equal(actual.durationText, "1820D");
  assert.equal(actual.inquiryRange, "");
  assert.equal(normalize({ new_size: 600000 }).issueScaleYi, null);
  assert.equal(normalize({ bond_matu: "1820", bond_matu_unit_par: "天" }).durationText, "1820D");
  assert.equal(normalize({ bond_matu: "5" }).durationText, "5Y");
  assert.equal(normalize({ bond_matu: "3+2Y" }).durationText, "3+2Y");
});

test("historical bonds outside the primary window are queried around their issuance date", () => {
  const window = { startDate: "2026-08-26", endDate: "2026-09-24" };
  assert.deepEqual(__test__.historicalPrimaryWindow({ issStartDate: "2026-07-24" }, window), { startDate: "2026-07-10", endDate: "2026-07-25" });
  assert.equal(__test__.historicalPrimaryWindow({ issStartDate: "2026-09-01" }, window), null);
  assert.equal(__test__.historicalPrimaryWindow({}, window), null);
});

test("lookup retries a missed historical issue and uses only its own subscription range", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const windows = [];
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = [];
    if (url.includes("/bond/basic-info/info")) data = [{ securityId: "102600004.IB", secShortName: "26测试MTN004", issStartDate: "2026-07-24", actuIssAmut: 600000, bondMatu: 4.986301 }];
    if (url.includes("/bond/primary/data")) {
      windows.push(request);
      data = { list: request.startDate === "2026-07-10"
        ? [{ securityId: "102600004.IB", secShortName: "26测试MTN004", bondIssueTenor: "1820D", planIssueAmount: 600000, subscribeRate: "1.2 ~ 1.8" }]
        : [{ securityId: "102600006.IB", secShortName: "26测试MTN006", subscribeRate: "9 ~ 10" }] };
    }
    return new Response(JSON.stringify({ data: __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret) }), { status: 200 });
  };
  try {
    const response = await onRequestGet({ env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret }, request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26测试MTN004&startDate=2026-08-26&endDate=2026-09-24", { headers: { Authorization: "Bearer pw" } }) });
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(windows.length, 2);
    assert.equal(payload.normalized.issueScaleYi, 60);
    assert.equal(payload.normalized.durationText, "1820D");
    assert.equal(payload.normalized.inquiryRange, "1.2-1.8");
  } finally { globalThis.fetch = originalFetch; }
});


test("full-name discovery verifies an old issue by code and never picks ambiguous or different issues", async () => {
  const name = "测试集团有限公司2024年度第三期中期票据";
  const row = { security_id:"102400001.IB", sec_short_name:"24测试MTN003", sec_full_name:name };
  const calls = [];
  const dm = { post: async (path, body) => { calls.push({path,body}); return {list: path.includes("/primary/") ? [] : [row]}; } };
  assert.equal((await __test__.discoverFullNameBond(dm,name)).securityId,row.security_id);
  assert.ok(calls.some(c => c.body.startDate === "2024-01-01" && c.body.issuerFullName === "测试集团有限公司"));
  assert.equal((await __test__.discoverFullNameBond(dm,name.replace("第三期","第四期"))).securityId, "");
  const ambiguous = {post:async()=>({list:[row,{...row,security_id:"102400002.IB"}]})};
  assert.equal((await __test__.discoverFullNameBond(ambiguous,name)).securityId, "");
  const incorrectBasic = {post:async path=>({list:[path.endsWith("/info") ? {...row,sec_full_name:name.replace("第三期","第四期")} : row]})};
  assert.equal((await __test__.discoverFullNameBond(incorrectBasic,name)).securityId, "");
  assert.equal(__test__.fullNameIdentity(name),__test__.fullNameIdentity("测试集团有限公司二〇二四年度第3期中期票据"));
});

test("valuation sameSecurity compares normalized securityId first and strips parenthetical tags on short names", () => {
  assert.equal(valuationTest.sameSecurity({ securityId: "102600001.IB", shortName: "26测试01" }, { securityId: "102600001.IB", shortName: "26测试01(科创债)" }), true);
  assert.equal(valuationTest.sameSecurity({ securityId: "102600002.IB", shortName: "26测试01" }, { securityId: "102600001.IB", shortName: "26测试01" }), false);
  assert.equal(valuationTest.sameSecurity({ shortName: "26测试01（科创债）" }, { shortName: "26测试01" }), true);
});

test("DM lookup scope=intake stage=core fast path skips rating APIs and hands off via signed enrichToken to stage=enrich", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const stage1Calls = [];
  const stage2Calls = [];
  let activeCalls = stage1Calls;

  globalThis.fetch = async (url, init) => {
    const requestUrl = String(url);
    activeCalls.push(requestUrl);
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = [];
    if (requestUrl.includes("/bond/basic-info/info")) {
      data = [{
        sec_short_name: "26速测MTN001",
        sec_full_name: "速测投资集团有限公司2026年度第一期中期票据",
        issuer_name: "速测投资集团有限公司",
        society_code: "91420100123456789A",
        issue_status_desc: "发行中",
      }];
    } else if (requestUrl.includes("/bond/primary/data")) {
      data = {
        list: [{
          sec_short_name: "26速测MTN001",
          sec_full_name: "速测投资集团有限公司2026年度第一期中期票据",
          issuer_full_name: "速测投资集团有限公司",
          bond_issue_tenor: "5Y",
          plan_issue_amount: 100000,
          subscribe_rate: "1.80 ~ 2.30",
          subscribe_date: "2026-12-10",
          issue_status_desc: "发行中",
        }],
      };
    } else if (requestUrl.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "速测投资集团有限公司", society_code: "91420100123456789A" }];
    } else if (requestUrl.includes("/company/rating/data")) {
      data = [{
        society_code: "91420100123456789A",
        com_chi_name: "速测投资集团有限公司",
        rating_date: "2026-06-18",
        rating: "AAA",
        rating_institution_short_name: "中诚信国际",
        data_source: "外部评级",
      }];
    } else if (requestUrl.includes("/bond/basic-info/outstanding-bonds")) {
      data = {
        list: [{
          security_id: "102581111.IB",
          sec_short_name: "25速测MTN001",
          issuer_name: "速测投资集团有限公司",
          bond_issue_tenor: "3Y",
        }],
      };
    } else if (requestUrl.includes("/bond/analysis/implied-rating")) {
      data = request.securityIdList?.includes("102581111.IB")
        ? [{ security_id: "102581111.IB", rating_date: "2026-12-09", cb_implied_rating: "AA+" }]
        : [];
    } else if (requestUrl.includes("/bond/rating/data")) {
      data = [];
    } else if (requestUrl.includes("/bond/default-rate/data")) {
      throw new Error("scope=intake must skip bond/default-rate/data");
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  const DB = dmStateDb({
    user: {
      data: JSON.stringify({
        issuers: [{ legalName: "速测投资集团有限公司", subjectRating: "AA+", ratingAgency: "旧评级机构", hiddenRating: "AA" }],
        projects: [],
      }),
    },
  });
  const env = { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB };

  try {
    // Stage 1: core only — skips company, dedicated ratings, outstanding-bonds
    const res1 = await onRequestGet({
      env,
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E9%80%9F%E6%B5%8BMTN001&scope=intake&stage=core&endDate=2026-12-09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(res1.status, 200);
    const corePayload = await res1.json();
    assert.equal(corePayload.ok, true);
    assert.equal(corePayload.stage, "core");
    assert.equal(corePayload.enrichmentPending, true);
    assert.ok(corePayload.enrichToken);
    assert.equal(corePayload.normalized.shortName, "26速测MTN001");
    assert.equal(corePayload.normalized.issuerName, "速测投资集团有限公司");
    assert.equal(corePayload.normalized.issueScaleYi, 10);
    assert.equal(corePayload.normalized.subjectRating, "AA+");
    assert.equal(corePayload.normalized.ratingSource.subjectRating, "issuer-db");
    assert.deepEqual(corePayload.fieldCandidates, []);
    assert.equal(corePayload.raw, null);
    assert.ok(!stage1Calls.some((u) => u.includes("/company/rating/data") || u.includes("/bond/rating/data") || u.includes("/outstanding-bonds") || u.includes("/company/basic-info/info")));

    // Stage 2: enrich with valid signed X-Bond-Enrich-Token — skips basic-info & primary/data!
    activeCalls = stage2Calls;
    const res2 = await onRequestGet({
      env,
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E9%80%9F%E6%B5%8BMTN001&scope=intake&stage=enrich&endDate=2026-12-09", {
        headers: { Authorization: "Bearer pw", "X-Bond-Enrich-Token": corePayload.enrichToken },
      }),
    });
    assert.equal(res2.status, 200);
    const enrichPayload = await res2.json();
    assert.equal(enrichPayload.ok, true);
    assert.equal(enrichPayload.stage, "enrich");
    assert.equal(enrichPayload.enrichmentPending, false);
    assert.equal(enrichPayload.normalized.subjectRating, "AAA");
    assert.equal(enrichPayload.normalized.ratingAgency, "中诚信国际");
    assert.equal(enrichPayload.normalized.impliedRating, "AA+");
    assert.equal(enrichPayload.normalized.ratingSource.subjectRating, "dm-rating-api");
    assert.equal(enrichPayload.normalized.ratingSource.impliedRating, "dm-issuer-peer");
    assert.ok(!stage2Calls.some((u) => u.includes("/bond/basic-info/info") || u.includes("/bond/primary/data")));
    // Only 1 outstanding-bonds call because issuerFullName succeeded (redundant societyCode call skipped!)
    assert.equal(stage2Calls.filter((u) => u.includes("/bond/basic-info/outstanding-bonds")).length, 1);

    // Tampered / wrong-user / wrong-mode / expired token is rejected safely
    assert.equal(await __test__.verifyEnrichToken(`${corePayload.enrichToken}x`, env, { uid: "admin", mode: "auto", shortName: "26速测MTN001" }), null);
    assert.equal(await __test__.verifyEnrichToken(corePayload.enrichToken, env, { uid: "other-user", mode: "auto", shortName: "26速测MTN001" }), null);
    assert.equal(await __test__.verifyEnrichToken(corePayload.enrichToken, env, { uid: "admin", mode: "qb", shortName: "26速测MTN001" }), null);
    const expiredToken = await __test__.signEnrichToken({
      v: 1, exp: Date.now() - 1000, uid: "admin", mode: "auto", query: { shortName: "26速测MTN001", securityId: "", fullName: "" }, core: {},
    }, env);
    assert.equal(await __test__.verifyEnrichToken(expiredToken, env, { uid: "admin", mode: "auto", shortName: "26速测MTN001" }), null);

    // Calling stage=enrich with a tampered token falls back to full verification (basic + primary called)
    const fallbackCalls = [];
    activeCalls = fallbackCalls;
    const resFallback = await onRequestGet({
      env,
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E9%80%9F%E6%B5%8BMTN001&scope=intake&stage=enrich&endDate=2026-12-09", {
        headers: { Authorization: "Bearer pw", "X-Bond-Enrich-Token": "forged.token" },
      }),
    });
    assert.equal(resFallback.status, 200);
    assert.ok(fallbackCalls.some((u) => u.includes("/bond/basic-info/info")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uncoded pre-issue bond overlaps companyRating and outstanding peer implied rating concurrently", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  let companyRatingInFlight = false;
  let overlapped = false;
  let releaseCompanyRating;
  const companyRatingGate = new Promise((resolve) => { releaseCompanyRating = resolve; });

  globalThis.fetch = async (url, init) => {
    const requestUrl = String(url);
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = [];
    if (requestUrl.includes("/bond/basic-info/info")) {
      data = [{
        sec_short_name: "26并行MTN001",
        issuer_name: "并行测试集团有限公司",
        society_code: "91420100999999999X",
        issue_status_desc: "发行中",
      }];
    } else if (requestUrl.includes("/bond/primary/data")) {
      data = {
        list: [{
          sec_short_name: "26并行MTN001",
          issuer_full_name: "并行测试集团有限公司",
          bond_issue_tenor: "3Y",
          issue_status_desc: "发行中",
        }],
      };
    } else if (requestUrl.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "并行测试集团有限公司", society_code: "91420100999999999X" }];
    } else if (requestUrl.includes("/company/rating/data")) {
      companyRatingInFlight = true;
      await companyRatingGate;
      companyRatingInFlight = false;
      data = [{
        society_code: "91420100999999999X",
        com_chi_name: "并行测试集团有限公司",
        rating_date: "2026-06-01",
        rating: "AAA",
        rating_institution_short_name: "中诚信国际",
      }];
    } else if (requestUrl.includes("/bond/basic-info/outstanding-bonds")) {
      if (companyRatingInFlight) overlapped = true;
      releaseCompanyRating();
      data = {
        list: [{
          security_id: "102580888.IB",
          sec_short_name: "25并行MTN001",
          issuer_name: "并行测试集团有限公司",
          bond_issue_tenor: "3Y",
        }],
      };
    } else if (requestUrl.includes("/bond/analysis/implied-rating")) {
      data = request.securityIdList?.includes("102580888.IB")
        ? [{ security_id: "102580888.IB", rating_date: "2026-12-09", cb_implied_rating: "AAA-" }]
        : [];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%B9%B6%E8%A1%8CMTN001&scope=intake&endDate=2026-12-09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(overlapped, true, "outstanding-bonds should run concurrently while companyRating is in flight");
    assert.equal(payload.normalized.subjectRating, "AAA");
    assert.equal(payload.normalized.ratingAgency, "中诚信国际");
    assert.equal(payload.normalized.impliedRating, "AAA-");
  } finally {
    releaseCompanyRating?.();
    globalThis.fetch = originalFetch;
  }
});

test("ABS lookup discovers same-plan sibling tranches via outstanding-bonds + batched basic-info, sorts by seniority, and skips originator peer implied rating", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const basicBatchSizes = [];
  let impliedCalled = false;
  const hxRows = {
    "273622.SH": {
      security_id: "273622.SH",
      sec_short_name: "26HX2A1",
      sec_full_name: "西部-中泰-核信租赁2期资产支持专项计划优先A1级资产支持证券",
      issuer_name: "陕西核信融资租赁有限公司",
      bond_typ: "ABS",
      subscribe_date: "2026-12-15",
      expected_maturity_date: "2027-07-15",
      guarantor: "中陕核工业集团有限公司",
      qbBondTypeCode: "ABS",
      qbBondSubtypeCode: "AMP",
      qbRatingAugmentCode: "GUA",
      qbOfferingTypeCode: "PRI",
      qbListedMarketCode: "SSE",
    },
    "273623.SH": {
      security_id: "273623.SH",
      sec_short_name: "26HX2A2",
      sec_full_name: "西部-中泰-核信租赁2期资产支持专项计划优先A2级资产支持证券",
      issuer_name: "陕西核信融资租赁有限公司",
      bond_typ: "ABS",
      subscribe_date: "2026-12-15",
      expected_maturity_date: "2028-07-15",
      guarantor: "中陕核工业集团有限公司",
      qbBondTypeCode: "ABS",
      qbBondSubtypeCode: "AMP",
      qbRatingAugmentCode: "GUA",
      qbOfferingTypeCode: "PRI",
      qbListedMarketCode: "SSE",
    },
    "273624.SH": {
      security_id: "273624.SH",
      sec_short_name: "26HX2B",
      sec_full_name: "西部-中泰-核信租赁2期资产支持专项计划优先B级资产支持证券",
      issuer_name: "陕西核信融资租赁有限公司",
      bond_typ: "ABS",
      subscribe_date: "2026-12-15",
      expected_maturity_date: "2029-01-15",
      guarantor: "中陕核工业集团有限公司",
      qbBondTypeCode: "ABS",
      qbBondSubtypeCode: "AMP",
      qbRatingAugmentCode: "GUA",
      qbOfferingTypeCode: "PRI",
      qbListedMarketCode: "SSE",
    },
    "273625.SH": {
      security_id: "273625.SH",
      sec_short_name: "26HX2次",
      sec_full_name: "西部-中泰-核信租赁2期资产支持专项计划次级资产支持证券",
      issuer_name: "陕西核信融资租赁有限公司",
      bond_typ: "ABS",
      subscribe_date: "2026-12-15",
      expected_maturity_date: "2029-07-15",
      guarantor: "中陕核工业集团有限公司",
      qbBondTypeCode: "ABS",
      qbBondSubtypeCode: "AMP",
      qbRatingAugmentCode: "GUA",
      qbOfferingTypeCode: "PRI",
      qbListedMarketCode: "SSE",
    },
  };

  globalThis.fetch = async (url, init) => {
    const requestUrl = String(url);
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = [];
    if (requestUrl.includes("/bond/basic-info/info")) {
      if (Array.isArray(request.securityIdList) && request.securityIdList.length) {
        basicBatchSizes.push(request.securityIdList.length);
        data = request.securityIdList.map((code) => hxRows[code]).filter(Boolean);
      } else {
        const names = request.secShortNameList || [];
        data = Object.values(hxRows).filter((row) => names.includes(row.sec_short_name));
      }
    } else if (requestUrl.includes("/bond/primary/data")) {
      data = { list: [] };
    } else if (requestUrl.includes("/bond/basic-info/outstanding-bonds")) {
      data = {
        list: [
          { security_id: "273625.SH", sec_short_name: "26HX2次", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", subscribe_date: "2026-12-15" },
          { security_id: "273624.SH", sec_short_name: "26HX2B", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", subscribe_date: "2026-12-15" },
          { security_id: "273623.SH", sec_short_name: "26HX2A2", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", subscribe_date: "2026-12-15" },
          { security_id: "273622.SH", sec_short_name: "26HX2A1", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", subscribe_date: "2026-12-15" },
          { security_id: "269999.SH", sec_short_name: "25HX1A1", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", subscribe_date: "2025-10-10" },
        ],
      };
    } else if (requestUrl.includes("/bond/analysis/implied-rating")) {
      impliedCalled = true;
      data = [{ security_id: "273622.SH", rating_date: "2026-12-09", cb_implied_rating: "AA+" }];
    } else if (requestUrl.includes("/bond/rating/data")) {
      data = [
        { security_id: "273622.SH", sec_short_name: "26HX2A1", rating: "AAA", rating_institution_short_name: "中诚信国际", rating_date: "2026-12-08" },
        { security_id: "273623.SH", sec_short_name: "26HX2A2", rating: "AAA", rating_institution_short_name: "中诚信国际", rating_date: "2026-12-08" },
        { security_id: "273624.SH", sec_short_name: "26HX2B", rating: "AA+", rating_institution_short_name: "中诚信国际", rating_date: "2026-12-08" },
      ];
    } else if (requestUrl.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "陕西核信融资租赁有限公司" }];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const coreRes = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26HX2A1&scope=intake&stage=core&endDate=2026-12-09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(coreRes.status, 200);
    const corePayload = await coreRes.json();
    assert.equal(corePayload.ok, true);
    assert.equal(corePayload.normalized.isAbs, true);
    assert.equal(corePayload.normalized.subscribeDate, "2026-12-15");
    assert.equal(corePayload.normalized.venue, "上交所");
    assert.equal(corePayload.normalized.offeringType, "私募");
    assert.equal(corePayload.normalized.absInfo.creditEnhancementParty, "中陕核工业集团有限公司");
    assert.equal(corePayload.normalized.absInfo.creditEnhancementType, "担保人（连带责任保证）");
    assert.deepEqual(corePayload.issueGroup.tranches.map((t) => t.shortName), ["26HX2A1", "26HX2A2", "26HX2B", "26HX2次"]);
    assert.deepEqual(corePayload.issueGroup.tranches.map((t) => t.trancheLevel), ["优先A1级", "优先A2级", "优先B级", "次级"]);
    assert.deepEqual(corePayload.issueGroup.tranches.map((t) => t.debtRating), ["", "", "", ""], "qbBondTypeCode ABS / qbRatingAugmentCode GUA must never be misread as rating A");
    assert.ok(basicBatchSizes.includes(3), "missing sibling full names should be hydrated in one batched basic-info request");
    assert.ok(corePayload.enrichToken);

    const enrichRes = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request(`http://127.0.0.1:8788/api/dm/lookup?shortName=26HX2A1&scope=intake&stage=enrich&enrichToken=${encodeURIComponent(corePayload.enrichToken)}&endDate=2026-12-09`, {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(enrichRes.status, 200);
    const enrichPayload = await enrichRes.json();
    assert.equal(enrichPayload.ok, true);
    assert.equal(enrichPayload.normalized.impliedRating, "");
    assert.equal(impliedCalled, false, "ABS lookup should skip originator peer implied rating");
    assert.equal(Object.keys(enrichPayload.normalized.absTrancheRatings || {}).length, 3);
    assert.equal(enrichPayload.normalized.absTrancheRatings["273624.SH"]?.debtRating, "AA+");

    const combinedRes = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26HX2A1%2FA2&scope=intake&stage=core&endDate=2026-12-09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(combinedRes.status, 200);
    const combinedPayload = await combinedRes.json();
    assert.equal(combinedPayload.ok, true);
    assert.deepEqual(combinedPayload.issueGroup.tranches.map((t) => t.shortName), ["26HX2A1", "26HX2A2", "26HX2B", "26HX2次"]);
    assert.equal(combinedPayload.issueGroup.tranches[0].isQueriedInput, true);
    assert.equal(combinedPayload.issueGroup.tranches[1].isQueriedInput, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("single-tranche ABS still exposes a 1-tranche issueGroup", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  globalThis.fetch = async (url, init) => {
    const requestUrl = String(url);
    let data = [];
    if (requestUrl.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "279901.SH",
        sec_short_name: "26单档1A1",
        sec_full_name: "测试单档1期资产支持专项计划优先A1级资产支持证券",
        issuer_name: "测试单档租赁有限公司",
        bond_typ: "ABS",
        subscribe_date: "2026-12-15",
      }];
    } else if (requestUrl.includes("/bond/primary/data") || requestUrl.includes("/bond/basic-info/outstanding-bonds")) {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };
  try {
    const res = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%8D%95%E6%A1%A31A1&scope=intake&stage=core&endDate=2026-12-09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.issueGroup?.tranches?.length, 1);
    assert.equal(payload.issueGroup.tranches[0].shortName, "26单档1A1");
    assert.equal(payload.issueGroup.tranches[0].trancheLevel, "优先A1级");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookupPrimaryData runs ABS categories concurrently and stage=enrich runs bond ratings concurrently with companyInfo", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  let primaryInFlight = 0;
  let maxPrimaryConcurrency = 0;
  let companyInFlight = false;
  let bondRatingOverlappedCompany = false;
  let releaseCompany;
  const companyGate = new Promise((resolve) => { releaseCompany = resolve; });
  let companyRatingPayload = null;

  globalThis.fetch = async (url, init) => {
    const requestUrl = String(url);
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = [];
    if (requestUrl.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "102699001.IB",
        sec_short_name: "26并发ABS1A1",
        sec_full_name: "测试并发1期资产支持专项计划优先A1级资产支持证券",
        issuer_name: "并发测试融资租赁有限公司",
        bond_typ: "ABS",
      }];
    } else if (requestUrl.includes("/bond/primary/data")) {
      primaryInFlight += 1;
      maxPrimaryConcurrency = Math.max(maxPrimaryConcurrency, primaryInFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      primaryInFlight -= 1;
      data = { list: [] };
    } else if (requestUrl.includes("/bond/basic-info/outstanding-bonds")) {
      data = { list: [] };
    } else if (requestUrl.includes("/company/basic-info/info")) {
      companyInFlight = true;
      await companyGate;
      companyInFlight = false;
      data = [{ com_full_name: "并发测试融资租赁有限公司", society_code: "91440100123456789X" }];
    } else if (requestUrl.includes("/bond/rating/data")) {
      if (companyInFlight) bondRatingOverlappedCompany = true;
      releaseCompany();
      data = [{ security_id: "102699001.IB", sec_short_name: "26并发ABS1A1", rating: "AAA", rating_institution_short_name: "中诚信国际", rating_date: "2026-12-08" }];
    } else if (requestUrl.includes("/company/rating/data")) {
      companyRatingPayload = request;
      data = [{ society_code: "91440100123456789X", com_chi_name: "并发测试融资租赁有限公司", rating: "AA+", rating_institution_short_name: "中诚信国际", rating_date: "2026-06-01" }];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const coreRes = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%B9%B6%E5%8F%91ABS1A1&scope=intake&stage=core&endDate=2026-12-09", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(coreRes.status, 200);
    const corePayload = await coreRes.json();
    assert.ok(maxPrimaryConcurrency >= 2, `expected concurrent ABS primary categories, got max ${maxPrimaryConcurrency}`);
    assert.ok(corePayload.enrichToken);

    const enrichRes = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request(`http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%B9%B6%E5%8F%91ABS1A1&scope=intake&stage=enrich&enrichToken=${encodeURIComponent(corePayload.enrichToken)}&endDate=2026-12-09`, {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(enrichRes.status, 200);
    const enrichPayload = await enrichRes.json();
    assert.equal(bondRatingOverlappedCompany, true, "bondRating should run concurrently while companyInfo is in flight");
    assert.deepEqual(companyRatingPayload?.societyCodeList, ["91440100123456789X"]);
    assert.equal(enrichPayload.normalized.subjectRating, "AA+");
    assert.equal(enrichPayload.normalized.bondRating, "AAA");
  } finally {
    releaseCompany?.();
    globalThis.fetch = originalFetch;
  }
});

test("DM ABS sibling discovery strictly isolates same plan when originator has 13 active bonds across 4 similar plans without dates on outstanding-bonds", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const hydratedBatches = [];
  const all13Outstanding = [
    // Plan 1: 中泰-核信租赁1期 (2024)
    { security_id: "262202.SH", sec_short_name: "核信1B", sec_full_name: "中泰-核信租赁1期资产支持专项计划优先B级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 8100, bond_matu: "960D" },
    { security_id: "262203.SH", sec_short_name: "核信1次", sec_full_name: "中泰-核信租赁1期资产支持专项计划次级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 2864, bond_matu: "1507D" },
    // Plan 2: 西部-核信租赁1期 (2025)
    { security_id: "266009.SH", sec_short_name: "25核信A2", sec_full_name: "西部-核信租赁1期资产支持专项计划优先A2级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 17500, bond_matu: "675D" },
    { security_id: "266010.SH", sec_short_name: "25核信B", sec_full_name: "西部-核信租赁1期资产支持专项计划优先B级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 7200, bond_matu: "766D" },
    { security_id: "266011.SH", sec_short_name: "25核信次", sec_full_name: "西部-核信租赁1期资产支持专项计划次级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 3300, bond_matu: "1040D" },
    // Plan 3: 西部-中泰-核信租赁1期 (2026-04) — 16/17 chars identical to target Plan 4!
    { security_id: "268460.SH", sec_short_name: "26核信A1", sec_full_name: "西部-中泰-核信租赁1期资产支持专项计划优先A1级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 30000, bond_matu: "319D" },
    { security_id: "268461.SH", sec_short_name: "26核信A2", sec_full_name: "西部-中泰-核信租赁1期资产支持专项计划优先A2级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 27000, bond_matu: "775D" },
    { security_id: "268462.SH", sec_short_name: "26核信B", sec_full_name: "西部-中泰-核信租赁1期资产支持专项计划优先B级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 8000, bond_matu: "958D" },
    { security_id: "268463.SH", sec_short_name: "26核信次", sec_full_name: "西部-中泰-核信租赁1期资产支持专项计划次级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 3800, bond_matu: "1140D" },
    // Plan 4 (TARGET): 西部-中泰-核信租赁2期 (2026-12)
    { security_id: "273622.SH", sec_short_name: "26HX2A1", sec_full_name: "西部-中泰-核信租赁2期资产支持专项计划优先A1级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 24300, bond_matu: "252D" },
    { security_id: "273623.SH", sec_short_name: "26HX2A2", sec_full_name: "西部-中泰-核信租赁2期资产支持专项计划优先A2级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 32000, bond_matu: "711D" },
    { security_id: "273624.SH", sec_short_name: "26HX2B", sec_full_name: "西部-中泰-核信租赁2期资产支持专项计划优先B级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 8200, bond_matu: "893D" },
    { security_id: "273625.SH", sec_short_name: "26HX2次", sec_full_name: "西部-中泰-核信租赁2期资产支持专项计划次级资产支持证券", issuer_name: "陕西核信融资租赁有限公司", bond_typ: "ABS", new_size: 3400, bond_matu: "1075D" },
  ];
  const basicDetails = {
    "273622.SH": { ...all13Outstanding[9], subscribe_date: "2026-12-14", matu_pay_date: "2027-08-26", bond_rating: "AAA" },
    "273623.SH": { ...all13Outstanding[10], subscribe_date: "2026-12-14", matu_pay_date: "2028-11-27", bond_rating: "AAA" },
    "273624.SH": { ...all13Outstanding[11], subscribe_date: "2026-12-14", matu_pay_date: "2029-05-28", bond_rating: "AA+" },
    "273625.SH": { ...all13Outstanding[12], subscribe_date: "2026-12-14", matu_pay_date: "2029-11-26" },
  };

  globalThis.fetch = async (url, init) => {
    const requestUrl = String(url);
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = [];
    if (requestUrl.includes("/bond/basic-info/info")) {
      if (Array.isArray(request.securityIdList) && request.securityIdList.length) {
        hydratedBatches.push([...request.securityIdList]);
        data = request.securityIdList.map((code) => basicDetails[code]).filter(Boolean);
      } else {
        data = [basicDetails["273622.SH"]];
      }
    } else if (requestUrl.includes("/bond/primary/data")) {
      data = { list: [] };
    } else if (requestUrl.includes("/bond/basic-info/outstanding-bonds")) {
      data = { list: all13Outstanding };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };

  try {
    const res = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26HX2A1&scope=intake&stage=core&endDate=2026-12-11", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.deepEqual(
      payload.issueGroup.tranches.map((t) => t.shortName),
      ["26HX2A1", "26HX2A2", "26HX2B", "26HX2次"],
    );
    assert.deepEqual(
      payload.issueGroup.tranches.map((t) => t.trancheLevel),
      ["优先A1级", "优先A2级", "优先B级", "次级"],
    );
    assert.equal(payload.issueGroup.totalScale, 6.79);
    assert.equal(payload.issueGroup.tranches[1].expectedMaturityDate, "2028-11-27");
    assert.equal(payload.issueGroup.tranches[1].debtRating, "AAA");
    assert.equal(payload.issueGroup.tranches[2].expectedMaturityDate, "2029-05-28");
    assert.equal(payload.issueGroup.tranches[3].expectedMaturityDate, "2029-11-26");
    assert.deepEqual(hydratedBatches, [["273623.SH", "273624.SH", "273625.SH"]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM lookup cloud rating fallback matches a renamed issuer via societyCode", async () => {
  const secret = "test-sm4-secret-key-for-uscc";
  const uscc = "914200007068068827";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const requestUrl = String(url);
    let data = [];
    if (requestUrl.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "249999.SH",
        sec_short_name: "26华新K1",
        sec_full_name: "华新建材集团股份有限公司2026年面向专业投资者公开发行科技创新公司债券(第一期)",
        issuer_name: "华新建材集团股份有限公司",
        society_code: uscc,
        bond_matu: "2Y",
        new_size: 100000,
      }];
    } else if (requestUrl.includes("/bond/primary/data")) {
      data = { list: [] };
    } else if (requestUrl.includes("/company/basic-info/info")) {
      data = [{ com_full_name: "华新建材集团股份有限公司", society_code: uscc }];
    } else if (requestUrl.includes("/company/rating/data")) {
      data = [];
    } else if (requestUrl.includes("/bond/basic-info/outstanding-bonds")) {
      data = { list: [] };
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return new Response(JSON.stringify({ data: encrypted }), { status: 200 });
  };
  const fakeDb = {
    prepare() {
      const stmt = {
        bind() { return stmt; },
        async first() {
          return {
            data: JSON.stringify({
              issuers: [{
                id: "huaxin-old",
                legalName: "华新水泥股份有限公司",
                aliases: ["华新"],
                societyCode: uscc,
                subjectRating: "AAA",
                ratingAgency: "中诚信国际",
                hiddenRating: "AA+",
              }],
              projects: [],
            }),
            revision: 1,
            updated_at: "2026-12-14T00:00:00Z",
          };
        },
        async all() { return { results: [] }; },
      };
      return stmt;
    },
  };
  try {
    const res = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, DB: fakeDb },
      request: new Request("http://127.0.0.1:8788/api/dm/lookup?shortName=26%E5%8D%8E%E6%96%B0K1&scope=intake&stage=core&endDate=2026-12-14", {
        headers: { Authorization: "Bearer pw" },
      }),
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.normalized.issuerName, "华新建材集团股份有限公司");
    assert.equal(payload.normalized.societyCode, uscc);
    assert.equal(payload.normalized.subjectRating, "AAA");
    assert.equal(payload.normalized.ratingAgency, "中诚信国际");
    assert.equal(payload.normalized.impliedRating, "AA+");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
