import assert from "node:assert/strict";
import { it } from "vitest";
import { branchLeafFrom, branchPath } from "../shared/conversation-branch.ts";
import { BranchEnd, loadedRows, storedRows } from "./branch-end.ts";
import { deliveredCopy } from "./bot-attachment.ts";
import { activePath, mergeThread, type ThreadRows } from "./cloud-chat-merge.ts";
import { HeldTail } from "./host/snapshot-tail.ts";
import { importThread } from "./message-db.ts";
import type { Message } from "./store.ts";

const row = (id: string, parentId: string | null, at = 1): Message => ({ id, parentId, at, role: "bot", kind: "text", text: id });
const ids = (rows: readonly { id: string }[]) => rows.map(r => r.id);
function reference(rows: Message[], start: string, down = false) {
  const result: string[] = [];
  let id: string | null | undefined = start;
  while (id && !result.includes(id)) {
    const current: Message | undefined = rows.find(m => m.id === id);
    if (!current) break;
    result.push(id);
    id = down ? rows.filter(m => m.parentId === id).reverse().sort((a, b) => b.at - a.at)[0]?.id : current.parentId;
  }
  return result;
}

function* graphs(max: number) {
  for (let n = 1; n <= max; n++) {
    const names = Array.from({ length: n }, (_, i) => "m" + i);
    const parents = [null, "missing", ...names];
    for (let choice = 0; choice < parents.length ** n; choice++) {
      yield names.map((id, i) => row(id, parents[Math.floor(choice / parents.length ** i) % parents.length]!, (choice + i) % 2));
    }
  }
}

it("terminates and agrees on every parent graph through five rows, including cycles, missing and late parents", () => {
  let cases = 0;
  for (const rows of graphs(5)) {
    for (const leaf of [...ids(rows), "missing"]) {
      const up = reference(rows, leaf);
      const expected = [...up].reverse();
      let budget = 300;
      const guarded = rows.map(m => Object.freeze({ ...m, get parentId() {
        assert.ok(--budget > 0, "unbounded traversal " + JSON.stringify({ rows, leaf }));
        return m.parentId;
      } }));
      assert.deepEqual(ids(branchPath(guarded, leaf)), expected);
      assert.deepEqual(ids(activePath(guarded, leaf)), expected);
      if (up.length) assert.equal(branchLeafFrom(guarded, leaf), reference(rows, leaf, true).at(-1));
      const end = new BranchEnd(loadedRows({ messages: guarded, activeLeafId: leaf }));
      let tries = 0;
      while (!end.within(1, () => [...end])) assert.ok(++tries <= rows.length + 1);
      assert.deepEqual(ids([...end]), up);
      for (const id of [...ids(rows), "missing"]) assert.equal(end.holds(id), up.includes(id));
      const page = { messages: guarded, hasMore: false, activeLeafId: leaf };
      assert.deepEqual(ids(new HeldTail(page, rows.length, rows.length).shownTo(undefined, rows.length, rows.length)!.messages), ids(rows));
      const reply = guarded.find(m => m.id === leaf);
      if (reply) assert.equal(deliveredCopy(guarded, reply, "missing"), null);
      cases++;
    }
  }
  assert.equal(cases, 3 * 2 + 16 * 3 + 125 * 4 + 1296 * 5 + 16807 * 6);
});

it("stored ancestry agrees with a full read after a mix of legacy, explicit, missing and out-of-order links", () => {
  let counter = 0;
  for (const rows of graphs(3)) {
    const id = "stored-" + counter++;
    const legacy = rows.map((m, i) => {
      const copy = { ...m };
      if ((counter >> i) & 1) delete copy.parentId;
      return copy;
    });
    const complete = legacy.map((m, i) => m.parentId !== undefined ? m : { ...m, parentId: rows[i - 1]?.id ?? null });
    const leaf = rows[counter % rows.length]!.id;
    importThread(id, legacy, leaf);
    const end = new BranchEnd(storedRows(id));
    const expected = reference(complete, leaf);
    if (counter % 2 === 0) end.within(1, () => [...end]);
    for (const key of ["gone", ...ids(rows).reverse()]) assert.equal(end.holds(key), expected.includes(key));
    assert.deepEqual(ids([...end]), expected);
  }
});

it("keeps branch membership correct across batch boundaries, a later insert and a long cycle", () => {
  const rows = Array.from({ length: 4200 }, (_, i) => row("m" + i, "m" + ((i + 79) % 4200)));
  const expected = reference(rows, "m0");
  importThread("long", [...rows, row("outside", null)], "m0");
  const end = new BranchEnd(storedRows("long"));
  for (const i of [0, 63, 64, 190, 192, 2000, 4000, 4199]) assert.equal(end.holds(expected[i]!), true);
  assert.equal(end.holds("outside"), false);
  assert.deepEqual(ids([...end]), expected);
});

function apply(from: ThreadRows, to: ThreadRows): ThreadRows {
  const { added, relinked, leaf } = mergeThread(from, to);
  const changed = new Map(relinked.map(m => [m.id, m.parentId]));
  const rows = to.rows.map(m => changed.has(m.id) ? { ...m, parentId: changed.get(m.id) } : m);
  return { rows: [...rows, ...added], leaf };
}

it("merging two transcripts preserves each turn, existing content, timestamp ties and replay idempotence", () => {
  for (let mask = 0; mask < 256; mask++) {
    const side = (name: string, shift: number) => {
      const rows = [row("root", null)];
      for (let i = 0; i < 4; i++) {
        const key = name + i, at = 2 + i * 2 + ((mask >> (shift + i)) & 1);
        rows.push({ ...row(key, rows.at(-1)!.id, at), role: "user" }, row(key + "r", key, at + 10));
      }
      return { rows, leaf: rows.at(-1)!.id };
    };
    const from = side("new", 0), to = side("old", 4);
    const original = structuredClone([from, to]);
    const merged = apply(from, to);
    const turns = [...to.rows, ...from.rows].filter(m => m.role === "user").sort((a, b) => a.at - b.at);
    const order = ["root", ...turns.flatMap(m => [m.id, m.id + "r"])];
    assert.deepEqual(ids(activePath(merged.rows, merged.leaf)), order);
    assert.equal(merged.rows.length, order.length);
    for (const m of to.rows) assert.deepEqual({ ...merged.rows.find(r => r.id === m.id), parentId: m.parentId }, m);
    assert.deepEqual(apply(from, merged), merged);
    assert.deepEqual([from, to], original);
  }
});
