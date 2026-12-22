import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const script = runInNewContext(
  readFileSync("scripts/gmail-rakuten/Code.gs", "utf8") + "\n({ parseNotices, isAuthentic })",
);
const block = (day: string, shop: string, yen: string) =>
  `■利用日: 2026/01/${day}\r\n■利用先: ${shop}\r\n■利用者: 本人\r\n■支払方法: 1回\r\n■利用金額: ${yen} 円\r\n■支払月: 2026/02\r\n\r\n`;

test("確定版の本文から複数の利用明細を読む（架空データ）", () => {
  const body = "《ショッピングご利用分》\r\n" + block("02", "ﾃｽﾄ商店", "660") + block("03", "テスト　ストア", "12,345") + "■ご利用明細のご確認\r\n";
  assert.deepEqual(JSON.parse(JSON.stringify(script.parseNotices(body))), [
    { date: "2026-01-02", description: "テスト商店", amount: 660 },
    { date: "2026-01-03", description: "テスト ストア", amount: 12345 },
  ]);
  assert.throws(() => script.parseNotices("形式が違う本文"));
  assert.throws(() => script.parseNotices(body + "■利用日: 2026/01/04\n■利用先: 金額なし\n"));
});

test("Gmailの認証結果がDMARC合格のメールだけを受け付ける", () => {
  const raw = (server: string, verdict: string) =>
    `Authentication-Results: ${server};\r\n       dkim=pass header.i=@mail.rakuten-card.co.jp;\r\n       dmarc=${verdict} (p=REJECT) header.from=mail.rakuten-card.co.jp\r\n\r\nbody`;
  assert.equal(script.isAuthentic(raw("mx.google.com", "pass")), true);
  assert.equal(script.isAuthentic(raw("mx.google.com", "fail")), false);
  assert.equal(script.isAuthentic(raw("evil.example", "pass")), false);
  assert.equal(script.isAuthentic("Subject: x\r\n\r\n" + raw("mx.google.com", "pass")), false);
});
