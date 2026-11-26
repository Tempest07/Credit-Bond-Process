import assert from 'node:assert/strict';
import test from 'node:test';
import { validateSemanticResult } from '../issuance-recognition.js';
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
