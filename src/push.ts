import type { Express } from "express";
import type { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { z } from "zod";
import { preferences } from "./preferences";

const device = z
  .object({
    token: z
      .string()
      .max(255)
      .regex(/^(?:Expo|Exponent)PushToken\[[a-zA-Z0-9_-]+\]$/),
    platform: z.enum(["android", "ios"]),
  })
  .strict();
export function devices(app: Express, db: PrismaClient) {
  app.post("/devices", async (req, res) => {
    const input = device.parse(req.body);
    const ownerId = res.locals.ownerId as string;
    const fingerprint = createHash("sha256").update(input.token).digest("hex");
    const known = await db.device.findUnique({ where: { fingerprint } });
    if (known) {
      if (known.ownerId !== ownerId) {
        res.sendStatus(409);
        return;
      }
      res.json({ id: known.id, platform: known.platform });
      return;
    }
    if ((await db.device.count({ where: { ownerId } })) >= 10) {
      res.sendStatus(409);
      return;
    }
    res.status(201).json(
      await db.device.create({
        data: { ...input, ownerId, fingerprint },
        select: { id: true, platform: true },
      }),
    );
  });
  app.get("/devices", async (_req, res) => {
    res.json(
      await db.device.findMany({
        where: { ownerId: res.locals.ownerId },
        select: { id: true, platform: true },
      }),
    );
  });
  app.delete("/devices/:id", async (req, res) => {
    const result = await db.device.deleteMany({
      where: { ownerId: res.locals.ownerId, id: req.params.id },
    });
    res.sendStatus(result.count ? 204 : 404);
  });
}
function allowed(
  raw: unknown,
  kind: string,
  subject: string,
  recovery: boolean,
) {
  const p = preferences(raw);
  return (
    p.pushEnabled &&
    (!recovery || p.recoveryPush) &&
    p.pushKinds.some((k) => k === kind) &&
    (kind !== "process" ||
      !p.applications.some(
        (a) => a.name + " #" + a.id === subject && (!a.monitor || !a.push),
      ))
  );
}

export async function dispatchPush(
  db: PrismaClient,
  http = fetch,
  accessToken = process.env.EXPO_ACCESS_TOKEN,
) {
  const now = Date.now();
  await db.push.updateMany({
    where: { state: "sending", updatedAt: { lt: new Date(now - 60000) } },
    data: { state: "unknown" },
  });
  const jobs = await db.push.findMany({
    where: {
      state: { in: ["pending", "submitted"] },
      nextAt: { lte: new Date(now) },
    },
    orderBy: { nextAt: "asc" },
    take: 25,
    include: {
      notification: {
        include: {
          incident: {
            include: {
              server: {
                select: { ownerId: true, name: true, preferences: true },
              },
            },
          },
        },
      },
    },
  });
  for (const j of jobs) {
    const n = j.notification,
      i = n.incident,
      s = i.server;
    const receipt = j.state === "submitted";
    const recovery = n.event === "recovery";
    const alert =
      recovery && !receipt
        ? await db.push.findFirst({
            where: {
              deviceId: j.deviceId,
              notification: { incidentId: i.id, event: "alert" },
            },
          })
        : null;
    if (alert && ["pending", "sending"].includes(alert.state)) continue;
    const skip =
      !receipt &&
      (!allowed(s.preferences, i.kind, i.subject, recovery) ||
        (!recovery && (i.acknowledgedAt || i.resolvedAt)) ||
        (recovery && !["submitted", "accepted"].includes(alert?.state ?? "")));
    const claim = await db.push.updateMany({
      where: { id: j.id, state: j.state, nextAt: j.nextAt },
      data: { state: skip ? "skipped" : "sending" },
    });
    if (!claim.count || skip) continue;
    const d = await db.device.findUnique({ where: { id: j.deviceId } });
    if (!d || d.ownerId !== s.ownerId) continue;
    const payload = receipt
      ? { ids: [j.ticket] }
      : [
          {
            to: d.token,
            sound: "default",
            title: recovery ? "ServerPulse recovery" : "ServerPulse alert",
            body: (s.name + " · " + i.kind + " · " + i.subject).slice(0, 180),
            data: { incidentId: i.id, serverId: i.serverId, event: n.event },
          },
        ];
    let state = "unknown",
      ticket = j.ticket;
    const attempts = j.attempts + 1;
    try {
      const r = await http(
        "https://exp.host/--/api/v2/push/" + (receipt ? "getReceipts" : "send"),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(accessToken ? { Authorization: "Bearer " + accessToken } : {}),
          },
          redirect: "error",
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000),
        },
      );
      if (r.status === 429) state = receipt ? "submitted" : "pending";
      else if (r.ok) {
        const { data } = await r.json();
        const outcome = receipt ? data?.[j.ticket!] : data?.[0];
        if (outcome?.details?.error === "DeviceNotRegistered") {
          await db.device.deleteMany({ where: { id: d.id } });
          continue;
        }
        if (outcome?.status === "ok") {
          if (receipt) state = "accepted";
          else if (typeof outcome.id === "string") {
            ticket = outcome.id;
            state = "submitted";
          }
        } else if (outcome?.status === "error")
          state =
            outcome.details?.error === "MessageRateExceeded" && !receipt
              ? "pending"
              : "failed";
        else if (receipt) state = "submitted";
      } else if (r.status < 500) state = "failed";
    } catch {
      /* An ambiguous send must not be repeated. */
    }
    if (receipt && state === "unknown") state = "submitted";
    if (state === "pending" && attempts >= 3) state = "failed";
    if (receipt && attempts >= 8 && state === "submitted") state = "unknown";
    await db.push.updateMany({
      where: { id: j.id, state: "sending" },
      data: {
        state,
        ticket,
        attempts,
        nextAt: new Date(
          Date.now() + (state === "submitted" ? 900000 : 60000 * attempts),
        ),
      },
    });
  }
}
