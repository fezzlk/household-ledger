import { z } from "zod";
import { cardNoticeKey, cardNoticeSchema, type CardNotice, type Ledger } from "../shared/domain.js";
import { RevisionConflict, type LedgerStore } from "./store.js";

const bodySchema = z.object({
  notices: z.array(cardNoticeSchema).min(1).max(100),
});

function plan(state: Ledger, notices: CardNotice[]) {
  const cards = state.accounts.filter((a) => a.type === "card");
  if (cards.length !== 1)
    throw new Error("取込先を決められません。カード口座を1つだけ登録してください");
  const fresh: CardNotice[] = [];
  const skipped: string[] = [], conflicts: string[] = [], possibleDuplicates: string[] = [];
  for (const n of notices) {
    const sourceKey = cardNoticeKey(n.externalId);
    const existing = state.entries.find((e) => e.sourceKey === sourceKey);
    if (existing) {
      if (existing.date === n.date && existing.amount === n.amount) skipped.push(n.externalId);
      else conflicts.push(n.externalId);
    } else if (!fresh.some((f) => f.externalId === n.externalId)) {
      // Same card, day and amount typed by hand: add it, but tell the caller to check.
      if (state.entries.some((e) => !e.voided && !e.sourceKey && e.accountId === cards[0].id && e.date === n.date && e.amount === n.amount))
        possibleDuplicates.push(n.externalId);
      fresh.push(n);
    }
  }
  return { accountId: cards[0].id, fresh, skipped, conflicts, possibleDuplicates };
}

export async function ingestCardNotices(store: LedgerStore, body: unknown) {
  const { notices } = bodySchema.parse(body);
  for (let attempt = 1; ; attempt++) {
    const state = await store.getState();
    const { accountId, fresh, ...rest } = plan(state, notices);
    try {
      if (fresh.length)
        await store.command(state.revision, { type: "card-notices", accountId, notices: fresh });
      return { added: fresh.map((n) => n.externalId), ...rest };
    } catch (e) {
      if (!(e instanceof RevisionConflict) || attempt >= 3) throw e;
    }
  }
}
