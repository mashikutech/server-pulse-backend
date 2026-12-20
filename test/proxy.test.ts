import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { app } from "../src/app";

test("local Nginx clients have separate limits and cannot spoof earlier hops", async (t) => {
  const trust = app.get("trust proxy fn");
  assert.equal(trust("127.0.0.1"), true);
  assert.equal(trust("::1"), true);
  assert.equal(trust("192.0.2.1"), false);

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const attempt = async (forwarded: string) => {
    // Invalid input exercises the real limiter without querying MySQL.
    const res = await fetch(`http://127.0.0.1:${address.port}/auth/login`, {
      method: "POST",
      headers: {
        "X-Forwarded-For": forwarded,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    await res.text();
    return res.status;
  };
  for (let n = 0; n < 20; n++) {
    assert.equal(await attempt("192.0.2.10"), 400);
  }
  assert.equal(await attempt("192.0.2.10"), 429);
  assert.equal(await attempt("203.0.113.9, 192.0.2.10"), 429);
  assert.equal(await attempt("192.0.2.11"), 400);
});
