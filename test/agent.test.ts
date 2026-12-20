import { tail } from "../src/agent/logs";
import { appendFileSync, truncateSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { memory, victims, processes, execute } from "../src/agent/monitor";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("Linux memory and OOM victims", () => {
  assert.deepEqual(
    memory(
      "MemTotal: 100 kB\nMemAvailable: 20 kB\nSwapTotal: 10 kB\nSwapFree: 0 kB",
    ),
    { ramTotal: 102400, ramAvailable: 20480, swapFree: 0, swapTotal: 10240 },
  );
  assert.deepEqual(
    victims(
      "junk\n" +
        JSON.stringify({
          MESSAGE: "Out of memory: Killed process 711 (mysqld) total-vm:50",
          __REALTIME_TIMESTAMP: "1234000",
        }),
    ),
    [{ time: 1234, pid: 711, name: "mysqld" }],
  );
});
test("isolated PM2 controls", { skip: !process.env.TEST_PM2 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "sp-pm2-"));
  process.env.PM2_HOME = home;
  process.env.PM2_BIN = process.env.TEST_PM2!;
  const cli = (...args: string[]) =>
    execFileSync(process.env.TEST_PM2!, args, {
      cwd: home,
      env: { PATH: process.env.PATH, PM2_HOME: home, HOME: home },
      timeout: 15000,
    });
  await assert.rejects(processes);
  writeFileSync(join(home, "worker.cjs"), "setInterval(()=>{},1000)");
  t.after(() => {
    cli("kill");
  });
  cli("start", "worker.cjs", "--name", "demo");
  const [app] = await processes();
  assert.equal(app.name, "demo");
  assert.equal(await execute({ ...app, action: "stop" }), false);
  const request = {
    session: "test",
    id: app.id,
    name: app.name,
    stream: "stdout" as const,
  };
  await assert.rejects(tail(request));
  process.env.SP_LOGS = "true";
  const stdout = join(home, "logs", "demo-out.log");
  appendFileSync(stdout, "hello\npassword=secret\npart");
  const first = await tail(request);
  assert.deepEqual(first.lines.slice(-2), ["hello", "[REDACTED]"]);
  appendFileSync(stdout, "ial\n");
  const second = await tail(request, first.cursor);
  assert.deepEqual(second.lines, ["partial"]);
  truncateSync(stdout);
  appendFileSync(stdout, "new\n");
  assert.deepEqual((await tail(request, second.cursor)).lines, ["new"]);
  appendFileSync(join(home, "logs", "demo-error.log"), "failure\n");
  assert.equal(
    (await tail({ ...request, stream: "stderr" })).lines.at(-1),
    "failure",
  );
  await assert.rejects(tail({ ...request, name: "wrong" }));
  process.env.SP_CONTROLS = "true";
  assert.equal(await execute({ ...app, name: "wrong", action: "stop" }), false);
  for (const action of ["stop", "start", "restart"]) {
    assert.equal(
      await execute({ ...app, action, automatic: action === "start" }),
      true,
    );
    const [current] = await processes();
    assert.equal(current.status, action === "stop" ? "stopped" : "online");
    if (action === "restart") assert.notEqual(current.pid, app.pid);
  }
});
