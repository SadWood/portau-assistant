import { DealerRouteTracker, decodeRouteShard, routeFrame } from "./dealer_routes.js";
import { openingStarter } from "./opening_lab.js";
import { actionText, dealerRouteCopy } from "./i18n.js";

// Literal extension-local URLs keep every shipped network entry auditable.
const bundled = [
  () => fetch("assets/dealer_routes/1.bin.gz"),
  () => fetch("assets/dealer_routes/2.bin.gz"),
  () => fetch("assets/dealer_routes/3.bin.gz"),
  () => fetch("assets/dealer_routes/4.bin.gz"),
  () => fetch("assets/dealer_routes/5.bin.gz"),
  () => fetch("assets/dealer_routes/6.bin.gz"),
  () => fetch("assets/dealer_routes/7.bin.gz"),
  () => fetch("assets/dealer_routes/8.bin.gz"),
  () => fetch("assets/dealer_routes/9.bin.gz"),
  () => fetch("assets/dealer_routes/10.bin.gz"),
  () => fetch("assets/dealer_routes/11.bin.gz"),
  () => fetch("assets/dealer_routes/12.bin.gz"),
  () => fetch("assets/dealer_routes/13.bin.gz"),
];
export async function loadRouteShard(starter) {
  if (!Number.isInteger(starter) || !bundled[starter]) throw new Error("Wrong dealer opening");
  const response = await bundled[starter]();
  if (!response.ok || !response.body) throw new Error("Could not load dealer route");
  const data = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  return decodeRouteShard(data, starter);
}

export function setupDealerRoutePanel({ getNode, getLang, getFrame, allowAction = () => true, onChange = () => {}, load = loadRouteShard }) {
  const tracker = new DealerRouteTracker();
  const panel = getNode("dealer-route-panel"), start = getNode("dealer-route-start"), stop = getNode("dealer-route-stop");
  const statusNode = getNode("dealer-route-status");
  let enabled = true, held = false, stopped = false, detailOpen = false, buffered = [], autoAttempted = false, progressed = false;
  function canResume() {
    return enabled && stopped && tracker.status === "tracking";
  }
  function paint() {
    const lang = getLang(), t = dealerRouteCopy(lang);
    const frame = enabled ? getFrame() : null;
    const starter = openingStarter(frame);
    const resumable = canResume();
    if (resumable) {
      start.textContent = t.resumeShort;
      start.title = t.resume;
    } else {
      start.textContent = starter >= 0 ? (frame.turn === 0 ? t.startFirst : t.startSecond) : t.startShort;
      start.title = starter >= 0 ? (frame.turn === 0 ? t.startFirstTitle : t.startSecondTitle) : t.start;
    }
    stop.textContent = t.stopShort;
    stop.title = t.stop;
    start.disabled = !enabled || tracker.status === "loading" || (!resumable && starter < 0);
    start.hidden = tracker.status === "tracking" && !stopped;
    stop.disabled = tracker.status === "idle" || stopped;
    stop.hidden = tracker.status === "idle" || stopped;
    const rec = current();
    const detail = resumable
      ? t.stopped
      : rec
        ? (rec.confirmed ? t.confirmed : t.provisional) + actionText(rec.action, lang) + (rec.scores ? "\n" + t.result(...rec.scores) : "")
        : t[held ? "held" : tracker.status];
    let pillText = t.pillIdle;
    let pillCls = "is-idle";
    if (resumable) {
      pillText = t.pillStopped;
      pillCls = "is-idle";
    } else if (held) {
      pillText = t.pillHeld;
      pillCls = "is-loading";
    } else if (tracker.status === "loading") {
      pillText = t.pillLoading;
      pillCls = "is-loading";
    } else if (rec) {
      pillText = rec.confirmed ? t.pillConfirmed : t.pillProvisional;
      pillCls = rec.confirmed ? "is-locked" : "is-provisional";
    } else if (tracker.status === "tracking") {
      pillText = t.pillTracking;
      pillCls = "is-provisional";
    } else if (["nomatch", "conflict", "error"].includes(tracker.status)) {
      pillText = t.pillFallback;
      pillCls = "is-fallback";
    }
    const statusEl = getNode("dealer-route-status");
    statusEl.textContent = pillText;
    statusEl.title = detail ?? "";
    statusEl.className = `pill pill-route pill-btn ${pillCls}`;
    const expanded = Boolean(enabled && detailOpen && detail);
    statusEl.setAttribute?.("aria-expanded", String(expanded));
    const detailEl = getNode("dealer-route-detail");
    if (detailEl) {
      detailEl.textContent = detail ?? "";
      detailEl.hidden = !expanded;
    }
  }
  function current() {
    const rec = enabled && !held && !stopped ? tracker.recommendation() : null;
    return rec && allowAction(rec.action) ? rec : null;
  }
  function clearRoute() { tracker.reset(); buffered = []; held = false; stopped = false; paint(); }
  function reset() { autoAttempted = false; progressed = false; clearRoute(); }
  function observe(reading, meta, { auto = false } = {}) {
    if (!enabled) return;
    const p = routeFrame(reading, meta);
    if (!p) { held = true; paint(); return; }
    if (openingStarter(p) < 0) progressed = true;
    if (auto && !autoAttempted && !progressed) return begin(p);
    held = false;
    if (tracker.status === "loading") {
      if (buffered.length >= 16) { clearRoute(); return; }
      buffered.push(p);
    } else tracker.observe(p);
    paint();
  }
  async function begin(p) {
    if (!enabled || tracker.status === "loading") return;
    if (progressed || openingStarter(p) < 0) {
      if (tracker.status === "idle") { tracker.status = "need"; paint(); }
      return;
    }
    autoAttempted = true;
    clearRoute();
    const pending = tracker.start(p, load), ticket = tracker.ticket;
    paint();
    try {
      if (await pending && tracker.ticket === ticket) {
        for (const item of buffered) tracker.observe(item);
        buffered = [];
      }
    } catch { if (tracker.ticket === ticket) tracker.status = "error"; }
    paint();
    if (tracker.ticket === ticket) onChange();
  }
  statusNode?.addEventListener("click", () => {
    detailOpen = !detailOpen;
    paint();
  });
  start.addEventListener("click", () => {
    if (canResume()) {
      stopped = false;
      paint();
      onChange();
      return;
    }
    const pending = begin(getFrame());
    if (tracker.status === "loading") onChange();
    return pending;
  });
  stop.addEventListener("click", () => {
    autoAttempted = true;
    if (tracker.status === "tracking") {
      stopped = true;
      held = false;
      paint();
    } else {
      clearRoute();
    }
    onChange();
  });
  paint();
  return {
    paint,
    reset,
    observe,
    current,
    loading: () => tracker.status === "loading",
    hold() { held = true; paint(); },
    setEnabled(value) {
      enabled = value;
      panel.hidden = !value;
      clearRoute();
    },
  };
}
