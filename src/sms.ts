import { dispatchPush } from "./push";
import { allowsSms } from "./preferences";
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { scan } from "./incidents";

export function beemSettings(env: NodeJS.ProcessEnv, mapping: string) {
  const config = z
    .object({
      BEEM_URL: z.literal("https://apisms.beem.africa/v1/send"),
      BEEM_API_KEY: z.string().trim().min(1),
      BEEM_SECRET_KEY: z.string().trim().min(1),
      BEEM_SOURCE_ADDR: z.string().trim().min(1),
      SMS_RECIPIENTS: z.string(),
    })
    .parse({ ...env, SMS_RECIPIENTS: mapping });
  const recipients = z
    .record(z.string().uuid(), z.string().regex(/^\+?[1-9]\d{7,14}$/))
    .parse(JSON.parse(config.SMS_RECIPIENTS));
  if (!Object.keys(recipients).length) throw Error("No SMS recipients");
  return { ...config, recipients };
}
export function settings(env: NodeJS.ProcessEnv) {
  if (env.SMS_ENABLED !== "true") return null;
  return beemSettings(env, env.SMS_RECIPIENTS ?? "");
}
type Config = NonNullable<ReturnType<typeof settings>>;
export async function send(
  config: Config,
  to: string,
  message: string,
  http = fetch,
) {
  const basic = Buffer.from(
    config.BEEM_API_KEY + ":" + config.BEEM_SECRET_KEY,
  ).toString("base64");
  try {
    const r = await http(config.BEEM_URL, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: "Basic " + basic,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        source_addr: config.BEEM_SOURCE_ADDR,
        encoding: 0,
        schedule_time: "",
        message,
        recipients: [{ recipient_id: "1", dest_addr: to.replace(/^\+/, "") }],
      }),
    });
    if (r.status === 429) return { status: "retry" };
    if (!r.ok) return { status: r.status >= 500 ? "unknown" : "failed" };
    const body = await r.json();
    if (
      body.successful === true &&
      Number(body.code) === 100 &&
      Number(body.invalid ?? 0) === 0
    )
      return {
        status: "submitted",
        providerId: String(body.request_id ?? "").slice(0, 100),
      };
    return { status: body.successful === false ? "failed" : "unknown" };
  } catch {
    return { status: "unknown" };
  }
}
export async function dispatch(
  db: PrismaClient,
  config: Config | null,
  http = fetch,
) {
  const now = new Date();
  await db.notification.updateMany({
    where: { status: "sending", updatedAt: { lt: new Date(+now - 60000) } },
    data: { status: "unknown" },
  });
  const jobs = await db.notification.findMany({
    // Exclude orphaned rows before the batch limit so they cannot block alerts.
    where: {
      status: "pending",
      nextAt: { lte: now },
      incident: { is: { server: { is: { ownerId: { not: "" } } } } },
    },
    orderBy: [{ nextAt: "asc" }, { event: "asc" }],

    take: 25,
  });
  for (const job of jobs) {
    const i = await db.incident.findUnique({
      where: { id: job.incidentId },
      include: {
        server: { select: { ownerId: true, name: true, preferences: true } },
      },
    });
    if (!i) continue;
    const dest = config?.recipients[i.server.ownerId];
    const recovery = job.event === "recovery";
    const alert = recovery
      ? await db.notification.findUnique({
          where: { incidentId_event: { incidentId: i.id, event: "alert" } },
        })
      : null;
    if (alert && ["pending", "sending"].includes(alert.status)) continue;
    const skip =
      !config ||
      !dest ||
      !allowsSms(i.server.preferences, i.kind, i.subject, recovery) ||
      (!recovery && (i.acknowledgedAt || i.resolvedAt)) ||
      (alert && alert.status !== "submitted");
    const claim = await db.notification.updateMany({
      where: { id: job.id, status: "pending", attempts: job.attempts },
      data: { status: skip ? "skipped" : "sending" },
    });
    if (!claim.count || skip || !config || !dest) continue;
    // Bound spend per owner, including flapping and untrusted agent reports.
    const recent = await db.notification.count({
      where: {
        incident: { server: { ownerId: i.server.ownerId } },
        status: { in: ["sending", "submitted", "unknown", "failed"] },
        updatedAt: { gte: new Date(Date.now() - 3600000) },
      },
    });
    if (recent > 20) {
      await db.notification.update({
        where: { id: job.id },
        data: { status: "limited" },
      });
      continue;
    }
    const clean = (text: string) =>
      text.replace(/[^a-zA-Z0-9 ._#:-]/g, "?").slice(0, 38);
    const message = [
      "ServerPulse",
      recovery ? "RECOVERY" : "ALERT",
      clean(i.server.name),
      i.kind,
      clean(i.subject),
      (recovery ? i.resolvedAt! : i.openedAt).toISOString().slice(0, 16) + "Z",
    ].join(" | ");
    const result = await send(config, dest, message, http);
    const retry = result.status === "retry";
    await db.notification.updateMany({
      where: { id: job.id, status: "sending" },
      data: {
        status: retry
          ? job.attempts >= 2
            ? "failed"
            : "pending"
          : result.status,
        providerId: result.providerId,
        attempts: { increment: 1 },
        nextAt: new Date(Date.now() + 60000 * 2 ** job.attempts),
      },
    });
  }
}
export function startWorker(db: PrismaClient) {
  let config: Config | null;
  try {
    config = settings(process.env);
  } catch {
    throw Error(
      "Invalid SMS configuration. Check Beem settings and SMS_RECIPIENTS.",
    );
  }
  if (!config) console.info("SMS disabled");
  function schedule(task: () => Promise<void>, name: string) {
    let running = false;
    async function tick() {
      if (running) return;
      running = true;
      try {
        await task();
      } catch {
        console.error(name + " cycle failed");
      } finally {
        running = false;
      }
    }
    void tick();
    return setInterval(tick, 10000);
  }
  const monitor = schedule(() => scan(db), "Offline scan");
  const push = schedule(() => dispatchPush(db), "Expo push");
  const sms = schedule(() => dispatch(db, config), "SMS worker");
  return () => {
    clearInterval(monitor);
    clearInterval(sms);
    clearInterval(push);
  };
}
