import type { Express } from "express";
import type { Server, PrismaClient, Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const kinds = [
  "offline",
  "memory",
  "disk",
  "oom",
  "pm2",
  "process",
  "http",
] as const;
const rule = z
  .object({
    id: z.number().int().nonnegative(),
    name: z.string().min(1).max(128),
    monitor: z.boolean().default(true),
    push: z.boolean().default(true),
    sms: z.boolean().default(true),
    autoRecover: z.boolean().default(false),
    failures: z.number().int().min(2).max(10).default(3),
    cooldownSeconds: z.number().int().min(60).max(3600).default(300),
    attemptsPerHour: z.number().int().min(1).max(5).default(3),
  })
  .strict()
  .refine((r) => r.monitor || !r.autoRecover);
export const identity = (p: { id: number; name: string }) =>
  JSON.stringify([p.id, p.name]);
const schema = z
  .object({
    pushEnabled: z.boolean().default(true),
    recoveryPush: z.boolean().default(true),
    pushKinds: z
      .array(z.enum(kinds))
      .max(kinds.length)
      .default([...kinds]),
    smsEnabled: z.boolean().default(true),
    smsKinds: z
      .array(z.enum(kinds))
      .max(kinds.length)
      .default([...kinds]),
    recoverySms: z.boolean().default(true),
    applications: z.array(rule).max(256).default([]),
  })
  .strict()
  .refine(
    (p) => new Set(p.applications.map(identity)).size === p.applications.length,
  );
export const preferences = (raw: unknown) => schema.parse(raw ?? {});
export function allowsSms(
  raw: unknown,
  kind: string,
  subject: string,
  recovery: boolean,
) {
  const p = preferences(raw);
  return (
    p.smsEnabled &&
    (!recovery || p.recoverySms) &&
    p.smsKinds.some((k) => k === kind) &&
    (kind !== "process" ||
      !p.applications.some(
        (a) => a.name + " #" + a.id === subject && (!a.monitor || !a.sms),
      ))
  );
}

type Report = {
  controls?: boolean;
  pm2Available?: boolean;
  processes: { id: number; name: string; status: string }[];
};
type History = Record<string, { failures: number; attempts: number[] }>;
// Called inside the heartbeat transaction with the server row locked.
export function plan(
  s: Server,
  data: Report,
  now = Date.now(),
): Prisma.ServerUpdateInput {
  const previous = (s.recovery ?? {}) as History;
  const history: History = {};
  for (const [key, value] of Object.entries(previous)) {
    const attempts = value.attempts.filter((t) => now - t < 3600000);
    if (attempts.length) history[key] = { attempts, failures: 0 };
  }
  const result: Prisma.ServerUpdateInput = { recovery: history };
  const current = s.command as {
    automatic?: boolean;
    state?: string;
    id: number;
    name: string;
  } | null;
  const queued = current?.automatic && current.state === "queued";
  const busy = s.commandExpires && +s.commandExpires > now;
  const stopped = new Set((s.intentionalStops ?? []) as string[]);
  const rules = preferences(s.preferences).applications;
  let keep = false;
  for (const r of rules) {
    const key = identity(r);
    const old = previous[key];
    const attempts = (old?.attempts ?? []).filter((t) => now - t < 3600000);
    const state = (history[key] = { attempts, failures: 0 });
    const p = data.processes.find((p) => identity(p) === key);
    if (
      !r.autoRecover ||
      !data.controls ||
      !data.pm2Available ||
      !p ||
      !["stopped", "errored"].includes(p.status) ||
      stopped.has(key)
    )
      continue;
    if (queued && identity(current) === key) keep = true;
    const fresh = s.lastSeen && now - +s.lastSeen < 90000;
    state.failures = Math.min(
      r.failures,
      (fresh ? (old?.failures ?? 0) : 0) + 1,
    );
    if (
      busy ||
      result.command ||
      state.failures < r.failures ||
      attempts.length >= r.attemptsPerHour ||
      now - (attempts.at(-1) ?? 0) < r.cooldownSeconds * 1000
    )
      continue;
    result.command = {
      id: p.id,
      name: p.name,
      commandId: randomUUID(),
      automatic: true,
      action: "start",
      state: "queued",
    };
    result.commandExpires = new Date(now + 60000);
    state.failures = 0;
    attempts.push(now);
  }
  if (queued && !keep && !result.command) {
    result.command = { ...current, state: "cancelled" };
    result.commandExpires = null;
  }
  return result;
}

export function preferenceRoutes(app: Express, db: PrismaClient) {
  app.get("/servers/:id/preferences", async (req, res) => {
    const s = await db.server.findFirst({
      where: { id: req.params.id, ownerId: res.locals.ownerId },
    });
    if (!s) {
      res.sendStatus(404);
      return;
    }
    res.json(preferences(s.preferences));
  });
  app.put("/servers/:id/preferences", async (req, res) => {
    const input = schema.parse(req.body);
    const status = await db.$transaction(async (tx) => {
      const id = req.params.id;
      await tx.$queryRaw`SELECT id FROM Server WHERE id = ${id} AND ownerId = ${res.locals.ownerId} FOR UPDATE`;
      const s = await tx.server.findFirst({
        where: { id, ownerId: res.locals.ownerId },
      });
      if (!s) return 404;
      const known = new Set(
        [
          ...((s.snapshot as Report | null)?.processes ?? []),
          ...preferences(s.preferences).applications,
        ].map(identity),
      );
      if (input.applications.some((a) => !known.has(identity(a)))) return 409;
      const c = s.command as { state: string; automatic?: boolean } | null;
      const recovery = (s.recovery ?? {}) as History;
      for (const entry of Object.values(recovery)) entry.failures = 0;
      await tx.server.update({
        where: { id },
        data: {
          preferences: input,
          recovery,
          ...(c?.automatic && c.state === "queued"
            ? { command: { ...c, state: "cancelled" }, commandExpires: null }
            : {}),
        },
      });
      return 200;
    });
    if (status !== 200) {
      res.sendStatus(status);
      return;
    }
    res.json(input);
  });
}
