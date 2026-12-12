// Own one unconsumed frame. Replacements never cross the UI thread. Repeat
// availability at most four times per second while the editor or UI is busy.
export function captureLatest(readable, send) {
  let latest = null;
  let count = 0;
  let notified = 0;
  let last = performance.now();
  function notify() {
    notified = count;
    send({ ready: count, time: performance.timeOrigin + last });
  }
  const timer = setInterval(() => {
    if (latest && count !== notified) notify();
    else if (performance.now() - last >= 250) send({ idle: true });
  }, 250);
  async function drain() {
    const reader = readable.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      const replacing = !!latest;
      latest?.close();
      latest = value;
      count++;
      last = performance.now();
      if (!replacing) notify();
    }
  }
  drain().catch(error => console.warn("[Portau] Capture stopped", error)).finally(() => {
    clearInterval(timer);
    latest?.close();
    latest = null;
    send({ ended: true });
  });
  return () => {
    const frame = latest;
    latest = null;
    return { frame, time: performance.timeOrigin + last, count };
  };
}
