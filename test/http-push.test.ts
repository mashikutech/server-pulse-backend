import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { probe, parseChecks } from "../src/agent/http";
import { heartbeat } from "../src/incidents";
import { dispatchPush } from "../src/push";

test("local HTTP probes reject redirects, timeouts and unsafe configuration", async (t) => {
  const server = createServer((req, res) => {
    if (req.url === "/slow") return;
    if (req.url === "/redirect") res.writeHead(302, { location: "/ok" });
    if (req.url === "/fail") res.statusCode = 503;
    res.end("private payload");
  }).listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const check = (path: string) =>
    parseChecks(
      JSON.stringify([
        { name: "api", url: "http://127.0.0.1:" + address.port + path },
      ]),
    )[0];
  const result = await probe(check("/ok"));
  assert.equal(result.status, 200);
  assert.equal(JSON.stringify(result).includes("private"), false);
  assert.equal((await probe(check("/fail"))).status, 503);
  assert.equal((await probe(check("/redirect"))).status, 302);
  assert.equal((await probe(check("/slow"), 50)).error, "timeout");
  assert.throws(() => check("/?token=bad"));
  assert.throws(() =>
    parseChecks('[{"name":"bad","url":"file:///etc/passwd"}]'),
  );
});

test("HTTP incident lifecycle and independent Expo submission, receipts and invalid device removal", async (t) => {
  assert.ok(new URL(process.env.DATABASE_URL!).pathname.endsWith("_test"));
  const db = new PrismaClient();
  const ownerId = randomUUID(),
    credential = randomUUID();
  const { id } = await db.server.create({
    data: {
      credential,
      name: "test",
      owner: {
        create: {
          id: ownerId,
          email: ownerId + "@example.org",
          password: "unused",
          devices: {
            create: {
              platform: "ios",
              token: "ExpoPushToken[test]",
              fingerprint: randomUUID(),
            },
          },
        },
      },
    },
  });
  t.after(async () => {
    await db.user.delete({ where: { id: ownerId } });
    await db.$disconnect();
  });
  const report = (status: number) =>
    heartbeat(db, credential, {
      ramTotal: 10,
      ramAvailable: 8,
      processes: [],
      http: [{ name: "api", status }],
    });
  const open = () =>
    db.incident.count({
      where: { serverId: id, kind: "http", resolvedAt: null },
    });
  await report(503);
  assert.equal(await open(), 0);
  await report(503);
  await report(503);
  assert.equal(await open(), 1);
  const sent: string[] = [];
  const mock: typeof fetch = async (url, opts) => {
    const body = JSON.parse(String(opts?.body));
    if (String(url).endsWith("getReceipts"))
      return Response.json({ data: { [body.ids[0]]: { status: "ok" } } });
    sent.push(body[0].data.event);
    return Response.json({ data: [{ status: "ok", id: randomUUID() }] });
  };
  const pump = () => dispatchPush(db, mock, "test");
  await Promise.all([pump(), pump()]);
  assert.deepEqual(sent, ["alert"]);
  await db.push.updateMany({
    where: { device: { ownerId } },
    data: { nextAt: new Date(0) },
  });
  await pump();
  assert.equal(
    (await db.push.findFirstOrThrow({ where: { device: { ownerId } } })).state,
    "accepted",
  );
  await report(204);
  assert.equal(await open(), 0);
  await pump();
  assert.deepEqual(sent, ["alert", "recovery"]);
  await db.server.update({
    where: { id },
    data: { preferences: { pushKinds: ["offline"] } },
  });
  await report(502);
  await report(502);
  await pump();
  assert.equal(sent.length, 2);
  await report(200);
  await pump();
  await db.server.update({ where: { id }, data: { preferences: {} } });
  await report(500);
  await report(500);
  await dispatchPush(
    db,
    async () =>
      Response.json({
        data: [{ status: "error", details: { error: "DeviceNotRegistered" } }],
      }),
    "test",
  );
  assert.equal(await db.device.count({ where: { ownerId } }), 0);
  const current = await db.incident.findFirstOrThrow({
    where: { serverId: id, resolvedAt: null },
  });
  const sample = { ramTotal: 10, ramAvailable: 8, processes: [] };
  await heartbeat(db, credential, { ...sample, http: null });
  assert.equal(await open(), 1);
  await heartbeat(db, credential, { ...sample, http: [] });
  assert.equal(await open(), 0);
  assert.equal(
    await db.notification.count({
      where: { incidentId: current.id, event: "recovery" },
    }),
    0,
  );
});
