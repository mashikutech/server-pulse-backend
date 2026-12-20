import type { Express } from "express";
import type { PrismaClient } from "@prisma/client";
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { beemSettings, send } from "./sms";
import { z } from "zod";
import { rateLimit } from "express-rate-limit";

export function recoverySms(env: NodeJS.ProcessEnv, http = fetch) {
  if (env.SMS_ENABLED !== "true") return;
  try {
    const config = beemSettings(env, env.SMS_RECOVERY_RECIPIENTS || "{}");
    const numbers = Object.values(config.recipients).map((n) =>
      n.replace(/^\+/, ""),
    );
    if (new Set(numbers).size !== numbers.length)
      throw Error("Shared recovery numbers are unsupported");
    return {
      recipients: config.recipients,
      async deliver(
        to: string,
        code: string,
        purpose:
          "password reset" | "registration" | "phone change" = "password reset",
      ) {
        const result = await send(
          config,
          to,
          "ServerPulse " +
            purpose +
            " code: " +
            code +
            ". Expires in 10 minutes. Never share this code. If you did not request it, ignore this SMS.",
          http,
        );
        if (result.status !== "submitted") throw Error("SMS submission failed");
      },
    };
  } catch {
    console.error(
      "SMS recovery disabled. Check Beem settings and SMS_RECOVERY_RECIPIENTS.",
    );
  }
}
export type Channel = NonNullable<ReturnType<typeof recoverySms>>;
const ttl = 600000;
const email = z.string().trim().toLowerCase().email().max(191);
const reset = z.object({
  email,
  code: z.string().regex(/^\d{8}$/),
  password: z.string().min(12).max(256),
});
export function recovery(
  app: Express,
  db: PrismaClient,
  secret: string,
  hashPassword: (s: string) => Promise<string>,
) {
  app.locals.resetSms = recoverySms(process.env);
  const digest = (id: string, number: string, code: string) =>
    createHmac("sha256", secret)
      .update("reset-sms:" + id + ":" + number + ":" + code)
      .digest("hex");
  async function issue(address: string, channel: Channel) {
    const user = await db.user.findUnique({
      where: { email: address },
      select: {
        id: true,
        phone: true,
        phoneVersion: true,
        sessionVersion: true,
      },
    });
    if (!user) return;
    const number = user.phone ?? channel.recipients[user.id];
    if (!number) return;
    const code = String(randomInt(100000000)).padStart(8, "0");
    const resetHash = digest(user.id, number, code);
    const result = await db.user.updateMany({
      where: {
        id: user.id,
        sessionVersion: user.sessionVersion,
        phoneVersion: user.phoneVersion,
        OR: [
          { resetExpires: null },
          { resetExpires: { lte: new Date(Date.now() + ttl - 60000) } },
        ],
      },
      data: {
        resetHash,
        resetExpires: new Date(Date.now() + ttl),
        resetAttempts: 0,
      },
    });
    if (!result.count) return;
    try {
      await channel.deliver(number, code);
    } catch {
      await db.user.updateMany({
        where: { id: user.id, resetHash },
        data: { resetHash: null },
      });
      console.error(
        "Reset SMS submission failed. Check Beem configuration and balance.",
      );
    }
  }
  app.post(
    "/auth/forgot-password",
    rateLimit({ windowMs: 15 * 60000, limit: 8 }),
    (req, res) => {
      const address = email.parse(req.body?.email);
      const channel = app.locals.resetSms as Channel | undefined;
      if (!channel) {
        res.sendStatus(503);
        return;
      }
      // Respond independently of account lookup and SMS timing.
      res.status(202).json({
        message:
          "If recovery is configured for this account, a code will be sent by SMS.",
      });
      void issue(address, channel).catch(() =>
        console.error("Password reset request failed"),
      );
    },
  );
  app.post("/auth/reset-password", async (req, res) => {
    const input = reset.parse(req.body);
    const user = await db.user.findUnique({
      where: { email: input.email },
      select: {
        id: true,
        phone: true,
        resetHash: true,
        resetExpires: true,
        resetAttempts: true,
      },
    });
    const number =
      user &&
      app.locals.resetSms &&
      (user.phone ?? (app.locals.resetSms as Channel).recipients[user.id]);
    const invalid = () =>
      res.status(400).json({ error: "Invalid or expired code" });
    if (
      !number ||
      !user?.resetHash ||
      !user.resetExpires ||
      user.resetExpires <= new Date() ||
      user.resetAttempts >= 5
    ) {
      invalid();
      return;
    }
    const where = {
      id: user.id,
      resetHash: user.resetHash,
      resetAttempts: { lt: 5 },
    };
    if (
      !timingSafeEqual(
        Buffer.from(user.resetHash),
        Buffer.from(digest(user.id, number, input.code)),
      )
    ) {
      await db.user.updateMany({
        where,
        data: { resetAttempts: { increment: 1 } },
      });
      invalid();
      return;
    }
    const password = await hashPassword(input.password);
    // Consume the code atomically, including when two devices race.
    const result = await db.user.updateMany({
      where: { ...where, resetExpires: { gt: new Date() } },
      data: {
        password,
        sessionVersion: { increment: 1 },
        resetHash: null,
        resetAttempts: 0,
        resetExpires: null,
      },
    });
    if (!result.count) {
      invalid();
      return;
    }
    res.sendStatus(204);
  });
}
