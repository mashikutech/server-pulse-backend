import type { Express, Request, Response } from "express";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
const target = z
  .object({
    id: z.coerce.number().int().nonnegative(),
    name: z.string().min(1).max(128),
    stream: z.enum(["stdout", "stderr"]).default("stdout"),
  })
  .strict();
const batch = z.object({
  session: z.string().uuid(),
  lines: z.array(z.string().max(1024)).max(30),
  unavailable: z.boolean().optional(),
});
type Live = {
  res: Response;
  request: z.infer<typeof target> & { session: string };
};
export function live(
  app: Express,
  db: PrismaClient,
  credential: (req: Request) => string,
) {
  const sessions = new Map<string, Live>();
  app.get("/servers/:id/logs", async (req, res) => {
    const q = target.parse(req.query);
    const s = await db.server.findFirst({
      where: { id: req.params.id, ownerId: res.locals.ownerId },
    });
    if (!s) {
      res.sendStatus(404);
      return;
    }
    const data = s.snapshot as {
      logs?: boolean;
      pm2Available?: boolean;
      processes: { id: number; name: string }[];
    } | null;
    if (
      !s.lastSeen ||
      Date.now() - +s.lastSeen >= 90000 ||
      !data?.logs ||
      !data.pm2Available ||
      !data.processes.some((p) => p.name === q.name && p.id === q.id) ||
      sessions.has(s.id)
    ) {
      res.sendStatus(409);
      return;
    }
    if (res.destroyed) return;
    const session = randomUUID();
    sessions.set(s.id, { res, request: { ...q, session } });
    res.set({
      "Content-Type": "text/event-stream",
      "X-Accel-Buffering": "no",
      "Cache-Control": "no-store, no-transform",
    });
    res.write(": connected\n\n");
    const ping = setInterval(() => res.write(": ping\n\n"), 15000);
    const timeout = setTimeout(
      () => res.end(),
      Math.min(300000, res.locals.expires - Date.now()),
    );
    res.on("close", () => {
      clearTimeout(timeout);
      clearInterval(ping);
      sessions.delete(s.id);
    });
  });
  app.post("/agent/logs", async (req, res) => {
    const server = await db.server.findUnique({
      where: { credential: credential(req) },
      select: { id: true },
    });
    if (!server) {
      res.sendStatus(401);
      return;
    }
    const entry = sessions.get(server.id);
    if (!entry) {
      res.sendStatus(204);
      return;
    }
    if (req.body?.session) {
      const data = batch.parse(req.body);
      if (data.session === entry.request.session) {
        const ok = entry.res.write(
          "event: " +
            (data.unavailable ? "unavailable" : "logs") +
            "\ndata: " +
            JSON.stringify(data.lines) +
            "\n\n",
        );
        if (!ok || data.unavailable) {
          entry.res.end();
          res.sendStatus(204);
          return;
        }
      }
    }
    res.json(entry.request);
  });
}
