import { runModelCPU } from "./cnn.js";
import { createWebGLCardRunner } from "./cnn_webgl.js";
import { recognizeCards, recognizeMeta } from "./recognizer.js";

export function createRecognizer({ cards, digits, ui }) {
  cards._gpuRunner = createWebGLCardRunner(cards, runModelCPU);
  let cache = {};
  return ({ rgba, w, h, reset }) => {
    if (reset) cache = {};
    const det = recognizeCards(rgba, w, h, cards, cache);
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
    clearTimeout(pending?.timeout);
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
      clearTimeout(pending.timeout);
      pending.resolve(data);
      pending = null;
    };
    worker.postMessage({ models });
  } catch (error) {
    disable(error);
  }
  return async (frame) => {
    if (!worker) {
      local ??= createRecognizer(models);
      return local(frame);
    }
    if (pending) throw new Error("Recognition already running");
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => disable(new Error("Recognition timed out")), 10000);
      pending = { resolve, reject, timeout };
      try {
        worker.postMessage(frame, [frame.rgba.buffer]);
      } catch (error) {
        disable(error);
      }
    });
  };
}
