import { createRecognizer, drawSourceRGBA } from "./vision.js";

export const CAPTURE_FPS = 20;
const FRAME_MS = 1000 / CAPTURE_FPS;
const STALL_MS = 1200;

// Keep only the newest frame while recognition runs or the editor is open.
export class FrameSource {
  constructor(stream, video, onFrame, onStall, onIdle = () => this.check(), models = null) {
    this.stream = stream;
    this.video = video;
    this.onFrame = onFrame;
    this.onStall = onStall;
    this.onIdle = onIdle;
    this.models = models;
    this.failures = 0;
    this.retryAt = 0;
    this.streaming = false;
    this.worker = null;
    this.workerDisabled = false;
    this.transferFrames = typeof VideoFrame === "function";
    this.track = stream.getVideoTracks()[0];
    this.arrival = performance.now();
    this.lastCheck = this.arrival;
    this.maxGap = 0;
    this.lastDelivery = this.track.stats?.deliveredFrames;
    this.sourceFps = null;
    this.seq = 0;
    this.consumed = 0;
    this.stalled = false;
    this.closed = false;
    this.frame = null;
    this.reader = null;
    this.videoFrames = 0;
    this.slow = false;
    this.streak = 0;
    this.nextRead = 0;
    this.lastResult = null;
    this.cost = null;
    this.fps = 0;
    this.rateStart = this.arrival;
    this.rateSeq = 0;
    this.reconnects = 0;
    this.resetRefresh();
  }

  async start() {
    if (this.closed || this.track.readyState !== "live") return;
    if (typeof MediaStreamTrackProcessor !== "function") return this.fallback(false);
    let reader = null;
    try {
      const readable = new MediaStreamTrackProcessor({ track: this.track }).readable;
      if (!this.workerDisabled && performance.now() >= this.retryAt && typeof Worker === "function") {
        try {
          this.startWorker(readable);
          return;
        } catch (error) {
          this.stopWorker();
          this.workerDisabled = true;
          console.warn("[Portau] Stream transfer unavailable", error);
        }
      }
      reader = readable.getReader();
      this.reader = reader;
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (reader !== this.reader || done) {
          value?.close();
          break;
        }
        this.frame?.close();
        this.frame = value;
        this.arrived();
      }
    } catch (error) {
      if (!this.closed && reader === this.reader) console.warn("[Portau] Frame reader unavailable", error);
    }
    if (reader === this.reader) this.fallback();
  }

  startWorker(readable = null) {
    const worker = new Worker(new URL("./vision-worker.js", import.meta.url), { type: "module" });
    this.worker = worker;
    this.streaming = !!readable;
    this.workerCount = 0;
    this.local = null;
    worker.onerror = worker.onmessageerror = error => this.failWorker(worker, error);
    worker.onmessage = ({ data }) => {
      if (worker !== this.worker) return;
      if (data.ended || data.error) return this.failWorker(worker, data.error || "Reader ended");
      if (data.idle) return this.onIdle();
      const now = performance.now();
      const age = now - (data.time - performance.timeOrigin);
      if (data.ready) {
        if (this.track.muted || age >= STALL_MS || data.ready <= this.workerCount) return;
        const received = data.ready - this.workerCount;
        this.workerCount = data.ready;
        this.arrived(received, now - age);
        return;
      }
      if (!this.pending) return;
      const { resolve } = this.pending;
      this.pending = null;
      // The worker can replace the announced frame before the read command.
      // All earlier notifications precede this response on the same port.
      if (this.streaming) {
        if (data.count > this.workerCount) {
          this.seq += data.count - this.workerCount;
          this.workerCount = data.count;
          this.arrival = now - age;
        }
        this.consumed = this.seq;
      }
      this.drawMs = data.drawMs;
      this.inferMs = data.inferMs;
      this.failures = 0;
      resolve(this.track.muted || age >= STALL_MS ? null : data.sample);
    };
    worker.postMessage({ models: this.models, readable }, readable ? [readable] : []);
  }

  stopWorker() {
    this.worker?.terminate();
    this.worker = null;
    this.streaming = false;
    this.pending?.resolve(null);
    this.pending = null;
  }

  failWorker(worker, error) {
    if (this.closed || worker !== this.worker) return;
    console.warn("[Portau] Recognition worker failed", error);
    const streaming = this.streaming;
    this.stopWorker();
    if (!streaming) this.transferFrames = false;
    this.failures++;
    if (this.failures >= 2) this.retryAt = performance.now() + 5000;
    if (streaming) {
      this.reconnects++;
      this.stall();
      this.arrival = performance.now();
      this.resetRefresh();
      this.start();
    }
  }

  async recognize(input, settings) {
    if (this.pending) throw new Error("Recognition already running");
    const start = performance.now();
    if (!this.worker && typeof Worker === "function" && start >= this.retryAt) {
      try {
        this.startWorker();
      } catch (error) {
        this.stopWorker();
        this.retryAt = start + 5000;
        console.warn("[Portau] Worker unavailable", error);
      }
    }
    if (!this.worker) {
      const pixels = drawSourceRGBA(input);
      if (!pixels) return null;
      this.local ??= createRecognizer({ ...this.models, cards: { ...this.models.cards } });
      const drawn = performance.now();
      const sample = this.local({ ...pixels, ...settings });
      this.drawMs = drawn - start;
      this.inferMs = performance.now() - drawn;
      return sample;
    }
    let payload = settings;
    let transfer = [];
    if (!this.streaming) {
      // Even without transferable streams the backup video or direct
      // reader can often send one snapshot without reading pixels here.
      const time = performance.timeOrigin + start;
      let frame;
      if (this.transferFrames) {
        try {
          frame = this.usingVideo ? new VideoFrame(input) : input.clone();
        } catch {
          this.transferFrames = false;
        }
      }
      if (frame) {
        payload = { ...settings, time, frame };
        transfer = [frame];
      } else {
        const pixels = drawSourceRGBA(input);
        if (!pixels) return null;
        payload = { ...settings, ...pixels, time, drawMs: performance.now() - start };
        transfer = [pixels.rgba.buffer];
      }
    }
    return new Promise(resolve => {
      this.pending = { start, resolve };
      try {
        this.worker.postMessage(payload, transfer);
      } catch (error) {
        payload.frame?.close();
        this.failWorker(this.worker, error);
      }
    });
  }

  arrived(count = 1, at = performance.now()) {
    this.graceUntil = null;
    this.seq += count;
    this.silentProbes = 0;
    this.arrival = at;
    this.stalled = false;
    this.onFrame();
  }

  take() {
    if (this.closed || this.stalled || this.track.muted || this.track.readyState !== "live" ||
        this.seq === this.consumed || performance.now() < this.nextRead) return null;
    this.consumed = this.seq;
    return this.streaming ? this.worker : this.frame ?? this.video;
  }

  // Limit expensive readbacks under sustained load. Keep draining the
  // stream so that recovery always starts with the most recent frame.
  recordCost(start) {
    this.lastResult = performance.now();
    const elapsed = this.lastResult - start;
    this.cost = elapsed;
    const switchRate = this.slow ? elapsed < FRAME_MS * 0.65 : elapsed > FRAME_MS;
    this.streak = switchRate ? this.streak + 1 : 0;
    if (this.streak >= (this.slow ? 12 : 4)) {
      this.slow = !this.slow;
      this.streak = 0;
    }
    this.nextRead = this.slow ? start + 2 * FRAME_MS : 0;
  }

  releaseReader() {
    this.stopWorker();
    this.reader?.cancel().catch(() => {});
    this.reader = null;
    this.frame?.close();
    this.frame = null;
    this.consumed = this.seq;
  }

  fallback(interrupted = true) {
    if (this.closed || this.usingVideo || this.track.readyState !== "live") return;
    this.usingVideo = true;
    this.resetRefresh();
    this.releaseReader();
    if (interrupted) {
      this.reconnects++;
      this.stall();
    }
    this.bindVideo();
  }

  // Attaching the video to another document may reset its playback counters.
  bindVideo() {
    if (this.closed || !this.usingVideo) return;
    this.consumed = this.seq;
    this.arrival = performance.now();
    const video = this.video;
    if (video.srcObject !== this.stream) {
      video.srcObject = this.stream;
      const quality = video.getVideoPlaybackQuality();
      this.videoFrames = quality.totalVideoFrames - quality.droppedVideoFrames;
    }
    video.play().catch((error) => {
      if (!this.closed) console.warn("[Portau] Video playback interrupted", error);
    });
  }

  stall() {
    if (this.stalled) return;
    this.stalled = true;
    this.consumed = this.seq;
    this.onStall();
  }

  resetRefresh() {
    this.graceUntil = null;
    this.capture = null;
    this.refreshPending = null;
    this.silentProbes = 0;
    this.refreshAfter = 0;
  }

  recover() {
    if (!this.usingVideo) return this.fallback();
    // A hidden backup video can stop presenting frames even on a live track.
    // Rebuild the primary reader on the existing share instead of staying
    // permanently dependent on the video's playback counters.
    this.reconnects++;
    this.stall();
    this.stopWorker();
    this.video.srcObject = null;
    this.usingVideo = false;
    this.resetRefresh();
    this.arrival = performance.now();
    this.start();
  }

  // Ask the source for a refresh, but count only deliveries through our
  // normal reader. A grab may be the very same frame the reader receives.
  async requestRefresh(now) {
    if (this.refreshPending || now < this.refreshAfter) return;
    const request = {};
    this.refreshPending = request;
    this.refreshAfter = now + 150;
    try {
      if (typeof this.track.requestFrame === "function") {
        this.track.requestFrame();
      } else if (typeof ImageCapture === "function") {
        this.capture ??= new ImageCapture(this.track);
        const seq = this.seq;
        const bitmap = await this.capture.grabFrame();
        bitmap.close();
        // Give the active channel time to deliver that same frame first.
        if (this.refreshPending === request && this.seq === seq) {
          this.silentProbes++;
        }
      }
    } catch (error) {
      if (this.refreshPending !== request) return;
      if (!this.refreshFailed) console.warn("[Portau] Frame refresh unavailable", error);
      this.refreshFailed = true;
      this.refreshAfter = performance.now() + 2000;
    } finally {
      if (this.refreshPending === request) this.refreshPending = null;
    }
  }

  check(confirming = false) {
    if (this.closed || this.track.readyState !== "live") return;
    const now = performance.now();
    const gap = now - this.lastCheck;
    this.lastCheck = now;
    this.maxGap = Math.max(this.maxGap, gap);
    if (this.pending && now - this.pending.start >= 2000) {
      if (gap >= 500) this.pending.graceUntil ??= now + 150;
      if (now >= (this.pending.graceUntil ?? 0)) this.failWorker(this.worker, "Recognition timed out");
      return;
    }
    if (now - this.rateStart >= 1000) {
      const scale = 1000 / (now - this.rateStart);
      const delivered = this.track.stats?.deliveredFrames;
      if (delivered != null && this.lastDelivery != null) {
        this.sourceFps = Math.round((delivered - this.lastDelivery) * scale);
      }
      this.lastDelivery = delivered;
      this.fps = Math.round((this.seq - this.rateSeq) * scale);
      this.rateStart = now;
      this.rateSeq = this.seq;
    }
    if (this.track.muted) {
      // Both channels use this same track. Probe it without churning readers.
      if (now - this.arrival >= STALL_MS && now >= this.refreshAfter) {
        this.requestRefresh(now);
        this.refreshAfter = now + STALL_MS;
      }
      return;
    }
    // requestVideoFrameCallback can stop after leaving PiP even though the
    // video is still decoding. Count actual frames, never timer ticks.
    if (this.usingVideo && this.video.readyState >= 2) {
      const quality = this.video.getVideoPlaybackQuality();
      const frames = quality.totalVideoFrames - quality.droppedVideoFrames;
      if (frames > 0 && frames !== this.videoFrames) {
        this.videoFrames = frames;
        this.arrived();
      }
    }
    const idle = now - this.arrival;
    // Give in-flight inference its own watchdog. One successful grab can
    // race the reader, especially when the foreground game saturates the GPU.
    if (this.streaming && this.pending) return;
    if (idle >= STALL_MS || (idle >= 900 && this.silentProbes >= 2)) {
      // A delayed interval can beat the first queued frame on resume.
      // Grant one short grace period, never extend it on repeated late ticks.
      if (!this.usingVideo && gap >= 500 && this.graceUntil == null) this.graceUntil = now + 150;
      if (this.graceUntil == null || now >= this.graceUntil) this.recover();
    } else if (idle >= (confirming ? 150 : 600)) {
      this.requestRefresh(now);
    }
  }

  close() {
    this.closed = true;
    this.resetRefresh();
    this.releaseReader();
    if (this.video.srcObject === this.stream) this.video.srcObject = null;
  }
}
