// Retry beyond the outbox's first 60-second interval. A calendar read
// cannot establish whether this particular command was applied.
export function watchPlanWrites(
  checkApplied: (signal: AbortSignal) => Promise<boolean>,
  refresh: () => Promise<boolean>,
  finish: (synced: boolean) => void
) {
  const controller = new AbortController();
  const { signal } = controller;
  const delays = [2500, 7500, 20000, 35000, 60000];
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout>;

  async function poll() {
    let synced = false;
    try {
      if (await checkApplied(signal) && !signal.aborted) {
        synced = await refresh();
      }
    } catch {
      // A temporary lookup or refresh error is not proof of completion.
    }
    if (signal.aborted) return;
    if (synced || attempt === delays.length) {
      finish(synced);
    } else {
      timer = setTimeout(poll, delays[attempt++]);
    }
  }

  timer = setTimeout(poll, delays[attempt++]);
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
