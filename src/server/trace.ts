import { CONFIG } from "./config.js";

export function traceEnabled(): boolean {
  return CONFIG.trace || CONFIG.debug;
}

// Only static event names and allowlisted numeric/boolean counters may reach
// stderr. Arbitrary JSON, error text and partial stdio chunks cannot be redacted reliably.
export function trace(event: string, data?: unknown): void {
  if (!traceEnabled()) return;
  const fields: Record<string, number | boolean> = {};
  if (data && typeof data === "object") {
    for (const name of ["durationMs", "latencyMs", "statusCode", "bytes", "streaming", "timeoutMs", "warm"]) {
      const value = (data as Record<string, unknown>)[name];
      if (typeof value === "number" || typeof value === "boolean") fields[name] = value;
    }
  }
  process.stderr.write(`[codex-proxy:trace] ${JSON.stringify({ ts: Date.now(), pid: process.pid, event, ...fields })}\n`);
}

export function traceError(event: string, _err: unknown, data?: unknown): void {
  trace(event, data);
}
