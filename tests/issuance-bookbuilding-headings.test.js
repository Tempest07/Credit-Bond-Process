import assert from 'node:assert/strict';
import test from 'node:test';
import {
  issuanceRecognitionContext,
  validateRecognitionRequest,
  validateSemanticResult,
} from '../issuance-recognition.js';
import { issuanceModelInput } from '../functions/api/_issuance-model.js';
import { applySemanticIssuanceResult, normalizeProjectRecord } from '../lifecycle.js';
import { onRequestPost } from '../functions/api/issuance-results/recognize.js';

const noticeDate = '2026-11-26';
const bonds = [
  { shortName: '26黔资03', code: '246534.SH', scale: '5亿元', tenor: '3年', coupon: '1.87%', multiple: '1.72倍' },
  { shortName: '26黔资04', code: '246535.SH', scale: '13亿元', tenor: '5年', coupon: '2.00%', multiple: '1.45倍' },
];
const tranches = bonds.map(bond => ({ id: bond.shortName, shortName: bond.shortName }));

function extractedItem(bond, index) {
  const header = `【${index ? ' ' : ''}${bond.code}，${bond.shortName}】`;
  const cell = (raw, label) => ({ raw, evidence: `${label}： ${raw}` });
  const fields = {
    securityCode: { raw: bond.code, evidence: header },
    issueScale: cell(bond.scale, '发行规模'), durationText: cell(bond.tenor, '债券期限'),
    couponRate: cell(bond.coupon, '票面利率'), fullMarketMultiple: cell(bond.multiple, '全场倍数'),
    paymentDate: cell('11月30日', '缴款日期'),
  };
  const sourceText = [header, fields.issueScale.evidence, fields.durationText.evidence, '信用评级： AAA/--',
    fields.couponRate.evidence, fields.fullMarketMultiple.evidence, fields.paymentDate.evidence].join('\n');
  return { shortName: bond.shortName, outcome: 'issued', fields, sourceText };
}

const items = bonds.map(extractedItem);
const notice = `【簿记结果】\n${items.map(item => item.sourceText).join('\n------------------------------\n')}`;

test('code-first bookbuilding headings keep each selected bond and its evidence together', () => {
  const expected = [
    ['26黔资03', '246534.SH', 5, '3年', 1.87, 1.72, '2026-11-30', null, ''],
    ['26黔资04', '246535.SH', 13, '5年', 2.00, 1.45, '2026-11-30', null, ''],
  ];
  for (const selected of [[1, 0], [0], [1]]) {
    for (const knownCodes of [false, true]) {
      const request = { text: notice, noticeDate, tranches: selected.map(i => ({
        ...tranches[i], securityCode: knownCodes ? bonds[i].code : '',
      })) };
      const result = validateSemanticResult(request, { items: items.filter((_, i) => selected.includes(i)) });
      assert.equal(result.canApply, true, result.errors.join('\n'));
      const actual = result.items.map(row => [row.trancheId, row.securityCode, row.issueScale, row.durationText,
        row.couponRate, row.fullMarketMultiple, row.paymentDate, row.marginalMultiple, row.startDate]);
      assert.deepEqual(actual, expected.filter((_, i) => selected.includes(i)));
    }
  }
});

test('a code-first heading cannot override a known market or justify borrowing a sibling field', () => {
  const request = { text: notice, noticeDate, tranches: [{ ...tranches[0], securityCode: '246534.SZ' }] };
  assert.equal(validateSemanticResult(request, { items: [items[0]] }).canApply, false);
  const borrowed = structuredClone(items[0]);
  borrowed.fields.couponRate = items[1].fields.couponRate;
  const parsed = validateSemanticResult({ ...request, tranches }, {
    items: [borrowed], sharedEvidence: [borrowed.fields.couponRate.evidence],
  });
  assert.equal(parsed.canApply, false);
  assert.equal(parsed.items[0].couponRate, null);
});

test('a date inside the last code-first block belongs to that bond', () => {
  const first = structuredClone(items[0]);
  first.sourceText = first.sourceText.replace('\n' + first.fields.paymentDate.evidence, '');
  delete first.fields.paymentDate;
  const request = { text: notice.replace(items[0].sourceText, first.sourceText), noticeDate, tranches };
  const parsed = validateSemanticResult(request, { items: [first, items[1]] });
  assert.equal(parsed.canApply, true, parsed.errors.join('\n'));
  assert.deepEqual(parsed.items.map(item => item.paymentDate), ['', '2026-11-30']);
});

test('a closing arrangement can still provide the payment date for both code-first blocks', () => {
  const withoutDates = items.map(item => {
    const copy = structuredClone(item);
    copy.sourceText = copy.sourceText.replace('\n' + copy.fields.paymentDate.evidence, '');
    delete copy.fields.paymentDate;
    return copy;
  });
  for (const footer of ['------------------------------\n缴款日期：11月30日', '两个品种统一于11月30日缴款']) {
    const text = [...withoutDates.map(item => item.sourceText), footer].join('\n');
    const result = validateSemanticResult({ text, noticeDate, tranches }, { items: withoutDates });
    assert.equal(result.canApply, true, result.errors.join('\n'));
    assert.deepEqual(result.items.map(item => item.paymentDate), ['2026-11-30', '2026-11-30'], footer);
  }
});

test('recognition API accepts pasted Markdown hard breaks when the model returns the visible lines', async () => {
  const pasted = notice.replace('----------------', '\\----------------').replaceAll('\n', '\\\r\n');
  const request = new Request('http://localhost/api/issuance-results/recognize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: pasted, noticeDate, tranches }),
  });
  const response = await onRequestPost({ request, env: { AI: { run: async () => ({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ items, sharedEvidence: [] }) } }],
  }) } } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.canApply, true, result.errors.join('\n'));
  assert.deepEqual(result.items.map(item => item.securityCode), bonds.map(bond => bond.code));
});

test('name-first bookbuilding headings isolate sibling codes and handle 26青城15/16 cancellation/reallocation', () => {
  const qcNoticeDate = '2026-12-08';
  const qcNotice = [
    '【26青城15，246554.SH】',
    '发行规模：19.40亿元',
    '债券期限：3+3+3年',
    '票面利率：1.95%',
    '缴款日期：12月10日',
    '全场倍数：2.13倍',
    '',
    '【26青城16，246556.SH】',
    '取消发行，全部回拨至品种一',
  ].join('\n');
  const qc15 = {
    shortName: '26青城15',
    sourceText: '【26青城15，246554.SH】\n发行规模：19.40亿元\n债券期限：3+3+3年\n票面利率：1.95%\n缴款日期：12月10日\n全场倍数：2.13倍',
    outcome: 'issued',
    outcomeEvidence: '',
    fields: {
      securityCode: { raw: '246554.SH', evidence: '【26青城15，246554.SH】' },
      issueScale: { raw: '19.40亿元', evidence: '发行规模：19.40亿元' },
      durationText: { raw: '3+3+3年', evidence: '债券期限：3+3+3年' },
      couponRate: { raw: '1.95%', evidence: '票面利率：1.95%' },
      paymentDate: { raw: '12月10日', evidence: '缴款日期：12月10日' },
      fullMarketMultiple: { raw: '2.13倍', evidence: '全场倍数：2.13倍' },
      marginalMultiple: { raw: null, evidence: '' },
      startDate: { raw: null, evidence: '' },
    },
  };
  const qc16Realloc = {
    shortName: '26青城16',
    sourceText: '【26青城16，246556.SH】\n取消发行，全部回拨至品种一',
    outcome: 'reallocated',
    outcomeEvidence: '取消发行，全部回拨至品种一',
    fields: {
      securityCode: { raw: '246556.SH', evidence: '【26青城16，246556.SH】' },
      issueScale: { raw: null, evidence: '' },
      durationText: { raw: null, evidence: '' },
      couponRate: { raw: null, evidence: '' },
      paymentDate: { raw: null, evidence: '' },
      fullMarketMultiple: { raw: null, evidence: '' },
      marginalMultiple: { raw: null, evidence: '' },
      startDate: { raw: null, evidence: '' },
    },
  };
  const qc16Cancel = { ...qc16Realloc, outcome: 'cancelled', outcomeEvidence: '取消发行' };
  const splitTranches = [
    { id: 'qc15', shortName: '26青城15', securityCode: '', durationText: '3+3+3Y' },
    { id: 'qc16', shortName: '26青城16', securityCode: '', durationText: '5+5Y' },
  ];

  // 1) Both tranches present with reallocated and cancelled outcomes
  for (const second of [qc16Realloc, qc16Cancel]) {
    const parsed = validateSemanticResult(
      { text: qcNotice, noticeDate: qcNoticeDate, tranches: splitTranches },
      { items: [qc15, second], sharedEvidence: [] },
    );
    assert.equal(parsed.canApply, true, parsed.errors.join('\n'));
    assert.equal(parsed.items[0].securityCode, '246554.SH');
    assert.equal(parsed.items[0].issueScale, 19.4);
    assert.equal(parsed.items[0].durationText, '3+3+3年');
    assert.equal(parsed.items[0].couponRate, 1.95);
    assert.equal(parsed.items[0].paymentDate, '2026-12-10');
    assert.equal(parsed.items[0].fullMarketMultiple, 2.13);
    assert.equal(parsed.items[1].securityCode, '246556.SH');
    assert.equal(parsed.items[1].outcome, second.outcome);
  }

  // 2) Single selected tranche only (sibling code in name-first heading must not conflict)
  for (const [onlyTranche, onlyItem, expectedCode] of [
    [splitTranches[0], qc15, '246554.SH'],
    [splitTranches[1], qc16Realloc, '246556.SH'],
  ]) {
    const parsed = validateSemanticResult(
      { text: qcNotice, noticeDate: qcNoticeDate, tranches: [onlyTranche] },
      { items: [onlyItem], sharedEvidence: [] },
    );
    assert.equal(parsed.canApply, true, `${onlyTranche.shortName}: ${parsed.errors.join('\n')}`);
    assert.equal(parsed.items[0].securityCode, expectedCode);
  }

  // 3) Legacy/already-saved projects with duplicate combined or duplicated tranche shortNames
  for (const legacyTrancheNames of [['26青城15/16', '26青城15/16'], ['26青城15', '26青城15']]) {
    const legacyProject = normalizeProjectRecord({
      id: 'proj-qc',
      shortName: '26青城15/16',
      cutoffAt: '2026-12-08T19:00',
      status: '已投标待结果',
      tranches: [
        { id: 'qc15', shortName: legacyTrancheNames[0], durationText: '3+3+3Y', suggestedRatio: 20, bidLevels: [{ bidRate: 1.9, bidAmount: 1 }] },
        { id: 'qc16', shortName: legacyTrancheNames[1], durationText: '5+5Y', suggestedRatio: 20, bidLevels: [{ bidRate: 2.0, bidAmount: 1 }] },
      ],
    });
    const ctx = issuanceRecognitionContext(legacyProject);
    const req = validateRecognitionRequest({ ...ctx, text: qcNotice, noticeDate: qcNoticeDate });
    const modelInput = issuanceModelInput(req);
    assert.deepEqual(
      modelInput.response_format.json_schema.schema.properties.items.items.properties.shortName.enum,
      ['', '26青城15', '26青城16'],
    );
    const parsed = validateSemanticResult(req, { items: [qc15, qc16Realloc], sharedEvidence: [] });
    assert.equal(parsed.canApply, true, `${legacyTrancheNames.join(',')}: ${parsed.errors.join('\n')}`);
    const applied = applySemanticIssuanceResult(legacyProject, parsed, qcNotice);
    assert.deepEqual(applied.tranches.map((t) => t.shortName), ['26青城15', '26青城16']);
    assert.equal(applied.tranches[0].securityCode, '246554.SH');
    assert.equal(applied.tranches[0].issueScale, 19.4);
    assert.equal(applied.tranches[0].winningRate, 1.95);
    assert.equal(applied.tranches[0].fullMarketMultiple, 2.13);
    assert.equal(applied.tranches[0].paymentDate, '2026-12-10');
    assert.equal(applied.tranches[1].securityCode, '246556.SH');
    assert.equal(applied.tranches[1].winningAmountWan, 0);
    assert.match(applied.tranches[1].allocationNote, /全部回拨/);
  }

  // 4) Additional name-first heading formats (parenthesized, space, bare 6-digit code, tagged name, inline)
  const headingVariants = [
    ['【26青城15（246554.SH）】', '【26青城16（246556.SH）】', '246554.SH'],
    ['【26青城15 246554.SH】', '【26青城16 246556.SH】', '246554.SH'],
    ['【26青城15，246554】', '【26青城16，246556】', '246554'],
    ['【26青城15(并购)，246554.SH】', '【26青城16(并购)，246556.SH】', '246554.SH'],
  ];
  for (const [h1, h2, code1] of headingVariants) {
    const variantNotice = qcNotice
      .replace('【26青城15，246554.SH】', h1)
      .replace('【26青城16，246556.SH】', h2);
    const variantItem = {
      ...qc15,
      sourceText: qc15.sourceText.replace('【26青城15，246554.SH】', h1),
      fields: { ...qc15.fields, securityCode: { raw: code1, evidence: h1 } },
    };
    const parsed = validateSemanticResult(
      { text: variantNotice, noticeDate: qcNoticeDate, tranches: [splitTranches[0]] },
      { items: [variantItem], sharedEvidence: [] },
    );
    assert.equal(parsed.canApply, true, `${h1}: ${parsed.errors.join('\n')}`);
    assert.equal(parsed.items[0].securityCode, code1);
  }

  const inlineNotice = qcNotice.replace('【26青城16，246556.SH】\n取消发行，全部回拨至品种一', '【26青城16，246556.SH】取消发行，全部回拨至品种一');
  const inlineParsed = validateSemanticResult(
    { text: inlineNotice, noticeDate: qcNoticeDate, tranches: [splitTranches[0]] },
    { items: [qc15], sharedEvidence: [] },
  );
  assert.equal(inlineParsed.canApply, true, inlineParsed.errors.join('\n'));

  // 5) Negative safety: conflicting known market or borrowing sibling fields must still fail
  assert.equal(validateSemanticResult(
    { text: qcNotice, noticeDate: qcNoticeDate, tranches: [{ ...splitTranches[0], securityCode: '246554.SZ' }] },
    { items: [qc15], sharedEvidence: [] },
  ).canApply, false);

  const borrowedFieldNotice = `${qcNotice.replace('取消发行，全部回拨至品种一', '票面利率：2.10%')}`;
  const borrowedItem = structuredClone(qc15);
  borrowedItem.fields.couponRate = { raw: '2.10%', evidence: '票面利率：2.10%' };
  const borrowedResult = validateSemanticResult(
    { text: borrowedFieldNotice, noticeDate: qcNoticeDate, tranches: splitTranches },
    { items: [borrowedItem], sharedEvidence: ['票面利率：2.10%'] },
  );
  assert.equal(borrowedResult.canApply, false);
  assert.equal(borrowedResult.items[0].couponRate, null);
});
