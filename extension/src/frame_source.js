export const CAPTURE_FPS = 20;
const FRAME_MS = 1000 / CAPTURE_FPS;
const STALL_MS = 1200;

// Keep only the newest frame while recognition runs or the editor is open.
export class FrameSource {
  constructor(stream, video, onFrame, onStall) {
    this.stream = stream;
    this.video = video;
    this.onFrame = onFrame;
    this.onStall = onStall;
    this.track = stream.getVideoTracks()[0];
    this.arrival = performance.now();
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
      reader = new MediaStreamTrackProcessor({ track: this.track }).readable.getReader();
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

  arrived() {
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
    if (this.closed || this.track.muted || this.track.readyState !== "live") return;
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
    const now = performance.now();
    if (now - this.rateStart >= 1000) {
      this.fps = Math.round((this.seq - this.rateSeq) * 1000 / (now - this.rateStart));
      this.rateStart = now;
      this.rateSeq = this.seq;
    }
    const idle = now - this.arrival;
    if (idle >= STALL_MS || (this.deliveryDeadline !== null && now >= this.deliveryDeadline)) {
      this.recover();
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
