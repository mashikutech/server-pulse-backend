import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomInt } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { app, db } from "../src/app";
import { recoverySms } from "../src/recovery";
test("Beem registration, verified profile changes and recovery routing", async (t) => {
  assert.ok(new URL(process.env.DATABASE_URL!).pathname.endsWith("_test"));
  const email = randomUUID() + "@example.org",
    password = randomUUID();
  const phone = "07" + randomInt(10000000, 99999999),
    second = "+2556" + randomInt(10000000, 99999999);
  const messages: { number: string; code: string }[] = [];
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    server.close();
    await db.user.deleteMany({ where: { email } });
    await db.$disconnect();
  });
  await once(server, "listening");
  const a = server.address();
  assert.ok(a && typeof a !== "string");
  let token = "";
  const call = (path: string, body?: object) =>
    fetch("http://127.0.0.1:" + a.port + path, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
  app.locals.resetSms = recoverySms(
    {
      SMS_ENABLED: "true",
      BEEM_URL: "https://apisms.beem.africa/v1/send",
      BEEM_API_KEY: "test",
      BEEM_SECRET_KEY: "test",
      BEEM_SOURCE_ADDR: "Test",
    },
    async (_, opts) => {
      const body = JSON.parse(String(opts?.body));
      messages.push({
        number: body.recipients[0].dest_addr,
        code: body.message.match(/\d{8}/)[0],
      });
      return Response.json({ successful: true, code: 100 });
    },
  );
  const registration = { email, password, phone };
  const start = "/auth/register/request",
    finish = "/auth/register";
  assert.equal((await call("/profile")).status, 401);
  assert.equal((await call(finish, { email, password })).status, 400);
  assert.equal((await call(start, registration)).status, 202);
  assert.equal(messages[0].number, "255" + phone.slice(1));
  assert.equal((await call(start, registration)).status, 429);
  const code = messages[0].code;
  assert.equal(
    (await call(finish, { ...registration, code, email: "other@example.org" }))
      .status,
    400,
  );
  assert.equal(await db.user.count({ where: { email } }), 0);
  assert.equal((await call(finish, { ...registration, code })).status, 201);
  assert.equal((await call(finish, { ...registration, code })).status, 400);
  assert.equal(
    (await call(start, { ...registration, email: "other@example.org" })).status,
    409,
  );
  token = (await (await call("/auth/login", { email, password })).json())
    .accessToken;
  const profile = async () => (await call("/profile")).json();
  const first = await profile();
  assert.equal(first.phone, "+255" + phone.slice(1));
  assert.ok(first.phoneVerifiedAt);
  assert.equal(first.password, undefined);
  const change = "/profile/phone/request",
    verify = "/profile/phone/verify";
  assert.equal(
    (await call(change, { phone: second, password: randomUUID() })).status,
    403,
  );
  assert.equal((await call(change, { phone: second, password })).status, 202);
  assert.equal((await profile()).phone, first.phone);
  const confirm = { phone: second, password, code: messages[1].code };
  assert.equal(
    (
      await call(verify, {
        ...confirm,
        code: confirm.code === "00000000" ? "11111111" : "00000000",
      })
    ).status,
    400,
  );
  assert.equal((await profile()).phone, first.phone);
  const responses = await Promise.all([
    call(verify, confirm),
    call(verify, confirm),
  ]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
  assert.equal((await profile()).phone, second);
  assert.equal(
    (await call("/auth/forgot-password", { email, phone })).status,
    202,
  );
  for (let i = 0; i < 100 && messages.length < 3; i++) await delay(10);
  assert.equal(messages[2].number, second.slice(1));
  assert.equal(
    (
      await call("/auth/reset-password", {
        email,
        code: messages[2].code,
        password: randomUUID(),
      })
    ).status,
    204,
  );
});
