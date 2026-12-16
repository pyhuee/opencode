import { Database } from "bun:sqlite";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

export type NativeSession = {
  databasePath: string;
  id: string;
  model: unknown;
  userTexts: string[];
  toolParts: unknown[];
};

export async function readNativeSessions(directory: string): Promise<NativeSession[]> {
  const paths: string[] = [];
  await collectDatabases(directory, paths);
  const sessions: NativeSession[] = [];
  for (const databasePath of paths) {
    const database = new Database(databasePath, { readonly: true });
    try {
      const tables = database.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      const names = new Set(tables.map(({ name }) => name));
      if (!names.has("session_v2") || !names.has("session_message") || !names.has("session_part")) continue;
      const native = database.query("SELECT id, model FROM session_v2 ORDER BY time_created").all() as Array<{ id: string; model: string | null }>;
      for (const session of native) {
        const messages = database.query(
          "SELECT data FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq",
        ).all(session.id) as Array<{ data: string }>;
        const parts = database.query(
          "SELECT p.data FROM session_part p JOIN session_message m ON p.message_id = m.id WHERE m.session_id = ? AND p.type = 'tool' ORDER BY m.seq, p.ordinal",
        ).all(session.id) as Array<{ data: string }>;
        sessions.push({
          databasePath,
          id: session.id,
          model: session.model === null ? null : JSON.parse(session.model) as unknown,
          userTexts: messages.flatMap(({ data }) => {
            const parsed: unknown = JSON.parse(data);
            return isRecord(parsed) && typeof parsed.text === "string" ? [parsed.text] : [];
          }),
          toolParts: parts.map(({ data }) => JSON.parse(data) as unknown),
        });
      }
    } finally {
      database.close();
    }
  }
  return sessions;
}

async function collectDatabases(directory: string, found: string[]): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await collectDatabases(path, found);
    else if (entry.isFile() && /\.(?:db|sqlite|sqlite3)$/i.test(entry.name)) found.push(path);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
