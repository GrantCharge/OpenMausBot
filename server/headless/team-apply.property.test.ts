import { describe, expect, it } from "vitest";

import { botPatch, routinePatch } from "./team-apply.ts";
import type { DesiredBot, DesiredRoutine } from "./team-file.ts";

function rng(seed: number) {
  let state = seed >>> 0;
  const next = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]! };
}

const pick = <T,>(items: readonly T[], random: ReturnType<typeof rng>): T => items[random.int(items.length)]!;
const maybe = <T,>(value: T, random: ReturnType<typeof rng>): T | undefined => (random.int(2) ? value : undefined);
const effortLevels = ["low", "medium", "high", "xhigh", "max"] as const;
const approvals = ["ask", "edits", "auto", "full"] as const;
const computers = ["auto", "off", "browser", "local", "vm", "cloud"] as const;

describe("team apply patch properties", () => {
  it("botPatch is complete and idempotent across generated bots, including soul and max effort", () => {
    const random = rng(0xb07c0de);
    for (let round = 0; round < 400; round++) {
      const sameInstance = random.int(2) === 0;
      const desired: DesiredBot = {
        name: pick(["Ada", "Grace", "Room Lead"], random),
        team: maybe(pick(["Sales", "Launch Room"], random), random),
        title: maybe(pick(["Buyer", "Reviewer", ""], random), random),
        description: maybe(pick(["Short", "A description"], random), random),
        soul: maybe(pick([" Lead the work.\n", "Write the report.\n", ""], random), random),
        model: { instanceId: sameInstance ? "claude" : pick(["codex", "commandCode"], random), model: pick(["claude-sonnet-5", "claude-haiku-5", "gpt-6"], random) },
        effort: maybe(pick(effortLevels, random), random),
        approval: maybe(pick(approvals, random), random),
        computer: maybe(pick(computers, random), random),
        cwd: maybe(pick(["/work/room", "/tmp"], random), random),
        browser: maybe(random.int(2) ? { enabled: random.int(2) === 0, ...(random.int(2) ? { profile: pick(["guest", "work"], random) } : {}) } : undefined, random),
        tools: maybe(pick([null, { deny: ["native:Bash"] }, { allow: ["mcp:mail:*"] }] as const, random), random),
        manages: [],
        skills: [],
      };
      const echo = {
        id: "bot-1",
        name: pick(["Old", "Ada", "Grace"], random),
        section: pick(["Sales", "Old Team", undefined], random),
        title: pick(["Old title", "", undefined], random),
        description: pick(["", "Old description", undefined], random),
        soul: pick(["Old soul\n", "", undefined], random),
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5", ...(random.int(2) ? { effort: pick(effortLevels, random) } : {}) },
        approvalMode: pick(approvals, random),
        computer: pick(computers, random),
        cwd: pick(["/old", "/work/room", undefined], random),
        browser: pick([true, false, undefined], random),
        browserProfile: pick(["guest", "work", undefined], random),
        toolScope: pick([undefined, null, { deny: ["native:Bash"] }, { deny: ["native:Bash", "native:Write"] }] as const, random),
      };
      const team = maybe(pick(["Sales", "Launch Room"], random), random);
      const first = botPatch(desired, echo, team);
      const merged = { ...echo, ...first.patch };
      const second = botPatch(desired, merged, team);
      expect(second, `round ${round} ${JSON.stringify({ desired, echo, first })}`).toEqual({ patch: {}, changes: [] });
      if (!first.changes.length) expect(first.patch).toEqual({});
      if (desired.model) expect(merged.modelSelection, `round ${round}`).toMatchObject({ instanceId: desired.model.instanceId, model: desired.model.model });
      if (desired.effort !== undefined) expect(merged.modelSelection, `round ${round}`).toMatchObject({ effort: desired.effort });
      if (desired.soul !== undefined) expect(merged.soul ?? "", `round ${round}`).toBe(desired.soul.trimEnd());
      if (desired.title !== undefined) expect(merged.title ?? "", `round ${round}`).toBe(desired.title);
      if (desired.description !== undefined) expect(merged.description ?? "", `round ${round}`).toBe(desired.description);
      if (team !== undefined) expect(merged.section, `round ${round}`).toBe(team);
    }
  });

  it("a new bot missing instructions gets its soul and an explicit max effort in the first patch", () => {
    const desired: DesiredBot = { name: "Scout", manages: [], skills: [], soul: "Read the logs.\n", model: { instanceId: "commandCode", model: "deepseek/deepseek-v4.1-flash" }, effort: "max" };
    const { patch } = botPatch(desired, { id: "new", name: "Scout", modelSelection: undefined } as never, undefined);
    expect(patch).toMatchObject({ soul: "Read the logs.", modelSelection: { instanceId: "commandCode", model: "deepseek/deepseek-v4.1-flash", effort: "max" }, requireAvailableModel: true });
  });

  it("routinePatch is complete and idempotent across generated routines", () => {
    const random = rng(0x70c17e);
    for (let round = 0; round < 300; round++) {
      const desired: DesiredRoutine = {
        name: pick(["Sync", "Digest", "Weekly triage"], random),
        bot: "Scout",
        schedule: { type: "cron", expression: pick(["0 9 * * *", "*/5 * * * *"], random), timeZone: pick(["UTC", "Europe/Paris"], random) },
        prompt: maybe(pick(["Do it.", "Check mail.\n"], random), random),
        enabled: maybe(random.int(2) === 0, random),
        overlap: maybe(pick(["skip", "queue"] as const, random), random),
        sameConversation: maybe(random.int(2) === 0, random),
        runOn: maybe(pick(["maus", "cloud"] as const, random), random),
        timeoutMinutes: maybe(pick([5, 15, 60], random), random),
      };
      const echo = {
        id: "routine-1",
        name: pick(["Old", "Sync", "Digest"], random),
        prompt: pick(["Old prompt", "Do it.\n", undefined], random),
        enabled: pick([true, false, undefined], random),
        schedule: pick([undefined, { type: "interval", minutes: 5 }, { type: "cron", expression: "0 9 * * *", timeZone: "UTC" }], random),
        overlap: pick(["skip", "queue", undefined], random),
        sameConversation: pick([true, false, undefined], random),
        runOn: pick(["maus", "cloud", undefined], random),
        timeoutMinutes: pick([5, 15, undefined], random),
      };
      const first = routinePatch(desired, echo);
      const merged = { ...echo, ...first.patch };
      expect(routinePatch(desired, merged), `round ${round} ${JSON.stringify({ desired, echo, first })}`).toEqual({ patch: {}, changes: [] });
      if (!first.changes.length) expect(first.patch).toEqual({});
      expect(merged.schedule, `round ${round}`).toEqual(desired.schedule);
      if (desired.prompt !== undefined) expect(String(merged.prompt ?? "").trim(), `round ${round}`).toBe(desired.prompt.trim());
      if (desired.enabled !== undefined) expect(Boolean(merged.enabled), `round ${round}`).toBe(desired.enabled);
      if (desired.overlap !== undefined) expect(merged.overlap ?? "skip", `round ${round}`).toBe(desired.overlap);
      if (desired.sameConversation !== undefined) expect(Boolean(merged.sameConversation), `round ${round}`).toBe(desired.sameConversation);
      if (desired.runOn !== undefined) expect(merged.runOn ?? "maus", `round ${round}`).toBe(desired.runOn);
      if (desired.timeoutMinutes !== undefined) expect(merged.timeoutMinutes, `round ${round}`).toBe(desired.timeoutMinutes);
    }
  });
});
