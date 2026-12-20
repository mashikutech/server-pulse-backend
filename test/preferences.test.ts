import { test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "@prisma/client";
import { plan, allowsSms } from "../src/preferences";
test("cooldown, rolling restart budget and local controls", () => {
  const p = { id: 0, name: "api", status: "errored" };
  const now = Date.now();
  const data = { controls: true, pm2Available: true, processes: [p] };
  const s = {
    lastSeen: new Date(now),
    preferences: {
      applications: [
        {
          id: 0,
          name: "api",
          autoRecover: true,
          failures: 2,
          cooldownSeconds: 60,
          attemptsPerHour: 2,
        },
      ],
    },
  } as unknown as Server;
  const report = (time: number, controls = true) => {
    s.lastSeen = new Date(time - 30000);
    const update = plan(s, { ...data, controls }, time);
    s.recovery = update.recovery as Server["recovery"];
    return update.command;
  };
  assert.equal(report(now, false), undefined);
  assert.equal(report(now), undefined);
  assert.ok(report(now));
  assert.equal(report(now + 1000), undefined);
  assert.equal(report(now + 2000), undefined);
  assert.ok(report(now + 60000));
  assert.equal(report(now + 120000), undefined);
  assert.equal(report(now + 150000), undefined);
  assert.ok(report(now + 3600001));
});
test("SMS category and recovery switches", () => {
  assert.equal(allowsSms({ smsEnabled: false }, "oom", "mysql", false), false);
  assert.equal(
    allowsSms({ smsKinds: ["offline"] }, "memory", "RAM", false),
    false,
  );
  assert.equal(
    allowsSms({ recoverySms: false }, "offline", "host", true),
    false,
  );
  assert.equal(allowsSms({}, "offline", "host", true), true);
});
