import test from "node:test";
import assert from "node:assert/strict";

import {
  applySecondaryPendingDraftRows,
  applyCodeMappingText,
  buildPrimaryAwardTrades,
  buildSecondaryOfferListText,
  calculateShadowInventory,
  isValidSecondaryNetPrice,
  markSecondaryTradeFrontOffice,
  normalizeSecondaryInventoryPositions,
  normalizeSecondaryOrders,
  normalizeSecondaryTrade,
  normalizeSecondaryTrades,
  parseInventoryLedgerRows,
  parseInventorySnapshotText,
  parseSecondaryOrderText,
  parseSecondaryTradeIntake,
  parseSecondaryTradeText,
  pendingCodeTrades,
  pendingSecondaryTrades,
  secondaryDashboardCounts,
  secondaryTradeMissingFields,
  secondaryTradesForLedger,
  updateSecondaryPendingTrade,
  upsertInventoryPositions,
  upsertSecondaryOrders,
  upsertSecondaryTrades,
} from "../secondary-inventory.js";

test("parses inventory snapshots and daily offer lists", () => {
  const positions = parseInventorySnapshotText("SDR 280680.SH 25联投17 余额5000万", {
    snapshotDate: "2026-06-18",
  });
  const orders = parseSecondaryOrderText("SDR 280680.SH 25联投17 挂卖2000万 净价100.99");

  assert.equal(positions[0].code, "280680.SH");
  assert.equal(positions[0].shortName, "25联投17");
  assert.equal(positions[0].quantityWan, 5000);
  assert.equal(positions[0].snapshotDate, "2026-06-18");
  assert.equal(orders[0].side, "offer");
  assert.equal(orders[0].quantityWan, 2000);
  assert.equal(orders[0].price, "100.99");
});

test("parses internal balance ledger xlsx rows", () => {
  const rows = [
    ["机构名称", "联动分行", "会计分类", "交易组合", "表内/委外", "债券代码", "债券标准代码", "债券简称", "票面利率", "名义本金", "投组信息", "数据业务日期"],
    ["资金营运中心", "南京分行", "AFS", "表内", "表内", "012681333.IB", "012681333", "26苏国信SCP003", 0.0128, 50000000, "BK_BD_AS_SDR", new Date("2026-06-22T00:00:00+08:00")],
    ["资金营运中心", "三明分行", "RECEIVABLE", "表内", "表内", "102501628.IB", "102501628", "25三明城投MTN001", 0.028, 80000000, "BK_BD_RC_THR", new Date("2026-06-22T00:00:00+08:00")],
    ["资金营运中心", "", "TRADING", "表内", "表内", "", "SH265871", "G环农2A3", 0.024, 12000000, "BK_BD_AS_TX", "2026-06-22"],
  ];
  const positions = parseInventoryLedgerRows(rows);

  assert.equal(positions.length, 3);
  assert.equal(positions[0].account, "SDR");
  assert.equal(positions[0].quantityWan, 5000);
  assert.equal(positions[0].snapshotDate, "2026-06-22");
  assert.equal(positions[1].account, "THR");
  assert.equal(positions[1].quantityWan, 8000);
  assert.equal(positions[2].account, "TX");
  assert.equal(positions[2].code, "265871.SH");
  assert.equal(positions[2].quantityWan, 1200);
});

test("parses balance ledger rows with alternate headers and comma amounts", () => {
  const rows = [
    ["证券代码", "证券简称", "持仓面值", "投资组合", "业务日期"],
    ["245129.SH", "26南控01", "50,000,000.00", "BK_BD_AS_SDR", "2026-06-25"],
    ["SZ524746", "26工控K2", "3,000万", "BK_BD_AS_TX", "2026-06-25"],
  ];
  const positions = parseInventoryLedgerRows(rows);

  assert.equal(positions.length, 2);
  assert.equal(positions[0].code, "245129.SH");
  assert.equal(positions[0].quantityWan, 5000);
  assert.equal(positions[0].account, "SDR");
  assert.equal(positions[1].code, "524746.SZ");
  assert.equal(positions[1].quantityWan, 3000);
  assert.equal(positions[1].account, "TX");
});

test("parses regional OFR quote lists with optional amount", () => {
  const orders = parseSecondaryOrderText(`OFR
陕西（西安）
281640.SH，26西轨03，1.93*ofr
012681284.IB，26陕西金控SCP003，3000，净价100*ofr
24广越04，OFR估值
25广越03，OFR净价100
24华阳新材MTN010B，估值-2*ofr`);

  assert.equal(orders.length, 5);
  assert.equal(orders[0].code, "281640.SH");
  assert.equal(orders[0].shortName, "26西轨03");
  assert.equal(orders[0].quantityWan, 0);
  assert.equal(orders[0].yieldRate, 1.93);
  assert.equal(orders[0].region, "陕西（西安）");
  assert.equal(orders[1].quantityWan, 3000);
  assert.equal(orders[1].price, "100");
  assert.equal(orders[2].shortName, "24广越04");
  assert.equal(orders[2].price, "估值");
  assert.equal(orders[3].price, "100");
  assert.equal(orders[4].shortName, "24华阳新材MTN010B");
  assert.equal(orders[4].price, "估值-2");
  assert.equal(orders[4].yieldRate, null);
});

test("exports active offer orders as grouped OFR text", () => {
  const cleanOrders = parseSecondaryOrderText(`OFR
陕西（西安）
281640.SH，26西轨03，1.93*ofr
012681284.IB，26陕西金控SCP003，3000，净价100*ofr

广东（广州）
25广越03，OFR净价100
24广越04，OFR估值`);
  const dirtyOldOrders = [
    { side: "offer", code: "281640.SH", shortName: "26??03", quantityWan: 0, yieldRate: 1.93, status: "active", sourceText: "281640.SH，26??03，1.93*ofr" },
    { side: "offer", code: "", shortName: "24????", quantityWan: 0, price: "??-2", status: "active", sourceText: "24????，??-2*ofr" },
  ];

  const text = buildSecondaryOfferListText([...cleanOrders, ...dirtyOldOrders]);

  assert.equal(text, [
    "OFR",
    "",
    "陕西（西安）",
    "281640.SH，26西轨03，1.93*ofr",
    "012681284.IB，26陕西金控SCP003，3000，净价100*ofr",
    "",
    "广东（广州）",
    "25广越03，净价100*ofr",
    "24广越04，OFR估值",
  ].join("\n"));
});

test("updates existing secondary offer by code when a grouped quote is re-imported", () => {
  let state = { secondaryInventoryPositions: [], secondaryOrders: [], secondaryTrades: [] };
  state = upsertSecondaryOrders(state, [{ code: "281640.SH", shortName: "26??03", yieldRate: 1.93, status: "active" }]);
  state = upsertSecondaryOrders(state, parseSecondaryOrderText(`OFR
陕西（西安）
281640.SH，26西轨03，1.93*ofr`));

  assert.equal(state.secondaryOrders.length, 1);
  assert.equal(state.secondaryOrders[0].shortName, "26西轨03");
  assert.equal(state.secondaryOrders[0].region, "陕西（西安）");
});

test("re-imported secondary offer list controls export order", () => {
  let state = { secondaryInventoryPositions: [], secondaryOrders: [], secondaryTrades: [] };
  state = upsertSecondaryOrders(state, [
    { code: "524474.SZ", shortName: "25??K2", yieldRate: 1.84, status: "active" },
    { code: "281640.SH", shortName: "26??03", yieldRate: 1.93, status: "active" },
  ]);
  state = upsertSecondaryOrders(state, parseSecondaryOrderText(`OFR
陕西（西安）
281640.SH，26西轨03，1.93*ofr
524474.SZ，25长汇K2，1.84*ofr`));

  const text = buildSecondaryOfferListText(state.secondaryOrders);
  assert.match(text, /281640\.SH，26西轨03，1\.93\*ofr\n524474\.SZ，25长汇K2，1\.84\*ofr/);
});

test("drops garbled secondary records from loaded state", () => {
  const positions = normalizeSecondaryInventoryPositions([
    { code: "281640.SH", shortName: "26??03", quantityWan: 3000, sourceText: "???? AFS ?? 281640.SH 3000" },
    { code: "102682346.IB", shortName: "26JSGMTN002", quantityWan: 6000 },
  ]);
  const orders = normalizeSecondaryOrders([
    { code: "281640.SH", shortName: "26??03", region: "??(??)", yieldRate: 1.93, sourceText: "281640.SH,26??03,1.93*ofr" },
    { code: "102682346.IB", shortName: "26JSGMTN002", yieldRate: 1.9 },
  ]);

  assert.equal(positions.length, 1);
  assert.equal(positions[0].code, "102682346.IB");
  assert.equal(orders.length, 1);
  assert.equal(orders[0].code, "102682346.IB");

  const rows = calculateShadowInventory({
    secondaryInventoryPositions: [{ code: "281640.SH", shortName: "26??03", quantityWan: 3000 }],
    secondaryOrders: [{ code: "281640.SH", shortName: "26??03", status: "active", quantityWan: 1000 }],
    secondaryTrades: [],
  });
  assert.equal(rows.length, 0);
});

test("subtracts unsettled sells from available inventory after a real snapshot", () => {
  let state = { secondaryInventoryPositions: [], secondaryOrders: [], secondaryTrades: [] };
  state = upsertInventoryPositions(state, parseInventorySnapshotText("SDR 280680.SH 25联投17 余额5000万", {
    snapshotDate: "2026-06-18",
  }));
  state = upsertSecondaryTrades(state, parseSecondaryTradeText(
    "SDR 280680.SH 25联投17 5000万 06.18 兴业银行 出给 首创证券 100.990",
    { referenceDate: new Date("2026-06-18T09:00:00+08:00") },
  ));

  const row = calculateShadowInventory(state, { asOfDate: "2026-06-18" })[0];
  assert.equal(row.snapshotQuantityWan, 5000);
  assert.equal(row.soldWan, 5000);
  assert.equal(row.unsettledSellWan, 5000);
  assert.equal(row.availableWan, 0);
  assert.match(row.warning, /未交割卖出/);
});

test("keeps explicitly marked T+1 sells locked before settlement and applies same-day sells explicitly", () => {
  const nextDayTrade = parseSecondaryTradeText("280680.SH 25联投17 1000万 06.18+1 兴业银行 出给 首创证券 100.990", {
    referenceDate: new Date("2026-06-18T09:00:00+08:00"),
  })[0];
  const sameDayTrade = parseSecondaryTradeText("280680.SH 25联投17 1000万 06.18 +0 兴业银行 出给 首创证券 100.990", {
    referenceDate: new Date("2026-06-18T09:00:00+08:00"),
  })[0];

  assert.equal(nextDayTrade.settlementSpeed, 1);
  assert.equal(nextDayTrade.settlementDate, "2026-06-22");
  assert.equal(sameDayTrade.settlementSpeed, 0);
  assert.equal(sameDayTrade.settlementDate, "2026-06-18");
});

test("secondary settlement preserves explicit dates and uses the market calendar for T+1", () => {
  const trade = normalizeSecondaryTrade({ tradeDate: "2026-10-23", settlementSpeed: 1, code: "246129.SH", settlementDate: "2026-10-27" });
  assert.equal(trade.settlementDate, "2026-10-27");
  assert.equal(normalizeSecondaryTrade({ tradeDate: "2026-10-23", settlementSpeed: 1, code: "246129.SH" }).settlementDate, "2026-10-26");
  assert.equal(updateSecondaryPendingTrade(trade, { quantityWan: 1000 }).settlementDate, "2026-10-27");
  assert.equal(markSecondaryTradeFrontOffice(trade, { tradeDate: "2026-10-27", frontOfficePrice: "100" }).settlementDate, "2026-10-28");
});

test("uncovered settlement dates remain pending and cannot create settled buy inventory", () => {
  const trade = normalizeSecondaryTrade({ side: "buy", code: "246129.SH", quantityWan: 1000, tradeDate: "2028-01-04", settlementSpeed: 1 });
  assert.equal(trade.settlementDate, "");
  assert.match(trade.parseWarnings.join("；"), /结算日期待人工确认/);
  const row = calculateShadowInventory({ secondaryTrades: [trade] }, { asOfDate: "2028-01-05" })[0];
  assert.equal(row.settledBuyWan, 0);
  assert.equal(row.pendingBuyWan, 1000);
  const completed = updateSecondaryPendingTrade(trade, { settlementDate: "2028-01-06" });
  assert.equal(completed.settlementDate, "2028-01-06");
  assert.doesNotMatch(completed.parseWarnings.join("；"), /结算日期待人工确认/);
  const draft = applySecondaryPendingDraftRows({ secondaryTrades: [trade] }, [{
    id: trade.id, source: "secondary", dirty: true, settlementDate: "2028-01-07", record: trade.tradeRecord,
  }]).secondaryTrades[0];
  assert.equal(draft.settlementDate, "2028-01-07");
});

test("parses Trade-Phraser style trade elements into pending secondary trades", () => {
  let state = { secondaryInventoryPositions: [], secondaryOrders: [], secondaryTrades: [] };
  state = upsertInventoryPositions(state, parseInventorySnapshotText("SDR 102682346.IB 26酒钢MTN002 余额6000万", {
    snapshotDate: "2026-06-25",
  }));
  const trades = parseSecondaryTradeText(
    "【上海】06.26+0 26酒钢MTN002  102682346.IB 1.9% 5k 兴业银行 出给 建信基金 对话发俞维谦",
    {
      referenceDate: new Date("2026-06-25T09:00:00+08:00"),
      negotiationDate: "2026-06-25",
    },
  );
  state = upsertSecondaryTrades(state, trades);

  assert.equal(trades.length, 1);
  assert.equal(trades[0].intermediary, "上海");
  assert.equal(trades[0].side, "sell");
  assert.equal(trades[0].counterparty, "建信基金");
  assert.equal(trades[0].shortName, "26酒钢MTN002");
  assert.equal(trades[0].code, "102682346.IB");
  assert.equal(trades[0].yieldRate, 1.9);
  assert.equal(trades[0].quantityWan, 5000);
  assert.equal(trades[0].tradeDate, "2026-06-26");
  assert.equal(trades[0].settlementSpeed, 0);
  assert.equal(trades[0].settlementDate, "2026-06-26");
  assert.equal(trades[0].tradeStage, "negotiated");
  assert.equal(trades[0].frontOfficeDone, false);
  assert.equal(trades[0].tradeRecordSource, "trade-phraser-54d42a6");
  assert.equal(trades[0].tradeRecord["收益率(%)"], "1.9");
  assert.equal(Object.keys(trades[0].tradeRecord).length, 19);

  const row = calculateShadowInventory(state, { asOfDate: "2026-06-25" })[0];
  assert.equal(row.snapshotQuantityWan, 6000);
  assert.equal(row.soldWan, 5000);
  assert.equal(row.availableWan, 1000);
});

test("requires missing trade elements to be completed instead of inventing date or clearing speed", () => {
  const result = parseSecondaryTradeIntake(
    "【北京】 9.38Y 102585170.IB 25国新控股MTN003(稳增长扩投资专项债) 2.10 1000 中信证券 出给 兴业银行 对话发兴业银行俞维谦",
    { negotiationDate: "2026-07-24" },
  );
  const pending = result.trades[0];

  assert.equal(pending.tradeRecord["交易日"], "");
  assert.equal(pending.tradeRecord["清算速度(0/1)"], "");
  assert.deepEqual(
    secondaryTradeMissingFields(pending).map((field) => field.key),
    ["tradeDate", "settlementSpeed", "frontOfficePrice"],
  );

  const completed = updateSecondaryPendingTrade(pending, {
    tradeDate: "2026-07-24",
    settlementSpeed: "0",
    shortName: "25国新控股MTN003",
    bondType: "中期票据",
    yieldRate: "2.105",
    valuationYield: "2.03",
    tradeCounterparty: "SDR 国际",
    portfolio: "SDR",
    cost: "2.06",
    spread: "5",
    settlementSpeedText: "T+0",
    settlementMethod: "券款对付",
    frontOfficePrice: "100.125",
  });
  assert.equal(completed.tradeRecord["交易日"], "2026-07-24");
  assert.equal(completed.tradeRecord["清算速度(0/1)"], "0");
  assert.equal(completed.tradeRecord["债券简称"], "25国新控股MTN003");
  assert.equal(completed.tradeRecord["债券类型"], "中期票据");
  assert.equal(completed.tradeRecord["收益率(%)"], "2.105");
  assert.equal(completed.tradeRecord["估值收益率"], "2.03");
  assert.equal(completed.tradeRecord["交易对手"], "SDR 国际");
  assert.equal(completed.tradeRecord["组合"], "SDR");
  assert.equal(completed.tradeRecord["成本"], "2.06");
  assert.equal(completed.tradeRecord["价差"], "5");
  assert.equal(completed.tradeRecord["清算速度"], "T+0");
  assert.equal(completed.tradeRecord["结算方式"], "券款对付");
  assert.equal(completed.tradeRecord["净价"], "100.125");
  assert.deepEqual(secondaryTradeMissingFields(completed), []);
  assert.doesNotMatch(completed.parseWarnings.join("；"), /未识别交易日|未识别清算速度/);
});

test("saves spreadsheet drafts without turning pending trades into completed trades", () => {
  const pending = parseSecondaryTradeIntake(
    "【北京】259D 26广州产投SCP006 012681665.IB 1.52 5000 7.20+0 兴业银行 出给 国泰海通，对话发给兴业银行俞维谦",
    { negotiationDate: "2026-07-17", referenceDate: new Date("2026-07-17T09:00:00+08:00") },
  ).trades[0];
  const next = applySecondaryPendingDraftRows({ secondaryTrades: [pending] }, [{
    id: pending.id,
    source: "secondary",
    dirty: true,
    record: {
      ...pending.tradeRecord,
      债券类型: "超短期融资券",
      估值收益率: "1.49",
      净价: "99.87",
    },
    fieldSources: {
      债券简称: "dm",
      债券类型: "dm",
      估值收益率: "dm",
      净价: "manual",
    },
    dmLookup: {
      status: "complete",
      requestedDate: "2026-07-16",
      valuationDate: "2026-07-16",
      valuationField: "cbYtm",
    },
  }]);

  const saved = next.secondaryTrades[0];
  assert.equal(saved.frontOfficeDone, false);
  assert.equal(saved.tradeStage, "negotiated");
  assert.equal(saved.tradeRecord["债券类型"], "超短期融资券");
  assert.equal(saved.tradeRecord["估值收益率"], "1.49");
  assert.equal(saved.tradeRecord["净价"], "99.87");
  assert.equal(saved.tradeRecordSources["估值收益率"], "dm");
  assert.equal(saved.tradeRecordDm.status, "complete");
});

test("clearing a saved net price keeps a pending trade incomplete", () => {
  const pending = updateSecondaryPendingTrade(parseSecondaryTradeIntake(
    "【北京】259D 26广州产投SCP006 012681665.IB 1.52 5000 7.20+0 兴业银行 出给 国泰海通，对话发给兴业银行俞维谦",
    { negotiationDate: "2026-07-17", referenceDate: new Date("2026-07-17T09:00:00+08:00") },
  ).trades[0], { frontOfficePrice: "99.87" });
  const next = applySecondaryPendingDraftRows({ secondaryTrades: [pending] }, [{
    id: pending.id,
    source: "secondary",
    dirty: true,
    record: { ...pending.tradeRecord, 净价: "" },
    fieldSources: { 净价: "manual" },
  }]).secondaryTrades[0];

  assert.equal(next.frontOfficePrice, "");
  assert.equal(next.price, "");
  assert.equal(next.tradeRecord["净价"], "");
  assert.equal(secondaryTradeMissingFields(next).some((field) => field.key === "frontOfficePrice"), true);
});

test("does not mistake a remaining-term token for the bond short name", () => {
  const trade = parseSecondaryTradeText(
    "【国际】 19.9Y(休2) 102682206.IB 26电网MTN018 AAA 2.3325 1000 7月27日+0 兴业银行 出给 人保资产",
    { negotiationDate: "2026-07-24" },
  )[0];

  assert.equal(trade.remainingTerm, "19.9Y(休2)");
  assert.equal(trade.shortName, "26电网MTN018");
  assert.equal(trade.code, "102682206.IB");
});

test("repairs an already stored trade whose short name is actually its remaining term", () => {
  const [trade] = normalizeSecondaryTrades([{
    code: "102682206.IB",
    shortName: "19.9Y(休2)",
    sourceText: "【国际】 19.9Y(休2) 102682206.IB 26电网MTN018 AAA 2.3325 1000 7月27日+0 兴业银行 出给 人保资产",
  }]);

  assert.equal(trade.shortName, "26电网MTN018");
  assert.equal(trade.remainingTerm, "");
});

test("turns pasted public and PPN trade elements into pending trades", () => {
  const input = `【广州】4.90Y  524835.SZ  26越产02  1.97  3000  07.20交易所  兴业银行 出给 华创证券 联系联储证券 熊丹丹 99.346
【国利】 1) 4.78Y(休1)    245129.SH    26南控01    1.83  4000   07.20交易所 兴业银行 出给 中泰证券资管
【北京】259D    26广州产投SCP006    012681665.IB  1.52  5000 7.20+0 兴业银行 出给 国泰海通，对话发给兴业银行俞维谦
【上海】2.80Y  26测试PPN001  032680001.IB  2.05  2000  07.20+0 兴业银行 出给 某理财`;
  const result = parseSecondaryTradeIntake(input, {
    referenceDate: new Date("2026-07-17T09:00:00+08:00"),
    negotiationDate: "2026-07-17",
  });

  assert.equal(result.trades.length, 4);
  assert.equal(result.protocolCandidates.length, 0);
  assert.deepEqual(result.trades.slice(0, 3).map((trade) => trade.code), ["524835.SZ", "245129.SH", "012681665.IB"]);
  assert.deepEqual(result.trades.slice(0, 3).map((trade) => trade.quantityWan), [3000, 4000, 5000]);
  assert.deepEqual(result.trades.slice(0, 3).map((trade) => trade.tradeDate), ["2026-07-20", "2026-07-20", "2026-07-20"]);
  assert.deepEqual(result.trades.slice(0, 3).map((trade) => trade.settlementSpeed), [1, 1, 0]);
  assert.equal(result.trades[0].remainingTerm, "4.90Y");
  assert.equal(result.trades[0].price, "");
  assert.equal(result.trades[0].tradeRecord["净价"], "");
  assert.equal(result.trades[0].contactNote, "联储证券 熊丹丹");
  assert.equal(result.trades[2].contactNote, "兴业银行俞维谦");
  assert.equal(result.trades[3].instrumentScope, "ppn");
});

test("routes explicitly marked exchange private trades away from secondary intake", () => {
  const input = `【深圳】 4.42Y(休1)  280607.SH  25汉投03  私募债  2.0  3000  07.20交易所  兴业银行 出给 南方基金
【上海】 3.00Y  032680001.IB  26测试PPN001  2.05  2000  07.20+0  兴业银行 出给 某理财`;
  const result = parseSecondaryTradeIntake(input, {
    referenceDate: new Date("2026-07-17T09:00:00+08:00"),
  });

  assert.equal(result.protocolCandidates.length, 1);
  assert.equal(result.protocolCandidates[0].instrumentScope, "exchange_private");
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].instrumentScope, "ppn");
  assert.equal(result.diagnostics[0].status, "protocol");
});

test("supports frequent variants found in the 2026 trade record", () => {
  const input = `【国利】 4.57Y+2Y 012681999.IB 26测试MTN001 2.185行权 1E 7月20日+0 兴业银行 出给 测试证券 100净价
【上海】 9.05Y+1Y(休1) 254999.SH 26测试01 2.45/101.677 3kw 7月20日交易所 兴业银行 出给 测试基金`;
  const result = parseSecondaryTradeIntake(input, {
    negotiationDate: "2026-07-17",
  });

  assert.equal(result.trades.length, 2);
  assert.deepEqual(result.trades.map((trade) => trade.remainingTerm), ["4.57Y+2Y", "9.05Y+1Y(休1)"]);
  assert.deepEqual(result.trades.map((trade) => trade.quantityWan), [10000, 3000]);
  assert.deepEqual(result.trades.map((trade) => trade.tradeDate), ["2026-07-20", "2026-07-20"]);
  assert.deepEqual(result.trades.map((trade) => trade.settlementSpeed), [0, 1]);
  assert.equal(result.trades[0].yieldRate, 2.185);
  assert.equal(result.trades[0].price, "100");
  assert.equal(result.trades[1].yieldRate, null);
  assert.equal(result.trades[1].price, "");
  assert.match(result.trades[1].parseWarnings.join("；"), /未识别收益率或净价/);
});

test("keeps PPN in secondary intake even when the text also says private bond", () => {
  const result = parseSecondaryTradeIntake(
    "【北京】 2.80Y 032680999.IB 26测试PPN002 私募债 2.10 1000w 7.20+0 兴业银行 出给 测试资管",
    { negotiationDate: "2026-07-17" },
  );

  assert.equal(result.trades.length, 1);
  assert.equal(result.protocolCandidates.length, 0);
  assert.equal(result.trades[0].instrumentScope, "ppn");
});

test("lists only unconfirmed public and PPN trades as pending", () => {
  const parsed = parseSecondaryTradeText(
    "【广州】4.90Y 524835.SZ 26越产02 1.97 3000 07.20交易所 兴业银行 出给 华创证券",
    { referenceDate: new Date("2026-07-17T09:00:00+08:00") },
  );
  let state = { secondaryTrades: parsed };
  assert.equal(pendingSecondaryTrades(state).length, 1);
  state = {
    ...state,
    secondaryTrades: [markSecondaryTradeFrontOffice(parsed[0], { frontOfficePrice: "99.346" })],
  };
  assert.equal(pendingSecondaryTrades(state).length, 0);
  assert.equal(isValidSecondaryNetPrice("99.346"), true);
  assert.equal(isValidSecondaryNetPrice("1.97"), false);
});

test("warns when active offers exceed inventory after confirmed sells", () => {
  let state = { secondaryInventoryPositions: [], secondaryOrders: [], secondaryTrades: [] };
  state = upsertInventoryPositions(state, parseInventorySnapshotText("SDR 280680.SH 25联投17 余额5000万", {
    snapshotDate: "2026-06-18",
  }));
  state = upsertSecondaryTrades(state, parseSecondaryTradeText(
    "SDR 280680.SH 25联投17 3000万 06.18 兴业银行 出给 首创证券 100.990",
    { referenceDate: new Date("2026-06-18T09:00:00+08:00") },
  ));
  state = upsertSecondaryOrders(state, parseSecondaryOrderText("SDR 280680.SH 25联投17 挂卖2500万 净价101.01"));

  const row = calculateShadowInventory(state, { asOfDate: "2026-06-18" })[0];
  assert.equal(row.availableWan, -500);
  assert.match(row.warning, /可能卖空\s*500万/);
});

test("does not treat order quantity as available inventory", () => {
  let state = { secondaryInventoryPositions: [], secondaryOrders: [], secondaryTrades: [] };
  state = upsertSecondaryOrders(state, parseSecondaryOrderText("102681284.IB 26陕西金控SCP003 3000 净价100*ofr"));

  const rowWithoutSnapshot = calculateShadowInventory(state, { asOfDate: "2026-06-23" })[0];
  assert.equal(rowWithoutSnapshot.snapshotQuantityWan, 0);
  assert.equal(rowWithoutSnapshot.activeOfferWan, 3000);
  assert.equal(rowWithoutSnapshot.availableWan, -3000);
  assert.equal(rowWithoutSnapshot.needsSnapshot, true);
  assert.equal(rowWithoutSnapshot.warning, "缺少库存快照，请先导入余额台账");

  state = upsertInventoryPositions(state, parseInventorySnapshotText("SDR 102681284.IB 26陕西金控SCP003 余额1000万", {
    snapshotDate: "2026-06-23",
  }));
  const rowWithSnapshot = calculateShadowInventory(state, { asOfDate: "2026-06-23" })[0];
  assert.equal(rowWithSnapshot.needsSnapshot, false);
  assert.equal(rowWithSnapshot.snapshotQuantityWan, 1000);
  assert.equal(rowWithSnapshot.activeOfferWan, 3000);
  assert.equal(rowWithSnapshot.availableWan, -2000);
  assert.match(rowWithSnapshot.warning, /可能卖空\s*2000万/);
});

test("marks order-only rows as missing snapshots instead of true sell-empty warnings", () => {
  const state = {
    secondaryInventoryPositions: [],
    secondaryOrders: parseSecondaryOrderText("245129.SH 26南控01 3000 1.76*ofr"),
    secondaryTrades: [],
  };
  const row = calculateShadowInventory(state, { asOfDate: "2026-06-25" })[0];
  const counts = secondaryDashboardCounts(state);

  assert.equal(row.needsSnapshot, true);
  assert.equal(row.availableWan, -3000);
  assert.equal(row.warning, "缺少库存快照，请先导入余额台账");
  assert.equal(counts.warnings, 0);
});

test("creates primary award inventory drafts and lets code mapping fill missing codes", () => {
  const projects = [{
    id: "p1",
    shortName: "26测试SCP001",
    leadUnderwriter: "兴业银行",
    cutoffAt: "2026-06-18T18:00",
    sourceText: "一级项目简表",
    tranches: [{
      id: "tr1",
      shortName: "26测试SCP001",
      winningAmountWan: 12000,
      winningRate: 1.52,
      paymentDate: "2026-06-19",
      securityCode: "",
    }],
  }];

  let state = { secondaryInventoryPositions: [], secondaryOrders: [], secondaryTrades: [] };
  state = upsertSecondaryTrades(state, buildPrimaryAwardTrades(projects, []));

  assert.equal(state.secondaryTrades[0].side, "buy");
  assert.equal(state.secondaryTrades[0].quantityWan, 12000);
  assert.equal(state.secondaryTrades[0].codeStatus, "pending");
  assert.equal(pendingCodeTrades(state).length, 1);

  const result = applyCodeMappingText(state, "26测试SCP001 012681999.IB");
  assert.equal(result.updatedCount, 1);
  assert.equal(result.state.secondaryTrades[0].code, "012681999.IB");
  assert.equal(result.state.secondaryTrades[0].codeStatus, "confirmed");
});

test("adds front-office confirmed secondary trades to the daily ledger", () => {
  let state = { secondaryInventoryPositions: [], secondaryOrders: [], secondaryTrades: [] };
  state = upsertSecondaryTrades(state, parseSecondaryTradeText(
    "SDR 280680.SH 25联投17 3000万 06.18+0 兴业银行 出给 首创证券 100.990",
    { referenceDate: new Date("2026-06-18T09:00:00+08:00") },
  ));

  assert.equal(secondaryTradesForLedger(state, "2026-06-18").length, 0);

  state = {
    ...state,
    secondaryTrades: [
      markSecondaryTradeFrontOffice(state.secondaryTrades[0], {
        frontOfficePrice: "100.98",
        now: "2026-06-18T10:20:00.000Z",
      }),
    ],
  };

  const rows = secondaryTradesForLedger(state, "2026-06-18");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].frontOfficeDone, true);
  assert.equal(rows[0].tradeStage, "front_office_done");
  assert.equal(rows[0].frontOfficePrice, "100.98");
  assert.equal(rows[0].tradeRecord["净价"], "100.98");
  assert.equal(rows[0].ledgerDate, "2026-06-18");
});

test("keeps missing settlementSpeed as null instead of 0 and orders snapshots by (snapshotDate, updatedAt)", () => {
  const missingSpeed = normalizeSecondaryTrade({ side: "buy", code: "102680001.IB", quantityWan: 1000, tradeDate: "2026-06-18" });
  assert.equal(missingSpeed.settlementSpeed, null);

  const positions = normalizeSecondaryInventoryPositions([
    { id: "older-date-newer-update", account: "SDR", code: "102680001.IB", shortName: "26测试MTN001", quantityWan: 9000, snapshotDate: "2026-06-18", updatedAt: "2026-06-20T12:00:00.000Z" },
    { id: "newer-date-older-update", account: "SDR", code: "102680001.IB", shortName: "26测试MTN001", quantityWan: 5000, snapshotDate: "2026-06-19", updatedAt: "2026-06-19T08:00:00.000Z" },
  ]);
  const rows = calculateShadowInventory({ secondaryInventoryPositions: positions, secondaryTrades: [], secondaryOrders: [] }, { asOfDate: "2026-06-20" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].snapshotQuantityWan, 5000);
  assert.equal(rows[0].snapshotDate, "2026-06-19");
});
