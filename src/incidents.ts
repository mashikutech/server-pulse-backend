import { record } from "./metrics";
import { preferences, identity as appKey, plan } from "./preferences";
import { Prisma, PrismaClient, Server } from "@prisma/client";
import { createHash } from "node:crypto";
import type { Express } from "express";
import { z } from "zod";
type Tx = Prisma.TransactionClient;
type Report = {
  http?: { name: string; status: number; error?: string }[] | null;
  ramTotal: number;
  ramAvailable: number;
  diskTotal?: number;
  diskFree?: number;
  controls?: boolean;
  pm2Available?: boolean;
  processes: { id: number; name: string; status: string }[];
  oom?: { time: number; pid: number; name: string }[] | null;
};
const key = (...fields: unknown[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");
async function locked(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM Server WHERE id = ${id} FOR UPDATE`;
  return tx.server.findUnique({ where: { id } });
}

async function reconcile(tx: Tx, s: Server, data?: Report) {
  let devices: { id: string }[] | undefined;
  async function notify(event: string) {
    devices ??= await tx.device.findMany({
      where: { ownerId: s.ownerId },
      select: { id: true },
    });
    return {
      create: {
        event,
        pushes: { create: devices.map((d) => ({ deviceId: d.id })) },
      },
    };
  }
  const ignored = preferences(s.preferences).applications.filter(
    (a) => !a.monitor,
  );
  const muted = new Set(ignored.map(appKey));
  const open = await tx.incident.findMany({
    where: { serverId: s.id, resolvedAt: null, kind: { not: "oom" } },
  });
  const pending = new Map(open.map((i) => [i.activeKey, i]));
  async function flag(kind: string, subject: string, identity = kind) {
    const activeKey = key(s.id, identity);
    if (!pending.delete(activeKey))
      await tx.incident.create({
        data: {
          serverId: s.id,
          kind,
          subject,
          activeKey,
          notifications: await notify("alert"),
        },
      });
  }
  if (!data) {
    await flag("offline", "Heartbeat missing");
    return;
  }
  const unhealthy = (c: { status: number; error?: string }) =>
    !!c.error || c.status < 200 || c.status >= 300;
  const previous = (s.snapshot as Report | null)?.http;
  for (const check of data.http ?? []) {
    if (!unhealthy(check)) continue;
    const identity = key("http", check.name);
    const repeated =
      s.lastSeen &&
      Date.now() - +s.lastSeen < 90000 &&
      previous?.some((c) => c.name === check.name && unhealthy(c));
    if (repeated || pending.has(key(s.id, identity)))
      await flag("http", check.name, identity);
  }
  const low = (kind: string, ratio: number) =>
    ratio < (open.some((i) => i.kind === kind) ? 0.15 : 0.1);
  if (low("memory", data.ramAvailable / data.ramTotal))
    await flag("memory", "Low available RAM");
  if (
    data.diskTotal &&
    data.diskFree !== undefined &&
    low("disk", data.diskFree / data.diskTotal)
  )
    await flag("disk", "Low free disk space");
  if (data.pm2Available === false) await flag("pm2", "PM2 unavailable");
  else {
    const old = s.snapshot as Report | null;
    const known = new Map<string, Report["processes"][number]>();
    for (const p of old?.processes ?? [])
      if (!muted.has(appKey(p))) known.set(key(p.id, p.name), p);
    for (const p of data.processes) {
      if (muted.has(appKey(p))) continue;
      const identity = key(p.id, p.name);
      known.delete(identity);
      if (
        p.status === "stopped" &&
        (s.intentionalStops as string[] | null)?.includes(
          JSON.stringify([p.id, p.name]),
        )
      )
        continue;
      if (p.status !== "online")
        await flag("process", p.name + " #" + p.id, identity);
    }
    for (const [identity, p] of known)
      await flag("process", p.name + " #" + p.id, identity);
  }
  for (const i of pending.values()) {
    if (
      i.kind === "http" &&
      Array.isArray(data.http) &&
      !data.http.some((c) => c.name === i.subject)
    ) {
      await tx.incident.update({
        where: { id: i.id },
        data: { resolvedAt: new Date(), activeKey: null },
      });
      continue;
    }
    if (
      i.kind === "http" &&
      !data.http?.some((c) => c.name === i.subject && !unhealthy(c))
    )
      continue;
    if (
      i.kind === "process" &&
      ignored.some((p) => p.name + " #" + p.id === i.subject)
    ) {
      await tx.incident.update({
        where: { id: i.id },
        data: { resolvedAt: new Date(), activeKey: null },
      });
      continue;
    }
    if (i.kind === "disk" && !data.diskTotal) continue;
    if (
      i.kind === "process" &&
      (data.pm2Available === false ||
        !data.processes.some(
          (p) => p.name + " #" + p.id === i.subject && p.status === "online",
        ))
    )
      continue;
    await tx.incident.update({
      where: { id: i.id },
      data: {
        resolvedAt: new Date(),
        activeKey: null,
        notifications: await notify("recovery"),
      },
    });
  }
  // OOM kills are discrete events. Keep their unique key after acknowledgement.
  for (const v of data.oom ?? []) {
    const activeKey = key(s.id, "oom", v.time, v.pid);
    await tx.incident.upsert({
      where: { activeKey },
      update: {},
      create: {
        serverId: s.id,
        kind: "oom",
        subject: v.name + " PID " + v.pid,
        openedAt: new Date(v.time),
        activeKey,
        notifications: await notify("alert"),
      },
    });
  }
}

export async function heartbeat(
  db: PrismaClient,
  credential: string,
  data: Report,
) {
  const found = await db.server.findUnique({
    where: { credential },
    select: { id: true },
  });
  if (!found) return false;
  return db.$transaction(
    async (tx) => {
      const s = await locked(tx, found.id);
      if (!s || s.credential !== credential) return false;
      await reconcile(tx, s, data);
      await record(tx, s.id, data, new Date());
      const resumed = new Set(
        data.processes
          .filter((p) => p.status === "online")
          .map((p) => JSON.stringify([p.id, p.name])),
      );
      const stops = ((s.intentionalStops as string[] | null) ?? []).filter(
        (id) => !resumed.has(id),
      );
      await tx.server.update({
        where: { id: s.id },
        data: {
          ...plan(s, data),
          intentionalStops: stops,
          snapshot: data,
          lastSeen: new Date(),
        },
      });
      return true;
    },
    { timeout: 15000 },
  );
}
export async function scan(db: PrismaClient) {
  const cutoff = new Date(Date.now() - 90000);
  const servers = await db.server.findMany({
    where: {
      lastSeen: { lte: cutoff },
      incidents: { none: { kind: "offline", resolvedAt: null } },
    },
    select: { id: true },
    take: 100,
  });
  for (const { id } of servers)
    await db.$transaction(async (tx) => {
      const s = await locked(tx, id);
      if (s?.lastSeen && s.lastSeen <= cutoff) await reconcile(tx, s);
    });
}

export function incidentRoutes(app: Express, db: PrismaClient) {
  app.get("/servers/:id/incidents", async (req, res) => {
    const serverId = req.params.id;
    const server = await db.server.findFirst({
      where: { id: serverId, ownerId: res.locals.ownerId },
      select: { id: true },
    });
    if (!server) {
      res.sendStatus(404);
      return;
    }
    const status = z
      .enum(["open", "resolved", "all"])
      .default("all")
      .parse(req.query.status);
    const before = z.string().uuid().optional().parse(req.query.before);
    res.json(
      await db.incident.findMany({
        where: {
          serverId,
          resolvedAt:
            status === "open"
              ? null
              : status === "resolved"
                ? { not: null }
                : undefined,
        },
        orderBy: [{ openedAt: "desc" }, { id: "desc" }],
        take: 50,
        ...(before ? { cursor: { id: before }, skip: 1 } : {}),
        omit: { activeKey: true },
        include: {
          notifications: {
            include: {
              pushes: {
                select: { state: true, attempts: true, updatedAt: true },
              },
            },
          },
        },
      }),
    );
  });
  app.post(
    "/servers/:id/incidents/:incidentId/acknowledge",
    async (req, res) => {
      const where = {
        id: req.params.incidentId,
        serverId: req.params.id,
        server: { ownerId: res.locals.ownerId },
      };
      const i = await db.incident.findFirst({ where });
      if (!i) {
        res.sendStatus(404);
        return;
      }
      const now = new Date();
      await db.incident.updateMany({
        where: { ...where, acknowledgedAt: null },
        data: {
          acknowledgedAt: now,
          ...(i.kind === "oom" ? { resolvedAt: now } : {}),
        },
      });
      res.sendStatus(204);
    },
  );
}
