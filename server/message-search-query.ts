import type { DatabaseSync } from "node:sqlite";

export interface SearchHit {
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind: string;
  snippet: string;
  matchStart: number;
  matchLength: number;
  from?: string;
}

const SEARCHABLE = "kind IN ('text', 'activity')";
/** A row's tool name, read only when it is a JSON string: node:sqlite throws on a JSON integer past 2^53, and a
 * name that is not a string matches nothing anyway. */
const toolName = (json: string) => `CASE json_type(${json}, '$.tool.name') WHEN 'text' THEN json_extract(${json}, '$.tool.name') END`;
export const SEARCH_INDEX_SQL = `CREATE INDEX IF NOT EXISTS messages_search_at ON messages(at DESC) WHERE ${SEARCHABLE};`;
export const SEARCH_MISSING_INDEX_SQL = `CREATE INDEX IF NOT EXISTS messages_search_missing ON messages(at DESC) WHERE search_haystack IS NULL AND ${SEARCHABLE};`;

/** The exact lowercase text message search compares against: a message's text, or an activity's tool name. A value
 * that is not a string (a legacy row's numeric tool name) matches nothing, as the exact scan's matcher ignores it. A tool
 * name with a lone UTF-16 surrogate gets no haystack: SQLite stores the JSON copy and a bound copy of it differently, so
 * only the exact scan, which reads the JSON, matches it the same way as before. */
export function searchHaystackFor(kind: string | null | undefined, text: unknown, toolName: unknown): string | null {
  const fold = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : "");
  if (kind === "text") return fold(text);
  if (kind === "activity") return typeof toolName === "string" && hasLoneSurrogate(toolName) ? null : fold(toolName);
  return null;
}

const SEARCH_VERSION = "3";
const SEARCH_TRIGGERS = ["messages_search_ai", "messages_search_ad", "messages_search_au"] as const;
/** A row whose searched words changed while its haystack did not: a writer that does not know search_haystack (an older
 * build after a rollback, or a raw edit) left it behind. */
const STALE = "(new.search_haystack IS NOT NULL AND new.search_haystack IS old.search_haystack AND (old.kind IS NOT new.kind OR CASE new.kind " +
  "WHEN 'text' THEN old.text IS NOT new.text " +
  "WHEN 'activity' THEN json_extract(old.json, '$.tool.name') IS NOT json_extract(new.json, '$.tool.name') ELSE 1 END))";

/** Keeps the trigram index beside messages in step, and fills it once for an existing database. Every check runs under
 * the write lock, so two processes opening the same file at once cannot both add the column or both rebuild.
 * The index holds one entry for every message row, NULL haystacks included, exactly as FTS5's 'rebuild' writes it, so
 * its external-content integrity check holds. The triggers rely on SQLite's default recursive_triggers = OFF: the
 * update trigger's own UPDATE must not fire it again. A raw INSERT OR REPLACE of an existing row skips the delete
 * trigger under that default and leaves an orphan entry; the search joins back to messages and checks the haystack, so
 * such an entry never shows as a hit, and the next version rebuild removes it. This app's writers upsert instead. */
export function ensureMessageSearchIndex(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const columns = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "search_haystack")) db.exec("ALTER TABLE messages ADD COLUMN search_haystack TEXT");
    db.exec(`CREATE TABLE IF NOT EXISTS message_search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const version = (db.prepare("SELECT value FROM message_search_meta WHERE key = 'messages_search_haystack'").get() as { value: string } | undefined)?.value;
    const hasIndex = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_search_fts'").get());
    const triggers = (db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN (${SEARCH_TRIGGERS.map(() => "?").join(", ")})`)
      .get(...SEARCH_TRIGGERS) as { n: number }).n;
    if (version !== SEARCH_VERSION || !hasIndex || triggers !== SEARCH_TRIGGERS.length) {
      // messages_search_stale belonged to version 2.
      db.exec(`${[...SEARCH_TRIGGERS, "messages_search_stale"].map((name) => `DROP TRIGGER IF EXISTS ${name};`).join(" ")} DROP TABLE IF EXISTS messages_search_fts;`);
      // A repair cannot trust any stored haystack: a write made while a trigger was missing may have left an old one.
      // So every row's is computed again. Only a string tool name is read out, since a huge JSON integer cannot be read as a number.
      const update = db.prepare("UPDATE messages SET search_haystack = ? WHERE rowid = ?");
      for (const row of db.prepare(`SELECT rowid, kind, text, search_haystack, ${toolName("json")} AS tool_name FROM messages`).iterate()) {
        const haystack = searchHaystackFor(row.kind as string, row.text, row.tool_name);
        if (haystack !== row.search_haystack) update.run(haystack, row.rowid as number);
      }
      db.exec(`
        CREATE VIRTUAL TABLE messages_search_fts USING fts5(
          search_haystack, content='messages', content_rowid='rowid', tokenize='trigram'
        );
        CREATE TRIGGER messages_search_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_search_fts(rowid, search_haystack) VALUES (new.rowid, new.search_haystack);
        END;
        CREATE TRIGGER messages_search_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_search_fts(messages_search_fts, rowid, search_haystack) VALUES ('delete', old.rowid, old.search_haystack);
        END;
        -- One trigger moves the entry and clears a stale haystack, in that order, so the old entry leaves exactly once.
        CREATE TRIGGER messages_search_au AFTER UPDATE ON messages
        WHEN old.search_haystack IS NOT new.search_haystack OR old.rowid IS NOT new.rowid OR ${STALE} BEGIN
          INSERT INTO messages_search_fts(messages_search_fts, rowid, search_haystack) VALUES ('delete', old.rowid, old.search_haystack);
          INSERT INTO messages_search_fts(rowid, search_haystack) VALUES (new.rowid, CASE WHEN ${STALE} THEN NULL ELSE new.search_haystack END);
          UPDATE messages SET search_haystack = NULL WHERE rowid = new.rowid AND ${STALE};
        END;
        INSERT INTO messages_search_fts(messages_search_fts) VALUES ('rebuild');
        INSERT INTO message_search_meta(key, value) VALUES ('messages_search_haystack', '${SEARCH_VERSION}')
          ON CONFLICT(key) DO UPDATE SET value = excluded.value;
      `);
    }
    db.exec(SEARCH_MISSING_INDEX_SQL);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function matchSpan(text: string, needle: string): { start: number; length: number } | null {
  const folded = text.toLowerCase();
  const hit = folded.indexOf(needle);
  if (hit < 0) return null;
  if (folded.length === text.length) return { start: hit, length: needle.length };
  let at = 0, foldedAt = 0, start: number | undefined;
  for (const character of text) {
    const next = at + character.length;
    const foldedNext = foldedAt + character.toLowerCase().length;
    if (start === undefined && hit < foldedNext) start = at;
    if (hit + needle.length <= foldedNext) return { start: start!, length: next - start! };
    at = next;
    foldedAt = foldedNext;
  }
  return null;
}

function splitsCharacter(text: string, at: number): boolean {
  const before = text.charCodeAt(at - 1), after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

export function searchMessagesInDatabase(database: DatabaseSync, query: string, limit = 40, threadId?: string): SearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  // SQLite's built-in lower() folds ASCII only; match the query and snippet's Unicode lowercase rules.
  database.function("omb_search_match", { deterministic: true }, (value) =>
    Number(typeof value === "string" && value.toLowerCase().includes(needle)));
  const select = `SELECT thread_id, id, at, role, kind, text, ${toolName("json")} AS tool_name, json_extract(json, '$.from.name') AS from_name FROM messages`;
  const matches = `omb_search_match(CASE kind WHEN 'text' THEN text WHEN 'activity' THEN ${toolName("json")} END)`;
  const order = "ORDER BY at DESC, rowid ASC LIMIT ?";
  const scan = () => database.prepare(`${select} NOT INDEXED WHERE ${SEARCHABLE} AND ${matches} ${order}`).all(limit);
  const wide = () => {
    // A trigram lookup finds the few rows holding a long-enough needle without reading every message body. Substring
    // matches shorter than three code points, or around a NUL, still take the exact scan.
    const fts = [...needle].length >= 3 && !needle.includes("\0") && !hasLoneSurrogate(needle);
    if (fts) {
      try {
        // One statement reads both sets from one snapshot, so a row that another process moves from NULL to indexed
        // between two reads is neither lost nor counted twice.
        const cols = `thread_id, id, at, role, kind, text, ${toolName("json")} AS tool_name, json_extract(json, '$.from.name') AS from_name, rowid AS rid`;
        return database.prepare(
          `SELECT * FROM (SELECT m.thread_id, m.id, m.at, m.role, m.kind, m.text, ${toolName("m.json")} AS tool_name, ` +
          `json_extract(m.json, '$.from.name') AS from_name, m.rowid AS rid ` +
          `FROM messages_search_fts JOIN messages m ON m.rowid = messages_search_fts.rowid ` +
          `WHERE messages_search_fts MATCH ? AND m.kind IN ('text', 'activity') AND instr(m.search_haystack, ?) > 0 ` +
          `ORDER BY m.at DESC, m.rowid ASC LIMIT ?) ` +
          `UNION ALL SELECT * FROM (SELECT ${cols} FROM messages WHERE search_haystack IS NULL AND ${SEARCHABLE} AND ${matches} ` +
          `ORDER BY at DESC, rowid ASC LIMIT ?) ORDER BY at DESC, rid ASC LIMIT ?`,
        ).all(`"${needle.replaceAll('"', '""')}"`, needle, limit, limit, limit);
      } catch {
        // A database opened without the optional index (for example a read-only fixture) is still searched exactly.
      }
    }
    return scan();
  };
  const search = () => {
    // A thread's own search walks its (thread_id, at) index backwards, as the base did, so equal times come newest row first.
    if (threadId) return database.prepare(`${select} WHERE thread_id = ? AND ${matches} ORDER BY at DESC, rowid DESC LIMIT ?`).all(threadId, limit);
    if (limit <= 0) return scan();
    const cut = `SELECT at FROM messages WHERE ${SEARCHABLE} ORDER BY at DESC, rowid ASC LIMIT 1 OFFSET ?`;
    const recent = database.prepare(`${select} WHERE ${SEARCHABLE} AND at > (${cut}) AND ${matches} ${order}`).all(limit * 8, limit);
    return recent.length === limit ? recent : wide();
  };
  const rows = search() as Array<{
    thread_id: string;
    id: string;
    at: number;
    role: string;
    kind: string;
    text: string | null;
    tool_name: string | null;
    from_name: string | null;
  }>;
  return rows.map((row) => {
    const haystack = row.kind === "activity" ? (row.tool_name ?? "") : (row.text ?? "");
    const hit = matchSpan(haystack, needle) ?? { start: 0, length: 0 };
    let start = Math.max(0, hit.start - 60);
    let end = Math.min(haystack.length, hit.start + hit.length + 90);
    if (splitsCharacter(haystack, start)) start--;
    if (splitsCharacter(haystack, end)) end++;
    const head = start > 0 ? "…" : "";
    const body = haystack.slice(start, end).replace(/\s+/g, " ").trim();
    const snippet = head + body + (end < haystack.length ? "…" : "");
    const folded = needle.replace(/\s+/g, " ");
    const match = matchSpan(snippet, folded);
    return {
      threadId: row.thread_id,
      messageId: row.id,
      at: row.at,
      role: row.role,
      kind: row.kind,
      snippet,
      matchStart: match?.start ?? head.length,
      matchLength: match?.length ?? 0,
      ...(row.from_name ? { from: row.from_name } : {}),
    };
  });
}
