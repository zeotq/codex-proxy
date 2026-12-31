import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const env = process.env;
const key = env.CODEX_PROXY_API_KEY;
delete env.CODEX_PROXY_API_KEY;
delete env.DEBUG;
delete env.NODE_DEBUG;

function installedCodex() {
  if (env.CODEX_PROXY_CODEX_BIN) return env.CODEX_PROXY_CODEX_BIN;
  if (env.CODEX_ELECTRON_RESOURCES_PATH) {
    const bundled = join(env.CODEX_ELECTRON_RESOURCES_PATH, "codex.exe");
    if (existsSync(bundled)) return bundled;
  }
  // Desktop may ship a newer CLI than the one on PATH.
  try {
    const powershell = join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const location = execFileSync(powershell, [
      "-NoProfile", "-NonInteractive", "-Command",
      "(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation",
    ], { encoding: "utf8", windowsHide: true, timeout: 10000 }).trim();
    const exe = join(location, "app", "resources", "codex.exe");
    if (location && existsSync(exe)) return exe;
  } catch { /* Fall back to the CLI on PATH. */ }
  return "codex.exe";
}

function npm(command) {
  execFileSync(env.ComSpec || "cmd.exe", ["/d", "/c", "npm.cmd " + command], { stdio: "inherit" });
}

const marker = "node_modules/.codex-proxy-install";
const fingerprint = createHash("sha256").update(readFileSync("package-lock.json")).digest("hex");
if (!existsSync(marker) || readFileSync(marker, "utf8") !== fingerprint || !existsSync("node_modules/typescript/bin/tsc")) {
  npm("ci --ignore-scripts --include=dev --no-audit --no-fund");
  writeFileSync(marker, fingerprint);
}
npm("run build");
env.CODEX_PROXY_CODEX_BIN = installedCodex();
env.CODEX_PROXY_HOST = "127.0.0.1";
env.CODEX_PROXY_TEXT_ONLY = "1";
env.CODEX_PROXY_REASONING_EFFORT ??= "low";
if (key) env.CODEX_PROXY_API_KEY = key;
await import("../dist/server/standalone.js");
