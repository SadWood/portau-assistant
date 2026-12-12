export const CAPTURE_FPS = 20;
const FRAME_MS = 1000 / CAPTURE_FPS;
const STALL_MS = 1200;

// Keep only the newest frame while recognition runs or the editor is open.
export class FrameSource {
  constructor(stream, video, onFrame, onStall, onIdle = () => this.check()) {
    this.stream = stream;
    this.video = video;
    this.onFrame = onFrame;
    this.onStall = onStall;
    this.onIdle = onIdle;
    this.worker = null;
    this.workerDisabled = false;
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
      if (!this.workerDisabled && typeof Worker === "function") {
        try {
          this.startWorker(readable);
          return;
        } catch (error) {
          this.worker?.terminate();
          this.worker = null;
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

  startWorker(readable) {
    const worker = new Worker(new URL("./capture-worker.js", import.meta.url), { type: "module" });
    this.worker = worker;
    const retryDirect = () => {
      if (worker !== this.worker) return;
      this.workerDisabled = true;
      this.releaseReader();
      this.arrival = performance.now();
      this.resetRefresh();
      this.start();
    };
    worker.onerror = worker.onmessageerror = retryDirect;
    worker.onmessage = ({ data }) => {
      const { frame, time } = data;
      if (worker !== this.worker) return frame?.close();
      if (data.ended) return retryDirect();
      if (data.idle) return this.onIdle();
      worker.postMessage("ack");
      // Worker and UI have different time origins. Never vote on a frame
      // that spent a long time in the UI task queue.
      if (this.track.muted || performance.timeOrigin + performance.now() - time > 400) {
        frame.close();
        return;
      }
      this.frame?.close();
      this.frame = frame;
      this.arrived();
    };
    worker.postMessage({ readable }, [readable]);
  }

  arrived() {
    this.graceUntil = null;
    this.seq++;
    this.deliveryDeadline = null;
    this.arrival = performance.now();
    this.stalled = false;
    this.onFrame();
  }

  take() {
    if (this.closed || this.stalled || this.track.muted || this.track.readyState !== "live" ||
        this.seq === this.consumed || performance.now() < this.nextRead) return null;
    this.consumed = this.seq;
    return this.frame ?? this.video;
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
    this.worker?.terminate();
    this.worker = null;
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
    this.deliveryDeadline = null;
    this.refreshAfter = 0;
  }

  recover() {
    if (!this.usingVideo) return this.fallback();
    // A hidden backup video can stop presenting frames even on a live track.
    // Rebuild the primary reader on the existing share instead of staying
    // permanently dependent on the video's playback counters.
    this.reconnects++;
    this.stall();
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
          this.deliveryDeadline ??= performance.now() + 150;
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
    if (idle >= STALL_MS || (this.deliveryDeadline !== null && now >= this.deliveryDeadline)) {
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
