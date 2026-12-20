import { health } from "./http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, stat, statfs } from "node:fs/promises";
import { cpus, uptime, homedir } from "node:os";
import { join } from "node:path";
const exec = promisify(execFile);
export function memory(text: string) {
  function field(key: string) {
    const match = text.match(new RegExp("^" + key + ":\\s+(\\d+) kB", "m"));
    if (!match) throw Error("Missing Linux memory counter");
    return Number(match[1]) * 1024;
  }
  return {
    ramAvailable: field("MemAvailable"),
    ramTotal: field("MemTotal"),
    swapFree: field("SwapFree"),
    swapTotal: field("SwapTotal"),
  };
}
export function victims(text: string) {
  return text
    .split("\n")
    .flatMap((line) => {
      try {
        const row = JSON.parse(line);
        const m = String(row.MESSAGE).match(
          /(?:out of memory|memory cgroup out of memory): killed process (\d+) \(([^)]*)\)/i,
        );
        return m
          ? [
              {
                time: Math.floor(Number(row.__REALTIME_TIMESTAMP) / 1000),
                pid: Number(m[1]),
                name: m[2].slice(0, 64),
              },
            ]
          : [];
      } catch {
        return [];
      }
    })
    .slice(-20);
}
async function journal() {
  try {
    const { stdout } = await exec(
      "journalctl",
      ["-k", "--since=1 hour ago", "--no-pager", "-o", "json", "-n", "2000"],
      { timeout: 4000, maxBuffer: 4194304 },
    );
    if (!stdout.trim()) return null;
    return victims(stdout);
  } catch {
    return null;
  }
}
function ticks() {
  let idle = 0,
    total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += Object.values(times).reduce((a, b) => a + b, 0);
  }
  return { idle, total };
}
let previous = ticks();
export async function pm2(...args: string[]) {
  const home = process.env.PM2_HOME || join(homedir(), ".pm2");
  const pid = Number(await readFile(join(home, "pm2.pid"), "utf8"));
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !(await stat(join(home, "rpc.sock"))).isSocket()
  )
    throw Error("PM2 unavailable");
  process.kill(pid, 0);
  const { stdout } = await exec(process.env.PM2_BIN || "pm2", args, {
    timeout: 8000,
    maxBuffer: 4194304,
    env: { PATH: process.env.PATH, HOME: homedir(), PM2_HOME: home },
  });
  return stdout;
}
export async function processes() {
  const rows = JSON.parse(await pm2("jlist"));
  return rows.map((p: any) => ({
    id: p.pm_id,
    name: p.name,
    pid: p.pid || 0,
    status: p.pm2_env.status,
    restarts: p.pm2_env.restart_time || 0,
    memory: p.monit?.memory || 0,
    cpu: p.monit?.cpu || 0,
  })) as {
    id: number;
    name: string;
    status: string;
    pid: number;
    restarts: number;
    memory: number;
    cpu: number;
  }[];
}
export async function execute(c: {
  id: number;
  name: string;
  action: string;
  automatic?: boolean;
}) {
  if (
    process.env.SP_CONTROLS !== "true" ||
    !Number.isSafeInteger(c.id) ||
    c.id < 0 ||
    !["start", "stop", "restart"].includes(c.action)
  )
    return false;
  const target = (await processes()).find(
    (p) => p.id === c.id && p.name === c.name,
  );
  if (!target) return false;
  if (
    c.automatic &&
    (!["online", "stopped", "errored"].includes(target.status) ||
      c.action !== "start")
  )
    return false;
  if (
    (c.action === "start" && target.status === "online") ||
    (c.action === "stop" && target.status === "stopped")
  )
    return true;
  // PM2 restart by numeric ID also starts a stopped entry. Never accept a script path.
  await pm2(c.action === "stop" ? "stop" : "restart", String(c.id));
  return true;
}
export async function collect() {
  const mem = memory(await readFile("/proc/meminfo", "utf8"));
  const disk = await statfs("/");
  const now = ticks();
  const cpuPercent =
    100 *
    (1 - (now.idle - previous.idle) / Math.max(1, now.total - previous.total));
  previous = now;
  const [apps, oom, http] = await Promise.all([
    processes().catch(() => null),
    journal(),
    health(),
  ]);
  return {
    ...mem,
    http,
    cpuPercent: Math.max(0, Math.min(100, cpuPercent)),
    diskFree: disk.bavail * disk.bsize,
    diskTotal: disk.blocks * disk.bsize,
    uptime: Math.floor(uptime()),
    oom,
    logs: process.env.SP_LOGS === "true",
    pm2Available: apps !== null,
    controls: process.env.SP_CONTROLS === "true",
    processes: apps || [],
  };
}
