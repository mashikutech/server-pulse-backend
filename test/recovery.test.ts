import { recoverySms } from "../src/recovery";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { app, db, hashPassword } from "../src/app";

test("Beem SMS recovery, cooldown, invalidation, attempt limit and single use", async (t) => {
  assert.ok(new URL(process.env.DATABASE_URL!).pathname.endsWith("_test"));
  const server = app.listen(0, "127.0.0.1");
  const email = randomUUID() + "@example.org",
    password = randomUUID(),
    replacement = randomUUID();
  const inbox: string[] = [];
  const original = app.locals.resetSms;
  t.after(async () => {
    app.locals.resetSms = original;
    server.close();
    await db.user.deleteMany({ where: { email } });
    await db.$disconnect();
  });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const call = (path: string, body?: object, token = "") =>
    fetch("http://127.0.0.1:" + addr.port + path, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
  const forgot = (address = email) =>
    call("/auth/forgot-password", { email: address, phone: "255700000003" });
  const reset = (code: string) =>
    call("/auth/reset-password", { email, code, password: replacement });
  const waitCode = async (count: number) => {
    for (let i = 0; i < 100 && inbox.length < count; i++) await delay(10);
    assert.equal(inbox.length, count);
    return inbox[count - 1];
  };
  app.locals.resetSms = undefined;
  assert.equal((await forgot()).status, 503);
  // Legacy account created before phone verification was available.
  const { id } = await db.user.create({
    data: { email, password: await hashPassword(password) },
  });
  const env = {
    SMS_ENABLED: "true",
    BEEM_URL: "https://apisms.beem.africa/v1/send",
    BEEM_API_KEY: "mock",
    BEEM_SECRET_KEY: "mock",
    BEEM_SOURCE_ADDR: "Test",
    SMS_RECIPIENTS: JSON.stringify({ [id]: "255700000002" }),
  };
  assert.deepEqual(recoverySms(env)?.recipients, {});
  const mock: typeof fetch = async (url, opts) => {
    const body = JSON.parse(String(opts?.body));
    assert.equal(url, env.BEEM_URL);
    assert.deepEqual(body.recipients, [
      { recipient_id: "1", dest_addr: "255700000001" },
    ]);
    inbox.push(body.message.match(/\b\d{8}\b/)[0]);
    return Response.json({ successful: true, code: 100, request_id: 1 });
  };
  app.locals.resetSms = recoverySms(
    {
      ...env,
      SMS_RECOVERY_RECIPIENTS: JSON.stringify({ [id]: "+255700000001" }),
    },
    mock,
  );
  const { accessToken } = await (
    await call("/auth/login", { email, password })
  ).json();
  const unknown = await forgot(randomUUID() + "@example.org");
  const known = await forgot(email.toUpperCase());
  assert.equal(known.status, 202);
  assert.equal(unknown.status, 202);
  assert.deepEqual(await unknown.json(), await known.json());
  const first = await waitCode(1);
  assert.match(first, /^\d{8}$/);
  await forgot();
  await delay(100);
  assert.equal(inbox.length, 1);
  const expire = () =>
    db.user.update({ where: { email }, data: { resetExpires: new Date(0) } });
  await expire();
  assert.equal((await reset(first)).status, 400);
  await forgot();
  const second = await waitCode(2);
  for (let i = 0; i < 5; i++)
    assert.equal(
      (await reset(second === "00000000" ? "11111111" : "00000000")).status,
      400,
    );
  assert.equal((await reset(second)).status, 400);
  await expire();
  await forgot();
  const third = await waitCode(3);
  const responses = await Promise.all([reset(third), reset(third)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [204, 400]);
  assert.equal((await reset(third)).status, 400);
  assert.equal((await call("/servers", undefined, accessToken)).status, 401);
  assert.equal((await call("/auth/login", { email, password })).status, 401);
  const signedIn = await call("/auth/login", { email, password: replacement });
  assert.equal(signedIn.status, 200);
  const jwt = (await signedIn.json()).accessToken;
  assert.equal(
    (await (await call("/profile", undefined, jwt)).json()).phone,
    null,
  );
  const details = { phone: "0700000001", password: replacement };
  assert.equal(
    (await call("/profile/phone/request", details, jwt)).status,
    202,
  );
  assert.equal(
    (
      await call(
        "/profile/phone/verify",
        { ...details, code: await waitCode(4) },
        jwt,
      )
    ).status,
    200,
  );
  assert.equal(
    (await (await call("/profile", undefined, jwt)).json()).phone,
    "+255700000001",
  );
});
