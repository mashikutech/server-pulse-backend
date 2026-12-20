import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { pm2 } from "./monitor";

type Request = {
  session: string;
  id: number;
  name: string;
  stream: "stdout" | "stderr";
};
type Cursor = { session: string; ino: number; offset: number; partial: Buffer };
function sanitize(line: string) {
  return stripVTControlCharacters(line)
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(
      /\b(?:authorization|cookie|password|passwd|token|api[_-]?key|secret|access_token|refresh_token|client_secret)["']?\s*[:=].*|\bbearer\s+\S+|\w+:\/\/[^\s/]+:[^\s/]+@/gi,
      "[REDACTED]",
    )
    .slice(0, 1024);
}
export async function tail(q: Request, previous?: Cursor) {
  if (
    process.env.SP_LOGS !== "true" ||
    !["stdout", "stderr"].includes(q.stream)
  )
    throw Error("Logs disabled");
  const rows = JSON.parse(await pm2("jlist"));
  const app = rows.find((p: any) => p.pm_id === q.id && p.name === q.name);
  const path = resolve(
    app.pm2_env[q.stream === "stdout" ? "pm_out_log_path" : "pm_err_log_path"],
  );
  const root = join(process.env.PM2_HOME || join(homedir(), ".pm2"), "logs");
  if (
    dirname(path) !== resolve(root) ||
    (await realpath(root)) !== join(await realpath(dirname(root)), "logs") ||
    !path.endsWith(".log")
  )
    throw Error("Unsupported log path");
  const f = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await f.stat();
    const { ino, size, nlink } = info;
    if (!info.isFile() || nlink !== 1) throw Error("Unsupported log file");
    const same =
      previous &&
      previous.session === q.session &&
      previous.ino === ino &&
      previous.offset <= size;
    const offset = same ? previous.offset : 0;
    const start = Math.max(offset, size - 8192);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await f.read(buf, 0, buf.length, start);
    const chunk = Buffer.concat([
      same && start === offset ? previous.partial : Buffer.alloc(0),
      buf.subarray(0, bytesRead),
    ]);
    const end = chunk.lastIndexOf(10) + 1;
    const complete = chunk.subarray(0, end).toString("utf8").split("\n");
    complete.pop();
    if (start > offset) complete.shift();
    const lines = complete.slice(-30).map(sanitize);
    const cursor = {
      session: q.session,
      ino,
      offset: start + bytesRead,
      partial:
        chunk.subarray(end).length > 8192
          ? Buffer.alloc(0)
          : Buffer.from(chunk.subarray(end)),
    };
    return { lines, cursor };
  } finally {
    await f.close();
  }
}
export async function streamLogs(
  post: (body: unknown) => Promise<Request | null>,
) {
  let cursor: Cursor | undefined;
  let batch: unknown = {};
  for (;;) {
    try {
      const q = await post(batch);
      batch = {};
      if (!q) {
        cursor = undefined;
        await delay(5000);
        continue;
      }
      try {
        const result = await tail(q, cursor);
        cursor = result.cursor;
        if (result.lines.length)
          batch = { session: q.session, lines: result.lines };
      } catch {
        batch = { session: q.session, unavailable: true, lines: [] };
      }
      await delay(2000);
    } catch {
      batch = {};
      cursor = undefined;
      await delay(10000);
    }
  }
}
