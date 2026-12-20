import type { Express } from "express";
import type { PrismaClient, Prisma } from "@prisma/client";
import { z } from "zod";
const retention = 30 * 86400000;
export async function record(
  tx: Prisma.TransactionClient,
  serverId: string,
  report: {
    processes: Prisma.InputJsonArray;
    oom?: unknown;
    controls?: boolean;
    logs?: boolean;
  },
  sampledAt: Date,
) {
  const { processes, oom, controls, logs, ...host } = report;
  const minute = new Date(Math.floor(+sampledAt / 60000) * 60000);
  const data = { host, processes, sampledAt };
  await tx.metric.upsert({
    where: { serverId_minute: { serverId, minute } },
    create: { serverId, minute, ...data },
    update: data,
  });
}
export async function prune(db: PrismaClient) {
  const cutoff = new Date(Date.now() - retention);
  await db.$executeRaw`DELETE FROM Metric WHERE minute < ${cutoff} LIMIT 5000`;
}
const query = z
  .object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(240),
    processId: z.coerce.number().int().nonnegative().optional(),
    name: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine((q) => (q.processId === undefined) === (q.name === undefined));
type Sample = { id: number; name: string };
export function metrics(app: Express, db: PrismaClient) {
  app.get("/servers/:id/metrics", async (req, res) => {
    const q = query.parse(req.query);
    const end = q.to ? Date.parse(q.to) : Date.now() + 1;
    const start = q.from ? Date.parse(q.from) : end - 86400000;
    if (start >= end) {
      res.sendStatus(400);
      return;
    }
    const serverId = req.params.id;
    if (
      !(await db.server.findFirst({
        where: { id: serverId, ownerId: res.locals.ownerId },
        select: { id: true },
      }))
    ) {
      res.sendStatus(404);
      return;
    }
    const rows = await db.metric.findMany({
      where: {
        serverId,
        minute: { gte: new Date(Date.now() - retention) },
        sampledAt: { gte: new Date(start), lt: new Date(end) },
      },
      orderBy: { minute: "desc" },
      take: q.limit + 1,
      select: {
        sampledAt: true,
        host: true,
        processes: q.processId !== undefined,
      },
    });
    const more = rows.length > q.limit;
    if (more) rows.pop();
    const nextTo = more ? rows.at(-1)!.sampledAt : null;
    res.json({
      nextTo,
      from: new Date(start),
      samples: rows.reverse().map((row) => ({
        at: row.sampledAt,
        host: row.host,
        ...(q.processId === undefined
          ? {}
          : {
              process:
                (row.processes as Sample[]).find(
                  (p) => p.id === q.processId && p.name === q.name,
                ) ?? null,
            }),
      })),
    });
  });
}
