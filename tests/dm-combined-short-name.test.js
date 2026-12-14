import test from "node:test";
import assert from "node:assert/strict";
import {onRequestGet, __test__} from "../functions/api/dm/lookup.js";

const base = "26青岛地铁MTN002";
const cases = [
  {query:`${base}A/B`, names:[`${base}A`,`${base}B`]},
  {query:`${base}A ／ B`, names:[`${base}A`,`${base}B`]},
  {query:`${base}A/${base}B`, names:[`${base}A`,`${base}B`]},
  {query:`${base}A/B(绿色)`, names:[`${base}A(绿色)`,`${base}B(绿色)`]},
  {query:"26测试07/08", names:["26测试07","26测试08"]},
];
for (const {query,names} of cases) test(`DM accepts combined input ${query} in one basic-info request`, async()=>{
  const originalFetch=globalThis.fetch, secret="1234567890abcdef";
  const calls=[];
  const rows=names.map((name,i)=>({security_id:`10269000${i+1}.IB`,sec_short_name:name,issuer_name:"青岛地铁集团有限公司",bond_matu:i?"5Y":"3Y",subject_rating:"AAA",rating_agency:"中诚信国际",implied_rating:"AA+"}));
  globalThis.fetch=async(url,init)=>{
    const request=JSON.parse(__test__.sm4DecryptFromBase64Url(init.body,secret));
    let data={list:[]};
    if(url.includes('/bond/basic-info/info')) {
      calls.push(request);
      data=[...rows.filter(row=>request.secShortNameList?.includes(row.sec_short_name)),
        {sec_short_name:"26无关主体MTN002A",issuer_name:"无关主体有限公司",bond_matu:"10Y"},
        {sec_short_name:"26青岛地铁MTN003A",issuer_name:"青岛地铁集团有限公司",bond_matu:"10Y"}];
    } else if(url.includes('/company/basic-info/info')) data=[{com_full_name:"青岛地铁集团有限公司"}];
    const encrypted=__test__.sm4EncryptToBase64Url(JSON.stringify({code:0,data}),secret);
    return Response.json({data:encrypted});
  };
  try {
    const response=await onRequestGet({env:{APP_PASSWORD:"pw",INNO_APP_KEY:"app",INNO_APP_SECRET:secret},request:new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({shortName:query})}`,{headers:{Authorization:"Bearer pw"}})});
    const payload=await response.json();
    assert.equal(response.status,200);
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0].secShortNameList,names);
    assert.equal(payload.ok,true);
    assert.equal(payload.query.shortName,query);
    assert.deepEqual(payload.issueGroup.tranches.map(t=>t.shortName),names);
    assert.deepEqual(payload.issueGroup.tranches.map(t=>t.tenor),["3Y","5Y"]);
  } finally {globalThis.fetch=originalFetch;}
});

test("auto DM+QB keeps both 26华远陆港MTN004A/B tranches across 1-day book/start date delta without duplicating A and normalizes 5Y+2Y", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuer = "华远国际陆港集团有限公司";
  const qbIssueRows = {
    "26华远陆港MTN004A": [{
      sec_shrt_nm: "26华远陆港MTN004A",
      sec_full_nm: `${issuer}2026年度第四期中期票据(品种一)`,
      ss_sec_code: "S67620.IB",
      listed_market: "银行间",
      inst_nm: issuer,
      iss_strt_dt: 20261209,
      iss_end_dt: 20261209,
      sec_trm: "5Y+2Y",
      bid_low_lim: 1.5,
      bid_upr_lim: 2.03,
      pln_iss_sz: "4.5亿",
      ofr_type: "公募",
      bookrunner: "渤海银行",
      sts: "发行中",
    }],
    "26华远陆港MTN004B": [{
      sec_shrt_nm: "26华远陆港MTN004B",
      sec_full_nm: `${issuer}2026年度第四期中期票据(品种二)`,
      ss_sec_code: "S67619.IB",
      listed_market: "银行间",
      inst_nm: issuer,
      iss_strt_dt: 20261209,
      iss_end_dt: 20261209,
      sec_trm: "7Y",
      bid_low_lim: 1.7,
      bid_upr_lim: 2.18,
      pln_iss_sz: "4.5亿",
      ofr_type: "公募",
      bookrunner: "渤海银行",
      sts: "发行中",
    }],
  };
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href.includes("qeubee.cn")) {
      const parsed = new URL(href);
      const api = parsed.pathname.split("/").at(-1);
      if (api === "creditBondIssueInfo") {
        return Response.json({ code: 200, data: qbIssueRows[parsed.searchParams.get("sec_shrt_nm")] || [] });
      }
      if (api === "issuerInfo") return Response.json({ code: 200, data: [{ issuer_name: issuer }] });
      return Response.json({ code: 200, data: [] });
    }
    let data = { list: [] };
    if (href.includes("/bond/basic-info/info")) {
      data = [{
        security_id: "102684999.IB",
        sec_short_name: "26华远陆港MTN004A",
        sec_full_name: `${issuer}2026年度第四期中期票据(品种一)`,
        issuer_name: issuer,
        bond_matu: "5Y+2Y",
        new_coup_rate: 0,
      }];
    } else if (href.includes("/bond/primary/data")) {
      data = {
        list: [{
          security_id: "102684999.IB",
          sec_short_name: "26华远陆港MTN004A",
          sec_full_name: `${issuer}2026年度第四期中期票据(品种一)`,
          issuer_full_name: issuer,
          bond_issue_tenor: "5Y+2Y",
          plan_issue_amount: 45000,
          subscribe_rate: "1.5-2.03",
          subscribe_date: "2026-12-08",
        }],
      };
    } else if (href.includes("/company/basic-info/info")) {
      data = [{ com_full_name: issuer }];
    }
    const encrypted = __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret);
    return Response.json({ data: encrypted });
  };
  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, QB_ACCESS_KEY: "qb-secret", BOND_DATA_SOURCE_MODE: "auto" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华远陆港MTN004A/B", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "auto" },
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.ok, true);
    assert.equal(payload.normalized.durationText, "5+2Y");
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.shortName), ["26华远陆港MTN004A", "26华远陆港MTN004B"]);
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.tenor), ["5+2Y", "7Y"]);
    assert.equal(payload.issueGroup.tranches[0].securityId, "102684999.IB");
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.inquiryRange), ["1.5-2.03", "1.7-2.18"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("QB single-tranche lookup for 26华远陆港MTN004A discovers sibling 26华远陆港MTN004B under same issuer", async () => {
  const originalFetch = globalThis.fetch;
  const issuer = "华远国际陆港集团有限公司";
  const qbIssueRows = {
    "26华远陆港MTN004A": [{
      sec_shrt_nm: "26华远陆港MTN004A",
      sec_full_nm: `${issuer}2026年度第四期中期票据(品种一)`,
      ss_sec_code: "S67620.IB",
      listed_market: "银行间",
      inst_nm: issuer,
      iss_strt_dt: 20261209,
      sec_trm: "5Y+2Y",
      bid_low_lim: 1.5,
      bid_upr_lim: 2.03,
      pln_iss_sz: "4.5亿",
      sts: "发行中",
    }],
    "26华远陆港MTN004B": [{
      sec_shrt_nm: "26华远陆港MTN004B",
      sec_full_nm: `${issuer}2026年度第四期中期票据(品种二)`,
      ss_sec_code: "S67619.IB",
      listed_market: "银行间",
      inst_nm: issuer,
      iss_strt_dt: 20261209,
      sec_trm: "7Y",
      bid_low_lim: 1.7,
      bid_upr_lim: 2.18,
      pln_iss_sz: "4.5亿",
      sts: "发行中",
    }],
  };
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    const api = parsed.pathname.split("/").at(-1);
    if (api === "creditBondIssueInfo") {
      return Response.json({ code: 200, data: qbIssueRows[parsed.searchParams.get("sec_shrt_nm")] || [] });
    }
    if (api === "issuerInfo") return Response.json({ code: 200, data: [{ issuer_name: issuer }] });
    return Response.json({ code: 200, data: [] });
  };
  try {
    const response = await onRequestGet({
      env: { APP_PASSWORD: "pw", QB_ACCESS_KEY: "qb-secret", BOND_DATA_SOURCE_MODE: "qb" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华远陆港MTN004A", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "qb" },
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.ok, true);
    assert.equal(payload.normalized.durationText, "5+2Y");
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.shortName), ["26华远陆港MTN004A", "26华远陆港MTN004B"]);
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.tenor), ["5+2Y", "7Y"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("QB single-tranche lookup for 26华新K1 (core & full) and reverse 26华新K2 discovers sibling tranche under same issuance", async () => {
  const originalFetch = globalThis.fetch;
  const issuer = "华新建材集团股份有限公司";
  const qbIssueRows = {
    "26华新K1": [{
      sec_shrt_nm: "26华新K1",
      sec_full_nm: `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种一)`,
      ss_sec_code: "246497.SH",
      listed_market: "上交所",
      inst_nm: issuer,
      iss_strt_dt: 20261215,
      iss_end_dt: 20261215,
      pay_dt: 20261217,
      sec_trm: "2Y",
      bid_low_lim: 1.2,
      bid_upr_lim: 2.2,
      pln_iss_sz: "7.5亿",
      ofr_type: "小公募",
      bookrunner: "中信证券",
      sts: "发行中",
    }],
    "26华新K2": [{
      sec_shrt_nm: "26华新K2",
      sec_full_nm: `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种二)`,
      ss_sec_code: "246498.SH",
      listed_market: "上交所",
      inst_nm: issuer,
      iss_strt_dt: 20261215,
      iss_end_dt: 20261215,
      pay_dt: 20261217,
      sec_trm: "5Y",
      bid_low_lim: 1.5,
      bid_upr_lim: 2.5,
      pln_iss_sz: "7.5亿",
      ofr_type: "小公募",
      bookrunner: "中信证券",
      sts: "发行中",
    }],
  };
  const qbDimRows = {
    "246497.SH": [{
      ss_sec_code: "246497.SH", sec_shrt_nm: "26华新K1", issuer_nm: issuer,
      sec_full_nm: qbIssueRows["26华新K1"][0].sec_full_nm,
      book_bld_dt: "2026-12-15", iss_strt_dt: "2026-12-15", sec_trm: "2Y",
      inst_rating_nm_cur: "AAA", issuer_rating_agcy: "中诚信国际", opt_typ_code: "NON",
    }],
    "246498.SH": [{
      ss_sec_code: "246498.SH", sec_shrt_nm: "26华新K2", issuer_nm: issuer,
      sec_full_nm: qbIssueRows["26华新K2"][0].sec_full_nm,
      book_bld_dt: "2026-12-15", iss_strt_dt: "2026-12-15", sec_trm: "5Y",
      inst_rating_nm_cur: "AAA", issuer_rating_agcy: "中诚信国际", opt_typ_code: "NON",
    }],
  };
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    const api = parsed.pathname.split("/").at(-1);
    if (api === "creditBondIssueInfo") {
      if (parsed.searchParams.get("iss_strt_dt") === "20261215") {
        return Response.json({ code: 200, data: [...qbIssueRows["26华新K1"], ...qbIssueRows["26华新K2"]] });
      }
      return Response.json({ code: 200, data: qbIssueRows[parsed.searchParams.get("sec_shrt_nm")] || [] });
    }
    if (api === "bondDimInfo") {
      const codes = (parsed.searchParams.get("ss_sec_code") || "").split(",").filter(Boolean);
      return Response.json({ code: 200, data: codes.flatMap((c) => qbDimRows[c] || []) });
    }
    if (api === "issuerInfo") return Response.json({ code: 200, data: [{ issuer_name: issuer }] });
    return Response.json({ code: 200, data: [] });
  };
  try {
    for (const extra of [{ shortName: "26华新K1", stage: "core", scope: "intake" }, { shortName: "26华新K1" }, { shortName: "26华新K2" }]) {
      const response = await onRequestGet({
        env: { APP_PASSWORD: "pw", QB_ACCESS_KEY: "qb-secret", BOND_DATA_SOURCE_MODE: "qb" },
        request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ ...extra, startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
          headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "qb" },
        }),
      });
      const payload = await response.json();
      assert.equal(response.status, 200);
      assert.equal(payload.ok, true);
      assert.deepEqual(payload.issueGroup.tranches.map((t) => t.shortName), ["26华新K1", "26华新K2"]);
      assert.deepEqual(payload.issueGroup.tranches.map((t) => t.tenor), ["2Y", "5Y"]);
      assert.deepEqual(payload.issueGroup.tranches.map((t) => t.inquiryRange), ["1.2-2.2", "1.5-2.5"]);
      assert.deepEqual(payload.issueGroup.tranches.map((t) => t.planScale), [7.5, 7.5]);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("combined input 26华新K1/K2 splits cleanly in both DM and QB modes", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuer = "华新建材集团股份有限公司";
  const full1 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种一)`;
  const full2 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种二)`;
  const dmBasicCalls = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href.includes("qeubee.cn")) {
      const parsed = new URL(href);
      const api = parsed.pathname.split("/").at(-1);
      if (api === "creditBondIssueInfo") {
        const map = {
          "26华新K1": [{ sec_shrt_nm: "26华新K1", sec_full_nm: full1, ss_sec_code: "246497.SH", inst_nm: issuer, iss_strt_dt: 20261215, sec_trm: "2Y", pln_iss_sz: "7.5亿", sts: "发行中" }],
          "26华新K2": [{ sec_shrt_nm: "26华新K2", sec_full_nm: full2, ss_sec_code: "246498.SH", inst_nm: issuer, iss_strt_dt: 20261215, sec_trm: "5Y", pln_iss_sz: "7.5亿", sts: "发行中" }],
        };
        return Response.json({ code: 200, data: map[parsed.searchParams.get("sec_shrt_nm")] || [] });
      }
      return Response.json({ code: 200, data: [] });
    }
    const request = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = { list: [] };
    if (href.includes("/bond/basic-info/info")) {
      dmBasicCalls.push(request);
      data = [
        { security_id: "246497.SH", sec_short_name: "26华新K1", sec_full_name: full1, issuer_name: issuer, bond_matu: "2Y", iss_start_date: "2026-12-15" },
        { security_id: "246498.SH", sec_short_name: "26华新K2", sec_full_name: full2, issuer_name: issuer, bond_matu: "5Y", iss_start_date: "2026-12-15" },
      ].filter((row) => request.secShortNameList?.includes(row.sec_short_name));
    } else if (href.includes("/company/basic-info/info")) {
      data = [{ com_full_name: issuer }];
    }
    return Response.json({ data: __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret) });
  };
  try {
    const dmRes = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, BOND_DATA_SOURCE_MODE: "dm" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华新K1/K2", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "dm" },
      }),
    });
    const dmPayload = await dmRes.json();
    assert.equal(dmRes.status, 200);
    assert.deepEqual(dmBasicCalls[0].secShortNameList, ["26华新K1", "26华新K2"]);
    assert.deepEqual(dmPayload.issueGroup.tranches.map((t) => t.shortName), ["26华新K1", "26华新K2"]);

    const qbRes = await onRequestGet({
      env: { APP_PASSWORD: "pw", QB_ACCESS_KEY: "qb-secret", BOND_DATA_SOURCE_MODE: "qb" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华新K1/K2", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "qb" },
      }),
    });
    const qbPayload = await qbRes.json();
    assert.equal(qbRes.status, 200);
    assert.deepEqual(qbPayload.issueGroup.tranches.map((t) => t.shortName), ["26华新K1", "26华新K2"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("pre-issue K1 with only issueStartDate and auto-mode DM/QB T-1 subscribe vs T start date both group K1/K2", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuer = "华新建材集团股份有限公司";
  const full1 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种一)`;
  const full2 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种二)`;
  // (a) QB pre-issue with no bondDimInfo (so normalized.subscribeDate is empty, only issueStartDate is set)
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    const api = parsed.pathname.split("/").at(-1);
    if (api === "creditBondIssueInfo") {
      const map = {
        "26华新K1": [{ sec_shrt_nm: "26华新K1", sec_full_nm: full1, ss_sec_code: "246497.SH", inst_nm: issuer, iss_strt_dt: 20261215, sec_trm: "2Y", pln_iss_sz: "7.5亿", sts: "发行中" }],
        "26华新K2": [{ sec_shrt_nm: "26华新K2", sec_full_nm: full2, ss_sec_code: "246498.SH", inst_nm: issuer, iss_strt_dt: 20261215, sec_trm: "5Y", pln_iss_sz: "7.5亿", sts: "发行中" }],
      };
      return Response.json({ code: 200, data: map[parsed.searchParams.get("sec_shrt_nm")] || [] });
    }
    return Response.json({ code: 200, data: [] });
  };
  try {
    const res = await onRequestGet({
      env: { APP_PASSWORD: "pw", QB_ACCESS_KEY: "qb-secret", BOND_DATA_SOURCE_MODE: "qb" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华新K1", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "qb" },
      }),
    });
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.normalized.subscribeDate, "");
    assert.equal(payload.normalized.issueStartDate, "2026-12-15");
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.shortName), ["26华新K1", "26华新K2"]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // (b) auto mode: DM returns K1 with subscribe_date 2026-12-14 & issue_start_date 2026-12-15; QB returns K2 with iss_strt_dt 20261215
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes("qeubee.cn")) {
      const parsed = new URL(href);
      const api = parsed.pathname.split("/").at(-1);
      if (api === "creditBondIssueInfo") {
        const name = parsed.searchParams.get("sec_shrt_nm");
        if (name === "26华新K2") {
          return Response.json({ code: 200, data: [{ sec_shrt_nm: "26华新K2", sec_full_nm: full2, ss_sec_code: "246498.SH", inst_nm: issuer, iss_strt_dt: 20261215, sec_trm: "5Y", pln_iss_sz: "7.5亿", sts: "发行中" }] });
        }
        return Response.json({ code: 200, data: [] });
      }
      return Response.json({ code: 200, data: [] });
    }
    let data = { list: [] };
    if (href.includes("/bond/basic-info/info")) {
      data = [{ security_id: "246497.SH", sec_short_name: "26华新K1", sec_full_name: full1, issuer_name: issuer, bond_matu: "2Y", iss_start_date: "2026-12-15" }];
    } else if (href.includes("/bond/primary/data")) {
      data = { list: [{ security_id: "246497.SH", sec_short_name: "26华新K1", sec_full_name: full1, issuer_full_name: issuer, bond_issue_tenor: "2Y", plan_issue_amount: 75000, subscribe_date: "2026-12-14", issue_start_date: "2026-12-15" }] };
    } else if (href.includes("/company/basic-info/info")) {
      data = [{ com_full_name: issuer }];
    }
    return Response.json({ data: __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret) });
  };
  try {
    const res = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, QB_ACCESS_KEY: "qb-secret", BOND_DATA_SOURCE_MODE: "auto" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华新K1", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "auto" },
      }),
    });
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.shortName), ["26华新K1", "26华新K2"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("QB sibling probing never merges K1/K2 across different periods, different issuers, or missing full names", async () => {
  const originalFetch = globalThis.fetch;
  const issuer = "华新建材集团股份有限公司";
  const k1Base = {
    sec_shrt_nm: "26华新K1",
    sec_full_nm: `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)`,
    ss_sec_code: "246497.SH",
    inst_nm: issuer,
    iss_strt_dt: 20261215,
    sec_trm: "2Y",
    sts: "发行中",
  };
  const negativeCases = [
    { label: "different period same day", k2: { ...k1Base, sec_shrt_nm: "26华新K2", ss_sec_code: "246498.SH", sec_full_nm: `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第二期)` } },
    { label: "different period different day", k2: { ...k1Base, sec_shrt_nm: "26华新K2", ss_sec_code: "246498.SH", iss_strt_dt: 20261218, sec_full_nm: `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第二期)` } },
    { label: "different issuer", k2: { ...k1Base, sec_shrt_nm: "26华新K2", ss_sec_code: "246498.SH", inst_nm: "华电新能源集团股份有限公司" } },
    { label: "missing full name", k1: { ...k1Base, sec_full_nm: "" }, k2: { ...k1Base, sec_shrt_nm: "26华新K2", ss_sec_code: "246498.SH", sec_full_nm: "" } },
  ];
  for (const item of negativeCases) {
    const row1 = item.k1 || k1Base;
    globalThis.fetch = async (url) => {
      const parsed = new URL(String(url));
      const api = parsed.pathname.split("/").at(-1);
      if (api === "creditBondIssueInfo") {
        const name = parsed.searchParams.get("sec_shrt_nm");
        return Response.json({ code: 200, data: name === "26华新K1" ? [row1] : name === "26华新K2" ? [item.k2] : [] });
      }
      return Response.json({ code: 200, data: [] });
    };
    try {
      const response = await onRequestGet({
        env: { APP_PASSWORD: "pw", QB_ACCESS_KEY: "qb-secret", BOND_DATA_SOURCE_MODE: "qb" },
        request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华新K1", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
          headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "qb" },
        }),
      });
      const payload = await response.json();
      assert.equal(payload.ok, true, item.label);
      assert.equal(payload.issueGroup, null, `must not merge K1/K2 when ${item.label}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test("DM mode hydrates sec_full_name for primary/data K2 (no sec_full_name in DM primary schema) in both stage=core and full lookup", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuer = "华新建材集团股份有限公司";
  const full1 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种一)`;
  const full2 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种二)`;
  const startMs = Date.parse("2026-12-15T00:00:00+08:00");
  const subMs = Date.parse("2026-12-14T00:00:00+08:00");
  const basicCatalog = [
    { security_id: "246497.SH", sec_short_name: "26华新K1", sec_full_name: full1, issuer_name: issuer, bond_matu: "2Y", iss_start_date: "2026-12-15", new_coup_rate: 0 },
    { security_id: "246498.SH", sec_short_name: "26华新K2", sec_full_name: full2, issuer_name: issuer, bond_matu: "5Y", iss_start_date: "2026-12-15", new_coup_rate: 0 },
  ];
  const basicCalls = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    const req = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = { list: [] };
    if (href.includes("/bond/basic-info/info")) {
      basicCalls.push(req);
      data = basicCatalog.filter((row) =>
        (req.secShortNameList?.includes(row.sec_short_name))
        || (req.securityIdList?.includes(row.security_id)));
    } else if (href.includes("/bond/primary/data")) {
      // Real DM /bond/primary/data schema has NO sec_full_name field and returns epoch-ms dates.
      data = {
        list: [
          { security_id: "246497.SH", sec_short_name: "26华新K1", issuer_full_name: issuer, bond_issue_tenor: "2Y", plan_issue_amount: 75000, subscribe_rate: "1.2-2.2", subscribe_date: subMs, issue_start_date: startMs },
          { security_id: "246498.SH", sec_short_name: "26华新K2", issuer_full_name: issuer, bond_issue_tenor: "5Y", plan_issue_amount: 75000, subscribe_rate: "1.5-2.5", subscribe_date: subMs, issue_start_date: startMs },
        ],
      };
    } else if (href.includes("/company/basic-info/info")) {
      data = [{ com_full_name: issuer }];
    }
    return Response.json({ data: __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret) });
  };
  try {
    for (const extra of [{ shortName: "26华新K1", stage: "core", scope: "intake" }, { shortName: "26华新K1" }]) {
      const res = await onRequestGet({
        env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, BOND_DATA_SOURCE_MODE: "dm" },
        request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ ...extra, startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
          headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "dm" },
        }),
      });
      const payload = await res.json();
      assert.equal(res.status, 200);
      assert.equal(payload.ok, true);
      assert.deepEqual(payload.issueGroup.tranches.map((t) => t.shortName), ["26华新K1", "26华新K2"]);
      assert.deepEqual(payload.issueGroup.tranches.map((t) => t.tenor), ["2Y", "5Y"]);
      assert.deepEqual(payload.issueGroup.tranches.map((t) => t.inquiryRange), ["1.2-2.2", "1.5-2.5"]);
      assert.deepEqual(payload.issueGroup.tranches.map((t) => t.planScale), [7.5, 7.5]);
    }
    assert.ok(basicCalls.some((c) => Array.isArray(c.secShortNameList) && c.secShortNameList.includes("26华新K2") && Array.isArray(c.fieldNames) && c.fieldNames.includes("secFullName")));
    assert.equal(basicCalls.some((c) => Array.isArray(c.securityIdList) && c.securityIdList.includes("246498.SH")), false, "parallel prefetch should eliminate follow-up securityIdList hydration RTT");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // When K1 fullName has no explicit (品种一) marker, Pass 1 still hydrates K2 by securityIdList with lightweight fieldNames.
  const unmarkedFull = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)`;
  const hydrateCalls = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    const req = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = { list: [] };
    if (href.includes("/bond/basic-info/info")) {
      hydrateCalls.push(req);
      data = [
        { security_id: "246497.SH", sec_short_name: "26华新K1", sec_full_name: unmarkedFull, issuer_name: issuer, bond_matu: "2Y", iss_start_date: "2026-12-15" },
        { security_id: "246498.SH", sec_short_name: "26华新K2", sec_full_name: unmarkedFull, issuer_name: issuer, bond_matu: "5Y", iss_start_date: "2026-12-15" },
      ].filter((row) => req.secShortNameList?.includes(row.sec_short_name) || req.securityIdList?.includes(row.security_id));
    } else if (href.includes("/bond/primary/data")) {
      data = {
        list: [
          { security_id: "246497.SH", sec_short_name: "26华新K1", issuer_full_name: issuer, bond_issue_tenor: "2Y", plan_issue_amount: 75000, subscribe_rate: "1.2-2.2", subscribe_date: subMs, issue_start_date: startMs },
          { security_id: "246498.SH", sec_short_name: "26华新K2", issuer_full_name: issuer, bond_issue_tenor: "5Y", plan_issue_amount: 75000, subscribe_rate: "1.5-2.5", subscribe_date: subMs, issue_start_date: startMs },
        ],
      };
    }
    return Response.json({ data: __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret) });
  };
  try {
    const res = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, BOND_DATA_SOURCE_MODE: "dm" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华新K1", stage: "core", scope: "intake", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "dm" },
      }),
    });
    const payload = await res.json();
    assert.equal(res.status, 200);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.shortName), ["26华新K1", "26华新K2"]);
    assert.ok(hydrateCalls.some((c) => Array.isArray(c.securityIdList) && c.securityIdList.includes("246498.SH") && Array.isArray(c.fieldNames) && c.fieldNames.includes("secFullName")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("DM mode probes basic-info/info for sibling K2 when primary/data omits K2 but K1 has (品种一), and rejects different-period K2", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuer = "华新建材集团股份有限公司";
  const full1 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种一)`;
  const full2Same = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种二)`;
  const full2Diff = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第二期)(品种二)`;

  // (a) primary/data returns only K1; basic-info/info has K2 for same period -> discovers K2.
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    const req = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = { list: [] };
    if (href.includes("/bond/basic-info/info")) {
      const catalog = [
        { security_id: "246497.SH", sec_short_name: "26华新K1", sec_full_name: full1, issuer_name: issuer, bond_matu: "2Y", iss_start_date: "2026-12-15" },
        { security_id: "246498.SH", sec_short_name: "26华新K2", sec_full_name: full2Same, issuer_name: issuer, bond_matu: "5Y", iss_start_date: "2026-12-15" },
      ];
      data = catalog.filter((row) => req.secShortNameList?.includes(row.sec_short_name));
    } else if (href.includes("/bond/primary/data")) {
      data = { list: [{ security_id: "246497.SH", sec_short_name: "26华新K1", issuer_full_name: issuer, bond_issue_tenor: "2Y", issue_start_date: "2026-12-15" }] };
    }
    return Response.json({ data: __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret) });
  };
  try {
    const res = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, BOND_DATA_SOURCE_MODE: "dm" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华新K1", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "dm" },
      }),
    });
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.shortName), ["26华新K1", "26华新K2"]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // (b) primary/data has K1+K2 (no sec_full_name), hydration reveals K2 is (第二期) -> must NOT merge.
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    const req = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = { list: [] };
    if (href.includes("/bond/basic-info/info")) {
      const catalog = [
        { security_id: "246497.SH", sec_short_name: "26华新K1", sec_full_name: full1, issuer_name: issuer, bond_matu: "2Y", iss_start_date: "2026-12-15" },
        { security_id: "246498.SH", sec_short_name: "26华新K2", sec_full_name: full2Diff, issuer_name: issuer, bond_matu: "5Y", iss_start_date: "2026-12-15" },
      ];
      data = catalog.filter((row) => req.secShortNameList?.includes(row.sec_short_name) || req.securityIdList?.includes(row.security_id));
    } else if (href.includes("/bond/primary/data")) {
      data = {
        list: [
          { security_id: "246497.SH", sec_short_name: "26华新K1", issuer_full_name: issuer, bond_issue_tenor: "2Y", issue_start_date: "2026-12-15" },
          { security_id: "246498.SH", sec_short_name: "26华新K2", issuer_full_name: issuer, bond_issue_tenor: "5Y", issue_start_date: "2026-12-15" },
        ],
      };
    }
    return Response.json({ data: __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret) });
  };
  try {
    const res = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, BOND_DATA_SOURCE_MODE: "dm" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华新K1", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "dm" },
      }),
    });
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.issueGroup, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auto mode merges DM epoch-ms primary/data (without sec_full_name) with QB creditBondIssueInfo secFullName for 26华新K1/K2", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "1234567890abcdef";
  const issuer = "华新建材集团股份有限公司";
  const full1 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种一)`;
  const full2 = `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种二)`;
  const startMs = Date.parse("2026-12-15T00:00:00+08:00");
  const subMs = Date.parse("2026-12-14T00:00:00+08:00");
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href.includes("qeubee.cn")) {
      const parsed = new URL(href);
      const api = parsed.pathname.split("/").at(-1);
      if (api === "creditBondIssueInfo") {
        const rows = [
          { sec_shrt_nm: "26华新K1", sec_full_nm: full1, ss_sec_code: "246497.SH", inst_nm: issuer, iss_strt_dt: 20261215, sec_trm: "2Y", bid_low_lim: 1.2, bid_upr_lim: 2.2, pln_iss_sz: "7.5亿", sts: "发行中" },
          { sec_shrt_nm: "26华新K2", sec_full_nm: full2, ss_sec_code: "246498.SH", inst_nm: issuer, iss_strt_dt: 20261215, sec_trm: "5Y", bid_low_lim: 1.5, bid_upr_lim: 2.5, pln_iss_sz: "7.5亿", sts: "发行中" },
        ];
        if (parsed.searchParams.get("iss_strt_dt") === "20261215") return Response.json({ code: 200, data: rows });
        const sn = parsed.searchParams.get("sec_shrt_nm");
        return Response.json({ code: 200, data: rows.filter((r) => r.sec_shrt_nm === sn) });
      }
      return Response.json({ code: 200, data: [] });
    }
    const req = JSON.parse(__test__.sm4DecryptFromBase64Url(init.body, secret));
    let data = { list: [] };
    if (href.includes("/bond/basic-info/info")) {
      data = [
        { security_id: "246497.SH", sec_short_name: "26华新K1", sec_full_name: full1, issuer_name: issuer, bond_matu: "2Y", iss_start_date: "2026-12-15", new_coup_rate: 0 },
      ].filter((r) => req.secShortNameList?.includes(r.sec_short_name));
    } else if (href.includes("/bond/primary/data")) {
      data = {
        list: [
          { security_id: "246497.SH", sec_short_name: "26华新K1", issuer_full_name: issuer, bond_issue_tenor: "2Y", plan_issue_amount: 75000, subscribe_rate: "1.2-2.2", subscribe_date: subMs, issue_start_date: startMs },
          { security_id: "246498.SH", sec_short_name: "26华新K2", issuer_full_name: issuer, bond_issue_tenor: "5Y", plan_issue_amount: 75000, subscribe_rate: "1.5-2.5", subscribe_date: subMs, issue_start_date: startMs },
        ],
      };
    } else if (href.includes("/company/basic-info/info")) {
      data = [{ com_full_name: issuer }];
    }
    return Response.json({ data: __test__.sm4EncryptToBase64Url(JSON.stringify({ code: 0, data }), secret) });
  };
  try {
    const res = await onRequestGet({
      env: { APP_PASSWORD: "pw", INNO_APP_KEY: "app", INNO_APP_SECRET: secret, QB_ACCESS_KEY: "qb-secret", BOND_DATA_SOURCE_MODE: "auto" },
      request: new Request(`http://127.0.0.1/api/dm/lookup?${new URLSearchParams({ shortName: "26华新K1", stage: "core", scope: "intake", startDate: "2026-12-01", endDate: "2026-12-20" })}`, {
        headers: { Authorization: "Bearer pw", "X-Bond-Data-Source": "auto" },
      }),
    });
    const payload = await res.json();
    assert.equal(res.status, 200);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.shortName), ["26华新K1", "26华新K2"]);
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.tenor), ["2Y", "5Y"]);
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.inquiryRange), ["1.2-2.2", "1.5-2.5"]);
    assert.deepEqual(payload.issueGroup.tranches.map((t) => t.planScale), [7.5, 7.5]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
