import test from 'node:test';
import assert from 'node:assert/strict';
import { marketFallback, __test__ } from '../functions/api/qb/market.js';

const MARKET='/dm-quant-func-service/api/v1/bond/market-data/date';
const PRIMARY='/dm-quant-func-service/api/v1/bond/primary/data';
const today='2026-10-22',code='012682405.IB';
function client(handler,basic=[]){
  const calls=[];
  return {calls,today,fetchedAt:'2026-10-22T05:00:00.000Z',
    scope:{names:new Set(),basicByCode:new Map(basic)},
    query:async(api,params)=>{calls.push({api,params});return handler(api,params);}};
}
const cdc=(more={})=>({sec_code:code,sec_short_name:'26测试SCP001',valuate_date:today,
  listed_market:'CIB',val_type:'1',val_yield:1.6,val_clean_price:99.8,optionflag:'到期',credibility:'推荐',...more});
const csi=(more={})=>({shh_code:'246018',valuate_date:today,val_type:'1',yld_to_maturity:1.9,
  clean_price_maturity:99.5,yld_to_exercise:null,clean_price_exercise:null,...more});
const request=(more={})=>({securityIdList:[code],startDate:today,endDate:today,fieldNames:['cbYtm','cbYte','cbNptm','cbNpte'],...more});

test('QB market adapter declines unrelated APIs and never relabels Shanghai Clearing yield as ChinaBond',async()=>{
  const qb=client(()=>{throw new Error('must not query');});
  assert.equal(await marketFallback('/unsupported',{},qb),null);
  assert.deepEqual(await marketFallback(MARKET,request({fieldNames:['spiderYield']}),qb),[]);
  assert.equal(qb.calls.length,0);
});

test('QB CDC unlabelled ordinary valuation requires verified NON classification, fetched if absent',async()=>{
  const qb=client(api=>api==='bondDimInfo'?[{ss_sec_code:code,opt_typ_code:'NON',sec_trm:'270D',is_perpetual_bond:'N',embeddedopt:'N'}]:[cdc({optionflag:null})]);
  const [row]=await marketFallback(MARKET,request(),qb);
  assert.equal(row.cbYtm,1.6);assert.equal(row.cbNptm,99.8);assert.equal(row.cbYte,undefined);
  assert.equal(qb.scope.basicByCode.get(code).qbOptionTypeCode,'NON');
  assert.equal(qb.calls[0].api,'bondDimInfo');assert.equal(qb.calls[0].params.ss_sec_code,code);
  assert.deepEqual(row._qb.apiNames,['cdcBondValuation']);assert.equal(row._qb.date,today);
});

test('QB missing, conflicting, perpetual or exercised classification cannot turn a blank optionflag into maturity',async()=>{
  for(const dimensions of [[],[{ss_sec_code:code,opt_typ_code:'PUT'}],
    [{ss_sec_code:code,opt_typ_code:'NON',is_perpetual_bond:'Y'}],
    [{ss_sec_code:code,opt_typ_code:'NON',trm_strc:'3+N'}],
    [{ss_sec_code:code,opt_typ_code:'NON'},{ss_sec_code:code,opt_typ_code:'ETS'}]]){
    const qb=client(api=>api==='bondDimInfo'?dimensions:[cdc({optionflag:null})]);
    assert.deepEqual(await marketFallback(MARKET,request(),qb),[]);
  }
  const qb=client(()=>[cdc({optionflag:null})],[[code,{qbOptionTypeCode:'NON',nextOptionDate:'2027-01-01'}]]);
  assert.deepEqual(await marketFallback(MARKET,request(),qb),[]);
});

test('QB CDC maturity and exercise yields keep their matching clean price and preserve recommendation evidence',async()=>{
  const qb=client(()=>[cdc({val_yield:1.9,val_clean_price:98.8}),cdc({optionflag:'行权',val_yield:1.5,val_clean_price:100.2})],[[code,{qbOptionTypeCode:'PUT'}]]);
  const [row]=await marketFallback(MARKET,request(),qb);
  assert.deepEqual([row.cbYtm,row.cbNptm,row.cbYte,row.cbNpte],[1.9,98.8,1.5,100.2]);
  assert.equal(row._qb.fieldMap.cbYte,'val_yield(optionflag=行权)');
  const conflict=client(()=>[cdc(),cdc({val_clean_price:100.8})],[[code,{qbOptionTypeCode:'NON'}]]);
  assert.deepEqual(await marketFallback(MARKET,request(),conflict),[],'same-rank conflicting price cannot be selected arbitrarily');
});

test('QB cross-market securities and unsupported valuation types / dates never match by bare numeric code',async()=>{
  const qb=client(()=>[cdc({sec_code:'012682405.SH',listed_market:'SSE'}),cdc({listed_market:'SSE'}),
    cdc({valuate_date:'2026-10-23'}),cdc({valuate_date:'2026-10-21'}),cdc({val_type:'2'})],[[code,{qbOptionTypeCode:'NON'}]]);
  assert.deepEqual(await marketFallback(MARKET,request(),qb),[]);
  const exchange=client(()=>[csi({shh_code:null,interbank_code:'246018'})]);
  assert.deepEqual(await marketFallback(MARKET,request({securityIdList:['246018.SH'],fieldNames:['csYtm']}),exchange),[]);
  assert.equal(exchange.calls[0].params.shh_code,'246018');
  assert.equal(exchange.calls[0].params.interbank_code,undefined);
});

test('QB institutions from different valuation dates remain distinct observations independent of completion order',async()=>{
  const qb=client(async(api,params)=>{
    if(api==='bondDimInfo')return [{ss_sec_code:code,opt_typ_code:'NON'}];
    if(api==='cdcBondValuation'){await new Promise(resolve=>setTimeout(resolve,2));return params.date===today?[cdc()]:[];}
    return params.valuate_date_start==='2026-10-21'?[csi({shh_code:null,interbank_code:'012682405',valuate_date:'2026-10-21'})]:[];
  });
  const rows=await marketFallback(MARKET,request({startDate:'2026-10-21',fieldNames:[]}),qb);
  assert.equal(rows.length,2);
  const cb=rows.find(row=>row.cbYtm!==undefined),cs=rows.find(row=>row.csYtm!==undefined);
  assert.equal(cb.issueDate,today);assert.equal(cs.issueDate,'2026-10-21');
  assert.equal(cb.csYtm,undefined);assert.equal(cs.cbYtm,undefined);
  assert.equal(cb._qb.date,today);assert.equal(cs._qb.date,'2026-10-21');
});

test('QB CSI explicit basis pairs cannot borrow generic yield / clean price or conflict on a duplicate price',async()=>{
  const qb=client(()=>[csi({yld_to_exercise:1.7,clean_price_exercise:100.3,yield_to_maturity:99,clean_price:50})]);
  const [row]=await marketFallback(MARKET,request({securityIdList:['246018.SH'],fieldNames:['csYtm','csYte']}),qb);
  assert.deepEqual([row.csYtm,row.csNptm,row.csYte,row.csNpte],[1.9,99.5,1.7,100.3]);
  const conflict=client(()=>[csi(),csi({clean_price_maturity:100.3})]);
  assert.deepEqual(await marketFallback(MARKET,request({securityIdList:['246018.SH'],fieldNames:['csYtm']}),conflict),[]);
  const missing=client(()=>[csi({yld_to_maturity:null,clean_price_maturity:null,yield_to_maturity:1.9,clean_price:99.5})]);
  assert.deepEqual(await marketFallback(MARKET,request({securityIdList:['246018.SH'],fieldNames:['csYtm']}),missing),[]);
});

test('QB failed secondary institution stops its history while preserving valid primary data with explicit diagnostics',async()=>{
  const failure=new Error('unavailable');
  const qb=client(api=>{if(api==='csiBondValuation')throw failure;return [cdc({val_yield:0,val_clean_price:null})];},[[code,{qbOptionTypeCode:'NON'}]]);
  const [row]=await marketFallback(MARKET,request({startDate:'2026-10-15',fieldNames:[]}),qb);
  assert.equal(row.cbYtm,0);assert.equal(row.cbNptm,null);assert.equal(row.csYtm,undefined);
  assert.deepEqual(row._qb.failedInstitutions,[{institution:'CSI',apiName:'csiBondValuation',date:today,
    errorCode:'qb_upstream_failed',securityIdList:[code]}]);
  assert.equal(qb.calls.filter(call=>call.api==='csiBondValuation').length,1);
  assert.equal(JSON.stringify(row).includes('unavailable'),false);
});

test('QB primary institution failure is explicit and never replaced by a secondary institution yield',async()=>{
  const failure=new Error('CDC HTTP 500');
  const qb=client((api,params)=>{
    if(api==='cdcBondValuation')throw failure;
    return params.valuate_date_start==='2026-10-21'?[csi({shh_code:undefined,interbank_code:'012682405',valuate_date:'2026-10-21'})]:[];
  },[[code,{qbOptionTypeCode:'NON'}]]);
  const [row]=await marketFallback(MARKET,request({startDate:'2026-10-15',fieldNames:[]}),qb);
  assert.equal(row.cbYtm,undefined);assert.equal(row.csYtm,1.9);assert.equal(row.valuationDate,'2026-10-21');
  assert.equal(row._qb.date,'2026-10-21','data retains its own date rather than the failure date');
  assert.deepEqual(row._qb.failedInstitutions,[{institution:'CDC',apiName:'cdcBondValuation',date:today,
    errorCode:'qb_upstream_failed',securityIdList:[code]}]);
  assert.equal(qb.calls.filter(call=>call.api==='cdcBondValuation').length,1);
  assert.deepEqual(qb.calls.filter(call=>call.api==='csiBondValuation').map(call=>call.params.valuate_date_start),[today,'2026-10-21']);
});

test('QB partial-batch diagnostics identify unpriced failed codes without fabricating observation rows',async()=>{
  const other='012682406.IB',failure=new Error('CDC HTTP 500');
  const qb=client((api,params)=>{
    if(api==='cdcBondValuation')throw failure;
    return [csi({shh_code:undefined,interbank_code:'012682405'})];
  },[[code,{qbOptionTypeCode:'NON'}],[other,{qbOptionTypeCode:'NON'}]]);
  const rows=await marketFallback(MARKET,request({securityIdList:[code,other],startDate:'2026-10-21',fieldNames:[]}),qb);
  assert.equal(rows.length,1);assert.equal(rows[0].securityId,code);
  assert.deepEqual(rows[0]._qb.failedInstitutions[0].securityIdList,[code,other]);
  assert.equal(rows.some(row=>row.securityId===other),false);
});

test('QB missing data plus any failed requested institution rejects instead of becoming real missing data',async()=>{
  const failure=new Error('CDC HTTP 500');
  for(const fieldNames of [['cbYtm'],[]]){
    const qb=client(api=>{if(api==='cdcBondValuation')throw failure;return [];},[[code,{qbOptionTypeCode:'NON'}]]);
    await assert.rejects(marketFallback(MARKET,request({startDate:'2026-10-21',fieldNames}),qb),error=>error===failure);
    assert.equal(qb.calls.filter(call=>call.api==='cdcBondValuation').length,1);
  }
  const both=client(()=>{throw failure;},[[code,{qbOptionTypeCode:'NON'}]]);
  await assert.rejects(marketFallback(MARKET,request({fieldNames:[]}),both),error=>error===failure);
});

test('QB rate limit, abort and timeout stop valuation history immediately rather than becoming missing data',async()=>{
  for(const failure of [Object.assign(new Error('rate limit'),{status:429,code:'qb_rate_limited'}),
    new DOMException('cancelled','AbortError'),new DOMException('deadline','TimeoutError')]){
    const qb=client(()=>{throw failure;},[[code,{qbOptionTypeCode:'NON'}]]);
    await assert.rejects(marketFallback(MARKET,request({startDate:'2026-10-15'}),qb),error=>error===failure);
    assert.equal(qb.calls.length,1);assert.equal(qb.calls[0].params.date,today);
    const classification=client(()=>{throw failure;});
    await assert.rejects(marketFallback(MARKET,request({startDate:'2026-10-15'}),classification),error=>error===failure);
    assert.equal(classification.calls.length,1);assert.equal(classification.calls[0].api,'bondDimInfo');
  }
});

test('QB real empty valuation results still look back to the first usable date',async()=>{
  const qb=client((api,params)=>params.date===today?[]:[cdc({valuate_date:'2026-10-21'})],[[code,{qbOptionTypeCode:'NON'}]]);
  const rows=await marketFallback(MARKET,request({startDate:'2026-10-15'}),qb);
  assert.equal(rows.length,1);assert.equal(rows[0].valuationDate,'2026-10-21');
  assert.deepEqual(qb.calls.map(call=>call.params.date),[today,'2026-10-21']);
});

test('QB valuation never substitutes coupon or issuance yield and refuses future / unbounded requests',async()=>{
  const qb=client(api=>api==='bondDimInfo'?[{ss_sec_code:code,opt_typ_code:'NON',coupon_rt_cur:2.5}]:[]);
  assert.deepEqual(await marketFallback(MARKET,request(),qb),[]);
  assert.equal(qb.calls.some(call=>call.api==='creditBondIssueInfo'),false);
  const noQuery=client(()=>{throw new Error('must not query');});
  for(const input of [request({endDate:'2026-10-23'}),request({startDate:'bad'}),request({securityIdList:['012682405']}),
    request({securityIdList:Array.from({length:21},(_,i)=>`${100000+i}.SH`)})])assert.deepEqual(await marketFallback(MARKET,input,noQuery),[]);
  assert.equal(noQuery.calls.length,0);
});

test('QB primary rows satisfy existing DM creation field names, numeric dates and explicitly converted amounts',async()=>{
  const qb=client(()=>[{sec_shrt_nm:'26测试SCP001',sec_full_nm:'测试2026第一期',ss_sec_code:code,
    inst_nm:'测试有限公司',iss_strt_dt:20261020,iss_end_dt:20261021,pay_dt:20261022,listing_dt:20261023,
    maturity_dt:20270722,sec_trm:'270D',sts:'已截标',ofr_type:'公募',bookrunner:'兴业银行',
    bid_low_lim:1.3,bid_upr_lim:1.6,coupon_rt:1.38,pln_iss_sz:'5亿',tot_actl_iss_amt:4.5}]);
  qb.scope.names.add('26测试SCP001');
  const [row]=await marketFallback(PRIMARY,{startDate:'2026-10-01',endDate:today},qb);
  assert.equal(row.planIssueAmount,50000);assert.equal(row.actuIssueAmount,45000);
  assert.equal(row.undeName,'兴业银行');assert.equal(row.subscribeRate,'1.3-1.6');
  assert.equal(row.issueStartDate,'2026-10-20');assert.equal(row.issueEndDate,'2026-10-21');
  assert.equal(row.payDate,today);assert.equal(row.publicOfferingStatus,'公募');
  assert.equal(row.bondIssueTenor,'270D');assert.equal(row.couponRate,1.38);
  assert.equal(row.planIssAmut,undefined);assert.equal(row.cbYtm,undefined);
  assert.match(row._qb.fieldMap.actuIssueAmount,/亿元/);
  const {__test__:dm}=await import('../functions/api/dm/lookup.js');
  const normalized=dm.normalizeDmLookup({shortName:'26测试SCP001',securityId:code,
    basic:{rows:[]},primary:{rows:[row]},company:{rows:[]}});
  assert.equal(normalized.issueScaleYi,5);assert.equal(normalized.leadUnderwriter,'兴业银行');
  assert.equal(normalized.inquiryRange,'1.3-1.6');assert.equal(normalized.paymentDate,today);
  assert.equal(normalized.offeringType,'公募');assert.equal(normalized.issueStartDate,'2026-10-20');
});

test('QB primary exact issuer, tranche, date and unit boundaries preserve failed issue status',async()=>{
  const base={sec_shrt_nm:'26测试MTN001A',ss_sec_code:code,inst_nm:'测试有限公司',iss_strt_dt:20261020,
    sts:'发行失败',pln_iss_sz:50000,tot_actl_iss_amt:null};
  const qb=client(()=>[base,{...base,sec_shrt_nm:'26测试MTN001B'},{...base,inst_nm:'测试控股有限公司'},
    {...base,iss_strt_dt:20261023},{...base,ss_sec_code:'012682405'}]);
  const rows=await marketFallback(PRIMARY,{secShortNameList:['26测试MTN001A'],issuerFullName:'测试有限公司',startDate:'2026-10-01',endDate:today},qb);
  assert.equal(rows.length,1);assert.equal(rows[0].issueStatusDesc,'发行失败');
  assert.equal(rows[0].planIssueAmount,undefined,'a number without a documented unit is not an amount in 亿元');
  assert.equal(rows[0].actuIssueAmount,undefined);
});

test('QB date normalization handles Shanghai midnight and rejects ambiguous / invalid dates',()=>{
  assert.equal(__test__.date(20261022),today);
  assert.equal(__test__.date('2026-10-21T16:00:00Z'),today);
  assert.equal(__test__.date('2026-02-30'),'');assert.equal(__test__.date('10/22/2026'),'');
});

test('QB CDC valuation paginates when page 1 is full', async () => {
  const code2 = '012682406.IB';
  const qb = client((api, params) => {
    if (api === 'cdcBondValuation') {
      if (params.page === 1) return Array.from({ length: 100 }, (_, i) => cdc({ sec_code: i === 0 ? code : '999999.IB' }));
      return [cdc({ sec_code: code2, val_yield: 1.75, val_clean_price: 99.6 })];
    }
    return [];
  }, [[code, { qbOptionTypeCode: 'NON' }], [code2, { qbOptionTypeCode: 'NON' }]]);
  const rows = await marketFallback(MARKET, request({ securityIdList: [code, code2] }), qb);
  assert.equal(rows.length, 2);
  assert.equal(rows.find(r => r.securityId === code2).cbYtm, 1.75);
});

test('QB dedicated bond/valuation/data adapter maps CDC, CSI and declines SHCH with zero calls', async () => {
  const VALUATION = '/dm-quant-func-service/api/v1/bond/valuation/data';
  const shchQb = client(() => { throw new Error('must not query for SHCH'); });
  assert.deepEqual(await marketFallback(VALUATION, { securityIdList: [code], valuationSource: 3, startDate: today, endDate: today }, shchQb), []);
  assert.equal(shchQb.calls.length, 0);

  const cdcQb = client(() => [
    cdc({ optionflag: '到期', val_yield: 1.9, val_clean_price: 98.8, credibility: '可信' }),
    cdc({ optionflag: '行权', val_yield: 1.5, val_clean_price: 100.2, credibility: '推荐' }),
  ], [[code, { qbOptionTypeCode: 'PUT' }]]);
  const cdcRows = await marketFallback(VALUATION, { securityIdList: [code], valuationSource: 1, startDate: today, endDate: today }, cdcQb);
  assert.equal(cdcRows.length, 2);
  const maturity = cdcRows.find(r => r.valuationType === '到期');
  const exercise = cdcRows.find(r => r.valuationType === '行权');
  assert.deepEqual([maturity.valuationSource, maturity.valuationYield, maturity.valuationNetPrice, maturity.reliability], ['1', 1.9, 98.8, '可信']);
  assert.deepEqual([exercise.valuationSource, exercise.valuationYield, exercise.valuationNetPrice, exercise.reliability], ['1', 1.5, 100.2, '推荐']);
  assert.equal(exercise._qb.units.valuationYield, '%');
  assert.equal(exercise._qb.units.valuationNetPrice, '元');

  const csiQb = client(() => [csi({ yld_to_exercise: 1.7, clean_price_exercise: 100.3, recommendation: '1' })]);
  const csiRows = await marketFallback(VALUATION, { securityIdList: ['246018.SH'], valuationSource: 2, startDate: today, endDate: today }, csiQb);
  assert.equal(csiRows.length, 2);
  assert.equal(csiRows.find(r => r.valuationType === '行权').reliability, '推荐');
  assert.equal(csiRows.find(r => r.valuationType === '到期').reliability, '');
  assert.equal(csiRows.find(r => r.valuationType === '到期').valuationYield, 1.9);
});

test('QB siblingTrancheNames expands exchange letter-tagged, 2-digit serial, and A/B bonds while skipping interbank numbered serials', () => {
  assert.deepEqual(__test__.siblingTrancheNames('26华新K1'), ['26华新K1', '26华新K2']);
  assert.deepEqual(__test__.siblingTrancheNames('26华新K2'), ['26华新K2', '26华新K1', '26华新K3']);
  assert.deepEqual(__test__.siblingTrancheNames('26华新Y5'), ['26华新Y5', '26华新Y4', '26华新Y6']);
  assert.deepEqual(__test__.siblingTrancheNames('26青城15'), ['26青城15', '26青城14', '26青城16']);
  assert.deepEqual(__test__.siblingTrancheNames('26沣控01'), ['26沣控01', '26沣控02']);
  assert.deepEqual(__test__.siblingTrancheNames('26赣州银行债01A'), ['26赣州银行债01A', '26赣州银行债01B']);
  assert.deepEqual(__test__.siblingTrancheNames('26江苏银行债07A(BC)'), ['26江苏银行债07A(BC)', '26江苏银行债07B(BC)']);
  assert.deepEqual(__test__.siblingTrancheNames('26华远陆港MTN004A'), ['26华远陆港MTN004A', '26华远陆港MTN004B']);
  assert.deepEqual(__test__.siblingTrancheNames('26榆林能源SCP003'), ['26榆林能源SCP003']);
  assert.deepEqual(__test__.siblingTrancheNames('26国电CP014'), ['26国电CP014']);
  assert.deepEqual(__test__.siblingTrancheNames('26测试MTN001'), ['26测试MTN001']);
});

test('QB primary same-day iss_strt_dt discovery finds 3-tranche and unusual-suffix siblings with strict issuer filtering and dedup', async () => {
  const issuer = '华新建材集团股份有限公司';
  const day = '2026-12-15';
  const k1 = {
    sec_shrt_nm: '26华新K1', ss_sec_code: '246497.SH', inst_nm: issuer, iss_strt_dt: 20261215,
    sec_full_nm: `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种一)`, sec_trm: '2Y', sts: '发行中',
  };
  const k2 = {
    sec_shrt_nm: '26华新K2', ss_sec_code: '246498.SH', inst_nm: issuer, iss_strt_dt: 20261215,
    sec_full_nm: `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种二)`, sec_trm: '5Y', sts: '发行中',
  };
  const k3 = {
    sec_shrt_nm: '26华新K3', ss_sec_code: '246499.SH', inst_nm: issuer, iss_strt_dt: 20261215,
    sec_full_nm: `${issuer}2026年面向专业投资者公开发行科技创新公司债券(第一期)(品种三)`, sec_trm: '10Y', sts: '发行中',
  };
  const unrelatedIssuer = {
    sec_shrt_nm: '26首汽Y1', ss_sec_code: '246527.SH', inst_nm: '首汽租赁有限责任公司', iss_strt_dt: 20261215,
    sec_full_nm: '首汽租赁有限责任公司2026年可续期公司债券(第一期)(品种一)', sec_trm: '1Y+N', sts: '发行中',
  };
  const qb3 = client((api, params) => {
    if (api !== 'creditBondIssueInfo') return [];
    if (params.iss_strt_dt === '20261215') return [k1, k2, k3, unrelatedIssuer];
    if (params.sec_shrt_nm === '26华新K1') return [k1];
    if (params.sec_shrt_nm === '26华新K2') return [k2];
    return [];
  }, [['246497.SH', { secShortName: '26华新K1', issuerName: issuer, secFullName: k1.sec_full_nm, issStartDate: day }]]);
  qb3.scope.names.add('26华新K1');
  const rows3 = await marketFallback(PRIMARY, { issuerFullName: issuer, startDate: '2026-12-01', endDate: '2026-12-20' }, qb3);
  assert.deepEqual(rows3.map(r => r.secShortName), ['26华新K1', '26华新K2', '26华新K3']);
  assert.equal(qb3.calls.filter(c => c.api === 'creditBondIssueInfo' && c.params.iss_strt_dt === '20261215').length, 1);

  // Pre-issue S-code with unusual AN/BN suffix (not in basicByCode) discovers sibling via post-perName iss_strt_dt lookup.
  const bank = '上饶银行股份有限公司';
  const an = { sec_shrt_nm: '26上饶银行债01AN', ss_sec_code: 'S67703.IB', inst_nm: bank, iss_strt_dt: 20261215, sec_full_nm: `${bank}2026年第一期金融债券(品种一)`, sec_trm: '3Y', sts: '发行中' };
  const bn = { sec_shrt_nm: '26上饶银行债01BN', ss_sec_code: 'S67702.IB', inst_nm: bank, iss_strt_dt: 20261215, sec_full_nm: `${bank}2026年第一期金融债券(品种二)`, sec_trm: '3Y', sts: '发行中' };
  const qbBank = client((api, params) => {
    if (api !== 'creditBondIssueInfo') return [];
    if (params.iss_strt_dt === '20261215') return [an, bn, unrelatedIssuer];
    return params.sec_shrt_nm === '26上饶银行债01AN' ? [an] : [];
  });
  qbBank.scope.names.add('26上饶银行债01AN');
  const bankRows = await marketFallback(PRIMARY, { issuerFullName: bank, startDate: '2026-12-01', endDate: '2026-12-20' }, qbBank);
  assert.deepEqual(bankRows.map(r => r.secShortName), ['26上饶银行债01AN', '26上饶银行债01BN']);

  // Single-tranche bond without tranche marker and explicit secShortNameList never trigger iss_strt_dt query.
  const single = { sec_shrt_nm: '26环球Y1', ss_sec_code: '246567.SH', inst_nm: '中国环球租赁有限公司', iss_strt_dt: 20261215, sec_full_nm: '中国环球租赁有限公司2026年可续期公司债券(第一期)', sec_trm: '3Y+N', sts: '发行中' };
  const qbSingle = client((api, params) => {
    assert.equal(params.iss_strt_dt, undefined, 'single-tranche bond without tranche marker must not query iss_strt_dt');
    return params.sec_shrt_nm === '26环球Y1' ? [single] : [];
  }, [['246567.SH', { secShortName: '26环球Y1', issuerName: single.inst_nm, secFullName: single.sec_full_nm, issStartDate: day }]]);
  qbSingle.scope.names.add('26环球Y1');
  const singleRows = await marketFallback(PRIMARY, { issuerFullName: single.inst_nm, startDate: '2026-12-01', endDate: '2026-12-20' }, qbSingle);
  assert.deepEqual(singleRows.map(r => r.secShortName), ['26环球Y1']);

  const qbExplicit = client((api, params) => {
    assert.equal(params.iss_strt_dt, undefined, 'explicit secShortNameList must not query iss_strt_dt');
    return params.sec_shrt_nm === '26华新K1' ? [k1] : [];
  }, [['246497.SH', { secShortName: '26华新K1', issuerName: issuer, secFullName: k1.sec_full_nm, issStartDate: day }]]);
  const explicitRows = await marketFallback(PRIMARY, { secShortNameList: ['26华新K1'], issuerFullName: issuer, startDate: '2026-12-01', endDate: '2026-12-20' }, qbExplicit);
  assert.deepEqual(explicitRows.map(r => r.secShortName), ['26华新K1']);
});
