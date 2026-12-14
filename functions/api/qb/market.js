import { isQbStopError } from './client.js';
import {
  VALUATION_DATA_PATH,
  VALUATION_SOURCE_CHINABOND,
  VALUATION_SOURCE_CSI,
  parseValuationSource,
} from '../dm/_valuation-data.js';

const MARKET = '/dm-quant-func-service/api/v1/bond/market-data/date';
const COMPANY = '/dm-quant-func-service/api/v1/company/basic-info/info';
const PRIMARY = '/dm-quant-func-service/api/v1/bond/primary/data';
export const CFETS_TRADE_PATH = '/dm-quant-func-service/api/v1/bond/market-data/cfets-trade';
const codePattern = /^\d{6,12}\.(IB|SH|SZ|BJ)$/;
const compact = value => String(value || '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
const number = value => typeof value === 'number' && Number.isFinite(value) ? value
  : typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()) && Number.isFinite(Number(value)) ? Number(value) : null;
const list = value => (Array.isArray(value) ? value : value ? [value] : []).filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean);
const fullCode = value => { const text = compact(value); return codePattern.test(text) ? text : ''; };
const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value+'T00:00:00Z').toISOString().slice(0,10) === value;
function date(value) {
  if (typeof value === 'number' && Number.isInteger(value)) value=String(value);
  if (typeof value !== 'string') return '';
  if (/^\d{8}$/.test(value)) value=value.slice(0,4)+'-'+value.slice(4,6)+'-'+value.slice(6,8);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) { try { return validDate(value) ? value : ''; } catch { return ''; } }
  if(!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value))return '';
  const parsed = new Date(value); return Number.isFinite(parsed.getTime()) ? new Date(parsed.getTime()+8*3600000).toISOString().slice(0,10) : '';
}
function shift(day, amount) { const value=new Date(day+'T00:00:00Z');value.setUTCDate(value.getUTCDate()+amount);return value.toISOString().slice(0,10); }
function meta(client, apiNames, day, fieldMap) {
  const units={};
  for(const field of Object.keys(fieldMap)){
    if(/^(?:cb|cs)Yt[me]$/.test(field)||field==='couponRate'||field==='subscribeRate'||field==='valuationYield')units[field]='%';
    if(/^(?:cb|cs)Npt[me]$/.test(field)||field==='valuationNetPrice')units[field]='元';
  }
  return { apiNames, date:day, fetchedAt:client.fetchedAt, fieldMap, units };
}

export async function marketFallback(path, input, client) {
  if (path === MARKET) return valuations(input, client);
  if (path === VALUATION_DATA_PATH) return dedicatedValuations(input, client);
  if (path === COMPANY) {
    const names=list(input.comFullNameList || input.comChiNameList).slice(0,5), rows=[];
    for (const name of names) {
      const found=await client.query('issuerInfo',{issuer_name:name});
      for(const item of found.filter(row=>compact(row.issuer_name)===compact(name))) rows.push({comFullName:item.issuer_name,
        comChiName:item.issuer_name,comName:item.issuer_name,comProvice:item.province,comCity:item.city,
        province:item.province,city:item.city,actualController:item.actual_controller_name,
        _qb:meta(client,['issuerInfo'],'',{comFullName:'issuer_name',comChiName:'issuer_name',province:'province',city:'city'})});
    }
    return rows;
  }
  if(path===PRIMARY) return primary(input,client);
  if(path===CFETS_TRADE_PATH) return cfetsTrades(input,client);
  // No verified QB current two-sided quote or implied default-rate API is available.
  return null;
}

async function valuations(input, client) {
  const codes=[...new Set(list(input.securityIdList).map(fullCode).filter(Boolean))];
  if(codes.length>20)return [];
  if(!codes.length)return [];
  if(input.endDate&&!date(input.endDate)||input.startDate&&!date(input.startDate))return [];
  const end=date(input.endDate||input.startDate)||client.today;
  const start=date(input.startDate)||end;
  if(end>client.today || start>end)return [];
  const fields=list(input.fieldNames);
  const wantsCb=!fields.length||fields.some(field=>/^cb(?:[A-Z_]|$)/.test(field));
  const wantsCs=!fields.length||fields.some(field=>/^cs(?:[A-Z_]|$)/.test(field));
  if(!wantsCb&&!wantsCs)return [];
  client.scope ||= {};
  client.scope.basicByCode ||= new Map();
  if(wantsCb)await fillOptionClassification(codes,client);
  // Each institution and date is an independent observation. Joining an older
  // CSI record onto a newer CDC record would mislabel one institution's date.
  const collected=new Map(), cbDone=new Set(), csDone=new Set(), failures=new Map();
  const observation=(code,day)=>{
    const key=code+'@'+day;
    if(!collected.has(key))collected.set(key,{securityId:code,issueDate:day,valuationDate:day});
    return collected.get(key);
  };
  for(let offset=0;offset<8;offset++) {
    const day=shift(end,-offset);if(day<start)break;
    const tasks=[], institutions=[];
    const addTask=(institution,task)=>{institutions.push(institution);tasks.push(task);};
    const cbCodes=codes.filter(code=>!cbDone.has(code));
    if(wantsCb&&!failures.has('CDC')&&cbCodes.length)addTask('CDC',(async()=>{
      const rows=await queryPaged(client,'cdcBondValuation',{bond_code_par:cbCodes.join(','),date:day},100,5);
      const grouped=new Map();
      for(const row of rows){const code=fullCode(row.sec_code);if(!cbCodes.includes(code)||date(row.valuate_date)!==day)continue;
        const venue={IB:'CIB',SH:'SSE',SZ:'SZE',BJ:'BSE'}[code.split('.')[1]];
        if(row.listed_market&&row.listed_market!==venue)continue;
        if(String(row.val_type??'')!=='1')continue;
        if(!grouped.has(code))grouped.set(code,[]);grouped.get(code).push(row);}
      for(const [code,values]of grouped){
        const basic=client.scope.basicByCode.get(code)||{};
        const ordinary=basic.qbOptionTypeCode==='NON'
          && basic.qbIsPerpetualBond!=='Y' && basic.qbEmbeddedOption!=='Y'
          && !basic.nextOptionDate
          && !/[+]|永续|回售|赎回|含权|可续期/.test([basic.bondMatu,basic.qbTermStructure,basic.specialItem].filter(Boolean).join(' '));
        const maturity=pickCdc(values.filter(row=>row.optionflag==='到期'||(!row.optionflag&&ordinary)));
        const exercise=pickCdc(values.filter(row=>row.optionflag==='行权'));
        if(!maturity&&!exercise)continue;
        const row=observation(code,day);
        row.secShortName=values[0].sec_short_name;
        if(maturity){row.cbYtm=number(maturity.val_yield);row.cbNptm=number(maturity.val_clean_price);}
        if(exercise){row.cbYte=number(exercise.val_yield);row.cbNpte=number(exercise.val_clean_price);}
        row.cbReliability=(exercise||maturity).credibility||'';
        const fieldMap={};
        if(maturity){fieldMap.cbYtm='val_yield(optionflag=到期或已确认无含权)';fieldMap.cbNptm='val_clean_price(optionflag=到期或已确认无含权)';}
        if(exercise){fieldMap.cbYte='val_yield(optionflag=行权)';fieldMap.cbNpte='val_clean_price(optionflag=行权)';}
        row._qb=mergeMeta(row._qb,meta(client,['cdcBondValuation'],day,fieldMap));
        cbDone.add(code);
      }
    })());
    if(wantsCs&&!failures.has('CSI'))for(const venue of ['IB','SH','SZ']){
      const group=codes.filter(code=>code.endsWith('.'+venue)&&!csDone.has(code));if(!group.length)continue;
      addTask('CSI',(async()=>{
        const field={IB:'interbank_code',SH:'shh_code',SZ:'shz_code'}[venue];
        const rows=await client.query('csiBondValuation',{valuate_date_start:day,valuate_date_end:day,[field]:group.map(code=>code.split('.')[0]).join(','),val_type:'1',page:1,pageSize:Math.min(100,group.length*3)});
        for(const code of group){
          const candidates=rows.filter(row=>String(row[field]||'')===code.split('.')[0]&&date(row.valuate_date)===day&&String(row.val_type??'')==='1');
          if(!candidates.length)continue;
          const pairFields=['yld_to_maturity','yld_to_exercise','clean_price_maturity','clean_price_exercise','recommendation'];
          if(candidates.some(row=>pairFields.some(field=>number(row[field])!==number(candidates[0][field]))))continue;
          const source=candidates[0],ytm=number(source.yld_to_maturity),yte=number(source.yld_to_exercise);
          if(ytm===null&&yte===null)continue;
          const row=observation(code,day);
          if(ytm!==null){row.csYtm=ytm;row.csNptm=number(source.clean_price_maturity);}
          if(yte!==null){row.csYte=yte;row.csNpte=number(source.clean_price_exercise);}
          row.csReliability=source.recommendation==='1'||source.recommendation===1?'推荐行权':source.recommendation==='2'||source.recommendation===2?'推荐到期':'';
          const fieldMap={};
          if(ytm!==null){fieldMap.csYtm='yld_to_maturity';fieldMap.csNptm='clean_price_maturity';}
          if(yte!==null){fieldMap.csYte='yld_to_exercise';fieldMap.csNpte='clean_price_exercise';}
          row._qb=mergeMeta(row._qb,meta(client,['csiBondValuation'],day,fieldMap));
          csDone.add(code);
        }
      })());
    }
    const settled = await Promise.allSettled(tasks);
    const stopped=settled.find(result=>result.status==='rejected'&&result.reason?.status===429)
      ||settled.find(result=>result.status==='rejected'&&isQbStopError(result.reason));
    if(stopped)throw stopped.reason;
    for(let index=0;index<settled.length;index++){
      if(settled[index].status!=='rejected'||failures.has(institutions[index]))continue;
      failures.set(institutions[index],{error:settled[index].reason,date:day});
    }
    if((!wantsCb||failures.has('CDC')||codes.every(code=>cbDone.has(code)))
      &&(!wantsCs||failures.has('CSI')||codes.filter(code=>!code.endsWith('.BJ')).every(code=>csDone.has(code))))break;
  }
  if(!collected.size&&failures.size)throw failures.values().next().value.error;
  const failedInstitutions=[...failures].map(([institution,failure])=>({
    institution,apiName:institution==='CDC'?'cdcBondValuation':'csiBondValuation',date:failure.date,
    errorCode:'qb_upstream_failed',securityIdList:codes.filter(code=>!(institution==='CDC'?cbDone:csDone).has(code)
      &&(institution!=='CSI'||!code.endsWith('.BJ'))),
  })).filter(failure=>failure.securityIdList.length);
  const output=[...collected.values()];
  if(failedInstitutions.length)for(const row of output)row._qb={...row._qb,failedInstitutions};
  return output;
}

async function dedicatedValuations(input, client) {
  const codes=[...new Set(list(input.securityIdList).map(fullCode).filter(Boolean))];
  if(codes.length>20||!codes.length)return [];
  if(input.endDate&&!date(input.endDate)||input.startDate&&!date(input.startDate))return [];
  const end=date(input.endDate||input.startDate)||client.today;
  const start=date(input.startDate)||end;
  if(end>client.today||start>end)return [];
  const source=parseValuationSource(input.valuationSource??input.valuation_source);
  if(source!==VALUATION_SOURCE_CHINABOND&&source!==VALUATION_SOURCE_CSI)return [];
  client.scope||={};
  client.scope.basicByCode||=new Map();
  if(source===VALUATION_SOURCE_CHINABOND)await fillOptionClassification(codes,client);
  const output=[], done=new Set();
  let failure=null;
  for(let offset=0;offset<8;offset++) {
    const day=shift(end,-offset);if(day<start)break;
    if(source===VALUATION_SOURCE_CHINABOND){
      const remaining=codes.filter(code=>!done.has(code));if(!remaining.length)break;
      try {
        const rows=await queryPaged(client,'cdcBondValuation',{bond_code_par:remaining.join(','),date:day},100,5);
        const grouped=new Map();
        for(const row of rows){
          const code=fullCode(row.sec_code);if(!remaining.includes(code)||date(row.valuate_date)!==day)continue;
          const venue={IB:'CIB',SH:'SSE',SZ:'SZE',BJ:'BSE'}[code.split('.')[1]];
          if(row.listed_market&&row.listed_market!==venue)continue;
          if(String(row.val_type??'')!=='1')continue;
          if(!grouped.has(code))grouped.set(code,[]);grouped.get(code).push(row);
        }
        for(const [code,values] of grouped){
          const basic=client.scope.basicByCode.get(code)||{};
          const ordinary=basic.qbOptionTypeCode==='NON'
            && basic.qbIsPerpetualBond!=='Y' && basic.qbEmbeddedOption!=='Y'
            && !basic.nextOptionDate
            && !/[+]|永续|回售|赎回|含权|可续期/.test([basic.bondMatu,basic.qbTermStructure,basic.specialItem].filter(Boolean).join(' '));
          const maturity=pickCdc(values.filter(row=>row.optionflag==='到期'||(!row.optionflag&&ordinary)));
          const exercise=pickCdc(values.filter(row=>row.optionflag==='行权'));
          if(!maturity&&!exercise)continue;
          if(maturity){
            output.push({
              securityId:code, secShortName:values[0].sec_short_name, valuationSource:'1', valuationDate:day,
              valuationType:'到期', reliability:maturity.credibility||'',
              valuationYield:number(maturity.val_yield), valuationNetPrice:number(maturity.val_clean_price),
              _qb:meta(client,['cdcBondValuation'],day,{
                valuationYield:'val_yield(optionflag=到期或已确认无含权)',
                valuationNetPrice:'val_clean_price(optionflag=到期或已确认无含权)',
              }),
            });
          }
          if(exercise){
            output.push({
              securityId:code, secShortName:values[0].sec_short_name, valuationSource:'1', valuationDate:day,
              valuationType:'行权', reliability:exercise.credibility||'',
              valuationYield:number(exercise.val_yield), valuationNetPrice:number(exercise.val_clean_price),
              _qb:meta(client,['cdcBondValuation'],day,{
                valuationYield:'val_yield(optionflag=行权)',
                valuationNetPrice:'val_clean_price(optionflag=行权)',
              }),
            });
          }
          done.add(code);
        }
      } catch (error) {
        if(error?.status===429||isQbStopError(error))throw error;
        failure={institution:'CDC',apiName:'cdcBondValuation',date:day,error};
        break;
      }
      if(codes.every(code=>done.has(code)))break;
    } else {
      const tasks=[];
      for(const venue of ['IB','SH','SZ']){
        const group=codes.filter(code=>code.endsWith('.'+venue)&&!done.has(code));if(!group.length)continue;
        tasks.push((async()=>{
          const field={IB:'interbank_code',SH:'shh_code',SZ:'shz_code'}[venue];
          const rows=await client.query('csiBondValuation',{valuate_date_start:day,valuate_date_end:day,[field]:group.map(code=>code.split('.')[0]).join(','),val_type:'1',page:1,pageSize:Math.min(100,group.length*3)});
          for(const code of group){
            const candidates=rows.filter(row=>String(row[field]||'')===code.split('.')[0]&&date(row.valuate_date)===day&&String(row.val_type??'')==='1');
            if(!candidates.length)continue;
            const pairFields=['yld_to_maturity','yld_to_exercise','clean_price_maturity','clean_price_exercise','recommendation'];
            if(candidates.some(row=>pairFields.some(f=>number(row[f])!==number(candidates[0][f]))))continue;
            const item=candidates[0],ytm=number(item.yld_to_maturity),yte=number(item.yld_to_exercise);
            if(ytm===null&&yte===null)continue;
            const rec=item.recommendation;
            if(ytm!==null){
              output.push({
                securityId:code, valuationSource:'2', valuationDate:day, valuationType:'到期',
                reliability:rec==='2'||rec===2?'推荐':'',
                valuationYield:ytm, valuationNetPrice:number(item.clean_price_maturity),
                _qb:meta(client,['csiBondValuation'],day,{valuationYield:'yld_to_maturity',valuationNetPrice:'clean_price_maturity'}),
              });
            }
            if(yte!==null){
              output.push({
                securityId:code, valuationSource:'2', valuationDate:day, valuationType:'行权',
                reliability:rec==='1'||rec===1?'推荐':'',
                valuationYield:yte, valuationNetPrice:number(item.clean_price_exercise),
                _qb:meta(client,['csiBondValuation'],day,{valuationYield:'yld_to_exercise',valuationNetPrice:'clean_price_exercise'}),
              });
            }
            done.add(code);
          }
        })());
      }
      if(!tasks.length)break;
      const settled=await Promise.allSettled(tasks);
      const stopped=settled.find(r=>r.status==='rejected'&&r.reason?.status===429)
        ||settled.find(r=>r.status==='rejected'&&isQbStopError(r.reason));
      if(stopped)throw stopped.reason;
      const rejected=settled.find(r=>r.status==='rejected');
      if(rejected){
        failure={institution:'CSI',apiName:'csiBondValuation',date:day,error:rejected.reason};
        break;
      }
      if(codes.filter(code=>!code.endsWith('.BJ')).every(code=>done.has(code)))break;
    }
  }
  if(!output.length&&failure)throw failure.error;
  if(failure){
    const failedCodes=codes.filter(code=>!done.has(code)&&(failure.institution!=='CSI'||!code.endsWith('.BJ')));
    if(failedCodes.length){
      const failedInstitutions=[{institution:failure.institution,apiName:failure.apiName,date:failure.date,errorCode:'qb_upstream_failed',securityIdList:failedCodes}];
      for(const row of output)row._qb={...row._qb,failedInstitutions};
    }
  }
  return output;
}

function pickCdc(rows){
  const sorted=rows.filter(row=>number(row.val_yield)!==null).sort((a,b)=>(b.credibility==='推荐')-(a.credibility==='推荐'));
  if(!sorted.length)return null;
  const first=sorted[0],rank=first.credibility==='推荐';
  if(sorted.some(row=>(row.credibility==='推荐')===rank&&(number(row.val_yield)!==number(first.val_yield)||number(row.val_clean_price)!==number(first.val_clean_price))))return null;
  return first;
}
function mergeMeta(a,b){return {...b,apiNames:[...new Set([...(a?.apiNames||[]),...b.apiNames])],fieldMap:{...a?.fieldMap,...b.fieldMap},units:{...a?.units,...b.units}};}

async function fillOptionClassification(codes,client){
  const missing=codes.filter(code=>!client.scope.basicByCode.get(code)?.qbOptionTypeCode);
  if(!missing.length)return;
  const rows=await queryPaged(client,'bondDimInfo',{ss_sec_code:missing.join(',')},20,5).catch(error=>{
    if(isQbStopError(error))throw error;
    return [];
  });
  const grouped=new Map();
  for(const raw of rows){
    const code=fullCode(raw.ss_sec_code);if(!missing.includes(code))continue;
    const snapshot=date(raw.trade_dt);if(snapshot&&snapshot>client.today)continue;
    if(!grouped.has(code))grouped.set(code,[]);grouped.get(code).push(raw);
  }
  for(const [code,values]of grouped){
    const evidence=['opt_typ_code','is_perpetual_bond','embeddedopt','trm_strc','sec_trm','nxt_strike_dt'];
    if(values.some(raw=>evidence.some(field=>String(raw[field]??'')!==String(values[0][field]??''))))continue;
    const raw=values[0];
    const existing=client.scope.basicByCode.get(code)||{};
    const supplemental={qbOptionTypeCode:typeof raw.opt_typ_code==='string'?raw.opt_typ_code:'',
      qbIsPerpetualBond:raw.is_perpetual_bond,qbEmbeddedOption:raw.embeddedopt,
      qbTermStructure:raw.trm_strc,bondMatu:raw.trm_strc||raw.sec_trm,nextOptionDate:date(raw.nxt_strike_dt)};
    // Never discard DM / previously validated fields when adding QB evidence.
    client.scope.basicByCode.set(code,{...supplemental,...existing,
      qbOptionTypeCode:existing.qbOptionTypeCode||supplemental.qbOptionTypeCode});
  }
}

function hasExplicitTrancheMarker(value=''){
  return /(?:[(（]\s*品种\s*(?:[一二三四五六七八九十\d]+|[A-Z])\s*[)）]|\bTRANCHE\s+[A-Z0-9]+\b)/i.test(String(value||''));
}

function siblingTrancheNames(value){
  const text=String(value||'').trim();
  const label=text.match(/(\([^()]*\)|（[^（）]*）)$/)?.[1]||'';
  const core=label?text.slice(0,-label.length):text;
  const letterMatch=core.match(/^(\d{2}.+\d)([AB])$/i);
  if(letterMatch&&!/^\d{2}[A-Z]{2,6}\d{1,3}[AB]$/i.test(core)){
    const sibling=letterMatch[2].toUpperCase()==='A'?'B':'A';
    return [text,`${letterMatch[1]}${sibling}${label}`];
  }
  if(/(?:MTN|SCP|CP|PPN|PRN|ABN|ABS|GN|NCD|DRN|CB|EB)\d/i.test(core))return [text];
  const tagMatch=core.match(/^(\d{2}[^\dA-Z\s]{1,12}[A-Z]{1,2})(\d{1,2})$/i);
  if(tagMatch){
    const num=Number(tagMatch[2]);
    const width=tagMatch[2].length;
    if(Number.isInteger(num)&&num>=1){
      const candidates=[text];
      if(num>1)candidates.push(`${tagMatch[1]}${String(num-1).padStart(width,'0')}${label}`);
      if(num<99)candidates.push(`${tagMatch[1]}${String(num+1).padStart(width,'0')}${label}`);
      return [...new Set(candidates)];
    }
  }
  const serialMatch=core.match(/^(\d{2}[^\dA-Z\s]{1,12})(\d{2})$/);
  if(serialMatch){
    const num=Number(serialMatch[2]);
    if(Number.isInteger(num)&&num>=1){
      const candidates=[text];
      if(num>1)candidates.push(`${serialMatch[1]}${String(num-1).padStart(2,'0')}${label}`);
      if(num<99)candidates.push(`${serialMatch[1]}${String(num+1).padStart(2,'0')}${label}`);
      return [...new Set(candidates)];
    }
  }
  return [text];
}

function mapCreditBondIssueRow(item,input,client,start,end,expectedName=''){
  if(expectedName&&compact(item.sec_shrt_nm)!==compact(expectedName))return null;
  if(input.issuerFullName&&compact(item.inst_nm)!==compact(input.issuerFullName))return null;
  // Issuance plans may legitimately be in the caller's future query window;
  // this is not a valuation snapshot and must retain tomorrow's new issues.
  const issued=date(item.iss_strt_dt);if(!issued||(start&&issued<start)||issued>end)return null;
  const code=fullCode(item.ss_sec_code),preIssueCode=/^S\d{5,12}\.IB$/.test(compact(item.ss_sec_code))?compact(item.ss_sec_code):'';
  if(!code&&!preIssueCode)return null;
  const row={...(code?{securityId:code}:{qbPreIssueCode:preIssueCode}),secShortName:item.sec_shrt_nm,secFullName:item.sec_full_nm,issuerFullName:item.inst_nm,
    issueDate:issued,issueStartDate:issued,issueEndDate:date(item.iss_end_dt),payDate:date(item.pay_dt),
    listDate:date(item.listing_dt),matuPayDate:date(item.maturity_dt),bondIssueTenor:item.sec_trm,
    issueStatusDesc:item.sts,publicOfferingStatus:item.ofr_type,undeName:item.bookrunner,
    couponRate:number(item.coupon_rt),bondTypeDesc:item.bond_subtyp||item.bond_typ,
    issuerRating:item.issuer_rating,bondRating:item.bond_rating,
    _qb:meta(client,['creditBondIssueInfo'],issued,{[code?'securityId':'qbPreIssueCode']:'ss_sec_code',secShortName:'sec_shrt_nm',
      secFullName:'sec_full_nm',issuerFullName:'inst_nm',issueStartDate:'iss_strt_dt',issueEndDate:'iss_end_dt',
      payDate:'pay_dt',listDate:'listing_dt',matuPayDate:'maturity_dt',bondIssueTenor:'sec_trm',
      issueStatusDesc:'sts',publicOfferingStatus:'ofr_type',undeName:'bookrunner',couponRate:'coupon_rt',
      bondTypeDesc:item.bond_subtyp?'bond_subtyp':'bond_typ',issuerRating:'issuer_rating',bondRating:'bond_rating'})};
  const lower=number(item.bid_low_lim),upper=number(item.bid_upr_lim);
  if(lower!==null&&upper!==null&&lower<=upper){row.subscribeRate=`${lower}-${upper}`;row._qb.fieldMap.subscribeRate='bid_low_lim,bid_upr_lim';row._qb.units.subscribeRate='%';}
  const amount=number(item.tot_actl_iss_amt);if(amount!==null&&amount>=0){row.actuIssueAmount=amount*10000;row._qb.fieldMap.actuIssueAmount='tot_actl_iss_amt(亿元×10000→万元)';row._qb.units.actuIssueAmount='万元';}
  const planned=typeof item.pln_iss_sz==='string'?item.pln_iss_sz.match(/^\s*(\d+(?:\.\d+)?)\s*亿\s*$/):null;
  if(planned){row.planIssueAmount=Number(planned[1])*10000;row._qb.fieldMap.planIssueAmount='pln_iss_sz(明确亿单位×10000→万元)';row._qb.units.planIssueAmount='万元';}
  return row;
}

async function primary(input,client){
  const explicitNames=list(input.secShortNameList);
  const scopeNames=explicitNames.length
    ?explicitNames
    :[...(client.scope?.names||[])].flatMap(value=>input.issuerFullName?siblingTrancheNames(value):[value]);
  const confirmedAbsNames=new Set(
    [...(client.scope?.basicByCode?.values()||[])]
      .filter(row=>compact(row?.qbBondTypeCode)==='ABS')
      .map(row=>compact(row?.secShortName))
      .filter(Boolean),
  );
  const names=[...new Set([...explicitNames,...scopeNames])]
    .filter(name=>!confirmedAbsNames.has(compact(name)))
    .slice(0,20);
  if(!names.length)return [];
  const start=date(input.startDate),end=date(input.endDate)||client.today;
  const allowDateDiscovery=!explicitNames.length&&Boolean(input.issuerFullName);
  const queryIssueDateSiblings=async isoDate=>{
    const yyyymmdd=String(isoDate||'').replaceAll('-','');
    if(!/^\d{8}$/.test(yyyymmdd))return [];
    try{
      const found=await queryPaged(client,'creditBondIssueInfo',{iss_strt_dt:yyyymmdd},200,3);
      return found.map(item=>mapCreditBondIssueRow(item,input,client,start,end)).filter(Boolean);
    }catch(error){
      if(error?.status===429||isQbStopError(error))throw error;
      return [];
    }
  };
  const seedDates=allowDateDiscovery
    ?[...new Set([...(client.scope?.basicByCode?.values()||[])]
      .filter(row=>compact(row?.issuerName||row?.issuerFullName)===compact(input.issuerFullName)
        &&hasExplicitTrancheMarker(row?.secFullName))
      .map(row=>date(row?.issStartDate||row?.issueStartDate||row?.subscribeDate))
      .filter(issued=>issued&&(!start||issued>=start)&&issued<=end))].slice(0,2)
    :[];
  const [perName,bySeedDate]=await Promise.all([
    Promise.all(names.map(async name=>{
      const found=await client.query('creditBondIssueInfo',{sec_shrt_nm:name});
      return found.map(item=>mapCreditBondIssueRow(item,input,client,start,end,name)).filter(Boolean);
    })),
    Promise.all(seedDates.map(queryIssueDateSiblings)),
  ]);
  const matchedByName=perName.flat();
  const queriedDates=new Set(seedDates);
  const extraDates=allowDateDiscovery
    ?[...new Set(matchedByName
      .filter(row=>hasExplicitTrancheMarker(row?.secFullName))
      .map(row=>row.issueStartDate)
      .filter(issued=>issued&&!queriedDates.has(issued)))].slice(0,2)
    :[];
  const byExtraDate=extraDates.length?await Promise.all(extraDates.map(queryIssueDateSiblings)):[];
  const combined=[...matchedByName,...bySeedDate.flat(),...byExtraDate.flat()];
  const deduped=[];
  const seen=new Set();
  for(const row of combined){
    const key=[row.securityId||row.qbPreIssueCode||'',compact(row.secShortName),row.issueStartDate||'',row.issueStatusDesc||''].join('|');
    if(seen.has(key))continue;
    seen.add(key);
    deduped.push(row);
  }
  return deduped;
}

async function cfetsTrades(input, client) {
  const codes = [...new Set(list(input.securityIdList).map(fullCode).filter(code => code.endsWith('.IB')))].slice(0, 20);
  const targetDate = date(input.date || input.endDate) || client.today;
  if (!codes.length || !targetDate || targetDate > client.today) return [];
  const rows = await queryPaged(client, 'bondTradeDayCompositeCfes', { sec_code_par: codes.join(','), date: targetDate }, 50, 2);
  const output = [];
  for (const row of rows) {
    const code = fullCode(row.sec_code_par);
    const tradeDate = date(row.date);
    if (!code || !codes.includes(code) || tradeDate !== targetDate) continue;
    const ytm = number(row.wa_clo_yld_ytm) ?? number(row.ytm_by_clo_cl_prc) ?? number(row.yield_weighted);
    const yte = number(row.wa_clo_yld_exrcs_yld) ?? number(row.yte_by_clo_cl_prc);
    const dealCount = number(row.total_deal_count);
    const dealVolume = number(row.total_deal_volume);
    if (ytm === null && yte === null) continue;
    const fieldMap = {};
    if (ytm !== null) fieldMap.tradeYtm = 'wa_clo_yld_ytm/ytm_by_clo_cl_prc/yield_weighted';
    if (yte !== null) fieldMap.tradeYte = 'wa_clo_yld_exrcs_yld/yte_by_clo_cl_prc';
    if (dealCount !== null) fieldMap.dealCount = 'total_deal_count';
    output.push({
      securityId: code,
      tradeDate,
      ...(ytm !== null ? { tradeYtm: ytm } : {}),
      ...(yte !== null ? { tradeYte: yte } : {}),
      ...(dealCount !== null ? { dealCount } : {}),
      ...(dealVolume !== null ? { dealVolume } : {}),
      contributorId: typeof row.contributor_id === 'string' ? row.contributor_id : 'CFES',
      _qb: meta(client, ['bondTradeDayCompositeCfes'], tradeDate, fieldMap),
    });
  }
  return output;
}

async function queryPaged(client,api,params,pageSize,maxPages=5){
  const collected=[];
  for(let page=1;page<=maxPages;page+=1){
    const pageRows=await client.query(api,{...params,page,pageSize});
    if(!Array.isArray(pageRows))return collected;
    collected.push(...pageRows);
    if(pageRows.length<pageSize)break;
  }
  return collected;
}

export const __test__={date,pickCdc,siblingTrancheNames};
