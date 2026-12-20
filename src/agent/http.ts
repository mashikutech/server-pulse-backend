import { readFile } from "node:fs/promises";

type Check = { name: string; url: string };
export function parseChecks(text: string): Check[] {
  const checks = JSON.parse(text);
  const names = new Set();
  if (!Array.isArray(checks) || checks.length > 16)
    throw Error("Expected at most 16 checks");
  return checks.map(({ name, url }) => {
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name !== name.trim() ||
      name.length > 80 ||
      names.has(name) ||
      typeof url !== "string"
    )
      throw Error("Invalid HTTP check");
    names.add(name);
    const endpoint = new URL(url);
    if (
      !(
        endpoint.protocol === "https:" ||
        (endpoint.protocol === "http:" &&
          ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname))
      ) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.hash ||
      endpoint.search
    )
      throw Error("Invalid HTTP endpoint");
    return { name, url: endpoint.href };
  });
}
export async function probe(check: Check, timeout = 4000) {
  const start = performance.now();
  let status = 0;
  let error: string | undefined;
  try {
    const response = await fetch(check.url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
      headers: { accept: "application/json" },
    });
    status = response.status;
    await response.body?.cancel();
  } catch (e) {
    error =
      e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network";
  }
  return {
    name: check.name,
    status,
    latencyMs: Math.round(performance.now() - start),
    error,
  };
}
export async function health() {
  const file = process.env.SP_HTTP_FILE;
  if (!file) return undefined;
  try {
    return await Promise.all(
      parseChecks(await readFile(file, "utf8")).map((c) => probe(c)),
    );
  } catch {
    console.error("Cannot load SP_HTTP_FILE. Check permissions and format.");
    return null;
  }
}
