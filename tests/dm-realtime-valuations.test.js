import assert from "node:assert/strict";
import test from "node:test";

import { __test__, onRequestPost } from "../functions/api/dm/realtime-valuations.js";

const BASIC_INFO_PATH = "/dm-quant-func-service/api/v1/bond/basic-info/info";
const VALUATION_DATA_PATH = "/dm-quant-func-service/api/v1/bond/valuation/data";

test("returns latest ChinaBond and CSI valuations with the correct exercise basis", async () => {
  const calls = [];
  const response = await onRequestPost(context({
    securityIds: ["102482906.IB"],
    post: async (path, request) => {
      calls.push({ path, request });
      if (path === BASIC_INFO_PATH) {
        return [{
          security_id: "102482906.IB",
          sec_short_name: "24山东机场MTN001",
          next_option_date: "2027-06-01",
        }];
      }
      assert.equal(path, VALUATION_DATA_PATH);
      if (request.valuationSource === 1) {
        return [
          {
            security_id: "102482906.IB",
            valuation_source: "1",
            valuation_date: "2026-09-03",
            valuation_type: "到期",
            reliability: "推荐",
            valuation_yield: 2.3,
            valuation_net_price: 99.8,
          },
          {
            security_id: "102482906.IB",
            valuation_source: "1",
            valuation_date: "2026-09-04",
            valuation_type: "到期",
            reliability: "非推荐",
            valuation_yield: 2.27,
            valuation_net_price: 99.9,
          },
          {
            security_id: "102482906.IB",
            valuation_source: "1",
            valuation_date: "2026-09-04",
            valuation_type: "行权",
            reliability: "推荐",
            valuation_yield: 2.25,
            valuation_net_price: 100.2234,
          },
        ];
      }
      assert.equal(request.valuationSource, 2);
      return [
        {
          security_id: "102482906.IB",
          valuation_source: "2",
          valuation_date: "2026-09-04",
          valuation_type: "到期",
          reliability: "",
          valuation_yield: 2.28,
          valuation_net_price: 99.85,
        },
        {
          security_id: "102482906.IB",
          valuation_source: "2",
          valuation_date: "2026-09-04",
          valuation_type: "行权",
          reliability: "推荐",
          valuation_yield: 2.26,
          valuation_net_price: 100.201,
        },
      ];
    },
  }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.sourcePath, VALUATION_DATA_PATH);
  assert.equal(payload.rows[0].preferredBasis, "行权");
  assert.deepEqual(payload.rows[0].chinaBond, {
    securityId: "102482906.IB",
    date: "2026-09-04",
    yield: 2.25,
    netPrice: 100.2234,
    basis: "行权",
    field: "cbYte",
    reliability: "推荐",
    dataSource: 1,
  });
  assert.equal(payload.rows[0].chinaSecurities.yield, 2.26);
  const valCalls = calls.filter((call) => call.path === VALUATION_DATA_PATH);
  assert.equal(valCalls.length, 2);
  assert.deepEqual(valCalls.map((call) => call.request.valuationSource).sort(), [1, 2]);
  assert.ok(valCalls[0].request.fieldNames.includes("valuationYield"));
  assert.ok(valCalls[0].request.fieldNames.includes("valuationNetPrice"));
});

test("uses maturity valuation for an ordinary bond and preserves missing institutions", () => {
  const result = __test__.buildValuationRow({
    securityId: "250004.IB",
    basic: { security_id: "250004.IB", sec_short_name: "25测试债04" },
    requestedDate: "2026-09-04",
    marketRows: [{
      security_id: "250004.IB",
      valuation_source: "1",
      valuation_date: "2026-09-04",
      valuation_type: "到期",
      valuation_yield: 1.955,
      valuation_net_price: 101.02,
    }],
  });

  assert.equal(result.preferredBasis, "到期");
  assert.equal(result.chinaBond.yield, 1.955);
  assert.equal(result.chinaBond.basis, "到期");
  assert.equal(result.chinaSecurities, null);
});

test("sends up to 500 securities per institution in a single batch and survives partial single-source failure", async () => {
  const calls = [];
  const securityIds = Array.from({ length: 11 }, (_, index) => `${String(250001 + index).padStart(6, "0")}.IB`);
  const response = await onRequestPost(context({
    securityIds,
    post: async (path, request) => {
      calls.push({ path, request });
      if (path === BASIC_INFO_PATH) return [];
      if (request.valuationSource === 2) throw new Error("CSI temporary error");
      return request.securityIdList.map((securityId) => ({
        securityId,
        valuationSource: "1",
        valuationDate: request.endDate,
        valuationType: "到期",
        reliability: "推荐",
        valuationYield: 2.01,
        valuationNetPrice: 100.1,
      }));
    },
  }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.rows.length, 11);
  const marketCalls = calls.filter((call) => call.path === VALUATION_DATA_PATH);
  assert.equal(marketCalls.length, 2);
  assert.deepEqual(marketCalls.map((call) => call.request.securityIdList.length), [11, 11]);
  assert.equal(payload.rows[0].chinaBond.yield, 2.01);
  assert.equal(payload.rows[0].chinaSecurities, null);
});

function context({ securityIds, post }) {
  return {
    request: new Request("http://127.0.0.1:8788/api/dm/realtime-valuations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ securityIds }),
    }),
    env: { INNO_APP_KEY: "test-key", INNO_APP_SECRET: "test-secret" },
    data: { dmClient: { post } },
  };
}
