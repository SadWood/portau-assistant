// At most one frame in transit and one waiting here. Keep draining the
// capture track even while the PiP window is busy or stops painting.
let pending = null;
let inFlight = false;
let lastFrame = performance.now();

function sendLatest() {
  if (inFlight || !pending) return;
  self.postMessage(pending, [pending.frame]);
  inFlight = true;
  pending = null;
}

self.onmessage = async ({ data }) => {
  if (data === "ack") {
    inFlight = false;
    sendLatest();
    return;
  }
  const timer = setInterval(() => {
    if (!inFlight && performance.now() - lastFrame >= 250) self.postMessage({ idle: true });
  }, 250);
  try {
    const reader = data.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      lastFrame = performance.now();
      pending?.frame.close();
      pending = { frame: value, time: performance.timeOrigin + lastFrame };
      sendLatest();
    }
  } catch (error) {
    console.warn("[Portau] Capture worker stopped", error);
  } finally {
    clearInterval(timer);
    pending?.frame.close();
    pending = null;
    self.postMessage({ ended: true });
  }
};
