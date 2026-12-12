import { createRecognizer, drawSourceRGBA } from "./vision.js";
import { captureLatest } from "./capture-worker.js";

let recognize, take;
self.onmessage = ({ data }) => {
  try {
    if (data.models) {
      recognize = createRecognizer(data.models);
      if (data.readable) take = captureLatest(data.readable, message => self.postMessage(message));
      return;
    }
    const { frame, time, count } = take ? take() : data;
    let pixels;
    const start = performance.now();
    try {
      pixels = frame ? drawSourceRGBA(frame) : data.rgba ? data : null;
    } finally {
      frame?.close();
    }
    const drawn = performance.now();
    const sample = pixels && recognize({ ...pixels, reset: data.reset, recheck: data.recheck });
    self.postMessage({ sample, time, count, drawMs: data.drawMs ?? (drawn - start), inferMs: performance.now() - drawn });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
