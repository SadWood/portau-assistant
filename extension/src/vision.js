import { runModelCPU } from "./cnn.js";
import { createWebGLCardRunner } from "./cnn_webgl.js";
import { recognizeCards, recognizeMeta, recognizeSettlement } from "./recognizer.js";

export function createRecognizer({ cards, digits, ui }) {
  cards._gpuRunner = createWebGLCardRunner(cards, runModelCPU);
  let cache = {};
  let hudCache = {};
  let refreshAt = 0;
  return ({ rgba, w, h, reset, recheck }) => {
    const now = performance.now();
    if (reset || now >= refreshAt) {
      cache = {};
      refreshAt = now + 2000;
    }
    if (reset) hudCache = {};
    let checkedSettlement;
    const det = recognizeCards(rgba, w, h, cards, cache, recheck, viewport => {
      checkedSettlement = recognizeSettlement(rgba, w, h, digits, ui, viewport);
      return checkedSettlement?.ourScore != null && checkedSettlement.theirScore != null;
    });
    const meta = recognizeMeta(rgba, w, h, det.reading, digits, det.viewport, ui, checkedSettlement, hudCache);
    return { det, meta };
  };
}

let capCtx;

export function drawSourceRGBA(source) {
  const srcW = source.displayWidth || source.videoWidth;
  const srcH = source.displayHeight || source.videoHeight;
  if (!srcW || !srcH) return null;
  if (!capCtx) {
    const canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(1, 1) : document.createElement("canvas");
    capCtx = canvas.getContext("2d", { willReadFrequently: true });
  }
  const capCanvas = capCtx.canvas;
  // On ultrawide displays the table occupies only the middle of the frame.
  // Retain up to 1152 lines there, while preserving 1080p height on 32:9 monitors.
  const scale = Math.min(1, 3840 / srcW, Math.max(2048 / srcW, 1152 / srcH));
  const w = Math.max(320, Math.round(srcW * scale));
  const h = Math.max(200, Math.round(srcH * scale));
  if (capCanvas.width !== w || capCanvas.height !== h) {
    capCanvas.width = w;
    capCanvas.height = h;
  }
  capCtx.imageSmoothingEnabled = true;
  capCtx.imageSmoothingQuality = "high";
  capCtx.drawImage(source, 0, 0, w, h);
  return { rgba: capCtx.getImageData(0, 0, w, h).data, w, h };
}
