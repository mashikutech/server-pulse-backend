import { prune } from "../src/metrics";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { app, db } from "../src/app";

test("developer isolation, enrollment and heartbeat lifecycle", async (t) => {
  assert.ok(new URL(process.env.DATABASE_URL!).pathname.endsWith("_test"));
  const server = app.listen(0, "127.0.0.1");
  const emails = [randomUUID() + "@example.org", randomUUID() + "@example.org"];
  t.after(async () => {
    server.close();
    await db.user.deleteMany({ where: { email: { in: emails } } });
    await db.$disconnect();
  });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const call = async (
    path: string,
    token = "",
    body?: object,
    method = body ? "POST" : "GET",
  ) =>
    fetch("http://127.0.0.1:" + addr.port + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  assert.equal((await call("/health")).status, 200);
  assert.equal((await call("/servers")).status, 401);
  let code = "";
  app.locals.resetSms = {
    recipients: {},
    deliver: async (_phone: string, value: string) => {
      code = value;
    },
  };
  async function login(email: string) {
    const data = { email, password: randomUUID() };
    const phone = "+25571111111" + emails.indexOf(email);
    assert.equal(
      (await call("/auth/register/request", "", { ...data, phone })).status,
      202,
    );
    assert.equal(
      (await call("/auth/register", "", { ...data, phone, code })).status,
      201,
    );
    assert.equal(
      (await call("/auth/login", "", { ...data, password: randomUUID() }))
        .status,
      401,
    );
    return (await (await call("/auth/login", "", data)).json()).accessToken;
  }
  const a = await login(emails[0]),
    b = await login(emails[1]);
  const device = {
    token: "ExpoPushToken[" + randomUUID() + "]",
    platform: "android",
  };
  assert.equal((await call("/devices")).status, 401);
  const reg = await call("/devices", a, device);
  assert.equal(reg.status, 201);
  const registered = await reg.json();
  assert.equal(registered.token, undefined);
  assert.equal((await call("/devices", a, device)).status, 200);
  assert.equal((await call("/devices", b, device)).status, 409);
  assert.deepEqual(await (await call("/devices", b)).json(), []);
  assert.equal(
    (await call("/devices/" + registered.id, b, undefined, "DELETE")).status,
    404,
  );
  assert.equal(
    (await call("/devices/" + registered.id, a, undefined, "DELETE")).status,
    204,
  );
  const list = async () => (await (await call("/servers", a)).json())[0];
  const expired = await (await call("/servers", a, { name: "Expired" })).json();
  await db.server.update({
    where: { id: expired.id },
    data: { expires: new Date(Date.now() - 1000) },
  });
  assert.equal(
    (await call("/agent/enroll", expired.enrollmentToken, {})).status,
    401,
  );
  assert.equal(
    (await call("/servers/" + expired.id, a, undefined, "DELETE")).status,
    204,
  );
  const { id, enrollmentToken } = await (
    await call("/servers", a, { name: "Production" })
  ).json();
  assert.equal((await list()).status, "pending");
  assert.deepEqual(await (await call("/servers", b)).json(), []);
  assert.equal(
    (await call("/servers/" + id, b, undefined, "DELETE")).status,
    404,
  );
  const enroll = () => call("/agent/enroll", enrollmentToken, {});
  const results = await Promise.all([enroll(), enroll()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
  const { agentToken } = await results.find((r) => r.ok)!.json();
  const sample = {
    ramAvailable: 1,
    ramTotal: 2,
    swapFree: 0,
    swapTotal: 0,
    processes: [
      { id: 1, name: "api", status: "online", restarts: 0, memory: 1 },
    ],
  };
  const beat = () => call("/agent/heartbeat", agentToken, sample);
  assert.equal((await call("/agent/heartbeat", a, sample)).status, 401);
  assert.equal(
    (await call("/agent/heartbeat", agentToken, { ...sample, ramAvailable: 3 }))
      .status,
    400,
  );
  assert.equal((await beat()).status, 204);
  assert.deepEqual((await list()).snapshot, sample);
  const metrics = "/servers/" + id + "/metrics";
  assert.equal((await call(metrics, b)).status, 404);
  assert.equal((await call(metrics + "?processId=1", a)).status, 400);
  const point = await db.metric.findFirstOrThrow({ where: { serverId: id } });
  for (const days of [1, 31]) {
    const minute = new Date(+point.minute - days * 86400000);
    await db.metric.create({
      data: {
        serverId: id,
        minute,
        sampledAt: minute,
        host: { ramTotal: 2 },
        processes: [],
      },
    });
  }
  await prune(db);
  assert.equal(await db.metric.count({ where: { serverId: id } }), 2);
  const range =
    "?processId=1&name=api&limit=1&from=" +
    new Date(Date.now() - 172800000).toISOString();
  const page = await (await call(metrics + range, a)).json();
  assert.deepEqual(page.samples[0].process, sample.processes[0]);
  assert.equal(page.samples[0].host.ramAvailable, 1);
  assert.equal(page.samples[0].host.processes, undefined);
  const next = await (
    await call(metrics + range + "&to=" + page.nextTo, a)
  ).json();
  assert.equal(next.samples[0].process, null);
  const logs = "/servers/" + id + "/logs?id=1&name=api";
  assert.equal((await call(logs, b)).status, 404);
  assert.equal((await call(logs, a)).status, 409);
  await call("/agent/heartbeat", agentToken, {
    ...sample,
    logs: true,
    pm2Available: true,
  });
  const response = await call(logs, a);
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  try {
    await reader.read();
    assert.equal((await call("/agent/logs", a, {})).status, 401);
    const request = await (await call("/agent/logs", agentToken, {})).json();
    assert.equal(request.stream, "stdout");
    await call("/agent/logs", agentToken, {
      session: request.session,
      lines: ["demo output"],
    });
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /demo output/,
    );
  } finally {
    await reader.cancel();
  }
  const history = "/servers/" + id + "/incidents";
  await call("/agent/heartbeat", agentToken, { ...sample, ramAvailable: 0 });
  assert.equal((await call(history, b)).status, 404);
  const [incident] = await (await call(history + "?status=open", a)).json();
  assert.equal(incident.kind, "memory");
  const ack = history + "/" + incident.id + "/acknowledge";
  assert.equal((await call(ack, b, {})).status, 404);
  assert.equal((await call(ack, a, {})).status, 204);
  await beat();
  assert.equal(
    (await (await call(history + "?status=resolved", a)).json()).length,
    1,
  );
  const path = "/servers/" + id + "/commands";
  const action = { id: 1, name: "api", action: "restart" };
  assert.equal((await call(path, a, action)).status, 409);
  await call("/agent/heartbeat", agentToken, {
    ...sample,
    controls: true,
    pm2Available: true,
  });
  assert.equal((await call(path, b, action)).status, 404);
  assert.equal(
    (await call(path, a, { ...action, action: "shell" })).status,
    400,
  );
  const queued = await call(path, a, action);
  assert.equal(queued.status, 202);
  const { commandId } = await queued.json();
  assert.equal((await call(path, a, action)).status, 409);
  const claim = () => call("/agent/claim", agentToken, {});
  assert.deepEqual(
    (await Promise.all([claim(), claim()])).map((r) => r.status).sort(),
    [200, 204],
  );
  assert.equal(
    (await call("/agent/result", agentToken, { commandId, state: "succeeded" }))
      .status,
    204,
  );
  assert.equal((await list()).command.state, "succeeded");
  assert.equal((await list()).status, "online");
  const stop = await (
    await call(path, a, { ...action, action: "stop" })
  ).json();
  assert.equal((await claim()).status, 200);
  assert.equal(
    (
      await call("/agent/result", agentToken, {
        commandId: stop.commandId,
        state: "succeeded",
      })
    ).status,
    204,
  );
  const prefs = "/servers/" + id + "/preferences";
  const rule = { id: 1, name: "api", autoRecover: true, failures: 2 };
  const save = (r: object) => call(prefs, a, { applications: [r] }, "PUT");
  assert.equal((await call(prefs, b)).status, 404);
  assert.equal((await call(prefs, b, {}, "PUT")).status, 404);
  assert.equal((await save({ ...rule, monitor: false })).status, 400);
  assert.equal((await save({ ...rule, name: "unknown" })).status, 409);
  assert.equal((await save(rule)).status, 200);
  assert.equal(
    (await (await call(prefs, a)).json()).applications[0].autoRecover,
    true,
  );
  const stopped = {
    controls: true,
    pm2Available: true,
    ...sample,
    processes: [{ ...sample.processes[0], status: "stopped" }],
  };
  const fail = () => call("/agent/heartbeat", agentToken, stopped);
  await fail();
  await fail();
  assert.equal((await claim()).status, 204);
  assert.deepEqual(await (await call(history + "?status=open", a)).json(), []);
  await beat();
  await call("/agent/heartbeat", agentToken, stopped);
  assert.equal(
    (await (await call(history + "?status=open", a)).json())[0].kind,
    "process",
  );
  assert.equal((await claim()).status, 204);
  await fail();
  assert.equal((await list()).command.automatic, true);
  await beat();
  assert.equal((await list()).command.state, "cancelled");
  assert.equal((await claim()).status, 204);
  await fail();
  await fail();
  assert.equal((await claim()).status, 204);
  // Simulate the cooldown elapsing without sleeping.
  const recovery = (await db.server.findUniqueOrThrow({ where: { id } }))
    .recovery as Record<string, { attempts: number[] }>;
  for (const entry of Object.values(recovery))
    entry.attempts = [Date.now() - 301000];
  await db.server.update({ where: { id }, data: { recovery } });
  await fail();
  assert.equal((await list()).command.state, "queued");
  await save({ id: 1, name: "api", monitor: false });
  assert.equal((await list()).command.state, "cancelled");
  assert.equal((await claim()).status, 204);
  await fail();
  assert.deepEqual(await (await call(history + "?status=open", a)).json(), []);
  await beat();
  await db.server.update({
    where: { id },
    data: { lastSeen: new Date(Date.now() - 91000) },
  });
  assert.equal((await list()).status, "offline");
  assert.equal((await beat()).status, 204);
  assert.equal((await list()).status, "online");
  assert.equal(
    (await call("/servers/" + id, a, undefined, "DELETE")).status,
    204,
  );
  assert.equal((await beat()).status, 401);
});
