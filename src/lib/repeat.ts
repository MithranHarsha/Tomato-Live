/**
 * Runs task every intervalMs, skipping a tick while the previous run is still
 * going. Returns a function that stops it and waits for a run in progress.
 */
export function repeat(
  intervalMs: number,
  task: () => Promise<void>,
  onError: (err: unknown) => void,
): () => Promise<void> {
  let running: Promise<void> | null = null;
  const timer = setInterval(() => {
    running ??= task()
      .catch(onError)
      .finally(() => {
        running = null;
      });
  }, intervalMs);

  return async () => {
    clearInterval(timer);
    await running;
  };
}
