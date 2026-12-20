import type { Express } from "express";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const target = z.object({
  id: z.number().int().nonnegative(),
  name: z.string().min(1).max(128),
});
const request = target
  .extend({ action: z.enum(["start", "stop", "restart"]) })
  .strict();
const report = z.object({
  pm2Available: z.literal(true),
  controls: z.literal(true),
  processes: z.array(target),
});
export function commands(
  app: Express,
  db: PrismaClient,
  credential: (req: import("express").Request) => string,
) {
  app.post("/servers/:id/commands", async (req, res) => {
    const input = request.parse(req.body);
    const where = { id: req.params.id, ownerId: res.locals.ownerId };
    const server = await db.server.findFirst({ where });
    if (!server) {
      res.sendStatus(404);
      return;
    }
    const state = report.safeParse(server.snapshot);
    if (
      !state.success ||
      !server.lastSeen ||
      Date.now() - server.lastSeen.getTime() >= 90000 ||
      !state.data.processes.some(
        (p) => p.id === input.id && p.name === input.name,
      )
    ) {
      res.sendStatus(409);
      return;
    }
    const command = { ...input, commandId: randomUUID(), state: "queued" };
    const result = await db.server.updateMany({
      where: {
        ...where,
        OR: [{ commandExpires: null }, { commandExpires: { lte: new Date() } }],
      },
      data: { command, commandExpires: new Date(Date.now() + 60000) },
    });
    if (!result.count) {
      res.sendStatus(409);
      return;
    }
    res.status(202).json(command);
  });
  // Claim once. Losing a response must never replay a restart.
  app.post("/agent/claim", async (req, res) => {
    const where = { credential: credential(req) };
    const server = await db.server.findUnique({ where });
    if (!server) {
      res.sendStatus(401);
      return;
    }
    const command = server.command as Record<string, string> | null;
    if (command?.state !== "queued") {
      res.sendStatus(204);
      return;
    }
    const result = await db.server.updateMany({
      where: {
        ...where,
        command: { equals: command },
        commandExpires: { gt: new Date() },
      },
      data: { command: { ...command, state: "claimed" } },
    });
    if (!result.count) {
      res.sendStatus(204);
      return;
    }
    res.json(command);
  });
  app.post("/agent/result", async (req, res) => {
    const { commandId, state } = z
      .object({
        commandId: z.string().uuid(),
        state: z.enum(["succeeded", "failed"]),
      })
      .parse(req.body);
    const where = { credential: credential(req) };
    const server = await db.server.findUnique({ where });
    if (!server) {
      res.sendStatus(401);
      return;
    }
    const command = server.command as Record<string, string> | null;
    if (command?.state !== "claimed" || command.commandId !== commandId) {
      res.sendStatus(409);
      return;
    }
    const stops = new Set((server.intentionalStops as string[] | null) ?? []);
    const target = JSON.stringify([command.id, command.name]);
    if (state === "succeeded") {
      if (command.action === "stop") stops.add(target);
      else stops.delete(target);
    }
    const result = await db.server.updateMany({
      where: { ...where, command: { equals: command } },
      data: {
        command: { ...command, state },
        commandExpires: null,
        intentionalStops: [...stops],
      },
    });
    res.sendStatus(result.count ? 204 : 409);
  });
}
