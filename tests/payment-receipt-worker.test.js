import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { deflateSync, inflateSync } from "node:zlib";
import { PDFDocument, PDFName } from "pdf-lib";

import {
  analyzePaymentReceiptPage,
  encodeMonochromePng,
  extractPaymentReceiptPageImage,
  finalizeBatchStatus,
  paymentReceiptFingerprintMaterial,
  paymentReceiptMessageIdConflict,
  paymentReceiptRetryDelaySeconds,
  paymentReceiptWorkerReadiness,
  processPaymentReceiptFile,
  recordDeadLetterFailure,
  recipientAllowed,
} from "../payment-receipt-worker.js";
import { decodePaymentReceiptSubject } from "../functions/api/_payment-receipts.js";
import { recognizePaymentReceiptText } from "../payment-receipts.js";

async function scannedPagePdf() {
  const document = await PDFDocument.create();
  const page = document.addPage([100, 100]);
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const image = document.context.stream(jpegBytes, {
    Type: "XObject",
    Subtype: "Image",
    Width: 2,
    Height: 2,
    ColorSpace: "DeviceRGB",
    BitsPerComponent: 8,
    Filter: "DCTDecode",
  });
  const imageRef = document.context.register(image);
  page.node.newXObject("Image", imageRef);
  return document.save({ useObjectStreams: false });
}

test("the real file processor never persists an automatic match across a security or market conflict", async () => {
  const pdf = await scannedPagePdf();
  const projects = [{
    id: "project-1",
    shortName: "26测试01",
    tranches: [{
      id: "tranche-1",
      shortName: "26测试01",
      securityCode: "246129.SH",
      paymentDate: "2026-10-26",
      winningAmountWan: 1000,
    }],
  }];

  for (const securityCode of ["246130.SH", "246129.SZ", "246129.SH"]) {
    const writes = [];
    let aiCalls = 0;
    const db = {
      prepare(sql) {
        return {
          values: [],
          bind(...values) { this.values = values; return this; },
          async first() {
            return sql.includes("FROM user_app_state")
              ? { data: JSON.stringify({ projects }), revision: 1 }
              : null;
          },
          async all() { return { results: [] }; },
          async run() {
            writes.push({ sql, values: this.values });
            return { meta: { changes: 1 } };
          },
        };
      },
      async batch(statements) { return Promise.all(statements.map((statement) => statement.run())); },
    };
    const env = {
      DB: db,
      PAYMENT_RECEIPTS: {
        async get() { return { async arrayBuffer() { return pdf; } }; },
        async put() {},
      },
      AI_PROCESSING_APPROVED: "true",
      AI: {
        async run() {
          aiCalls += 1;
          if (aiCalls === 2) return { response: {
            nameField: "26测试01", remittanceName: "26测试01", securityCode, uncertainties: [],
          } };
          return { response: {
            classification: "receipt_start",
            confidence: 0.98,
            document_title: "配售确认及缴款通知书",
            bond_short_name: "26测试01",
            security_code: securityCode,
            payment_date: "2026-10-26",
            amount_text: "1000万元",
          } };
        },
      },
    };

    const result = await processPaymentReceiptFile(env, {
      ownerUserId: "owner-1",
      fileId: "file-1",
      batchId: "batch-1",
      objectKey: "attachments/file-1.pdf",
      receivedDate: "2026-10-25",
    });
    assert.equal(aiCalls, 2, securityCode);
    assert.equal(result.receiptIds.length, 1, securityCode);
    const receiptWrite = writes.find(({ sql }) => /INSERT INTO payment_receipts\s*\(/.test(sql));
    assert.ok(receiptWrite, securityCode);
    assert.equal(receiptWrite.values[18], "recognized", securityCode);
    const matches = writes.filter(({ sql }) => /INSERT INTO payment_receipt_matches\s*\(/.test(sql));

    if (securityCode === "246129.SH") {
      assert.equal(matches.length, 1);
      assert.deepEqual(matches[0].values.slice(3, 6), ["project-1", "tranche-1", "auto"]);
    } else {
      assert.equal(matches.length, 0, securityCode);
      assert.equal(receiptWrite.values[19], "review", securityCode);
      const candidates = JSON.parse(receiptWrite.values[20]);
      assert.equal(candidates[0].securityCodeConflict, true, securityCode);
    }
  }
});

test("fails closed when the dedicated receipt recipient is not configured", () => {
  assert.equal(recipientAllowed("payment-receipts@tempest07.com", ""), false);
  assert.equal(recipientAllowed("other@tempest07.com", "payment-receipts@tempest07.com"), false);
  assert.equal(recipientAllowed("PAYMENT-RECEIPTS@TEMPEST07.COM", "payment-receipts@tempest07.com"), true);
  // Dual-recipient allowlist supports zero-downtime subdomain migration while staying fail-closed
  const dual = "payment-receipts@receipts.tempest07.com, payment-receipts@tempest07.com";
  assert.equal(recipientAllowed("payment-receipts@receipts.tempest07.com", dual), true);
  assert.equal(recipientAllowed("PAYMENT-RECEIPTS@TEMPEST07.COM", dual), true);
  assert.equal(recipientAllowed("other@receipts.tempest07.com", dual), false);
  assert.equal(recipientAllowed("payment-receipts@receipts.tempest07.com", "@receipts.tempest07.com"), false);
  assert.equal(recipientAllowed("payment-receipts@receipts.tempest07.com", "payment-receipts@receipts.tempest07.com,invalid"), false);
});

test("reports the Worker as not ready until every production safety gate is satisfied", () => {
  const bindings = {
    DB: {},
    PAYMENT_RECEIPTS: {},
    RECEIPT_QUEUE: {},
    AI: {},
    ALLOWED_SENDERS: "REPLACE_WITH_FORWARDER@example.com",
    EXPECTED_RECIPIENT: "payment-receipts@tempest07.com",
    AI_PROCESSING_APPROVED: "false",
  };
  const pending = paymentReceiptWorkerReadiness(bindings);
  assert.equal(pending.ready, false);
  assert.equal(pending.checks.allowedSenders, false);
  assert.equal(pending.checks.aiProcessingApproved, false);

  const malformed = paymentReceiptWorkerReadiness({
    ...bindings,
    ALLOWED_SENDERS: "not-an-email",
    AI_PROCESSING_APPROVED: "true",
  });
  assert.equal(malformed.checks.allowedSenders, false);

  const ready = paymentReceiptWorkerReadiness({
    ...bindings,
    ALLOWED_SENDERS: "internal-forwarder@example.com",
    AI_PROCESSING_APPROVED: "true",
  });
  assert.equal(ready.ready, true);
  assert.deepEqual(Object.values(ready.checks), [true, true, true, true, true, true, true]);

  const dualReady = paymentReceiptWorkerReadiness({
    ...bindings,
    ALLOWED_SENDERS: "internal-forwarder@example.com",
    EXPECTED_RECIPIENT: "payment-receipts@receipts.tempest07.com, payment-receipts@tempest07.com",
    AI_PROCESSING_APPROVED: "true",
  });
  assert.equal(dualReady.ready, true);
  assert.equal(dualReady.checks.expectedRecipient, true);

  const wildcardRecipient = paymentReceiptWorkerReadiness({
    ...bindings,
    ALLOWED_SENDERS: "internal-forwarder@example.com",
    EXPECTED_RECIPIENT: "@receipts.tempest07.com",
    AI_PROCESSING_APPROVED: "true",
  });
  assert.equal(wildcardRecipient.ready, false);
  assert.equal(wildcardRecipient.checks.expectedRecipient, false);
});

test("backs queue retries off without exceeding fifteen minutes", () => {
  assert.equal(paymentReceiptRetryDelaySeconds(1), 15);
  assert.equal(paymentReceiptRetryDelaySeconds(2), 30);
  assert.equal(paymentReceiptRetryDelaySeconds(5), 240);
  assert.equal(paymentReceiptRetryDelaySeconds(20), 900);
});

test("restores the forced-review flag for Message-ID conflict batches", () => {
  assert.equal(paymentReceiptMessageIdConflict("<mail@example.com>#sha256:abcdef"), true);
  assert.equal(paymentReceiptMessageIdConflict("<mail@example.com>"), false);
});

test("ignores a late dead-letter message after its file has already recovered", async () => {
  const queries = [];
  const env = {
    DB: {
      prepare(sql) {
        queries.push(sql);
        return {
          bind() { return this; },
          async run() { return { meta: { changes: 0 } }; },
        };
      },
    },
  };
  const recorded = await recordDeadLetterFailure(env, {
    kind: "file",
    batchId: "batch-1",
    fileId: "file-already-processed",
  });
  assert.equal(recorded, false);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /processing_status = 'error'/);
});

test("does not finalize a batch before the email attachment pass completes", async () => {
  const queries = [];
  const db = {
    prepare(sql) {
      queries.push(sql);
      return {
        bind() { return this; },
        async first() { return null; },
        async run() { throw new Error("batch status must not be updated"); },
      };
    },
  };
  assert.equal(await finalizeBatchStatus(db, "batch-partial"), false);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /email_attachments_extracted/);
});

test("classifies and extracts one scanned receipt page through Workers AI", async () => {
  let request;
  const requests = [];
  const pdf = await scannedPagePdf();
  const result = await analyzePaymentReceiptPage({
    AI: {
      async run(model, input) {
        requests.push({ model, input });
        request ||= { model, input };
        if (requests.length === 2) return { response: {
          nameField: "26灵天02", remittanceName: "26灵天02", securityCode: "283234.SH", uncertainties: [],
        } };
        return {
          response: JSON.stringify({
            classification: "receipt_start",
            confidence: 0.98,
            boundary_evidence: "标题与债券简称均位于首页",
            recognized_text: "债券简称 26灵天02 债券代码 283234.SH",
            payment_date: "2026-07-08",
            amount_text: "9,000万元",
            bond_short_name: "26灵天02",
            security_code: "283234.SH",
            prepayment_number: "",
            payer_name: "兴业银行股份有限公司资金营运中心",
            payee_name: "",
            bank_reference: "",
          }),
        };
      },
    },
  }, pdf, 1);

  assert.equal(request.model, "@cf/mistralai/mistral-small-3.1-24b-instruct");
  assert.equal(request.input.response_format, undefined);
  assert.equal(request.input.max_tokens, 600);
  assert.match(request.input.messages[0].content[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.match(request.input.messages[0].content[0].text, /绝不能返回 blank/);
  assert.match(request.input.messages[0].content[0].text, /"classification":"receipt_start"/);
  assert.equal(result.classification, "receipt_start");
  assert.equal(result.analysisVersion, 7);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].input.max_tokens, 400);
  assert.match(requests[1].input.messages[0].content[0].text, /两处都存在时分别读取/);
  assert.equal(result.identityReview.status, "verified");
  assert.match(request.input.messages[0].content[2].text, /逐字读取当前页/);
  assert.match(request.input.messages[0].content[2].text, /禁止把上一页简称或代码复制/);
  assert.match(request.input.messages[0].content[0].text, /缴款金额（万元）【5000】/);
  assert.equal(result.analysisSource, "workers-ai-page-image");
  assert.equal(result.fields.securityCode, "283234.SH");
  assert.match(result.recognizedText, /9,000万元/);
});

test("downgrades a low-confidence page to uncertain and supplies prior-page context", async () => {
  let request;
  const pdf = await scannedPagePdf();
  const result = await analyzePaymentReceiptPage({
    AI: {
      async run(_model, input) {
        request = input;
        return {
          response: JSON.stringify({
            classification: "receipt_start",
            confidence: 0.62,
            boundary_evidence: "标题模糊",
            recognized_text: "疑似另一项目缴款通知",
            payment_date: "",
            amount_text: "",
            bond_short_name: "",
            security_code: "",
            prepayment_number: "",
            payer_name: "",
            payee_name: "",
            bank_reference: "",
          }),
        };
      },
    },
  }, pdf, 2, {
    classification: "receipt_start",
    recognizedText: "26示例01",
  });

  assert.equal(result.classification, "uncertain");
  assert.equal(result.confidence, 0.62);
  assert.match(request.messages[0].content[0].text, /26示例01/);
  assert.match(request.messages[0].content[0].text, /低于 0\.8/);
});

test("never accepts blank when OCR found a payment-notice title", async () => {
  const pdf = await scannedPagePdf();
  const result = await analyzePaymentReceiptPage({
    AI: {
      async run() {
        return {
          response: {
            classification: "blank",
            confidence: 0.95,
            boundary_evidence: "",
            recognized_text: "厦门思明国有控股集团有限公司配售确认及缴款通知书",
            payment_date: "2026-07-21",
            amount_text: "3,000.0000 万元人民币",
            bond_short_name: "26思明国控MTN002",
            security_code: "102602143",
            prepayment_number: "",
            payer_name: "",
            payee_name: "",
            bank_reference: "",
          },
        };
      },
    },
  }, pdf, 1);
  assert.equal(result.classification, "receipt_start");
  assert.equal(result.fields.securityCode, "102602143");
  assert.match(result.recognizedText, /3,000\.0000/);
});

test("preserves an explicit continuation even when a repeated title has date and amount fields", async () => {
  const pdf = await scannedPagePdf();
  const result = await analyzePaymentReceiptPage({
    AI: {
      async run() {
        return {
          response: {
            classification: "continuation",
            confidence: 0.95,
            boundary_evidence: "repeated header on the second page",
            document_title: "某项目配售确认及缴款通知书",
            payment_date: "2026-07-21",
            amount_text: "3,000.0000 万元人民币",
            bond_short_name: "26示例MTN001",
            security_code: "102600001",
            prepayment_number: "",
            payer_name: "",
          },
        };
      },
    },
  }, pdf, 2, {
    classification: "receipt_start",
    recognizedText: "26示例MTN001",
    fields: { securityCode: "102600001" },
  });
  assert.equal(result.classification, "continuation");
});

test("starts a new receipt when an apparent continuation has a different security code", async () => {
  const pdf = await scannedPagePdf();
  const result = await analyzePaymentReceiptPage({
    AI: {
      async run() {
        return {
          response: {
            classification: "continuation",
            confidence: 0.95,
            boundary_evidence: "table content",
            document_title: "",
            payment_date: "",
            amount_text: "10,000.0000 万元人民币",
            bond_short_name: "26格力SCP001",
            security_code: "012681818",
            prepayment_number: "",
            payer_name: "",
          },
        };
      },
    },
  }, pdf, 5, {
    classification: "receipt_start",
    recognizedText: "26江西交MTN006",
    fields: { securityCode: "102682629", bondShortName: "26江西交MTN006" },
  });
  assert.equal(result.classification, "receipt_start");
});

test("does not silently split a same-identity continuation when a security code drifts", async () => {
  const pdf = await scannedPagePdf();
  const envWith = (prepaymentNumber) => ({
    AI: {
      async run() {
        return {
          response: {
            classification: "continuation",
            confidence: 0.95,
            boundary_evidence: "same bond continuation",
            document_title: "",
            payment_date: "",
            amount_text: "",
            bond_short_name: "26示例MTN001",
            security_code: "102600002",
            prepayment_number: prepaymentNumber,
            payer_name: "",
          },
        };
      },
    },
  });
  const samePrepayment = await analyzePaymentReceiptPage(envWith("W2026072100001"), pdf, 2, {
    classification: "receipt_start",
    recognizedText: "26示例MTN001",
    fields: {
      securityCode: "102600001",
      prepaymentNumber: "W2026072100001",
      bondShortName: "26示例MTN001",
    },
  });
  assert.equal(samePrepayment.classification, "continuation");

  const noPrepayment = await analyzePaymentReceiptPage(envWith(""), pdf, 2, {
    classification: "receipt_start",
    recognizedText: "26示例MTN001",
    fields: { securityCode: "102600001", bondShortName: "26示例MTN001" },
  });
  assert.equal(noPrepayment.classification, "uncertain");
});

test("repairs bond suffixes and numeric codes placed in adjacent AI fields", async () => {
  const pdf = await scannedPagePdf();
  const result = await analyzePaymentReceiptPage({
    AI: {
      async run() {
        return {
          response: {
            classification: "receipt_start",
            confidence: 0.95,
            boundary_evidence: "",
            document_title: "杭州市实业投资集团有限公司配售确认及缴款通知书",
            payment_date: "2026-07-17",
            amount_text: "30,000.0000 万元人民币",
            bond_short_name: "26杭实投",
            security_code: "SCP007",
            prepayment_number: "012681821",
            payer_name: "",
          },
        };
      },
    },
  }, pdf, 1);
  assert.equal(result.fields.bondShortName, "26杭实投SCP007");
  assert.equal(result.fields.securityCode, "012681821");
  assert.equal(result.fields.prepaymentNumber, "");
});

test("preserves literal issuer characters, tranche letters and attributes instead of accepting full titles as short names", async () => {
  const pdf = await scannedPagePdf();
  for (const [name, code, expected] of [
    ["26 越秀租赁 MTN002B（绿色）", "102683999", "26越秀租赁MTN002B(绿色)"],
    ["26 越秀租赁（绿色）", "MTN002B", "26越秀租赁MTN002B(绿色)"],
    ["26越秀租赁(绿色)", "MTN002B（绿色）", "26越秀租赁MTN002B(绿色)"],
    ["26越秀租赁(绿色)(科创)", "MTN002B", "26越秀租赁MTN002B(绿色)(科创)"],
    ["26 示例 MTN002AB", "102600002", "26示例MTN002AB"],
    ["某公司2026年面向专业投资者非公开发行公司债券(第四期)", "246000.SH", ""],
  ]) {
    const result = await analyzePaymentReceiptPage({ AI: { async run() { return { response: {
      classification: "receipt_start", confidence: 0.98, document_title: "配售确认及缴款通知书",
      bond_short_name: name, security_code: code,
    } }; } } }, pdf, 1);
    assert.equal(result.fields.bondShortName, expected, name);
  }
});

test("a rejected structured short name cannot be replaced by an unrequested AI summary or a different adjacent tranche", async () => {
  const pdf = await scannedPagePdf();
  for (const [name, code] of [
    ["某公司2026年面向专业投资者公开发行公司债券", "102683999"],
    ["26示例MTN002A", "26示例MTN002B"],
  ]) {
    const result = await analyzePaymentReceiptPage({ AI: { async run() { return { response: {
      classification: "receipt_start", confidence: 0.98, document_title: "配售确认及缴款通知书",
      bond_short_name: name, security_code: code,
      recognized_text: "债券简称 26另一券MTN001\n债券代码 102683999",
    } }; } } }, pdf, 1);
    assert.equal(result.fields.bondShortName, "");
    assert.equal(recognizePaymentReceiptText(result.recognizedText, result.fields).bondShortName, "");
    assert.doesNotMatch(result.recognizedText, /26另一券/);
    if (code.includes("MTN")) assert.equal(result.classification, "uncertain");
  }
});

test("treats a successfully OCRed empty scan as blank but keeps OCR failures uncertain", async () => {
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const blank = await analyzePaymentReceiptPage({
    AI: {
      async run() { throw new Error("primary unavailable"); },
      async toMarkdown() { return { format: "text", data: "" }; },
    },
  }, pdf, 2);
  const failed = await analyzePaymentReceiptPage({
    AI: {
      async run() { throw new Error("primary unavailable"); },
      async toMarkdown() { throw new Error("ocr unavailable"); },
    },
  }, pdf, 2);

  assert.equal(blank.classification, "blank");
  assert.equal(failed.classification, "uncertain");
});

test("extracts the full-page JPEG scan and rejects placeholder Markdown as OCR", async () => {
  const pdf = await scannedPagePdf();
  const image = await extractPaymentReceiptPageImage(pdf);
  assert.equal(image.mimeType, "image/jpeg");
  assert.equal(image.width, 2);
  assert.deepEqual([...image.bytes], [0xff, 0xd8, 0xff, 0xd9]);

  const fallback = await analyzePaymentReceiptPage({
    AI: {
      async run() { throw new Error("primary unavailable"); },
      async toMarkdown() { return { format: "text", data: "Contents\nPage 1" }; },
    },
  }, pdf, 1);
  assert.equal(fallback.classification, "uncertain");
  assert.equal(fallback.analysisSource, "unavailable");
  assert.equal(fallback.recognizedText, "");
});

test("decodes a FlateDecode-wrapped independent JPEG scan", async () => {
  const document = await PDFDocument.create();
  const page = document.addPage([100, 100]);
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const image = document.context.stream(deflateSync(jpegBytes), {
    Type: "XObject",
    Subtype: "Image",
    Width: 2,
    Height: 2,
    ColorSpace: "DeviceRGB",
    BitsPerComponent: 8,
    Filter: [PDFName.of("FlateDecode"), PDFName.of("DCTDecode")],
  });
  page.node.newXObject("Image", document.context.register(image));
  const extracted = await extractPaymentReceiptPageImage(await document.save({ useObjectStreams: false }));
  assert.equal(extracted.mimeType, "image/jpeg");
  assert.deepEqual([...extracted.bytes], [...jpegBytes]);
});

test("decodes packed CCITT Group 4 scans locally and preserves the PDF black/white polarity", async () => {
  // Synthetic 8x4 one-bit scan, generated once with TIFF Group 4; no document data.
  for(const blackIs1 of [true,false]){
    const document=await PDFDocument.create(),page=document.addPage([8,4]);
    const image=document.context.stream(new Uint8Array([38,162,202,31,30,0,32,2]),{
      Type:'XObject',Subtype:'Image',Width:8,Height:4,ColorSpace:'DeviceGray',BitsPerComponent:1,
      Filter:'CCITTFaxDecode',DecodeParms:{K:-1,Columns:8,Rows:4,BlackIs1:blackIs1}});
    page.node.newXObject('Fax',document.context.register(image));
    const extracted=await extractPaymentReceiptPageImage(await document.save({useObjectStreams:false}));
    assert.equal(extracted.source,'ccitt-packed-scan');assert.equal(extracted.width,8);assert.equal(extracted.height,4);
    const view=new DataView(extracted.bytes.buffer,extracted.bytes.byteOffset,extracted.bytes.byteLength);
    assert.deepEqual([...inflateSync(extracted.bytes.slice(41,41+view.getUint32(33)))],blackIs1?[0,255,0,191,0,255,0,255]:[0,0,0,64,0,0,0,0]);
  }
});

test("large CCITT scans are bounded before bitmap decoding rather than becoming an empty page", async () => {
  const document=await PDFDocument.create(),page=document.addPage([100,100]);
  const image=document.context.stream(new Uint8Array([0]),{Type:'XObject',Subtype:'Image',Width:6000,Height:4000,
    ColorSpace:'DeviceGray',BitsPerComponent:1,Filter:'CCITTFaxDecode',DecodeParms:{K:-1,Columns:6000,Rows:4000}});
  page.node.newXObject('Fax',document.context.register(image));
  assert.equal(await extractPaymentReceiptPageImage(await document.save({useObjectStreams:false})),null);
});

test("encodes and physically rotates a one-bit JBIG2 bitmap into PNG", async () => {
  const png = await encodeMonochromePng(new Uint8Array([0xa0, 0x40]), 3, 2, 270, false);
  assert.equal(png.width, 2);
  assert.equal(png.height, 3);
  assert.deepEqual([...png.bytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(png.bytes.buffer, png.bytes.byteOffset, png.bytes.byteLength);
  assert.equal(view.getUint32(16), 2);
  assert.equal(view.getUint32(20), 3);
  assert.equal(png.bytes[24], 1);
  assert.equal(png.bytes[25], 0);
  const idatLength = view.getUint32(33);
  const scanlines = inflateSync(png.bytes.slice(41, 41 + idatLength));
  assert.deepEqual([...scanlines], [0, 0x80, 0, 0x40, 0, 0x80]);
});

test("keeps meaningful embedded-text pages as continuations only after a trusted prior page", async () => {
  const document = await PDFDocument.create();
  document.addPage([100, 100]);
  const pdf = await document.save();
  const env = {
    AI: {
      async toMarkdown() { return { format: "text", data: "账户分配信息表\n承销手续费结算明细" }; },
    },
  };
  const continuation = await analyzePaymentReceiptPage(env, pdf, 2, {
    classification: "receipt_start",
    recognizedText: "某项目配售确认及缴款通知书",
  });
  const orphan = await analyzePaymentReceiptPage(env, pdf, 1, null);
  assert.equal(continuation.classification, "continuation");
  assert.equal(orphan.classification, "uncertain");
});

test("PDF text fallback recognizes a complete code-first receipt without structured AI fields", async () => {
  const document = await PDFDocument.create();
  document.addPage([100, 100]);
  const bytes = await document.save();
  for (const fields of [
    ['债券代码246129.SH', '债券简称26测试01'],
    ['债券简称26测试01', '债券代码246129.SH'],
  ]) {
    const text = '配售缴款通知书\n' + fields.join('\n') + '\n缴款日期2026-10-26\n缴款金额1000万元';
    const analysis = await analyzePaymentReceiptPage({ AI: {
      async toMarkdown() { return { format: 'text', data: text }; },
    } }, bytes, 1);
    assert.equal(analysis.analysisSource, 'pdf-text-fallback');
    assert.equal(analysis.classification, 'receipt_start');
    const recognized = recognizePaymentReceiptText(analysis.recognizedText, analysis.fields);
    assert.equal(recognized.bondShortName, '26测试01');
    assert.equal(recognized.securityCode, '246129.SH');
    assert.equal(recognized.amountFen, 1_000_000_000);
  }
});

test("decodes RFC 2047 payment-receipt subjects while preserving ordinary text", () => {
  assert.equal(decodePaymentReceiptSubject("=?UTF-8?B?5rWL6K+V?="), "测试");
  assert.equal(decodePaymentReceiptSubject("=?UTF-8?Q?=E7=BC=B4=E6=AC=BE=E5=8D=95?="), "缴款单");
  assert.equal(decodePaymentReceiptSubject("普通缴款邮件"), "普通缴款邮件");
});

test("builds a stable business fingerprint independent of regenerated PDF bytes", () => {
  const receipt = {
    securityCode: "283234.SH",
    payerName: "兴业银行股份有限公司资金营运中心",
    paymentDate: "2026-07-08",
    amountFen: 9_000_000_000,
  };
  assert.equal(
    paymentReceiptFingerprintMaterial(receipt, "source-a", [1]),
    paymentReceiptFingerprintMaterial(receipt, "source-b", [7]),
  );
  assert.notEqual(
    paymentReceiptFingerprintMaterial({}, "source-a", [1]),
    paymentReceiptFingerprintMaterial({}, "source-b", [1]),
  );
});

test("ships a complete receipt archive UI while preserving manual payment confirmation", async () => {
  const [html, app, styles, worker, config] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../app.js", import.meta.url), "utf8"),
    readFile(new URL("../styles.css", import.meta.url), "utf8"),
    readFile(new URL("../payment-receipt-worker.js", import.meta.url), "utf8"),
    readFile(new URL("../payment-receipt-wrangler.example.jsonc", import.meta.url), "utf8"),
  ]);

  assert.match(html, /data-view-target="payment-receipts">缴款单/);
  assert.match(html, /id="paymentReceiptArchive"/);
  assert.match(html, /id="paymentReceiptExplorerButton"[^>]*>打开文件管理器</);
  assert.match(html, /id="paymentReceiptExplorerPanel"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /缴款单 → 缴款日期 → 原始 PDF/);
  assert.match(html, /缴款状态仍由人工确认/);
  assert.match(html, /按缴款日期归档/);
  assert.match(html, /aria-label="按缴款日期筛选缴款单"/);
  assert.doesNotMatch(html, /按缴款日或收件日筛选缴款单/);
  assert.match(app, /renderTranchePaymentReceipts\(selectedProjectId, tranche\)/);
  assert.match(app, /entry\.value\.archiveDate \|\| "缴款日期待识别"/);
  assert.match(app, /buildPaymentReceiptOriginalFileTree\(archive\.receipts, archive\.pendingFiles\)/);
  assert.match(app, /fetchPaymentReceiptArchivePages\(\{ signal: controller\.signal \}\)/);
  assert.match(app, /paymentReceiptPendingFileUrl\(file\.fileId\)/);
  assert.match(app, /paymentReceiptExplorerTrigger/);
  assert.match(app, /未缴款（仍需人工点击）/);
  assert.match(app, /method: "PATCH"/);
  assert.match(app, /method: "DELETE"/);
  assert.match(app, /paymentReceiptSourceUrl\(receipt\.id\)/);
  assert.match(app, /paymentReceiptEmailUrl\(receipt\.id\)/);
  assert.match(app, /projectPaymentReceiptCache/);
  assert.match(html, /id="paymentReceiptMatchToolbar"[\s\S]*id="paymentReceiptOriginalPane"/);
  assert.match(app, /data-receipt-target-search/);
  assert.doesNotMatch(app, /data-receipt-show-fields/);
  assert.match(html, /id="paymentReceiptCoverage"/);
  assert.match(app, /paymentReceiptCoverageFilter = "missing"/);
  assert.match(app, /data-receipt-coverage-filter="\$\{filter\.value\}"/);
  assert.match(app, /aria-pressed="\$\{paymentReceiptCoverageFilter === filter\.value\}"/);
  assert.match(app, /paymentReceiptCoverageFilter === "covered" && target\.covered/);
  assert.match(app, /paymentReceiptCoverageFilter === "missing" && !target\.covered/);
  assert.match(html, /id="paymentReceiptRegroupPanel"/);
  assert.match(app, /已人工确认缴款，但缺单/);
  assert.match(app, /data-receipt-regroup/);
  assert.match(app, /data-receipt-delete="\$\{escapeAttribute\(receipt\.id\)\}"/);
  assert.match(app, /\?action=delete-duplicate/);
  assert.match(app, /data-receipt-reprocess/);
  assert.match(app, /data-receipt-original/);
  assert.match(app, /被判定为原件的缴款单不会删除/);
  const localMutationActions = [
    ["async function handlePaymentReceiptArchiveClick", "async function reprocessPaymentReceiptFile"],
    ["async function reprocessPaymentReceiptFile", "async function revealOriginalPaymentReceipt"],
    ["async function unlinkPaymentReceipt", "async function deleteDuplicatePaymentReceipt"],
    ["async function deleteDuplicatePaymentReceipt", "function applyLocalPaymentReceiptMutation"],
    ["async function savePaymentReceiptRegroup", "function closePaymentReceiptRegroup"],
  ];
  localMutationActions.forEach(([start, end]) => {
    const actionSource = app.slice(app.indexOf(start), app.indexOf(end));
    assert.ok(actionSource.length > 0, `${start} should exist`);
    assert.doesNotMatch(actionSource, /loadPaymentReceipts\(/, `${start} should update locally without refetching the archive`);
  });
  assert.match(app, /applyLocalPaymentReceiptMutation/);
  assert.match(worker, /kind: "email"/);
  assert.match(worker, /processPaymentReceiptEmail/);
  assert.match(worker, /recordDeadLetterFailure/);
  assert.match(worker, /reconcileStalePaymentReceiptJobs/);
  assert.match(config, /"cpu_ms": 300000/);
  assert.match(config, /"crons": \["\*\/10 \* \* \* \*"\]/);
  assert.match(config, /"queue": "credit-bond-payment-receipts-dlq"/);
  assert.match(styles, /\.payment-receipt-date-group/);
  assert.match(styles, /\.payment-receipt-explorer-dialog/);
  assert.match(styles, /\.payment-receipt-explorer-icon\.folder/);
  assert.match(styles, /\.payment-receipt-explorer-icon\.pdf/);
  assert.match(styles, /\.payment-receipt-summary-filter\[aria-pressed="true"\]/);
  assert.match(styles, /\.payment-receipt-coverage-item\.covered/);
  assert.match(styles, /\.tranche-payment-receipts/);
});
