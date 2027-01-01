import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb, closeMessageSearch, deleteThread, insertMessage, searchMessages, searchMessagesAsync, updateMessage } from "./message-db.ts";
import type { SearchHit } from "./message-search-query.ts";

// A small deterministic generator keeps the property cases the same on every run.
function rng(seed: number) {
  let state = seed >>> 0;
  const next = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  return { next, int: (n: number) => Math.floor(next() * n) };
}

const words = ["report", "REPORT", "école", "ÉCOLE", "Straße", "STRASSE", "İSTANBUL", "Kelvin KELVIN", "10%_\\", "a\"b", "absent-needle", "🐭 needle"];

/** The public contract: the newest matches in descending at order, with no older match ever before a newer one. */
function expectNewestMatches(rows: Array<{ id: string; threadId: string; at: number; role: string; kind: string; text?: string; tool?: { name?: string } }>, hits: SearchHit[], query: string, limit: number, scoped = false) {
  const needle = query.trim().toLowerCase();
  const matching = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => (row.kind === "text" || row.kind === "activity") && ((row.kind === "activity" ? row.tool?.name ?? "" : row.text ?? "").toLowerCase().includes(needle)))
    .sort((a, b) => b.row.at - a.row.at || (scoped ? b.index - a.index : a.index - b.index));
  expect(hits.length).toBe(Math.min(limit, matching.length));
  // Ties on at keep write order (newest row first inside one thread, as the base did), so the exact ordered list is fixed.
  expect(hits.map((hit) => `${hit.threadId}/${hit.messageId}`)).toEqual(matching.slice(0, limit).map(({ row }) => `${row.threadId}/${row.id}`));
  for (let index = 1; index < hits.length; index++) expect(hits[index - 1]!.at).toBeGreaterThanOrEqual(hits[index]!.at);
  const cutoff = hits.at(-1)?.at ?? Number.POSITIVE_INFINITY;
  for (const { row } of matching) if (row.at > cutoff) expect(hits.some((hit) => hit.at === row.at)).toBe(true);
  expect(new Set(hits.map((hit) => hit.messageId)).size).toBe(hits.length);
  for (const hit of hits) {
    expect(hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength).toLowerCase()).toBe(needle.replace(/\s+/g, " "));
  }
}

beforeEach(async () => {
  await closeMessageSearch();
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(async () => { await closeMessageSearch(); closeMessageDb(); });

describe("message search properties and historical fixes", () => {
  it("finds the same newest matches as a brute-force scan for random writes, ties, Unicode and limits", () => {
    const random = rng(0x5eed1234);
    const rows: Array<{ id: string; threadId: string; at: number; role: string; kind: string; text?: string; tool?: { name: string } }> = [];
    for (let index = 0; index < 140; index++) {
      const threadId = `thread-${index % 4}`;
      const at = 1_770_000_000_000 + random.int(45);
      const kind = index % 9 === 0 ? "activity" : index % 13 === 0 ? "digest" : "text";
      const body = `${words[random.int(words.length)]} ${words[random.int(words.length)]} message ${index}`;
      const message = kind === "activity"
        ? { id: `m${index}`, at, role: "bot", kind, tool: { name: body, ok: true } }
        : kind === "digest"
          ? { id: `m${index}`, at, role: "bot", kind, text: "daily summary" }
          : { id: `m${index}`, at, role: index % 2 ? "bot" : "user", kind, text: body };
      rows.push({ ...message, threadId });
      insertMessage(threadId, message as Parameters<typeof insertMessage>[1]);
    }
    // Update and delete make the search index follow live writes as well as inserts.
    insertMessage("thread-0", { id: "updated", at: 1_770_000_000_100, role: "user", kind: "text", text: "ÉCOLE updated needle" });
    rows.push({ id: "updated", threadId: "thread-0", at: 1_770_000_000_100, role: "user", kind: "text", text: "ÉCOLE updated needle" });
    deleteThread("thread-3");
    for (let index = rows.length - 1; index >= 0; index--) if (rows[index]!.threadId === "thread-3") rows.splice(index, 1);

    for (const query of ["report", "école", "ÉCOLE", "straSSe", "istanbul", "kelvin", "10%_\\", "a\"b", "needle", "absent-needle", "ab", "m1", "daily summary", "updated needle"]) {
      for (const limit of [1, 7, 40, 100]) {
        for (const threadId of [undefined, "thread-0", "thread-1", "thread-3"]) {
          const scoped = threadId ? rows.filter((row) => row.threadId === threadId) : rows;
          const hits = searchMessages(query, limit, threadId);
          expectNewestMatches(scoped, hits, query, limit, Boolean(threadId));
        }
      }
    }
  });

  it("keeps the trigram index in step across inserts, updates, deletes, short terms, NUL and quotes", async () => {
    insertMessage("t", { id: "one", at: 1, role: "user", kind: "text", text: "ÉCOLE before\u0000needle \"quoted\" 10%_\\" });
    insertMessage("t", { id: "two", at: 2, role: "bot", kind: "activity", tool: { name: "ReadDocument ÉCOLE", ok: true } });
    for (const [query, ids] of [
      ["école", ["two", "one"]], ["before\u0000needle", ["one"]], ["needle", ["one"]], ["\"quoted\"", ["one"]], ["10%_\\", ["one"]], ["readdocument", ["two"]], ["missing", []],
    ] as const) {
      expect(searchMessages(query, 40).map((hit) => hit.messageId)).toEqual(ids);
      expect((await searchMessagesAsync(query, 40)).map((hit) => hit.messageId)).toEqual(ids);
    }
    updateMessage("t", { id: "one", at: 3, role: "user", kind: "text", text: "replacement Straße" });
    insertMessage("t", { id: "three", at: 4, role: "user", kind: "text", text: "new ÉCOLE line" });
    deleteThread("t");
    expect(searchMessages("école")).toEqual([]);
    expect(searchMessages("straße")).toEqual([]);
  });

  it("falls back to the exact scan for a query with a lone UTF-16 surrogate", () => {
    insertMessage("t", { id: "tool", at: 1, role: "bot", kind: "activity", tool: { name: "xa\ud842e中", ok: true } });
    insertMessage("t", { id: "plain", at: 2, role: "user", kind: "text", text: "plain string" });
    expect(searchMessages("a\ud842e")).toEqual([]);
    expect(searchMessages("中").map((hit) => hit.messageId)).toEqual(["tool"]);
    expect(searchMessages("plain").map((hit) => hit.messageId)).toEqual(["plain"]);
  });

  it("migrates an old messages table and still finds rows written outside the normal writer", () => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
    const file = join(DATA_DIR, "messages.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, json TEXT NOT NULL, PRIMARY KEY (thread_id, id));`);
    old.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run("old", "legacy", 10, "user", "text", "Legacy ÉCOLE row", JSON.stringify({ id: "legacy", at: 10, role: "user", kind: "text", text: "Legacy ÉCOLE row" }));
    old.close();

    expect(searchMessages("école").map((hit) => hit.messageId)).toEqual(["legacy"]);
    const raw = new DatabaseSync(file);
    try {
      // A writer that predates search_haystack leaves NULL and is still covered by the exact fallback scan.
      raw.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run("old", "raw", 20, "user", "text", "Raw ÉCOLE row", JSON.stringify({ id: "raw", at: 20, role: "user", kind: "text", text: "Raw ÉCOLE row" }));
    } finally { raw.close(); }
    expect(searchMessages("école").map((hit) => hit.messageId)).toEqual(["raw", "legacy"]);
    expect(searchMessages("legacy", 1, "old").map((hit) => hit.messageId)).toEqual(["legacy"]);
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      expect(check.prepare("SELECT count(*) AS n FROM messages_search_fts").get()).toEqual({ n: 2 });
    } finally { check.close(); }
  });

  it("forgets the old words when a raw write changes a row's text but not its haystack", () => {
    insertMessage("t", { id: "row", at: 1, role: "user", kind: "text", text: "old wording" });
    expect(searchMessages("old wording").map((hit) => hit.messageId)).toEqual(["row"]);
    closeMessageDb();
    const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try {
      raw.prepare("UPDATE messages SET text = ?, json = json_set(json, '$.text', ?) WHERE id = 'row'").run("fresh phrase", "fresh phrase");
      expect(raw.prepare("SELECT search_haystack AS h FROM messages WHERE id = 'row'").get(), "the stale haystack is cleared").toEqual({ h: null });
    } finally { raw.close(); }
    expect(searchMessages("old wording")).toEqual([]);
    expect(searchMessages("fresh phrase").map((hit) => hit.messageId)).toEqual(["row"]);
  });

  it("backfills a row whose tool name is not a string without failing", () => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
    const file = join(DATA_DIR, "messages.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, json TEXT NOT NULL, PRIMARY KEY (thread_id, id));`);
    const add = old.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)");
    add.run("old", "numeric", 10, "bot", "activity", null, JSON.stringify({ id: "numeric", at: 10, role: "bot", kind: "activity", tool: { name: 42, ok: true } }));
    add.run("old", "words", 20, "user", "text", "findable words", JSON.stringify({ id: "words", at: 20, role: "user", kind: "text", text: "findable words" }));
    old.close();
    expect(searchMessages("findable").map((hit) => hit.messageId)).toEqual(["words"]);
    expect(searchMessages("42")).toEqual([]);
  });

  it("rebuilds the index when one of its triggers is missing", () => {
    insertMessage("t", { id: "before", at: 1, role: "user", kind: "text", text: "needle before" });
    closeMessageDb();
    const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try {
      raw.exec("DROP TRIGGER messages_search_ai");
      raw.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json,search_haystack) VALUES(?,?,?,?,?,?,?,?)")
        .run("t", "unindexed", 2, "user", "text", "needle unindexed", JSON.stringify({ id: "unindexed", at: 2, role: "user", kind: "text", text: "needle unindexed" }), "needle unindexed");
    } finally { raw.close(); }
    expect(searchMessages("needle").map((hit) => hit.messageId)).toEqual(["unindexed", "before"]);
    insertMessage("t", { id: "after", at: 3, role: "user", kind: "text", text: "needle after" });
    expect(searchMessages("needle").map((hit) => hit.messageId)).toEqual(["after", "unindexed", "before"]);
  });

  it("keeps the index whole when a raw write moves a row and changes its text in one statement", () => {
    insertMessage("t", { id: "row", at: 1, role: "user", kind: "text", text: "old wording" });
    closeMessageDb();
    const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try {
      raw.exec("UPDATE messages SET rowid = 4242, text = 'newest words' WHERE id = 'row'");
      raw.exec("INSERT INTO messages_search_fts(messages_search_fts, rank) VALUES ('integrity-check', 1)");
    } finally { raw.close(); }
    expect(searchMessages("old wording")).toEqual([]);
    expect(searchMessages("newest words").map((hit) => hit.messageId)).toEqual(["row"]);
  });

  it("passes FTS5's content check after inserts, digests, raw rows, stale edits and deletes", () => {
    insertMessage("t", { id: "a", at: 1, role: "user", kind: "text", text: "first words" });
    insertMessage("t", { id: "d", at: 2, role: "bot", kind: "digest", text: "daily summary" });
    updateMessage("t", { id: "a", at: 3, role: "user", kind: "text", text: "second words" });
    closeMessageDb();
    const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try {
      raw.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run("t", "raw", 4, "user", "text", "raw words", JSON.stringify({ id: "raw", at: 4, role: "user", kind: "text", text: "raw words" }));
      raw.exec("UPDATE messages SET text = 'edited words' WHERE id = 'a'");
      raw.exec("DELETE FROM messages WHERE id = 'd'");
      raw.exec("INSERT INTO messages_search_fts(messages_search_fts, rank) VALUES ('integrity-check', 1)");
    } finally { raw.close(); }
    expect(searchMessages("words").map((hit) => hit.messageId)).toEqual(["raw", "a"]);
  });

  it("computes every haystack again when it repairs a missing trigger, so no old words survive", () => {
    insertMessage("t", { id: "row", at: 1, role: "user", kind: "text", text: "old wording" });
    closeMessageDb();
    const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try {
      raw.exec("DROP TRIGGER messages_search_au");
      raw.exec("UPDATE messages SET text = 'newest wording' WHERE id = 'row'");
    } finally { raw.close(); }
    expect(searchMessages("old wording")).toEqual([]);
    expect(searchMessages("newest wording").map((hit) => hit.messageId)).toEqual(["row"]);
  });

  it("opens a legacy database whose tool name is a JSON integer too big for a JavaScript number", () => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
    const old = new DatabaseSync(join(DATA_DIR, "messages.db"));
    old.exec(`CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, json TEXT NOT NULL, PRIMARY KEY (thread_id, id));`);
    const add = old.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)");
    add.run("old", "huge", 10, "user", "text", "huge tool row", '{"id":"huge","at":10,"role":"user","kind":"text","text":"huge tool row","tool":{"name":9007199254740993}}');
    old.close();
    expect(searchMessages("huge tool").map((hit) => hit.messageId)).toEqual(["huge"]);
  });

  it("matches a tool name with a lone surrogate the same way as the exact scan", () => {
    insertMessage("t", { id: "tool", at: 1, role: "bot", kind: "activity", tool: { name: "xa\ud842e中 long enough", ok: true } });
    const exact = (query: string) => {
      const file = join(DATA_DIR, "messages.db");
      const check = new DatabaseSync(file, { readOnly: true });
      try {
        return (check.prepare("SELECT json_extract(json, '$.tool.name') AS name FROM messages WHERE id = 'tool'").get() as { name: string }).name.toLowerCase().includes(query);
      } finally { check.close(); }
    };
    for (const query of ["a\ufffde", "a\ufffd\ufffd\ufffde", "long enough", "中 long"]) {
      expect(searchMessages(query).length > 0, query).toBe(exact(query));
    }
  });
});
