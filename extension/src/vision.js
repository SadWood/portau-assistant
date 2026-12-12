import { runModelCPU } from "./cnn.js";
import { createWebGLCardRunner } from "./cnn_webgl.js";
import { recognizeCards, recognizeMeta } from "./recognizer.js";

export function createRecognizer({ cards, digits, ui }) {
  cards._gpuRunner = createWebGLCardRunner(cards, runModelCPU);
  let cache = {};
  let refreshAt = 0;
  return ({ rgba, w, h, reset, recheck }) => {
    const now = performance.now();
    if (reset || now >= refreshAt) {
      cache = {};
      refreshAt = now + 2000;
    }
    const det = recognizeCards(rgba, w, h, cards, cache, recheck);
    const meta = recognizeMeta(rgba, w, h, det.reading, digits, det.viewport, ui);
    return { det, meta };
  };
}

// One outstanding recognition at most. While busy, the capture loop keeps
// only the newest frame. A failed worker leaves the next frame to the UI.
export function createVision(models) {
  let worker, local, pending;
  function disable(error) {
    worker?.terminate();
    worker = null;
    pending?.reject(error);
    pending = null;
    console.warn("[Portau] Falling back to local recognition", error);
  }
  try {
    worker = new Worker(new URL("./vision-worker.js", import.meta.url), { type: "module" });
    worker.onerror = (event) => disable(new Error(event.message));
    worker.onmessageerror = () => disable(new Error("Invalid worker response"));
    worker.onmessage = ({ data }) => {
      if (data.error) return disable(new Error(data.error));
      if (!pending) return;
      pending.resolve(data);
      pending = null;
    };
    worker.postMessage({ models });
  } catch (error) {
    disable(error);
  }
  const recognize = async (frame) => {
    if (!worker) {
      local ??= createRecognizer(models);
      return local(frame);
    }
    if (pending) throw new Error("Recognition already running");
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, start: performance.now() };
      try {
        worker.postMessage(frame, [frame.rgba.buffer]);
      } catch (error) {
        disable(error);
      }
    });
  };
  // Run the watchdog on the active window's clock, including when the
  // opener's timers are throttled and the worker stops responding.
  recognize.checkTimeout = () => {
    if (pending && performance.now() - pending.start >= 2000) disable(new Error("Recognition timed out"));
  };
  return recognize;
}
