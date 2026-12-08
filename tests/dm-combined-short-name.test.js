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
