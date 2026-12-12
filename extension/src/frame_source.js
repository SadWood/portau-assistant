export const CAPTURE_FPS = 20;
const FRAME_MS = 1000 / CAPTURE_FPS;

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
    this.refreshAfter = 0;
    this.refreshPending = false;
  }

  async start() {
    if (typeof MediaStreamTrackProcessor !== "function") return this.fallback(false);
    try {
      const reader = new MediaStreamTrackProcessor({ track: this.track }).readable.getReader();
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
      if (!this.closed && !this.usingVideo) console.warn("[Portau] Frame reader unavailable", error);
    }
    this.fallback();
  }

  arrived() {
    this.seq++;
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
    this.releaseReader();
    if (interrupted) this.stall();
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

  // Ask the source for a refresh, but count only deliveries through our
  // normal reader. A grab may be the very same frame the reader receives.
  async requestRefresh(now) {
    if (this.refreshPending || now < this.refreshAfter) return;
    this.refreshPending = true;
    this.refreshAfter = now + 150;
    try {
      if (typeof this.track.requestFrame === "function") {
        this.track.requestFrame();
      } else if (typeof ImageCapture === "function") {
        this.capture ??= new ImageCapture(this.track);
        const bitmap = await this.capture.grabFrame();
        bitmap.close();
      }
    } catch (error) {
      if (!this.closed && !this.refreshFailed) console.warn("[Portau] Frame refresh unavailable", error);
      this.refreshFailed = true;
      this.refreshAfter = performance.now() + 2000;
    } finally {
      this.refreshPending = false;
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
    if (idle >= 4000) {
      if (!this.usingVideo) this.fallback();
      else {
        this.stall();
        // Playback can freeze in the background with paused === false.
        // Reattach the existing shared track, without requesting permission again.
        this.video.srcObject = null;
        this.bindVideo();
      }
    } else if (idle >= (confirming ? 150 : 600)) {
      this.requestRefresh(now);
    }
  }

  close() {
    this.closed = true;
    this.releaseReader();
    if (this.video.srcObject === this.stream) this.video.srcObject = null;
  }
}
