import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { scan, heartbeat } from "../src/incidents";
import { dispatch, settings, send } from "../src/sms";
const ownerId = randomUUID();
const config = settings({
  BEEM_URL: "https://apisms.beem.africa/v1/send",
  BEEM_API_KEY: "test",
  BEEM_SECRET_KEY: "secret",
  BEEM_SOURCE_ADDR: "Test",
  SMS_ENABLED: "true",
  SMS_RECIPIENTS: JSON.stringify({ [ownerId]: "+255700000001" }),
})!;
test("Beem handles negative and ambiguous responses", async () => {
  assert.equal(settings({}), null);
  for (const [code, status] of [
    [429, "retry"],
    [403, "failed"],
    [502, "unknown"],
    [200, "failed"],
  ] as const) {
    const r = await send(config, "255700000001", "test", async () =>
      Response.json({ successful: false }, { status: code }),
    );
    assert.equal(r.status, status);
  }
  assert.equal(
    (
      await send(config, "255700000001", "test", async () => {
        throw Error();
      })
    ).status,
    "unknown",
  );
});
test("incident lifecycle, outage scan, deduplication and mock Beem", async (t) => {
  assert.ok(new URL(process.env.DATABASE_URL!).pathname.endsWith("_test"));
  const db = new PrismaClient();
  const credential = randomUUID();
  const { id } = await db.server.create({
    data: {
      name: "demo",
      credential,
      owner: {
        create: {
          id: ownerId,
          email: ownerId + "@example.org",
          password: "unused",
        },
      },
    },
  });
  t.after(async () => {
    await db.user.delete({ where: { id: ownerId } });
    await db.$disconnect();
  });
  const p = { id: 1, name: "worker", status: "online" };
  const ok = {
    ramAvailable: 30,
    ramTotal: 100,
    pm2Available: true,
    processes: [p],
  };
  const down = { ...ok, processes: [{ ...p, status: "errored" }] };
  const beat = (s: typeof ok) => heartbeat(db, credential, s);
  const messages: string[] = [];
  const mock: typeof fetch = async (_, options) => {
    assert.equal(
      (options?.headers as any).Authorization,
      "Basic " + Buffer.from("test:secret").toString("base64"),
    );
    const body = JSON.parse(String(options?.body));
    assert.equal(body.recipients[0].dest_addr, "255700000001");
    messages.push(body.message);
    return Response.json({
      successful: true,
      code: 100,
      request_id: 123,
      invalid: 0,
    });
  };
  const pump = () => dispatch(db, config, mock);
  await beat(ok);
  await Promise.all([beat(down), beat(down)]);
  await Promise.all([pump(), pump()]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /ALERT.*worker/);
  await beat(ok);
  await pump();
  assert.match(messages[1], /RECOVERY/);
  await db.server.update({
    where: { id },
    data: { lastSeen: new Date(Date.now() - 95000) },
  });
  await scan(db);
  await scan(db);
  await pump();
  assert.match(messages[2], /offline/);
  await beat(ok);
  await pump();
  assert.equal(messages.length, 4);
  const degraded = {
    ...ok,
    ramAvailable: 5,
    diskFree: 1,
    diskTotal: 100,
    pm2Available: false,
    processes: [],
    oom: [{ time: Date.now(), name: "mysqld", pid: 711 }],
  };
  await beat(degraded);
  await beat(degraded);
  assert.equal(
    await db.incident.count({ where: { serverId: id, resolvedAt: null } }),
    4,
  );
  await dispatch(db, null, mock);
  await beat(ok);
  await pump();
  assert.equal(messages.length, 4);
  await db.server.update({
    where: { id },
    data: {
      preferences: { applications: [{ id: 1, name: "worker", sms: false }] },
    },
  });
  await beat(down);
  await pump();
  assert.equal(
    await db.incident.count({
      where: { serverId: id, kind: "process", resolvedAt: null },
    }),
    1,
  );
  assert.equal(messages.length, 4);
  await beat(ok);
  await pump();
  await db.server.update({ where: { id }, data: { preferences: {} } });
  await beat(down);
  await dispatch(db, config, async () => new Response(null, { status: 429 }));
  assert.equal(
    await db.notification.count({
      where: { incident: { serverId: id }, status: "pending", attempts: 1 },
    }),
    1,
  );
});
