import { type PipelineOutcome, type PipelineRequest, runDownloadPipeline } from "./download-pipeline";
import type { DownloadProgress } from "./types";

export type WorkerCommand = { type: "start"; request: PipelineRequest } | { type: "abort" };

export type WorkerReply =
  | { type: "progress"; progress: DownloadProgress }
  | { type: "done"; outcome: PipelineOutcome }
  | { type: "error"; message: string };

const abortController = new AbortController();

function reply(message: WorkerReply): void {
  self.postMessage(message);
}

self.addEventListener("message", (event: MessageEvent<WorkerCommand>) => {
  const command = event.data;
  if (command.type === "abort") {
    abortController.abort();
    return;
  }
  void runDownloadPipeline(command.request, {
    signal: abortController.signal,
    onProgress: (progress) => reply({ type: "progress", progress }),
  })
    .then(
      (outcome) => reply({ type: "done", outcome }),
      (err: unknown) =>
        reply({ type: "error", message: err instanceof Error ? err.message : "Download failed" }),
    )
    .finally(() => self.close());
});
