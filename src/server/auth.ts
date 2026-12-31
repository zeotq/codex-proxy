import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function requireApiKey(key = process.env.CODEX_PROXY_API_KEY): RequestHandler {
  if (!key || !/^[\x21-\x7e]{32,256}$/.test(key)) {
    throw new Error("Set CODEX_PROXY_API_KEY to a random 32–256 character ASCII token before starting.");
  }
  const expected = digest(key);
  return (req, res, next) => {
    const bearer = /^Bearer ([^\s]+)$/i.exec(req.get("authorization") ?? "")?.[1];
    if (!bearer || !timingSafeEqual(expected, digest(bearer))) {
      res.set("WWW-Authenticate", "Bearer").status(401).json({
        error: { message: "Invalid or missing API key", type: "authentication_error", code: "invalid_api_key" },
      });
      return;
    }
    next();
  };
}

export function loadLocalKey(directory = join(homedir(), ".codex-proxy")) {
  const file = join(directory, "api-key");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    writeFileSync(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  }
  return { file, key: readFileSync(file, "utf8").trim() };
}
