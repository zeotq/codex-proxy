import { AVAILABLE_MODELS } from "../adapter/openai-to-codex.js";
import { CodexSubprocess } from "../subprocess/manager.js";
import { CONFIG } from "./config.js";

export interface ModelPage {
  data: { id?: string; model?: string; hidden?: boolean; supportedReasoningEfforts?: { reasoningEffort: string }[] }[];
  nextCursor?: string | null;
}

export interface ModelEntry {
  id: string;
  supported_reasoning_efforts?: string[];
}

// Bound discovery even if an old or misconfigured server repeats its cursor.
export async function collectModels(page: (cursor?: string) => Promise<ModelPage>): Promise<ModelEntry[]> {
  const entries = new Map<string, ModelEntry>();
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const result = await page(cursor);
    for (const item of result.data) {
      const id = item.model || item.id;
      if (item.hidden || typeof id !== "string" || !id.trim()) continue;
      const efforts = item.supportedReasoningEfforts?.map(e => e.reasoningEffort).filter(Boolean);
      entries.set(id, { id, ...(efforts?.length ? { supported_reasoning_efforts: efforts } : {}) });
    }
    if (!result.nextCursor) return [...entries.values()];
    cursor = result.nextCursor;
  }
  throw new Error("Too many model pages");
}

async function discover(): Promise<ModelEntry[]> {
  const worker = new CodexSubprocess();
  try {
    await worker.start({ model: CONFIG.defaultModel });
    return await collectModels(cursor => worker.listModels(cursor));
  } finally {
    worker.kill();
  }
}

export type ModelSource = "codex" | "stale" | "fallback";

export function createCatalog(load = discover, now = Date.now, onRefresh?: (source: ModelSource, models: ModelEntry[]) => void) {
  const fallback: ModelEntry[] = AVAILABLE_MODELS.map(id => ({ id }));
  let cached: ModelEntry[] | undefined;
  let nextRefresh = 0;
  let pending: Promise<void> | undefined;
  let source: ModelSource = "fallback";

  async function refresh() {
    try {
      const models = await load();
      if (!models.length) throw new Error("Empty model list");
      cached = models;
      source = "codex";
      nextRefresh = now() + 300_000;
    } catch {
      source = cached ? "stale" : "fallback";
      nextRefresh = now() + 30_000;
    }
    onRefresh?.(source, cached ?? fallback);
  }

  return async (force = false) => {
    if (force || now() >= nextRefresh) {
      pending ??= refresh().finally(() => { pending = undefined; });
    }
    if (pending) await pending;
    return { source, models: cached ?? fallback };
  };
}
