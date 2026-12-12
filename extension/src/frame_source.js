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
    const elapsed = performance.now() - start;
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

  check() {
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
    if (performance.now() - this.arrival >= 4000) {
      if (!this.usingVideo) this.fallback();
      else {
        this.stall();
        // Playback can freeze in the background with paused === false.
        // Reattach the existing shared track, without requesting permission again.
        this.video.srcObject = null;
        this.bindVideo();
      }
    }
  }

  close() {
    this.closed = true;
    this.releaseReader();
    if (this.video.srcObject === this.stream) this.video.srcObject = null;
  }
}
