import { phoneRoutes } from "./phone";
import { recovery } from "./recovery";
import { devices } from "./push";
import { metrics } from "./metrics";
import { live } from "./live";
import { preferenceRoutes } from "./preferences";
import express, { Request, ErrorRequestHandler } from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { PrismaClient, Prisma } from "@prisma/client";
import jwt from "jsonwebtoken";
import { randomBytes, createHash, scrypt, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const db = new PrismaClient();
export const app = express();

// Nginx connects locally. Stop at the first non-loopback address in the chain.
app.set("trust proxy", "loopback");
const secret = z.string().min(32).parse(process.env.JWT_SECRET);
const token = () => randomBytes(32).toString("hex");
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const bearer = (req: Request) =>
  req.get("authorization")?.match(/^Bearer (\S+)$/)?.[1] || "";
function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)),
    ),
  );
}
app.use(helmet(), express.json({ limit: "64kb" }));
app.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.get("/health", async (_req, res) => {
  await db.$queryRaw`SELECT 1`;
  res.json({ ok: true });
});
const auth = z.object({
  email: z.string().trim().toLowerCase().email().max(191),
  password: z.string().min(12).max(256),
});
app.use(["/auth", "/agent/enroll"], rateLimit({ windowMs: 60000, limit: 20 }));
export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return salt + ":" + (await derive(password, salt)).toString("hex");
}
recovery(app, db, secret, hashPassword);
async function passwordMatches(password: string, stored?: string) {
  const [salt, hash] = stored?.split(":") || [token(), ""];
  const key = await derive(password, salt);
  return !!stored && timingSafeEqual(key, Buffer.from(hash, "hex"));
}
app.post("/auth/login", async (req, res) => {
  const { email, password } = auth.parse(req.body);
  const user = await db.user.findUnique({ where: { email } });
  const valid = await passwordMatches(password, user?.password);
  if (!user || !valid) {
    res.sendStatus(401);
    return;
  }
  res.json({
    accessToken: jwt.sign({ version: user.sessionVersion }, secret, {
      subject: user.id,
      expiresIn: "15m",
    }),
  });
});
app.use(["/servers", "/devices", "/profile"], async (req, res, next) => {
  let version: number;
  try {
    const payload = jwt.verify(bearer(req), secret, { algorithms: ["HS256"] });
    if (typeof payload === "string" || !payload.sub) throw Error();
    version = payload.version ?? 0;
    res.locals.ownerId = payload.sub;
    res.locals.expires = (payload.exp ?? 0) * 1000;
  } catch {
    res.sendStatus(401);
    return;
  }
  const account = await db.user.findUnique({
    where: { id: res.locals.ownerId },
    select: { sessionVersion: true },
  });
  if (!account || account.sessionVersion !== version) {
    res.sendStatus(401);
    return;
  }
  res.locals.version = version;
  next();
});
phoneRoutes(app, db, secret, hashPassword, passwordMatches);
app.post("/servers", async (req, res) => {
  const name = z.string().trim().min(1).max(100).parse(req.body?.name);
  const enrollmentToken = token();
  const expires = new Date(Date.now() + 600000);
  const { id } = await db.server.create({
    data: {
      name,
      ownerId: res.locals.ownerId,
      enrollment: digest(enrollmentToken),
      expires,
    },
  });
  res.status(201).json({ id, name, enrollmentToken, expires });
});
app.post("/agent/enroll", async (req, res) => {
  const credential = token();
  const result = await db.server.updateMany({
    where: { enrollment: digest(bearer(req)), expires: { gt: new Date() } },
    data: { credential: digest(credential), enrollment: null, expires: null },
  });
  if (!result.count) {
    res.sendStatus(401);
    return;
  }
  res.json({ agentToken: credential });
});
import { heartbeat, incidentRoutes } from "./incidents";
import { commands } from "./commands";
devices(app, db);
metrics(app, db);
live(app, db, (req) => digest(bearer(req)));
preferenceRoutes(app, db);
incidentRoutes(app, db);
commands(app, db, (req) => digest(bearer(req)));
const bytes = z.number().int().nonnegative();
const snapshot = z
  .object({
    http: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(80),
          status: z.number().int().min(0).max(599),
          latencyMs: bytes,
          error: z.enum(["timeout", "network"]).optional(),
        }),
      )
      .max(16)
      .refine((a) => new Set(a.map((c) => c.name)).size === a.length)
      .nullable()
      .optional(),
    cpuPercent: z.number().min(0).max(100).optional(),
    uptime: bytes.optional(),
    diskFree: bytes.optional(),
    diskTotal: bytes.optional(),
    logs: z.boolean().optional(),
    controls: z.boolean().optional(),
    pm2Available: z.boolean().optional(),
    oom: z
      .array(
        z.object({
          time: bytes.max(8640000000000000),
          pid: bytes,
          name: z.string().max(64),
        }),
      )
      .max(20)
      .nullable()
      .optional(),
    ramAvailable: bytes,
    ramTotal: bytes.positive(),
    swapFree: bytes,
    swapTotal: bytes,
    processes: z
      .array(
        z.object({
          id: bytes,
          name: z.string().min(1).max(128),
          status: z.string().min(1).max(32),
          cpu: z.number().nonnegative().optional(),
          pid: bytes.optional(),
          restarts: bytes,
          memory: bytes,
        }),
      )
      .max(256),
  })
  .refine((s) => s.ramAvailable <= s.ramTotal && s.swapFree <= s.swapTotal);
app.post("/agent/heartbeat", async (req, res) => {
  const data = snapshot.parse(req.body);
  res.sendStatus((await heartbeat(db, digest(bearer(req)), data)) ? 204 : 401);
});
app.get("/servers", async (_req, res) => {
  const servers = await db.server.findMany({
    where: { ownerId: res.locals.ownerId },
    select: {
      id: true,
      name: true,
      lastSeen: true,
      snapshot: true,
      command: true,
      commandExpires: true,
    },
  });
  res.json(
    servers.map((s) => ({
      ...s,
      command:
        s.commandExpires && s.commandExpires.getTime() <= Date.now()
          ? { ...(s.command as object), state: "expired" }
          : s.command,
      status: !s.lastSeen
        ? "pending"
        : Date.now() - s.lastSeen.getTime() >= 90000
          ? "offline"
          : "online",
    })),
  );
});
app.delete("/servers/:id", async (req, res) => {
  const result = await db.server.deleteMany({
    where: { id: req.params.id, ownerId: res.locals.ownerId },
  });
  res.sendStatus(result.count ? 204 : 404);
});
const errors: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof z.ZodError || err.type === "entity.parse.failed") {
    res.status(400).json({ error: "Invalid input" });
    return;
  }
  if (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === "P2002"
  ) {
    res.sendStatus(409);
    return;
  }
  if (err.status === 413) {
    res.sendStatus(413);
    return;
  }
  console.error("Request failed", err.code || err.name);
  res.sendStatus(500);
};
app.use(errors);
