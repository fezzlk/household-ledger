import test from "node:test";
import assert from "node:assert/strict";
import {
  applyCommand,
  balance,
  claims,
  emptyState,
  entrySchema,
  monthly,
  validateState,
  dueInMonth,
  demoState,
  today,
  stats,
  recursIn,
  type Ledger,
} from "../shared/domain.js";

function fixture() {
  const s = emptyState();
  s.accounts = [
    { id: "bank", name: "銀行", type: "bank", openingBalance: 100000 },
    { id: "card", name: "カード", type: "card", openingBalance: 0 },
    { id: "paypay", name: "PayPay", type: "paypay", openingBalance: 0 },
  ];
  s.entries = [
    entrySchema.parse({
      id: "ticket",
      date: "2026-01-01",
      description: "2人のチケット",
      kind: "expense",
      amount: 18000,
      accountId: "card",
      shares: [{ id: "friend", person: "友人", amount: 9000 }],
    }),
  ];
  return s;
}
const recovery = (id: string, amount: number) => ({
  type: "entry",
  entry: entrySchema.parse({
    id,
    date: "2026-01-02",
    description: "チケット代の回収",
    kind: "settlement",
    amount,
    accountId: "paypay",
    allocations: [{ claimId: "friend", amount }],
  }),
});
test("立替元本を本人支出から除外し、カード残債は購入総額になる", () => {
  const s = fixture();
  assert.equal(monthly(s, "2026-01").expense, 9000);
  assert.equal(balance(s, s.accounts[1]), -18000);
  assert.equal(claims(s)[0].remaining, 9000);
});
test("PayPayによる一部・全額回収は収入とカード残債を変えない", () => {
  let s = applyCommand(fixture(), recovery("r1", 4000));
  assert.equal(claims(s)[0].remaining, 5000);
  assert.equal(monthly(s, "2026-01").income, 0);
  assert.equal(balance(s, s.accounts[1]), -18000);
  s = applyCommand(s, recovery("r2", 5000));
  assert.equal(claims(s)[0].remaining, 0);
  assert.equal(balance(s, s.accounts[2]), 9000);
  assert.equal(balance(s, s.accounts[1]), -18000);
});
test("立替の過剰回収を拒否し、元データを変更しない", () => {
  const original = fixture();
  assert.throws(() => applyCommand(original, recovery("r", 9001)), /超え/);
  assert.equal(original.entries.length, 1);
});
test("複数立替に対する一括回収の割当を正しく集計する", () => {
  const s = fixture();
  s.entries[0].shares = [
    { id: "a", person: "A", amount: 4000 },
    { id: "b", person: "B", amount: 5000 },
  ];
  const next = applyCommand(s, {
    type: "entry",
    entry: entrySchema.parse({
      id: "r",
      date: "2026-01-02",
      description: "まとめて回収",
      kind: "settlement",
      amount: 9000,
      accountId: "paypay",
      allocations: [
        { claimId: "a", amount: 4000 },
        { claimId: "b", amount: 5000 },
      ],
    }),
  });
  assert.deepEqual(
    claims(next).map((c) => c.remaining),
    [0, 0],
  );
});
test("本人負担・立替配分の合計が支払額を超える入力を拒否", () => {
  const s = fixture();
  s.entries[0].shares[0].amount = 18001;
  assert.throws(() => validateState(s), /総額以下/);
});
test("銀行からPayPayへのチャージは支出に数えず残高を移動する", () => {
  const s = applyCommand(fixture(), {
    type: "entry",
    entry: entrySchema.parse({
      id: "charge",
      date: "2026-01-02",
      description: "チャージ",
      kind: "transfer",
      amount: 5000,
      accountId: "bank",
      toAccountId: "paypay",
    }),
  });
  assert.equal(balance(s, s.accounts[0]), 95000);
  assert.equal(balance(s, s.accounts[2]), 5000);
  assert.equal(monthly(s, "2026-01").expense, 9000);
});
test("カード支払いは元金と本人負担手数料を分け、購入支出を重複させない", () => {
  const s = fixture();
  s.bills = [
    {
      id: "bill",
      cardId: "card",
      dueDate: "2026-01-27",
      amount: 3300,
      fee: 300,
      status: "confirmed",
      source: "テスト",
      checkedAt: "2026-01-20",
      description: "請求",
    },
  ];
  const next = applyCommand(s, {
    type: "pay-bill",
    billId: "bill",
    fromAccountId: "bank",
    date: "2026-01-27",
  });
  assert.equal(balance(next, next.accounts[0]), 96700);
  assert.equal(balance(next, next.accounts[1]), -15000);
  assert.equal(monthly(next, "2026-01").expense, 9300);
  assert.equal(claims(next)[0].amount, 9000);
  assert.throws(
    () =>
      applyCommand(next, {
        type: "pay-bill",
        billId: "bill",
        fromAccountId: "bank",
        date: "2026-01-27",
      }),
    /記録済み/,
  );
});
test("手数料が未確認の請求や予測請求の支払い配分は拒否", () => {
  const s = fixture();
  s.bills = [
    {
      id: "bill",
      cardId: "card",
      dueDate: "2026-01-27",
      amount: 3300,
      fee: null,
      status: "confirmed",
      source: "テスト",
      checkedAt: "2026-01-20",
      description: "請求",
    },
  ];
  assert.throws(
    () =>
      applyCommand(s, {
        type: "pay-bill",
        billId: "bill",
        fromAccountId: "bank",
        date: "2026-01-27",
      }),
    /未確認/,
  );
  s.bills[0].fee = 0;
  s.bills[0].status = "forecast";
  assert.throws(
    () =>
      applyCommand(s, {
        type: "pay-bill",
        billId: "bill",
        fromAccountId: "bank",
        date: "2026-01-27",
      }),
    /確定/,
  );
});
test("予定の家賃は支出を増やさず、実績登録後に一度だけ計上する", () => {
  const s = fixture();
  s.recurring = [
    {
      id: "rent",
      accountId: "bank",
      name: "家賃",
      amount: 70000,
      day: 31,
      category: "住まい",
    },
  ];
  assert.equal(monthly(s, "2026-02").expense, 0);
  const next = applyCommand(s, {
    type: "pay-recurring",
    recurringId: "rent",
    month: "2026-02",
  });
  assert.equal(next.entries.at(-1)?.date, "2026-02-28");
  assert.equal(monthly(next, "2026-02").expense, 70000);
  assert.throws(
    () =>
      applyCommand(next, {
        type: "pay-recurring",
        recurringId: "rent",
        month: "2026-02",
      }),
    /重複/,
  );
});
const csv = (incoming = "4000", outgoing = "-", number = "123") =>
  `取引日,出金金額（円）,入金金額（円）,取引内容,取引先,取引番号\n2026/01/02 10:00,${outgoing},${incoming},受け取り,友人,${number}`;
test("PayPay受取CSVは未分類で残高へ反映し、収入と断定しない", () => {
  const s = applyCommand(fixture(), {
    type: "paypay-csv",
    accountId: "paypay",
    csv: csv(),
  });
  assert.equal(balance(s, s.accounts[2]), 4000);
  assert.equal(monthly(s, "2026-01").income, 0);
  assert.equal(claims(s)[0].remaining, 9000);
  const classified = applyCommand(s, {
    type: "classify",
    entryId: s.entries.at(-1)!.id,
    kind: "settlement",
    category: "その他",
    claimId: "friend",
  });
  assert.equal(claims(classified)[0].remaining, 5000);
  assert.equal(balance(classified, classified.accounts[2]), 4000);
  assert.equal(monthly(classified, "2026-01").income, 0);
});
test("同じ取引番号のCSV再読込は分類後でも重複せず、変更は拒否する", () => {
  let s = applyCommand(fixture(), {
    type: "paypay-csv",
    accountId: "paypay",
    csv: csv(),
  });
  s = applyCommand(s, {
    type: "classify",
    entryId: s.entries.at(-1)!.id,
    kind: "settlement",
    category: "その他",
    claimId: "friend",
  });
  const next = applyCommand(s, {
    type: "paypay-csv",
    accountId: "paypay",
    csv: csv(),
  });
  assert.equal(next.entries.length, 2);
  assert.throws(
    () =>
      applyCommand(s, {
        type: "paypay-csv",
        accountId: "paypay",
        csv: csv("5000"),
      }),
    /変わっています/,
  );
  assert.throws(
    () =>
      applyCommand(s, {
        type: "paypay-csv",
        accountId: "paypay",
        csv: csv("-", "4000"),
      }),
    /方向/,
  );
});
test("同日同額でも取引番号が違えば両方残す", () => {
  let s = applyCommand(fixture(), {
    type: "paypay-csv",
    accountId: "paypay",
    csv: csv(),
  });
  s = applyCommand(s, {
    type: "paypay-csv",
    accountId: "paypay",
    csv: csv("4000", "-", "456"),
  });
  assert.equal(s.entries.length, 3);
});
test("不正CSVを途中まで取り込まず、元の状態を保持する", () => {
  const s = fixture();
  assert.throws(() =>
    applyCommand(s, {
      type: "paypay-csv",
      accountId: "paypay",
      csv: csv() + "\ninvalid,-,100,受け取り,友人,999",
    }),
  );
  assert.equal(s.entries.length, 1);
});
test("異なる方向の未分類を分類できない", () => {
  const s = applyCommand(fixture(), {
    type: "paypay-csv",
    accountId: "paypay",
    csv: csv(),
  });
  assert.throws(
    () =>
      applyCommand(s, {
        type: "classify",
        entryId: s.entries.at(-1)!.id,
        kind: "expense",
        category: "食費",
      }),
    /方向/,
  );
});
test("バックアップの追加読み込みは重複せず、異なる内容を上書きしない", () => {
  const s = fixture();
  assert.equal(
    applyCommand(s, { type: "merge-backup", data: s }).entries.length,
    1,
  );
  const changed = structuredClone(s);
  changed.entries[0].amount = 20000;
  assert.throws(
    () => applyCommand(s, { type: "merge-backup", data: changed }),
    /上書きしません/,
  );
  const demo = structuredClone(s);
  demo.demo = true;
  assert.throws(
    () => applyCommand(s, { type: "merge-backup", data: demo }),
    /混在/,
  );
});
test("無効な日付と未来の実績を拒否する", () => {
  const s = fixture();
  s.entries[0].date = "2026-02-30";
  assert.throws(() => validateState(s));
  s.entries[0].date = "2099-01-01";
  assert.throws(() => validateState(s), /未来日/);
});
test("元の取引識別子・口座参照・回収先の不整合を拒否", () => {
  const s = fixture();
  s.entries.push({ ...s.entries[0] });
  assert.throws(() => validateState(s), /識別子/);
  s.entries.pop();
  s.entries[0].accountId = "missing";
  assert.throws(() => validateState(s), /口座/);
});
test("月末日付の補正とサンプルの整合性", () => {
  assert.equal(dueInMonth("2028-02", 31), "2028-02-29");
  assert.equal(dueInMonth("2026-04", 31), "2026-04-30");
  assert.equal(validateState(demoState()).demo, true);
  assert.equal(today().length, 10);
});
test("回収記録を取り消して戻せる。回収済みの購入だけの取消は拒否", () => {
  const s = applyCommand(fixture(), recovery("received", 4000));
  assert.throws(
    () => applyCommand(s, { type: "void-entry", entryId: "ticket" }),
    /回収記録/,
  );
  const cancelled = applyCommand(s, {
    type: "void-entry",
    entryId: "received",
  });
  assert.equal(claims(cancelled)[0].remaining, 9000);
  assert.equal(balance(cancelled, cancelled.accounts[2]), 0);
  assert.equal(cancelled.entries.length, 2);
  assert.equal(cancelled.entries[1].voided, true);
  const restored = applyCommand(cancelled, {
    type: "restore-entry",
    entryId: "received",
  });
  assert.equal(claims(restored)[0].remaining, 5000);
  assert.equal(balance(restored, restored.accounts[2]), 4000);
});
test("カード支払の取消は手数料も同時に戻し、復元時の二重払いを拒否", () => {
  const s = fixture();
  s.bills = [
    {
      id: "bill",
      cardId: "card",
      dueDate: "2026-01-27",
      amount: 3300,
      fee: 300,
      status: "confirmed",
      source: "テスト",
      checkedAt: "2026-01-20",
      description: "請求",
    },
  ];
  const paid = applyCommand(s, {
    type: "pay-bill",
    billId: "bill",
    fromAccountId: "bank",
    date: "2026-01-27",
  });
  const paymentId = paid.entries.find((e) => e.kind === "transfer")!.id;
  const cancelled = applyCommand(paid, {
    type: "void-entry",
    entryId: paymentId,
  });
  assert.equal(monthly(cancelled, "2026-01").expense, 9000);
  assert.equal(balance(cancelled, cancelled.accounts[1]), -18000);
  assert.equal(balance(cancelled, cancelled.accounts[0]), 100000);
  const restored = applyCommand(cancelled, {
    type: "restore-entry",
    entryId: paymentId,
  });
  assert.equal(monthly(restored, "2026-01").expense, 9300);
  const repaid = applyCommand(cancelled, {
    type: "pay-bill",
    billId: "bill",
    fromAccountId: "bank",
    date: "2026-01-27",
  });
  assert.throws(
    () => applyCommand(repaid, { type: "restore-entry", entryId: paymentId }),
    /支払い記録済み/,
  );
});
test("開始日より前の明細は残高に入れず、開始日当日の明細は入れる", () => {
  const s = fixture();
  s.accounts[1].openingDate = "2026-01-01";
  assert.equal(balance(s, s.accounts[1]), -18000);
  s.accounts[1].openingDate = "2026-01-02";
  assert.equal(balance(s, s.accounts[1]), 0);
  assert.equal(monthly(s, "2026-01").expense, 9000);
});
test("開始日より前の資金移動は、移動元と移動先のどちらの残高にも入らない", () => {
  const base = fixture();
  base.accounts[0].openingDate = "2026-01-03";
  base.accounts[2].openingDate = "2026-01-03";
  const s = applyCommand(base, {
    type: "entry",
    entry: entrySchema.parse({
      id: "old-charge",
      date: "2026-01-02",
      description: "チャージ",
      kind: "transfer",
      amount: 5000,
      accountId: "bank",
      toAccountId: "paypay",
    }),
  });
  assert.equal(balance(s, s.accounts[0]), 100000);
  assert.equal(balance(s, s.accounts[2]), 0);
});
test("過去の明細を後から追加読込しても、今の残高は変わらない", () => {
  const base = fixture();
  base.entries = [];
  base.accounts[1].openingBalance = -18000;
  base.accounts[1].openingDate = "2026-02-01";
  const history = structuredClone(base);
  history.entries = fixture().entries;
  const merged = applyCommand(base, { type: "merge-backup", data: history });
  assert.equal(merged.entries.length, 1);
  assert.equal(balance(merged, merged.accounts[1]), -18000);
  assert.equal(monthly(merged, "2026-01").expense, 9000);
  assert.equal(claims(merged)[0].remaining, 9000);
});
test("口座の名前・開始残高・開始日を修正でき、種類は変わらない", () => {
  const s = applyCommand(fixture(), {
    type: "update-account",
    accountId: "card",
    name: "楽天カード",
    openingBalance: -5000,
    openingDate: "2026-01-02",
  });
  assert.deepEqual(s.accounts[1], {
    id: "card",
    name: "楽天カード",
    type: "card",
    openingBalance: -5000,
    openingDate: "2026-01-02",
  });
  assert.equal(balance(s, s.accounts[1]), -5000);
  const cleared = applyCommand(s, {
    type: "update-account",
    accountId: "card",
    name: "楽天カード",
    openingBalance: -5000,
  });
  assert.equal(cleared.accounts[1].openingDate, undefined);
  assert.equal(balance(cleared, cleared.accounts[1]), -23000);
  assert.throws(
    () =>
      applyCommand(s, {
        type: "update-account",
        accountId: "missing",
        name: "x",
        openingBalance: 0,
      }),
    /口座が見つかりません/,
  );
  assert.throws(
    () =>
      applyCommand(s, {
        type: "update-account",
        accountId: "card",
        name: "x",
        openingBalance: 0,
        openingDate: "2099-01-01",
      }),
    /開始日に未来日/,
  );
});
test("開始日が未来日の口座は追加できない", () => {
  assert.throws(
    () =>
      applyCommand(fixture(), {
        type: "account",
        account: {
          id: "new",
          name: "新口座",
          type: "bank",
          openingBalance: 0,
          openingDate: "2099-01-01",
        },
      }),
    /開始日に未来日/,
  );
  const added = applyCommand(fixture(), {
    type: "account",
    account: {
      id: "new",
      name: "新口座",
      type: "bank",
      openingBalance: 0,
      openingDate: today(),
    },
  });
  assert.equal(added.accounts[3].openingDate, today());
});

const edit = (entryId: string, changes: object) => ({ type: "update-entry", entryId, changes });
const lunch = {
  type: "entry",
  entry: entrySchema.parse({ id: "lunch", date: "2026-01-05", description: "ランチ", kind: "expense", amount: 1200, accountId: "bank" }),
};
test("手入力の明細は変更でき、残高と集計に反映される", () => {
  let s = applyCommand(fixture(), lunch);
  s = applyCommand(s, edit("lunch", { amount: 900, category: "食費", accountId: "paypay", date: "2026-01-06" }));
  const e = s.entries.find((e) => e.id === "lunch")!;
  assert.deepEqual([e.amount, e.category, e.accountId, e.date, e.description], [900, "食費", "paypay", "2026-01-06", "ランチ"]);
  assert.equal(balance(s, s.accounts[0]), 100000);
  assert.equal(balance(s, s.accounts[2]), -900);
  assert.equal(applyCommand(s, edit("lunch", { kind: "income" })).entries.at(-1)!.kind, "income");
  assert.throws(() => applyCommand(s, edit("lunch", {})), /変更する項目/);
  assert.throws(() => applyCommand(s, edit("lunch", { voided: true })));
  assert.throws(() => applyCommand(s, edit("lunch", { accountId: "none" })), /口座/);
  assert.throws(() => applyCommand(s, edit("ticket", { amount: 8000 })), /立替額/);
  s = applyCommand(s, { type: "void-entry", entryId: "lunch" });
  assert.throws(() => applyCommand(s, edit("lunch", { amount: 1 })), /元に戻して/);
});
test("自動取込の明細は内容と分類だけ、請求の引き落としは変更できない", () => {
  let s = applyCommand(fixture(), {
    type: "card-notices",
    accountId: "card",
    notices: [{ externalId: "m1", date: "2026-01-03", description: "商店", amount: 500 }],
  });
  const id = s.entries.at(-1)!.id;
  s = applyCommand(s, edit(id, { category: "食費", description: "スーパー" }));
  assert.equal(s.entries.at(-1)!.category, "食費");
  for (const changes of [{ amount: 1 }, { date: "2026-01-04" }, { accountId: "bank" }])
    assert.throws(() => applyCommand(s, edit(id, changes)), /自動取込/);
  assert.throws(() => applyCommand(s, edit(id, { kind: "income" })), /種類/);
  s = applyCommand(s, {
    type: "bill",
    bill: { id: "b", cardId: "card", dueDate: "2026-01-27", amount: 500, fee: 0, status: "confirmed", source: "手動", checkedAt: "2026-01-20", description: "1月分" },
  });
  s = applyCommand(s, { type: "pay-bill", billId: "b", fromAccountId: "bank", date: "2026-01-27" });
  assert.throws(() => applyCommand(s, edit(s.entries.at(-1)!.id, { category: "食費" })), /請求/);
});
const suica = { id: "suica", name: "Suica", type: "cash", openingBalance: 2000, openingDate: "2026-01-10" };
const topUp = (externalId: string, date: string, description = "モバイル Suica") => ({
  type: "card-notices",
  accountId: "card",
  notices: [{ externalId, date, description, amount: 10000 }],
});
const kindOf = (s: ReturnType<typeof fixture>, id: string) =>
  s.entries.find((e) => e.sourceKey === "rakuten:" + id)!.kind;
test("開始日以降のSuicaチャージは移動になり、使った分だけが支出になる", () => {
  let s = applyCommand(fixture(), { type: "account", account: suica });
  const of = (id: string) => balance(s, s.accounts.find((a) => a.id === id)!);
  const [card, spent] = [of("card"), monthly(s, "2026-01").expense];
  s = applyCommand(s, topUp("a", "2026-01-10"));
  s = applyCommand(s, topUp("a", "2026-01-10"));
  const entry = s.entries.at(-1)!;
  assert.deepEqual([entry.kind, entry.toAccountId], ["transfer", "suica"]);
  assert.equal(s.entries.filter((e) => e.sourceKey).length, 1);
  assert.deepEqual([of("card"), of("suica")], [card - 10000, 12000]);
  assert.equal(monthly(s, "2026-01").expense, spent);
  const pay = (id: string, amount: number, category: string) => ({
    type: "entry",
    entry: { id, date: "2026-01-11", description: id, kind: "expense", amount, accountId: "suica", category },
  });
  s = applyCommand(s, pay("ラーメン", 1000, "食費"));
  s = applyCommand(s, pay("電車代など", of("suica") - 1500, "交通"));
  assert.equal(of("suica"), 1500);
  const groups = stats(s, { from: "2026-01-10", to: "2026-01-31", groupBy: "category" }).groups;
  assert.deepEqual(groups.map((g) => [g.key, g.expense]), [["交通", 9500], ["食費", 1000]]);
  s = applyCommand(s, { type: "void-entry", entryId: entry.id });
  assert.equal(of("suica"), -8500);
  s = applyCommand(s, { type: "restore-entry", entryId: entry.id });
  assert.equal(of("suica"), 1500);
  for (const changes of [{ kind: "expense" }, { amount: 1 }, { date: "2026-01-12" }])
    assert.throws(() => applyCommand(s, edit(entry.id, changes)));
});
test("Suica口座を1つに決められないか、対象外の利用なら支出のままにする", () => {
  const add = (s: ReturnType<typeof fixture>, account: object) => applyCommand(s, { type: "account", account });
  const one = add(fixture(), suica);
  assert.equal(kindOf(applyCommand(one, topUp("a", "2026-01-09")), "a"), "expense", "開始日より前");
  assert.equal(kindOf(applyCommand(one, topUp("a", "2026-01-10", "Suica対応の商店")), "a"), "expense", "別の店");
  assert.equal(kindOf(applyCommand(one, topUp("a", "2026-01-10", "ﾓﾊﾞｲﾙＳＵＩＣＡ")), "a"), "transfer", "表記ゆれ");
  assert.equal(kindOf(applyCommand(fixture(), topUp("a", "2026-01-10")), "a"), "expense", "口座なし");
  const two = add(one, { ...suica, id: "suica2", name: "家族のSuica" });
  assert.equal(kindOf(applyCommand(two, topUp("a", "2026-01-10")), "a"), "expense", "口座が2つ");
  const cardOnly = add(fixture(), { id: "view", name: "Suica付きカード", type: "card", openingBalance: 0 });
  assert.equal(kindOf(applyCommand(cardOnly, topUp("a", "2026-01-10")), "a"), "expense", "カード口座");
});
const rent: Ledger["recurring"][number] = { id: "rent", name: "家賃", accountId: "bank", amount: 103000, day: 27, category: "住まい" };
const bill = { id: "b", cardId: "card", dueDate: "2026-01-27", amount: null, fee: null, status: "forecast", source: "手動", checkedAt: "2026-01-20", description: "1月請求" };
test("定期支払いを変更・削除しても、記録済みの明細は変わらない", () => {
  let s = applyCommand(fixture(), { type: "recurring", recurring: rent });
  s = applyCommand(s, { type: "pay-recurring", recurringId: "rent", month: "2026-01" });
  const recorded = JSON.stringify(s.entries);
  s = applyCommand(s, { type: "update-recurring", recurringId: "rent", changes: { amount: 105000, day: 31 } });
  assert.deepEqual([s.recurring[0].amount, s.recurring[0].day, s.recurring[0].name], [105000, 31, "家賃"]);
  assert.equal(JSON.stringify(s.entries), recorded);
  assert.throws(() => applyCommand(s, { type: "pay-recurring", recurringId: "rent", month: "2026-01" }), /重複/);
  assert.throws(() => applyCommand(s, { type: "update-recurring", recurringId: "rent", changes: { accountId: "card" } }), /口座/);
  s = applyCommand(s, { type: "delete-recurring", recurringId: "rent" });
  assert.equal(s.recurring.length, 0);
  assert.equal(JSON.stringify(s.entries), recorded);
  assert.throws(() => applyCommand(s, { type: "delete-recurring", recurringId: "rent" }), /見つかりません/);
});
test("毎年の支払いは、決めた月にだけ記録できる", () => {
  const yearly = { ...rent, id: "loan", name: "奨学金", amount: 72000, dueMonth: 2 };
  let s = applyCommand(fixture(), { type: "recurring", recurring: yearly });
  assert.deepEqual([recursIn(yearly, "2026-02"), recursIn(yearly, "2026-12"), recursIn(rent, "2026-12")], [true, false, true]);
  assert.throws(() => applyCommand(s, { type: "pay-recurring", recurringId: "loan", month: "2026-01" }), /毎年2月/);
  assert.equal(applyCommand(s, { type: "pay-recurring", recurringId: "loan", month: "2026-02" }).entries.at(-1)!.amount, 72000);
  assert.throws(() => applyCommand(s, { type: "pay-recurring", recurringId: "loan", month: "2999-02" }), /未来/);
  s = applyCommand(s, { type: "update-recurring", recurringId: "loan", changes: { amount: 6000 } });
  assert.equal(s.recurring[0].dueMonth, 2);
  s = applyCommand(s, { type: "update-recurring", recurringId: "loan", changes: { dueMonth: null } });
  assert.equal("dueMonth" in s.recurring[0], false);
  assert.throws(() => applyCommand(s, { type: "recurring", recurring: { ...yearly, id: "x", dueMonth: 13 } }));
});
test("請求は支払いを記録するまで変更でき、明細が紐づいたら削除できない", () => {
  const pay = { type: "pay-bill", billId: "b", fromAccountId: "bank", date: "2026-01-27" };
  let s = applyCommand(fixture(), { type: "bill", bill });
  assert.equal(applyCommand(s, { type: "delete-bill", billId: "b" }).bills.length, 0);
  assert.throws(() => applyCommand(s, pay), /確定/);
  assert.throws(() => applyCommand(s, { type: "update-bill", billId: "b", changes: { status: "confirmed" } }), /金額/);
  s = applyCommand(s, { type: "update-bill", billId: "b", changes: { status: "confirmed", amount: 85000 } });
  assert.throws(() => applyCommand(s, pay), /手数料/);
  s = applyCommand(s, { type: "update-bill", billId: "b", changes: { fee: 500 } });
  s = applyCommand(s, pay);
  assert.throws(() => applyCommand(s, { type: "update-bill", billId: "b", changes: { amount: 1 } }), /記録済み/);
  s = applyCommand(s, { type: "void-entry", entryId: s.entries.at(-1)!.id });
  assert.equal(s.entries.filter((e) => e.billId === "b" && e.voided).length, 2);
  assert.throws(() => applyCommand(s, { type: "delete-bill", billId: "b" }), /削除できません/);
});
test("手入力では、カードから口座へ移動できない", () => {
  const s = applyCommand(fixture(), { type: "account", account: suica });
  const move = { id: "m", date: "2026-01-10", description: "チャージ", kind: "transfer", amount: 1, accountId: "card", toAccountId: "suica" };
  assert.throws(() => applyCommand(s, { type: "entry", entry: move }), /移動元/);
  assert.throws(() => applyCommand(s, { type: "entry", entry: { ...move, sourceKey: "rakuten:x" } }), /専用の操作/);
});
test("CSVの未分類の明細は、入出金の向きに合う種類にだけ変えられる", () => {
  const s = applyCommand(fixture(), {
    type: "paypay-csv",
    accountId: "paypay",
    csv: "取引日,出金金額（円）,入金金額（円）,取引内容,取引先,取引番号\n2026/01/04 10:00:00,300,-,支払い,店,T1\n",
  });
  const id = s.entries.at(-1)!.id;
  assert.throws(() => applyCommand(s, edit(id, { kind: "income" })), /方向/);
  const e = applyCommand(s, edit(id, { kind: "expense", category: "食費" })).entries.at(-1)!;
  assert.deepEqual([e.kind, e.category, e.direction], ["expense", "食費", undefined]);
});
test("一括操作は1回の更新として反映し、1件でも失敗したら何も変えない", () => {
  const s = fixture();
  const ok = applyCommand(s, { type: "batch", commands: [lunch, edit("lunch", { amount: 700 }), { type: "void-entry", entryId: "ticket" }] });
  assert.equal(ok.revision, s.revision + 1);
  assert.equal(ok.entries.find((e) => e.id === "lunch")!.amount, 700);
  const before = JSON.stringify(s);
  assert.throws(() => applyCommand(s, { type: "batch", commands: [lunch, edit("none", { amount: 1 })] }), /見つかりません/);
  assert.equal(JSON.stringify(s), before);
  assert.throws(() => applyCommand(s, { type: "batch", commands: [{ type: "merge-backup", data: s }] }));
});
test("集計は月の収支と同じ数え方になる", () => {
  let s = applyCommand(fixture(), lunch);
  const add = (e: object) => (s = applyCommand(s, { type: "entry", entry: entrySchema.parse(e) }));
  add({ id: "pay", date: "2026-01-25", description: "給与", kind: "income", amount: 5000, accountId: "bank" });
  add({ id: "move", date: "2026-01-26", description: "チャージ", kind: "transfer", amount: 3000, accountId: "bank", toAccountId: "paypay" });
  add({ id: "gone", date: "2026-01-26", description: "誤り", kind: "expense", amount: 999, accountId: "bank" });
  add({ id: "feb", date: "2026-02-01", description: "ランチ", kind: "expense", amount: 800, accountId: "bank" });
  s = applyCommand(s, { type: "void-entry", entryId: "gone" });
  s = applyCommand(s, recovery("r1", 4000));
  for (const groupBy of ["category", "month", "description", "account"] as const) {
    const jan = stats(s, { from: "2026-01-01", to: "2026-01-31", groupBy });
    const { expense, income, difference } = monthly(s, "2026-01");
    assert.deepEqual([jan.expense, jan.income, jan.difference], [expense, income, difference]);
    assert.equal(jan.groups.reduce((t, g) => t + g.expense, 0), expense);
  }
  const both = { from: "2026-01-01", to: "2026-02-28" };
  assert.deepEqual(stats(s, { ...both, groupBy: "month" }).groups.map((g) => [g.key, g.expense]), [["2026-01", 10200], ["2026-02", 800]]);
  assert.deepEqual(stats(s, { ...both, groupBy: "description" }).groups.map((g) => [g.key, g.expense, g.count]), [["2人のチケット", 9000, 1], ["ランチ", 2000, 2], ["給与", 0, 1]]);
});
