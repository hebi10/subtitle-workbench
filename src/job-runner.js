// One batch owns its signal and busy state until all active work has settled.
export function createJobRunner({ runJob, onComplete, onError, onBusy, hasPartialResult } = {}) {
  let controller = null;
  return {
    get isBusy() { return controller !== null; },
    cancel() { controller?.abort(); },
    async run(files, settings = {}) {
      if (controller) throw new Error('이미 작업이 진행 중입니다.');
      const inputs = [...files];
      const activeController = new AbortController();
      controller = activeController;
      const { signal } = activeController;
      const summary = { completed: 0, partial: 0, failed: 0, pending: inputs.length, cancelled: false };
      try {
        onBusy?.(true);
        for (const [index, file] of inputs.entries()) {
          if (signal.aborted) {
            summary.cancelled = true;
            break;
          }
          try {
            const result = await runJob(file, { index, total: inputs.length, signal, settings });
            signal.throwIfAborted();
            await onComplete?.(file, result);
            summary[hasPartialResult?.(file) ? 'partial' : 'completed'] += 1;
            summary.pending -= 1;
          } catch (error) {
            const partial = hasPartialResult?.(file);
            if (partial) {
              summary.partial += 1;
              summary.pending -= 1;
            }
            if (signal.aborted || error?.name === 'AbortError') {
              summary.cancelled = true;
            } else {
              if (!partial) {
                summary.failed += 1;
                summary.pending -= 1;
              }
              await onError?.(file, error);
            }
            break;
          }
        }
        return summary;
      } finally {
        controller = null;
        onBusy?.(false);
      }
    },
  };
}
