import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

test("AIチャットの接続口で、認証・登録・検索・変更・取り消し・集計を通しで検証", async (t) => {
  mkdirSync("output/tmp", { recursive: true });
  const folder = mkdtempSync(resolve("output/tmp/" + new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "_mcp-"));
  const reservation = createServer();
  await new Promise<void>((r) => reservation.listen(0, "127.0.0.1", r));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((r) => reservation.close(() => r()));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: { ...process.env, NODE_ENV: "production", DB_PATH: resolve(folder, "ledger.sqlite"), PORT: String(port), HOST: "127.0.0.1" },
    stdio: "pipe",
  });
  let log = "";
  child.stderr.on("data", (c) => (log += c));
  child.stdout.on("data", (c) => (log += c));
  t.after(() => void child.kill("SIGTERM"));
  for (let i = 0; ; i++) {
    if (await fetch(base + "/health").then((r) => r.ok, () => false)) break;
    if (i > 100 || child.exitCode !== null) throw new Error("起動に失敗: " + log);
    await setTimeout(100);
  }
  let cookie = "";
  const post = (path: string, body: unknown) =>
    fetch(base + "/api/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ledger-Request": "1", Cookie: cookie },
      body: JSON.stringify(body),
    });
  const setup = await post("setup", { name: "検証", password: randomBytes(24).toString("base64url"), demo: false });
  cookie = setup.headers.get("set-cookie")!.split(";")[0];
  let revision = 0;
  for (const [id, name, type] of [["cash", "現金", "cash"], ["bank", "銀行", "bank"], ["card", "楽天カード", "card"]])
    assert.equal((await post("command", { revision: revision++, command: { type: "account", account: { id, name, type, openingBalance: 10000 } } })).status, 200);

  // access control
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
  const raw = (token?: string) =>
    fetch(base + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token && { Authorization: "Bearer " + token }) },
      body: JSON.stringify(initialize),
    });
  const issue = async (kind: string) => (await (await post(kind + "-token", { action: "issue" })).json()).token as string;
  assert.equal((await raw()).status, 401);
  assert.equal((await raw("0".repeat(64))).status, 401);
  const ingest = await issue("ingest");
  assert.equal((await raw(ingest)).status, 401, "取込用トークンでは入れない");
  const token = await issue("mcp");
  assert.equal((await raw(token)).status, 200, "従来の接続仕様でも応答する");
  assert.equal((await fetch(base + "/mcp")).status, 401);
  assert.equal((await fetch(base + "/.well-known/oauth-protected-resource")).status, 404);
  assert.equal((await fetch(base + "/api/state", { headers: { Authorization: "Bearer " + token } })).status, 401, "AI用トークンで画面用APIは使えない");
  const notice = { notices: [{ externalId: "m1", date: "2026-01-03", description: "商店", amount: 500 }] };
  const sendNotice = (tk: string) =>
    fetch(base + "/api/ingest/card-notices", { method: "POST", headers: { "Content-Type": "application/json", "X-Ledger-Request": "1", Authorization: "Bearer " + tk }, body: JSON.stringify(notice) });
  assert.equal((await sendNotice(token)).status, 401, "AI用トークンでは取込口に入れない");
  assert.equal((await sendNotice(ingest)).status, 200, "カードの自動取込は引き続き動く");

  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { Authorization: "Bearer " + token } } }));
  t.after(() => client.close());
  const call = async (name: string, args: object = {}): Promise<any> => {
    const r = await client.callTool({ name, arguments: args as Record<string, unknown> });
    const text = (r.content as { text: string }[])[0].text;
    return r.isError ? { error: text } : JSON.parse(text);
  };
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), ["add_entries", "add_schedules", "get_overview", "get_schedule", "get_stats", "record_payments", "restore_entries", "search_entries", "update_entries", "update_schedules", "void_entries"]);
  for (const x of tools) assert.equal(!!x.annotations?.readOnlyHint, /^(get|search)_/.test(x.name), x.name);

  const lunch = { kind: "expense", date: "2026-01-05", description: "ランチ", amount: 1200, account: "現金", category: "食費" };
  const added = await call("add_entries", { entries: [lunch] });
  assert.equal(added.added[0].account, "現金");
  assert.deepEqual(added.possibleDuplicates, []);
  const id = added.added[0].id;
  assert.equal((await call("add_entries", { entries: [lunch] })).possibleDuplicates.length, 1);
  assert.match((await call("add_entries", { entries: [{ ...lunch, account: "財布" }] })).error, /現金、銀行、楽天カード/);
  assert.match((await call("add_entries", { entries: [{ ...lunch, amount: 7 }, { ...lunch, account: "楽天カード" }] })).error, /二重/);
  assert.equal((await call("search_entries", { minAmount: 7, maxAmount: 7 })).total, 0, "1件でも誤りなら全件登録しない");
  assert.match((await call("add_entries", { entries: [{ ...lunch, date: "2999-01-01" }] })).error, /未来日/);

  // reimbursement
  await call("add_entries", { entries: [{ kind: "expense", date: "2026-01-06", description: "チケット", amount: 6000, account: "銀行", shares: [{ person: "友人", amount: 2000 }] }] });
  const [claim] = (await call("get_overview")).openClaims;
  assert.deepEqual([claim.person, claim.remaining], ["友人", 2000]);
  await call("add_entries", { entries: [{ kind: "settlement", date: "2026-01-07", description: "回収", amount: 2000, account: "現金", claimId: claim.claimId }] });
  assert.deepEqual((await call("get_overview")).openClaims, []);

  // edits need a review step
  const found = await call("search_entries", { text: "商店" });
  assert.equal(found.entries[0].imported, true);
  const updates = [{ id, amount: 1000 }, { id: found.entries[0].id, category: "日用品" }];
  const review = await call("update_entries", { updates });
  assert.deepEqual(review.changes.map((c: { before: { id: string } }) => c.before.id).sort(), [id, found.entries[0].id].sort());
  assert.equal((await call("search_entries", { minAmount: 1000, maxAmount: 1000 })).total, 0, "下見では変わらない");
  assert.match((await call("update_entries", { updates: [{ id, amount: 1 }], confirmationCode: review.confirmationCode })).error, /変わりました/);
  assert.equal((await call("update_entries", { updates, confirmationCode: review.confirmationCode })).entries.length, 2);
  assert.match((await call("update_entries", { updates, confirmationCode: review.confirmationCode })).error, /変わるところがありません/);
  assert.match((await call("update_entries", { updates: [{ id: found.entries[0].id, amount: 1 }] })).error, /自動取込/);

  // a stale review is refused after someone else edits the entry
  const stale = await call("void_entries", { ids: [id] });
  const other = [{ id, description: "昼食" }];
  await call("update_entries", { updates: other, confirmationCode: (await call("update_entries", { updates: other })).confirmationCode });
  assert.match((await call("void_entries", { ids: [id], confirmationCode: stale.confirmationCode })).error, /変わりました/);
  const target = await call("void_entries", { ids: [id] });
  assert.equal((await call("void_entries", { ids: [id], confirmationCode: target.confirmationCode })).entries[0].voided, true);
  assert.equal((await call("search_entries", { text: "昼食" })).total, 0);
  const back = await call("restore_entries", { ids: [id] });
  await call("restore_entries", { ids: [id], confirmationCode: back.confirmationCode });
  assert.equal((await call("search_entries", { text: "昼食" })).total, 1);

  const result = await call("get_stats", { from: "2026-01-01", to: "2026-01-31", compareFrom: "2025-12-01", compareTo: "2025-12-31" });
  assert.equal(result.period.expense, 1000 + 1200 + 4000 + 500);
  assert.equal(result.comparison.expense, 0);
  assert.deepEqual(result.period.groups.map((g: { key: string }) => g.key), ["その他", "食費", "日用品"]);

  // Suica top-ups arrive as transfers; meals paid with Suica are the spending
  revision = (await (await fetch(base + "/api/state", { headers: { Cookie: cookie } })).json()).revision;
  assert.equal((await post("command", { revision, command: { type: "account", account: { id: "suica", name: "Suica", type: "cash", openingBalance: 500, openingDate: "2026-02-01" } } })).status, 200);
  notice.notices = [{ externalId: "s1", date: "2026-02-02", description: "モバイル Suica", amount: 10000 }];
  assert.equal((await sendNotice(ingest)).status, 200);
  const [charge] = (await call("search_entries", { text: "モバイル" })).entries;
  assert.deepEqual([charge.kind, charge.account, charge.toAccount], ["transfer", "楽天カード", "Suica"]);
  await call("add_entries", { entries: [{ ...lunch, date: "2026-02-03", account: "Suica" }] });
  assert.equal((await call("get_overview")).accounts.find((a: { name: string }) => a.name === "Suica").balance, 9300);
  assert.equal((await call("get_stats", { from: "2026-02-01", to: "2026-02-28" })).period.expense, 1200);
  assert.match((await call("add_entries", { entries: [{ kind: "transfer", date: "2026-02-03", description: "手入力", amount: 1, account: "楽天カード", toAccount: "Suica" }] })).error, /移動元/);

  // rent, yearly payments and the card bill
  const plan = {
    recurring: [
      { name: "家賃", amount: 103000, day: 27, account: "銀行", category: "住まい" },
      { name: "奨学金", amount: 72000, day: 27, dueMonth: 12, account: "銀行" },
    ],
    bills: [{ card: "楽天カード", dueDate: "2026-03-27", amount: 85000, fee: null, status: "forecast" }],
  };
  const [rent, loan, bill] = (await call("add_schedules", plan)).added;
  assert.deepEqual([rent.repeats, loan.repeats, bill.status], ["毎月27日", "毎年12月27日", "forecast"]);
  assert.match((await call("add_schedules", { recurring: [plan.recurring[0]] })).error, /登録済み/);
  assert.match((await call("add_schedules", { bills: plan.bills })).error, /登録済み/);
  assert.match((await call("add_schedules", {})).error, /指定して/);
  let march = await call("get_schedule", { month: "2026-03" });
  assert.deepEqual(march.recurring.map((r: { name: string; recorded: boolean; dueDate: string }) => [r.name, r.recorded, r.dueDate]), [["家賃", false, "2026-03-27"]]);
  assert.deepEqual([march.bills.length, march.otherRecurring[0].name], [1, "奨学金"]);
  assert.equal((await call("get_schedule", { month: "2026-04" })).overdueBills[0].id, bill.id);

  const bankOf = async () => (await call("get_overview")).accounts.map((a: { name: string; balance: number }) => [a.name, a.balance]);
  const money = Object.fromEntries(await bankOf());
  assert.match((await call("record_payments", { payments: [{ id: bill.id, account: "銀行" }] })).error, /確定した請求/);
  assert.match((await call("record_payments", { payments: [{ id: rent.id }] })).error, /month/);
  assert.match((await call("record_payments", { payments: [{ id: loan.id, month: "2026-03" }] })).error, /毎年12月/);
  assert.match((await call("update_schedules", { updates: [{ id: bill.id, day: 3 }] })).error, /day はカード請求/);
  const fix = [{ id: bill.id, fee: 500, status: "confirmed" }, { id: rent.id, amount: 105000 }];
  const preview = await call("update_schedules", { updates: fix });
  assert.deepEqual(preview.changes.map((c: any) => [c.before.amount, c.after.amount]).sort(), [[103000, 105000], [85000, 85000]].sort());
  assert.equal((await call("get_schedule", { month: "2026-03" })).recurring[0].amount, 103000, "下見では変わらない");
  assert.match((await call("update_schedules", { updates: [fix[1]], confirmationCode: preview.confirmationCode })).error, /変わりました/);
  assert.equal((await call("update_schedules", { updates: fix, confirmationCode: preview.confirmationCode })).schedules.length, 2);
  assert.match((await call("record_payments", { payments: [{ id: bill.id }] })).error, /銀行口座を本人に確認/);
  const payments = [{ id: rent.id, month: "2026-03" }, { id: bill.id, account: "銀行" }];
  const recorded = await call("record_payments", { payments });
  assert.deepEqual(recorded.added.map((e: { kind: string }) => e.kind).sort(), ["expense", "fee", "transfer"]);
  assert.deepEqual(recorded.possibleDuplicates, []);
  assert.match((await call("record_payments", { payments: [payments[0]] })).error, /記録済み/);
  const paid = Object.fromEntries(await bankOf());
  assert.deepEqual([paid["銀行"] - money["銀行"], paid["楽天カード"] - money["楽天カード"]], [-190000, 84500]);
  assert.equal((await call("get_stats", { from: "2026-03-01", to: "2026-03-31" })).period.expense, 105500, "請求の移動は支出に数えない");
  march = await call("get_schedule", { month: "2026-03" });
  assert.deepEqual([march.recurring[0].recorded, march.bills[0].recorded], [true, true]);

  // undo, record again, and warn about a payment typed by hand
  const undo = [march.recurring[0].entryId, march.bills[0].entryId];
  await call("void_entries", { ids: undo, confirmationCode: (await call("void_entries", { ids: undo })).confirmationCode });
  assert.deepEqual(Object.fromEntries(await bankOf()), money);
  await call("add_entries", { entries: [{ kind: "expense", date: "2026-03-28", description: "家賃", amount: 105000, account: "銀行", category: "住まい" }] });
  assert.equal((await call("record_payments", { payments: [payments[0]] })).possibleDuplicates.length, 1);
  assert.match((await call("update_schedules", { updates: [{ id: bill.id, delete: true }] })).error, /削除できません/);
  const gone = [{ id: loan.id, delete: true }];
  const removal = await call("update_schedules", { updates: gone });
  assert.equal(removal.changes[0].after, null);
  assert.equal((await call("update_schedules", { updates: gone, confirmationCode: removal.confirmationCode })).schedules[0].deleted, true);
  assert.deepEqual((await call("get_schedule", { month: "2026-12" })).recurring.map((r: { name: string }) => r.name), ["家賃"]);

  assert.ok(!/ランチ|商店|1200|家賃|奨学金/.test(log) && !log.includes(token), "家計の内容とトークンをログに出さない");
  await post("mcp-token", { action: "revoke" });
  assert.equal((await raw(token)).status, 401, "無効化したら使えない");
});
