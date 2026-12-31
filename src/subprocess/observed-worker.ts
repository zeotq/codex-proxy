import { CodexSubprocess, type CodexSubprocessOptions } from "./manager.js";
import { observations } from "../server/diagnostics.js";

// Observe lifecycle boundaries without altering the worker's JSON-RPC protocol.
// Resolve the observation per call because warm workers serve different clients.
export class ObservedWorker extends CodexSubprocess {
  override async start(options: CodexSubprocessOptions) {
    const obs = observations.get(options);
    obs?.worker(false);
    const result = await super.start(options);
    if (obs) obs.worker(false, this["proc"]?.pid);
    return result;
  }

  override async startThread(options: CodexSubprocessOptions, ephemeral = true) {
    const obs = observations.get(options);
    if (obs && obs.record.warm === undefined) obs.worker(true, this["proc"]?.pid);
    obs?.mark("thread_start");
    return super.startThread(options, ephemeral);
  }

  override async submitTurnOnThread(...args: Parameters<CodexSubprocess["submitTurnOnThread"]>) {
    const [thread, prompt, options, delta, notify, images] = args;
    const obs = observations.get(options);
    if (!obs) return super.submitTurnOnThread(...args);
    const process = this["proc"];
    if (obs.record.warm === undefined) obs.worker(true, process?.pid);
    obs.mark("turn_start");
    const exit = (code: number | null, signal: string | null) => obs.exit(code, signal);
    process?.once("exit", exit);
    try {
      return await super.submitTurnOnThread(thread, prompt, options, text => {
        obs.delta(text);
        delta?.(text);
      }, (method, params) => {
        obs.notification(method);
        notify?.(method, params);
      }, images);
    } finally {
      process?.off("exit", exit);
    }
  }
}
