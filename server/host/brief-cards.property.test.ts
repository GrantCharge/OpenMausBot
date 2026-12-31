import { describe, expect, it } from "vitest";

import { parseWidgetInput, widgetActions } from "../../shared/widget.ts";
import { briefCard, DISMISS_ACTION, DRAFT_ACTION, type BriefFacts } from "./brief-cards.ts";

function rng(seed: number) {
  let state = seed >>> 0;
  const next = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  return { next, int: (n: number) => Math.floor(next() * n) };
}

describe("brief card email action labels", () => {
  it("never repeats an action label, and numbers every email's pair together, when senders collide", () => {
    const random = rng(0xb21e);
    const senders = ["Ada <ada@x.test>", "Grace <grace@x.test>", "\"Ada\" <ada@x.test>", "Ada <other@x.test>"];
    for (let round = 0; round < 120; round++) {
      const count = 2 + random.int(4);
      const emails = Array.from({ length: count }, (_, index) => ({
        messageId: `m${index}`,
        threadId: `t${index}`,
        from: senders[random.int(senders.length)]!,
        subject: random.int(2) ? "Q3 numbers" : "",
        needsReply: random.int(2) === 0,
        ...(random.int(2) ? { why: "deadline" } : {}),
      }));
      const facts: BriefFacts = { now: Date.UTC(2026, 9, 22, 13, 0), timeZone: "UTC", intro: false, meetings: null, emails, needs: [], routines: [] };
      const parsed = parseWidgetInput(briefCard(facts).card);
      expect(parsed.ok, `round ${round}`).toBe(true);
      if (!parsed.ok) continue;
      const presses = widgetActions(parsed.value).filter((entry) => entry.action.type === DRAFT_ACTION || entry.action.type === DISMISS_ACTION);
      const labels = presses.map((entry) => entry.label);
      expect(new Set(labels).size, `round ${round}: ${labels.join(" | ")}`).toBe(labels.length);
      expect(presses.length, `round ${round}`).toBe(emails.length * 2);
      const byMessage = new Map<string, string[]>();
      for (const entry of presses) {
        const id = String((entry.action.payload as { messageId?: string }).messageId);
        byMessage.set(id, [...(byMessage.get(id) ?? []), entry.label]);
      }
      for (const [id, pair] of byMessage) {
        expect(pair.length, id).toBe(2);
        expect(pair.map((label) => /^(\d+\. )/.exec(label)?.[1] ?? ""), id).toEqual([pair[0]!.match(/^(\d+\. )/)?.[1] ?? "", pair[0]!.match(/^(\d+\. )/)?.[1] ?? ""]);
      }
      const distinctSenders = new Set(emails.map((email) => email.from.replace(/^"?([^"<]*?)"?\s*<.*$/, "$1").trim()));
      if (distinctSenders.size < emails.length) {
        expect([...byMessage.values()].every((pair) => pair.every((label) => /^\d+\. /.test(label))), `round ${round}`).toBe(true);
        const numbers = [...byMessage.values()].map((pair) => Number(/^(\d+)\./.exec(pair[0]!)?.[1]));
        expect(numbers.sort((a, b) => a - b), `round ${round}`).toEqual(Array.from({ length: emails.length }, (_, index) => index + 1));
      }
    }
  });
});
