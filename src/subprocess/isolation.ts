import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CONFIG } from "../server/config.js";

export function workerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^CODEX_PROXY_|^(DEBUG|NODE_OPTIONS|NODE_DEBUG)$/i.test(key)) continue;
    if (!CONFIG.textOnly || /^(path|pathext|systemroot|windir|comspec|home|userprofile|appdata|localappdata|programdata|programfiles|temp|tmp|tmpdir|lang|lc_all|codex_home|xdg_config_home|xdg_data_home|xdg_runtime_dir|http_proxy|https_proxy|no_proxy|ssl_cert_file|ssl_cert_dir)$/i.test(key)) {
      clean[key] = value;
    }
  }
  return clean;
}

// Old servers silently ignore unknown JSON fields. Never downgrade a text-only
// session to an ordinary agent when the selected CLI lacks isolation support.
let check: Promise<void> | undefined;
export function verifyIsolation(): Promise<void> {
  if (!CONFIG.textOnly) return Promise.resolve();
  return check ??= checkSchema();
}

async function checkSchema(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "codex-proxy-schema-"));
  try {
    await promisify(execFile)(CONFIG.codexBin, [
      "app-server", "generate-json-schema", "--experimental", "--out", dir,
    ], { cwd: dir, env: workerEnv(), windowsHide: true, timeout: 15_000 });
    const schema = JSON.parse(await readFile(join(dir, "v2", "ThreadStartParams.json"), "utf8"));
    if (schema.properties?.isolatedDynamicTools?.type !== "boolean" || !schema.properties.environments) {
      throw new Error("Missing isolated thread support");
    }
  } catch {
    throw new Error("Text-only isolation unavailable. Set CODEX_PROXY_CODEX_BIN to a recent Codex executable with isolatedDynamicTools.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function isolatedThread(instructions?: string) {
  return {
    isolatedDynamicTools: true,
    dynamicTools: [],
    environments: [],
    baseInstructions: instructions?.trim() || "You are a text assistant. Respond to the user's request.",
    developerInstructions: "Use only the supplied conversation. You have no tools or access to local files.",
    sandbox: "read-only",
    approvalPolicy: "never",
    ephemeral: true,
  };
}
