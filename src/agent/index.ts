import { streamLogs } from "./logs";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { collect, execute } from "./monitor";
const base = new URL(process.env.SP_API || "");
if (
  base.protocol !== "https:" &&
  !(base.protocol === "http:" && base.hostname === "127.0.0.1")
)
  throw Error("HTTPS required");
if (
  base.username ||
  base.password ||
  base.search ||
  base.hash ||
  !["/", "/api", "/api/"].includes(base.pathname)
)
  throw Error("Expected an API base URL with an optional /api suffix");
base.pathname = base.pathname === "/" ? "/" : "/api/";
const file = process.env.SP_TOKEN_FILE || "/var/lib/serverpulse/agent.token";
async function post(path: string, key: string, body: unknown) {
  const r = await fetch(new URL("agent/" + path, base), {
    method: "POST",
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw Error(path + " HTTP " + r.status);
  return r.status === 204 ? null : r.json();
}
async function run() {
  if (process.argv[2] === "enroll") {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const key = input.trim();
    if (!/^[a-f0-9]{64}$/.test(key))
      throw Error("Expected enrollment token on stdin");
    const { agentToken } = await post("enroll", key, {});
    if (!/^[a-f0-9]{64}$/.test(agentToken)) throw Error("Invalid credential");
    await writeFile(file, agentToken, { mode: 0o600, flag: "wx" });
    return;
  }
  const key = (await readFile(file, "utf8")).trim();
  if (process.env.SP_LOGS === "true")
    void streamLogs((body) => post("logs", key, body));
  for (;;) {
    const start = Date.now();
    try {
      const snapshot = await collect();
      await post("heartbeat", key, snapshot);
      if (snapshot.controls && snapshot.pm2Available) {
        const c = await post("claim", key, {});
        if (c) {
          const ok = await execute(c).catch(() => false);
          await post("result", key, {
            commandId: c.commandId,
            state: ok ? "succeeded" : "failed",
          });
          await post("heartbeat", key, await collect());
        }
      }
    } catch (e) {
      console.error(
        "Monitoring cycle failed:",
        e instanceof Error ? e.message : "unknown",
      );
    }
    await delay(Math.max(5000, 30000 - (Date.now() - start)));
  }
}
run().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
