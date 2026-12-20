import type { Express, RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import type { Channel } from "./recovery";

const phone = z
  .string()
  .trim()
  .max(32)
  .transform((value) => {
    const digits = value.replace(/[ ()-]/g, "");
    if (/^0[67]\d{8}$/.test(digits)) return "+255" + digits.slice(1);
    return digits.startsWith("+") ? digits : "+" + digits;
  })
  .pipe(z.string().regex(/^\+[1-9]\d{7,14}$/));
const fields = z.object({
  phone,
  email: z.string().trim().toLowerCase().email().max(191).optional(),
  password: z.string().min(12).max(256),
  code: z
    .string()
    .regex(/^\d{8}$/)
    .optional(),
});
const ttl = 600000;
export function phoneRoutes(
  app: Express,
  db: PrismaClient,
  secret: string,
  hashPassword: (password: string) => Promise<string>,
  matches: (password: string, hash: string) => Promise<boolean>,
) {
  const mac = (...parts: unknown[]) =>
    createHmac("sha256", secret)
      .update(JSON.stringify(["phone", ...parts]))
      .digest("hex");
  const sends = rateLimit({ windowMs: 900000, limit: 6 });
  const globalBudget = rateLimit({
    windowMs: 3600000,
    limit: 100,
    keyGenerator: () => "phone",
  });
  app.use("/profile/phone", rateLimit({ windowMs: 60000, limit: 15 }));
  app.get("/profile", async (_req, res) => {
    const account = await db.user.findUniqueOrThrow({
      where: { id: res.locals.ownerId },
      select: { email: true, phone: true, phoneVerifiedAt: true },
    });
    res.json(account);
  });
  function handle(profile: boolean, verify: boolean): RequestHandler {
    return async (req, res) => {
      const input = fields.parse(req.body);
      const number = input.phone;
      const channel = app.locals.resetSms as Channel | undefined;
      if (!channel) {
        res.sendStatus(503);
        return;
      }
      if ((!profile && !input.email) || (verify && !input.code)) {
        res.sendStatus(400);
        return;
      }
      const owner = profile
        ? await db.user.findUnique({ where: { id: res.locals.ownerId } })
        : null;
      if (
        profile &&
        (!owner ||
          owner.sessionVersion !== res.locals.version ||
          !(await matches(input.password, owner.password)))
      ) {
        res.sendStatus(403);
        return;
      }
      const key = mac(number);
      const subject = owner
        ? mac("change", owner.id, owner.sessionVersion, owner.phoneVersion)
        : mac("signup", input.email);
      if (!verify) {
        const reserved = Object.entries(channel.recipients).some(
          ([id, value]) =>
            id !== owner?.id && value.replace(/^\+/, "") === number.slice(1),
        );
        if (
          reserved ||
          (await db.user.findFirst({
            where: {
              OR: [
                { phone: number },
                ...(!profile ? [{ email: input.email! }] : []),
              ],
            },
            select: { id: true },
          }))
        ) {
          res.sendStatus(409);
          return;
        }
        const code = String(randomInt(100000000)).padStart(8, "0");
        const digest = mac(subject, key, code);
        const expires = new Date(Date.now() + ttl);
        // Unique destination key serializes concurrent requests, even across app instances.
        await db.phoneChallenge.deleteMany({
          where: {
            OR: [
              { expires: { lte: new Date() } },
              { key, expires: { lte: new Date(+expires - 60000) } },
            ],
          },
        });
        try {
          await db.phoneChallenge.create({
            data: { key, digest, subject, expires },
          });
        } catch (e) {
          if ((e as { code?: string }).code === "P2002") {
            res.sendStatus(429);
            return;
          }
          throw e;
        }
        try {
          await channel.deliver(
            number,
            code,
            profile ? "phone change" : "registration",
          );
        } catch {
          await db.phoneChallenge.updateMany({
            where: { key, digest },
            data: { attempts: 5 },
          });
          res.sendStatus(502);
          return;
        }
        res.status(202).json({ expires });
        return;
      }
      const challenge = await db.phoneChallenge.findUnique({ where: { key } });
      const invalid = () =>
        res.status(400).json({ error: "Invalid or expired verification code" });
      if (
        !challenge ||
        challenge.subject !== subject ||
        challenge.expires <= new Date() ||
        challenge.attempts >= 5
      ) {
        invalid();
        return;
      }
      const where = {
        key,
        digest: challenge.digest,
        subject,
        attempts: { lt: 5 },
      };
      if (
        !timingSafeEqual(
          Buffer.from(challenge.digest),
          Buffer.from(mac(subject, key, input.code)),
        )
      ) {
        await db.phoneChallenge.updateMany({
          where,
          data: { attempts: { increment: 1 } },
        });
        invalid();
        return;
      }
      const password = owner ? undefined : await hashPassword(input.password);
      const user = await db.$transaction(async (tx) => {
        if (
          !(
            await tx.phoneChallenge.deleteMany({
              where: { ...where, expires: { gt: new Date() } },
            })
          ).count
        )
          return null;
        const verified = { phone: number, phoneVerifiedAt: new Date() };
        const select = {
          id: true,
          email: true,
          phone: true,
          phoneVerifiedAt: true,
        };
        if (!owner)
          return tx.user.create({
            data: { ...verified, email: input.email!, password: password! },
            select,
          });
        const changed = await tx.user.updateMany({
          where: {
            id: owner.id,
            sessionVersion: owner.sessionVersion,
            phoneVersion: owner.phoneVersion,
          },
          data: {
            ...verified,
            phoneVersion: { increment: 1 },
            resetHash: null,
            resetExpires: null,
            resetAttempts: 0,
          },
        });
        if (!changed.count) return null;
        return tx.user.findUnique({ where: { id: owner.id }, select });
      });
      if (!user) {
        invalid();
        return;
      }
      res.status(profile ? 200 : 201).json(user);
    };
  }
  app.post("/auth/register/request", sends, globalBudget, handle(false, false));
  app.post("/auth/register", handle(false, true));
  app.post("/profile/phone/request", sends, globalBudget, handle(true, false));
  app.post("/profile/phone/verify", handle(true, true));
}
