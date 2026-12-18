import { setupDealerRoutePanel } from "./src/dealer_route_panel.js";
import { routeFrame } from "./src/dealer_routes.js";
import { RANKS } from "./src/geometry.js";
import { loadFloat16Model } from "./src/cnn.js";
import { createSearch } from "./src/async_search.js";
import { CAPTURE_FPS, FrameSource } from "./src/frame_source.js";
import { fuseDetailedReadings } from "./src/recognizer.js";
import {
  MatchStateMachine,
  JOKER_CONFIRM_FRAMES,
  matchesAdvice,
  shouldRetireAdvice,
  slotPoints,
  canScoreReading,
  validateConservationIssue,
  hasKnownConflict,
  canConfirmPair,
  needsMoreMeta,
  slotsToRecheck,
  describeWaitSlots,
  fuseVisualLockedSlots,
  fuseMetaReadings,
  recoverSameMatchBoardRanks,
  recoverSameMatchHandRanks,
  resolveMetaScoresWithPrior,
} from "./src/state_machine.js";
import {
  PortauPosition,
  explainSearchRecommendation,
  visibleAlternativeOptions,
} from "./src/search_engine.js";
import { MatchRecorder } from "./src/recorder.js";
import {
  t as tr,
  msg,
  resolve,
  getLang,
  setLang,
  initLang,
  onLangChange,
  applyStatic,
  actionText,
  voiceText,
  reasonText,
  tileLabel,
  cardName,
} from "./src/i18n.js";

const activeWindow = () => (pipWindow && !pipWindow.closed ? pipWindow : window);
const $ = (id) =>
  document.getElementById(id) ||
  (pipWindow && !pipWindow.closed ? pipWindow.document.getElementById(id) : null);

let models = null;
const search = createSearch();
let pendingAdvice = null;
let strategyMode = "houseBook";
let dealerRoutes;
let certifiedDealerFrame = false;

function holdDealerFrame() {
  certifiedDealerFrame = false;
  dealerRoutes?.hold();
}

function refreshDealerAdvice() {
  cachedTurnAdvice = null;
  const reading = acceptedRead, meta = acceptedMeta;
  if (strategyMode !== "houseBook" || !certifiedDealerFrame || automaticInvalid ||
      isPaused || editingScoreSide !== null || activePickerTarget !== null ||
      meta?.turn !== "ours" || !routeFrame(reading, meta) || !reading.board.includes(".")) return;
  void evaluateAndRender({ reading, ours: meta.ourScore, theirs: meta.theirScore, locked: getActiveLockedSet() });
}


function cancelSearch() {
  pendingAdvice = null;
  search.cancel();
}

let mediaStream = null;
let source = null;
let revision = 0;
let samples = [];
let resetCache = true;
let recheck = [];
let nextRecheck = null;
let lastConfirmed = null;
let consecutiveOutOfGame = 0;
let scoreAheadWaits = 0;
let isPolling = false;
let isPaused = false;
let stopPolling = null;
let pipWindow = null;
let isCompactMode = false;
let lastConnector = null;

function invalidateSamples() {
  cancelSearch();
  revision++;
  nextRecheck = null;
  scoreAheadWaits = 0;
  samples = [];
  recheck = [];
  resetCache = true;
}

// Withdrawing an obsolete tip is not a new match or an accepted reading.
// Preserve both the last committed position and the samples collected so far.
function withdrawAdvice() {
  if (latchedAdvice?.topOption && !latchedAdvice.bookAdvice) {
    cachedTurnAdvice = { ...latchedAdvice, heldUntil: undefined };
  }
  holdDealerFrame();
  cancelSearch();
  nextRecheck = performance.now() + 600;
  latchedAdvice = null;
  window.speechSynthesis?.cancel();
  const title = msg("status.confirming");
  setStatus(title);
  renderVisualBoard({ bannerBadge: msg("banner.pending.badge"), bannerTitle: title });
}

function updateDiagnostics() {
  const line = $("live-diagnostics");
  if (line.hidden) return;
  const now = performance.now();
  const age = (time) => time == null ? "--" : ((now - time) / 1000).toFixed(1);
  const text = tr("status.diagnostics", {
    channel: source ? tr(source.track.muted ? "status.muted" : source.usingVideo ? "status.video" : source.streaming ? "status.worker" : "status.reader") : "--",
    retries: source?.reconnects ?? 0,
    fps: source?.fps ?? 0,
    incoming: source?.sourceFps ?? "--",
    gap: Math.round(source?.maxGap ?? 0),
    cost: source?.cost == null ? "--" : Math.round(source.cost),
    draw: source?.drawMs == null ? "--" : Math.round(source.drawMs),
    infer: source?.inferMs == null ? "--" : Math.round(source.inferMs),
    search: !source || search.cost == null ? "--" : Math.round(search.cost),
    result: age(source?.lastResult),
    confirmed: age(lastConfirmed),
  });
  if (line.textContent !== text) line.textContent = text;
}

function showUnavailable(spec) {
  holdDealerFrame();
  invalidateSamples();
  automaticInvalid = true;
  latchedAdvice = null;
  lastSpokenSig = null;
  window.speechSynthesis?.cancel();
  setStatus(spec);
  renderVisualBoard({ reading: lastReading, bannerTitle: spec });
}

function checkCapture() {
  if (!source || isPaused) return;
  search.checkTimeout();
  source.check(samples.length > 0 || nextRecheck !== null);
  updateDiagnostics();
  if (editingScoreSide !== null || activePickerTarget !== null) return;
  const now = performance.now();
  if ((pendingAdvice || latchedAdvice || (strategyMode === "houseBook" && certifiedDealerFrame)) && (now >= (latchedAdvice?.heldUntil ?? Infinity) ||
      (source.lastResult !== null && now - source.lastResult >= 1200))) {
    withdrawAdvice();
    resetCache = true;
  }
  if (nextRecheck !== null && now >= nextRecheck) {
    // Frames may be arriving without a confirmed move. Recheck the entire
    // layout without resetting the votes or confusing a static hand with a stall.
    resetCache = true;
    nextRecheck = now + 600;
  }
  pollOnce();
}

function clearPollLoop() {
  stopPolling?.();
  stopPolling = null;
}

function startPollLoop() {
  clearPollLoop();
  if (!mediaStream) return;
  const owner = activeWindow();
  const period = 1000 / CAPTURE_FPS;
  let lastCheck = performance.now();
  const tick = () => {
    lastCheck = performance.now();
    checkCapture();
  };
  const timer = owner.setInterval(tick, period);
  // A visible PiP may keep painting while timer callbacks are delayed.
  // Only cover missed checks. FrameSource still supplies each frame once.
  let paint = null;
  function onPaint() {
    if (paint === null) return;
    paint = owner.requestAnimationFrame(onPaint);
    if (performance.now() - lastCheck >= 2 * period) tick();
  }
  if (owner !== window) paint = owner.requestAnimationFrame(onPaint);
  stopPolling = () => {
    owner.clearInterval(timer);
    if (paint !== null) owner.cancelAnimationFrame(paint);
    paint = null;
  };
}

const stateMachine = new MatchStateMachine();
const recorder = new MatchRecorder();

// ---- language & deferred text ----
// Anything the player reads is kept as a "spec" (plain string, {key, params} or function) and
// resolved at render time, so switching language re-renders the status bar and hero card.
let statusSpec = null;
let lastBoardArgs = null;
let boundDirName = null;

function setStatus(spec) {
  statusSpec = spec;
  renderStatus();
}

function renderStatus() {
  const el = $("status-bar");
  if (el) el.textContent = resolve(statusSpec);
}

/** Sets text from a dictionary key and remembers the key so a language switch can re-apply it. */
function bindText(id, key, params = {}) {
  const el = $(id);
  if (!el) return;
  el.dataset.i18n = key;
  el.dataset.i18nParams = JSON.stringify(params);
  el.textContent = tr(key, params);
}

function applyAllStatic() {
  const lang = getLang();
  const docs = [document];
  if (pipWindow && !pipWindow.closed) docs.push(pipWindow.document);
  for (const doc of docs) {
    doc.documentElement.lang = lang === "zh-CN" ? "zh-CN" : "en";
    applyStatic(doc, lang);
  }
  document.title = tr("app.title");
  for (const span of document.querySelectorAll("#btn-lang [data-lang]")) {
    span.classList.toggle("is-active", span.dataset.lang === lang);
  }
}

function onLanguageChanged() {
  closeCardPopover();
  applyAllStatic();
  renderStatus();
  dealerRoutes?.paint();
  renderModeHint();
  updateDiagnostics();
  renderVisualBoard(lastBoardArgs ?? {});
  renderRecordsList();
}

const sideName = (zone) => msg(zone === "ours" ? "side.ours" : "side.theirs");

let acceptedRead = null;
let acceptedMeta = null;
let automaticInvalid = false;
let lastReading = null;
let manualOverrideActive = false;
let manualGuardRawSig = null;
let lastRawCameraSig = null;
let latchedAdvice = null;
let cachedTurnAdvice = null;
let lastHandledSettlementSig = null;
let lastSettlementBanner = null;
let lastSpokenSig = null;
let boundDirHandle = null;
let activePickerTarget = null;
let editingScoreSide = null;
let modeHintMode = null;
let clearConfirmTimer = null;
let clearConfirmCount = null;

function renderModeHint() {
  const box = $("mode-hint");
  if (!box) return;
  if (!modeHintMode) {
    box.classList.add("hidden");
    return;
  }
  const modeText = tr(modeHintMode === "yield" ? "sw.yield" : "strategy.player");
  const textEl = $("mode-hint-text");
  if (textEl) textEl.textContent = tr("hint.houseDetected", { mode: modeText });
  bindText("btn-switch-dealer", "hint.switchDealer");
  box.classList.remove("hidden");
}

function maybeShowHouseModeHint(opponentName) {
  if (opponentName === "house" && strategyMode !== "houseBook") {
    modeHintMode = strategyMode;
    renderModeHint();
  }
}

function hideModeHint() {
  modeHintMode = null;
  renderModeHint();
}

function resetClearConfirm() {
  if (clearConfirmTimer !== null) {
    clearTimeout(clearConfirmTimer);
    clearConfirmTimer = null;
  }
  clearConfirmCount = null;
  const btn = $("btn-clear-records");
  if (btn) {
    btn.classList.remove("is-danger");
    bindText("btn-clear-records", "records.clear");
  }
}

const UI_PREFS_KEY = "portau_ui_prefs_v1";
const STRATEGY_MODE_KEY = "portau_strategy_mode_v1";
const DEFAULT_UI_PREFS = { voice: false, autorecord: true, diagnostics: false, compact: false };

async function loadUiPrefs() {
  try {
    let raw = null;
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      const res = await chrome.storage.local.get([UI_PREFS_KEY]);
      raw = res?.[UI_PREFS_KEY] ?? null;
    } else {
      raw = JSON.parse(localStorage.getItem(UI_PREFS_KEY) || "null");
    }
    if (!raw || typeof raw !== "object") return { ...DEFAULT_UI_PREFS };
    return {
      voice: typeof raw.voice === "boolean" ? raw.voice : DEFAULT_UI_PREFS.voice,
      autorecord: typeof raw.autorecord === "boolean" ? raw.autorecord : DEFAULT_UI_PREFS.autorecord,
      diagnostics: typeof raw.diagnostics === "boolean" ? raw.diagnostics : DEFAULT_UI_PREFS.diagnostics,
      compact: typeof raw.compact === "boolean" ? raw.compact : DEFAULT_UI_PREFS.compact,
    };
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

function saveUiPrefs() {
  const prefs = {
    voice: Boolean($("chk-voice")?.checked),
    autorecord: Boolean($("chk-autorecord")?.checked),
    diagnostics: Boolean($("chk-diagnostics")?.checked),
    compact: Boolean(isCompactMode),
  };
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      Promise.resolve(chrome.storage.local.set({ [UI_PREFS_KEY]: prefs })).catch(() => {});
    } else {
      localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
    }
  } catch {}
}

async function loadStrategyModePref() {
  try {
    let saved = null;
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      const res = await chrome.storage.local.get([STRATEGY_MODE_KEY]);
      saved = res?.[STRATEGY_MODE_KEY] ?? null;
    } else {
      saved = localStorage.getItem(STRATEGY_MODE_KEY);
    }
    return saved === "houseBook" || saved === "player" ? saved : "houseBook";
  } catch {
    return "houseBook";
  }
}

function saveStrategyModePref(mode) {
  if (mode !== "houseBook" && mode !== "player") return;
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      Promise.resolve(chrome.storage.local.set({ [STRATEGY_MODE_KEY]: mode })).catch(() => {});
    } else {
      localStorage.setItem(STRATEGY_MODE_KEY, mode);
    }
  } catch {}
}

const handOptions = ["?", ...RANKS, "Joker"];
const STORAGE_KEY = "portau_saved_matches_v1";
const COMPACT_PIP_INNER_WIDTH = 408;
const FULL_PIP_INNER_WIDTH = 668;
const COMPACT_MIN_INNER_HEIGHT = 142;
const FULL_MIN_INNER_HEIGHT = 486;
let lastPipChrome = { width: 16, height: 44 };

function copyStylesToPip(pipDoc) {
  for (const sheet of document.styleSheets) {
    try {
      const rules = [...sheet.cssRules].map((r) => r.cssText).join("\n");
      if (rules) {
        const style = pipDoc.createElement("style");
        style.dataset.pipSync = "1";
        style.textContent = rules;
        pipDoc.head.appendChild(style);
      }
    } catch {}
    if (sheet.href) {
      const link = pipDoc.createElement("link");
      link.rel = "stylesheet";
      link.href = sheet.href;
      pipDoc.head.appendChild(link);
    }
  }
}

function readPipChrome(pip) {
  if (!pip || pip.closed) return { ...lastPipChrome };
  try {
    const dw = pip.outerWidth - pip.innerWidth;
    const dh = pip.outerHeight - pip.innerHeight;
    if (Number.isFinite(dw) && Number.isFinite(dh) && dw >= 0 && dw <= 64 && dh >= 24 && dh <= 120) {
      lastPipChrome = { width: dw, height: dh };
    }
  } catch {}
  return { ...lastPipChrome };
}

function measureStageInnerSize(compact) {
  const targetW = compact ? COMPACT_PIP_INNER_WIDTH : FULL_PIP_INNER_WIDTH;
  const minH = compact ? COMPACT_MIN_INNER_HEIGHT : FULL_MIN_INNER_HEIGHT;
  const stage = $("board-stage");
  if (!stage) return { width: targetW, height: minH };

  const padX = compact ? 16 : 20;
  const padY = compact ? 12 : 16;
  const wasCompact = stage.classList.contains("is-compact");
  const prevWidth = stage.style.width;
  const prevMaxWidth = stage.style.maxWidth;
  const prevBoxSizing = stage.style.boxSizing;

  let stageH = 0;
  try {
    stage.classList.toggle("is-compact", Boolean(compact));
    stage.style.boxSizing = "border-box";
    stage.style.width = `${targetW - padX}px`;
    stage.style.maxWidth = `${targetW - padX}px`;
    stageH = Math.ceil(stage.getBoundingClientRect().height);
  } finally {
    stage.classList.toggle("is-compact", wasCompact);
    stage.style.width = prevWidth;
    stage.style.maxWidth = prevMaxWidth;
    stage.style.boxSizing = prevBoxSizing;
  }

  return {
    width: targetW,
    height: Math.max(minH, stageH + padY + 8),
  };
}

function syncPipWindowSize() {
  if (!pipWindow || pipWindow.closed) return;
  const inner = measureStageInnerSize(isCompactMode);
  const chrome = readPipChrome(pipWindow);
  try {
    pipWindow.resizeTo(inner.width + chrome.width, inner.height + chrome.height);
  } catch {}
}

function sameReading(a, b) {
  if (!a || !b) return false;
  return (
    a.board.every((v, i) => v === b.board[i]) &&
    a.ours.every((v, i) => v === b.ours[i]) &&
    a.theirs.every((v, i) => v === b.theirs[i])
  );
}

function rawSigOf(reading, meta, locks) {
  if (!reading || !meta) return "";
  return `${reading.board.join(",")}|${reading.ours.join(",")}|${reading.theirs.join(",")}|${meta.inGame ? 1 : 0}:${meta.ourScore ?? "?"}:${meta.theirScore ?? "?"}:${meta.turn}|${[...locks].sort().join(",")}`;
}

function computeSoftFollowDecision(conflict, fusedReading, previous) {
  if (conflict) return "wait";
  if (!canScoreReading(fusedReading) || fusedReading.theirs.includes("?")) return "wait";
  if (previous && sameReading(previous, fusedReading)) return "unchanged";
  return "update";
}

function canHoldHoverLatch(reading, meta) {
  if (!latchedAdvice || !matchesAdvice(latchedAdvice, reading, meta)) return false;
  latchedAdvice.heldUntil ??= performance.now() + 1200;
  return performance.now() < latchedAdvice.heldUntil;
}

function addsLocks(locks, meta) {
  return meta.turn === "ours" && [...locks].some((slot) => !stateMachine.lockedSlots.has(slot));
}

function maybeSpeakPrompt(voicePrompt, sig, force = false) {
  if (!voicePrompt) return;
  const chk = $("chk-voice");
  if (!chk || !chk.checked) return;
  if (!force && sig === lastSpokenSig) return;
  if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") return;
  try {
    const synthesis = window.speechSynthesis;
    const lang = tr("voice.lang").toLowerCase();
    const language = lang.split("-")[0];
    const localVoices = synthesis.getVoices().filter((voice) => voice.localService === true);
    const voice = localVoices.find((voice) => voice.lang.toLowerCase() === lang)
      ?? localVoices.find((voice) => voice.lang.toLowerCase().split("-")[0] === language);
    if (!voice) return;
    synthesis.cancel();
    const utter = new SpeechSynthesisUtterance(voicePrompt);
    utter.lang = voice.lang;
    utter.voice = voice;
    utter.rate = 1.08;
    synthesis.speak(utter);
    lastSpokenSig = sig;
  } catch {}
}

function loadSavedMatches() {
  return new Promise((resolve, reject) => {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        const error = chrome.runtime?.lastError;
        if (error) reject(new Error(error.message));
        else resolve(res[STORAGE_KEY] ?? []);
      });
    } else {
      try {
        resolve(JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"));
      } catch {
        resolve([]);
      }
    }
  });
}

function storeSavedMatches(items) {
  const capped = items.slice(0, 40);
  return new Promise((resolve, reject) => {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      chrome.storage.local.set({ [STORAGE_KEY]: capped }, () => {
        const error = chrome.runtime?.lastError;
        if (error) reject(new Error(error.message));
        else resolve();
      });
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(capped));
      resolve();
    }
  });
}

function downloadFile(filename, content, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function syncReportToBoundDir(built, allowPrompt = false) {
  if (!boundDirHandle) return null;
  try {
    let perm = "granted";
    if (typeof boundDirHandle.queryPermission === "function") {
      perm = await boundDirHandle.queryPermission({ mode: "readwrite" });
      if (perm !== "granted" && allowPrompt && typeof boundDirHandle.requestPermission === "function") {
        perm = await boundDirHandle.requestPermission({ mode: "readwrite" });
      }
    }
    if (perm !== "granted") return null;

    const writeOne = async (filename, text) => {
      const fh = await boundDirHandle.getFileHandle(filename, { create: true });
      const writable = await fh.createWritable();
      await writable.write(text);
      await writable.close();
    };
    await Promise.all([
      writeOne(`${built.stem}.md`, built.markdownText),
      writeOne(`${built.stem}.json`, built.jsonText),
    ]);
    return boundDirHandle.name || "folder";
  } catch (err) {
    console.warn("[Portau] Writing to the linked folder failed; reviews stay in browser storage:", err);
    return null;
  }
}

async function bindLocalDirectory() {
  if (typeof window.showDirectoryPicker !== "function") return;
  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    boundDirHandle = handle;
    boundDirName = handle.name;
    const btn = $("btn-bind-dir");
    if (btn) {
      bindText("btn-bind-dir", "btn.bindDirBound", { name: handle.name });
      btn.dataset.i18nTitle = "btn.bindDirBoundTitle";
      btn.title = tr("btn.bindDirBoundTitle", { name: handle.name });
      btn.classList.add("is-bound");
    }
    if ($("records-heading")) bindText("records-heading", "records.headingDir", { name: handle.name });
    setStatus(msg("status.dirBound", { name: handle.name }));
    await renderRecordsList();
  } catch (err) {
    if (err?.name !== "AbortError") {
      setStatus(msg("status.dirFail", { err: err?.message ?? String(err) }));
    }
  }
}

let reportWrites = Promise.resolve();
function queueReportWrite(operation) {
  const write = reportWrites.then(operation);
  // The caller handles the error. Keep the queue usable for the next save.
  reportWrites = write.catch(() => {});
  return write;
}

async function persistMatchReport(trigger, note = null, settlement = null, closing = false) {
  // Snapshot before the first await. Stopping capture can start a new game
  // while the previous storage read is still pending.
  if (trigger === "manual") settlement ??= recorder.settlement;
  const priorSaved = recorder.hasAutoSavedCurrentMatch;
  const built = recorder.buildReport({ trigger, settlement, note, lang: getLang() });
  const draft = trigger === "auto_interrupted" && !closing;
  try {
    await queueReportWrite(() => writeReport(built, trigger, draft));
  } catch (err) {
    if (trigger !== "manual" && recorder.matchID === built.report.matchID) recorder.hasAutoSavedCurrentMatch = priorSaved;
    throw err;
  }
  if (recorder.matchID === built.report.matchID) {
    if (draft) recorder.checkpointSteps = built.report.totalSteps;
    if (closing) recorder.hasAutoSavedCurrentMatch = true;
  }
  return built;
}

async function writeReport(built, trigger, draft) {
  const list = await loadSavedMatches();
  const auto = trigger.startsWith("auto_");
  if (trigger === "auto_board_full" || (trigger === "auto_settlement" &&
      (built.report.finalOurScore == null || built.report.finalTheirScore == null))) built.stem = built.report.matchID;
  const index = auto ? list.findIndex(item => item.autoMatchID === built.report.matchID) : -1;
  if (index >= 0) {
    const [prior] = list.splice(index, 1);
    // A full-board save may already have been exported. Update that same file.
    if (prior.finalized) built.stem = prior.stem;
  }
  // Manual copies and automatic exports can share the same second and score.
  const stem = built.stem;
  for (let n = 2; list.some(item => item.stem === built.stem); n++) built.stem = `${stem}_${n}`;
  list.unshift({
    autoMatchID: auto ? built.report.matchID : null,
    finalized: !draft,
    stem: built.stem,
    outcome: built.report.outcome,
    opponentName: built.report.opponentName,
    ourScore: built.report.finalOurScore,
    theirScore: built.report.finalTheirScore,
    steps: built.report.totalSteps,
    savedAt: built.report.savedAt,
    markdownText: built.markdownText,
    jsonText: built.jsonText,
  });
  await storeSavedMatches(list);
  if (!draft) built.syncedDirName = await syncReportToBoundDir(built, trigger === "manual");
  await renderRecordsList();
}

// A late result replaces the local checkpoint. Only export an incomplete
// game when capture stops or a different trajectory begins.
async function flushInterruptedMatch() {
  if (!$("chk-autorecord")?.checked || !recorder.canAutoSaveCompleteMatch(3)) return;
  try {
    if (recorder.settlement) await persistMatchReport("auto_settlement", null, recorder.settlement);
    else await persistMatchReport("auto_interrupted", null, null, true);
  } catch (err) {
    setStatus(msg("status.saveFail", { err: err.message }));
  }
}

async function exportAllMatches() {
  try {
    const list = await loadSavedMatches();
    if (!list.length) return;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
    const items = list.map((item) => {
      let report = item.jsonText;
      if (typeof item.jsonText === "string") {
        try { report = JSON.parse(item.jsonText); } catch {}
      }
      return {
        stem: item.stem,
        outcome: item.outcome,
        opponentName: item.opponentName,
        ourScore: item.ourScore,
        theirScore: item.theirScore,
        steps: item.steps,
        savedAt: item.savedAt,
        markdown: item.markdownText,
        report,
      };
    });
    const filename = `portau-reviews-${stamp}.json`;
    downloadFile(filename, JSON.stringify({ exportedAt: now.toISOString(), items }, null, 2), "application/json;charset=utf-8");
    setStatus(msg("status.exportedAll", { n: items.length, file: filename }));
  } catch (err) {
    setStatus(msg("status.saveFail", { err: err.message }));
  }
}

async function renderRecordsList() {
  resetClearConfirm();
  const el = $("records-list");
  if (!el) return;
  const setEmptyState = (empty) => {
    for (const id of ["btn-export-all", "btn-menu-export-all", "btn-clear-records"]) {
      const b = $(id);
      if (b) b.disabled = empty;
    }
  };
  let list;
  try {
    list = await loadSavedMatches();
  } catch (err) {
    el.textContent = tr("records.loadFail", { err: err.message });
    setEmptyState(true);
    return;
  }
  const capWarn = $("records-cap-warn");
  if (capWarn) {
    const showCapWarn = list.length >= 35 && !boundDirHandle;
    capWarn.classList.toggle("hidden", !showCapWarn);
    capWarn.textContent = showCapWarn ? tr("records.capWarn", { n: list.length }) : "";
  }
  if (!list.length) {
    el.textContent = tr("records.empty");
    setEmptyState(true);
    return;
  }
  setEmptyState(false);
  el.innerHTML = "";
  const outcomeName = (o) => tr(`records.${["win", "loss", "tie"].includes(o) ? o : "unfinished"}`);
  for (const item of list) {
    const row = document.createElement("div");
    row.className = "record-item";
    const label = document.createElement("span");
    const oppName = item.opponentName === "house" ? tr("opp.house") : item.opponentName;
    const oppTag = oppName ? tr("records.oppTag", { opp: oppName }) : "";
    label.textContent = `${item.stem} [${outcomeName(item.outcome)}${oppTag} ${item.ourScore ?? "?"}:${item.theirScore ?? "?"} · ${tr("records.steps", { n: item.steps })}]`;
    const acts = document.createElement("div");
    acts.className = "record-actions";

    const btnMd = document.createElement("button");
    btnMd.className = "btn btn-sm";
    btnMd.type = "button";
    btnMd.textContent = ".md";
    btnMd.addEventListener("click", () => downloadFile(`${item.stem}.md`, item.markdownText, "text/markdown;charset=utf-8"));

    const btnJson = document.createElement("button");
    btnJson.className = "btn btn-sm";
    btnJson.type = "button";
    btnJson.textContent = ".json";
    btnJson.addEventListener("click", () => downloadFile(`${item.stem}.json`, item.jsonText, "application/json;charset=utf-8"));

    acts.append(btnMd, btnJson);
    row.append(label, acts);
    el.appendChild(row);
  }
}

function winColor(pct) {
  if (pct >= 70) return "#22c55e";
  if (pct >= 50) return "#38bdf8";
  if (pct >= 30) return "#f59e0b";
  return "#ef4444";
}

function themeClassFor(action, isLockedWin, themeOverride = null) {
  if (themeOverride) return themeOverride;
  if (!action) return "theme-idle";
  if (action.kind === "play") return isLockedWin ? "theme-locked-win" : "theme-play";
  if (action.kind === "reclaim") return "theme-reclaim";
  if (action.kind === "tradeOne") return "theme-tradeOne";
  return "theme-tradeAll";
}

function closeCardPopover() {
  activePickerTarget = null;
  const stage = $("board-stage");
  if (stage) {
    for (const el of stage.querySelectorAll(".is-anchor-trigger")) {
      el.classList.remove("is-anchor-trigger");
    }
  }
  const pop = $("card-popover");
  if (!pop) return;
  pop.classList.remove("fallback-open");
  if (typeof pop.hidePopover === "function") {
    try {
      if (pop.matches(":popover-open")) pop.hidePopover();
    } catch {}
  }
}

function setCompactMode(next, { persist = true } = {}) {
  isCompactMode = Boolean(next);
  const stage = $("board-stage");
  if (stage) stage.classList.toggle("is-compact", isCompactMode);
  const btn = $("btn-stage-compact");
  if (btn) {
    bindText("btn-stage-compact", isCompactMode ? "btn.full" : "btn.compact");
    btn.setAttribute("aria-pressed", String(isCompactMode));
  }
  if (isCompactMode) {
    closeCardPopover();
  }
  if (pipWindow && !pipWindow.closed) {
    pipWindow.document.body.classList.toggle("compact-pip", isCompactMode);
    syncPipWindowSize();
  }
  if (!isCompactMode) {
    redrawConnector();
  }
  if (persist) saveUiPrefs();
}

function ensureEditableReading() {
  if (lastReading) {
    return {
      board: lastReading.board.slice(),
      ours: lastReading.ours.slice(),
      theirs: lastReading.theirs.slice(),
    };
  }
  if (acceptedRead) {
    return {
      board: acceptedRead.board.slice(),
      ours: acceptedRead.ours.slice(),
      theirs: acceptedRead.theirs.slice(),
    };
  }
  return {
    board: Array(13).fill("."),
    ours: Array(4).fill("?"),
    theirs: Array(4).fill("?"),
  };
}

function parseScoreField(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const n = parseInt(String(raw).trim(), 10);
  return Number.isInteger(n) && n >= 0 && n <= 84 ? n : null;
}

function getActiveScores() {
  const inOur = parseScoreField($("in-our-score")?.value);
  const inTheir = parseScoreField($("in-their-score")?.value);
  return {
    ourScore: inOur ?? acceptedMeta?.ourScore ?? latchedAdvice?.ourScore ?? null,
    theirScore: inTheir ?? acceptedMeta?.theirScore ?? latchedAdvice?.theirScore ?? null,
  };
}

function getActiveLockedSet() {
  const lockInput = $("in-locked");
  if (lockInput && lockInput.value.trim().length > 0) {
    const locked = new Set();
    for (const ch of lockInput.value.trim()) {
      const n = parseInt(ch, 10);
      if (n >= 1 && n <= 4) locked.add(n - 1);
    }
    return locked;
  }
  if (manualOverrideActive && lockInput && lockInput.value.trim() === "") {
    return new Set();
  }
  return new Set(stateMachine.lockedSlots);
}

/** Counts appearances of each rank ("A".."K") and "Joker" across the other 20 slots excluding (excludeZone, excludeIdx). */
function countOther20Cards(reading, excludeZone, excludeIdx) {
  const counts = new Map();
  const bump = (key) => counts.set(key, (counts.get(key) ?? 0) + 1);

  for (let s = 0; s < 13; s++) {
    if (excludeZone === "board" && excludeIdx === s) continue;
    const cell = reading.board[s];
    if (cell === "*") bump("Joker");
    else if (RANKS.includes(cell)) bump(cell);
  }
  for (let i = 0; i < 4; i++) {
    if (!(excludeZone === "ours" && excludeIdx === i)) {
      const c = reading.ours[i];
      if (c === "Joker" || RANKS.includes(c)) bump(c);
    }
    if (!(excludeZone === "theirs" && excludeIdx === i)) {
      const c = reading.theirs[i];
      if (c === "Joker" || RANKS.includes(c)) bump(c);
    }
  }
  return counts;
}

/** `editSummary` is a spec describing what the player just changed (shown at the start of the status bar). */
function commitInteractiveEdit(editSummary, nextLocked = null, editedSlot = null) {
  const observedTurn = certifiedDealerFrame ? acceptedMeta?.turn : "unknown";
  holdDealerFrame();
  cachedTurnAdvice = null;
  const reading = ensureEditableReading();
  lastReading = reading;
  manualOverrideActive = true;
  manualGuardRawSig = lastRawCameraSig;

  const { ourScore, theirScore } = getActiveScores();
  const locked = nextLocked ?? getActiveLockedSet();
  invalidateSamples();
  automaticInvalid = false;
  syncManualPickers(reading, { ourScore, theirScore }, locked, false);

  if (!canScoreReading(reading)) {
    latchedAdvice = null;
    setStatus(msg("status.editNeedOurs", { edit: editSummary }));
    renderVisualBoard({
      reading,
      ourScore,
      theirScore,
      turn: "ours",
      lockedSlots: locked,
      bannerTitle: msg("banner.fillBoard.title"),
      bannerDetail: msg("banner.fillBoard.detail"),
    });
    return;
  }

  if (reading.theirs.includes("?")) {
    latchedAdvice = null;
    setStatus(msg("status.editNeedTheirs", { edit: editSummary }));
    renderVisualBoard({
      reading,
      ourScore,
      theirScore,
      turn: "ours",
      lockedSlots: locked,
      bannerTitle: msg("banner.fillTheirs.title"),
      bannerDetail: msg("banner.fillTheirs.detail"),
    });
    return;
  }

  const consIssue = validateConservationIssue(reading);
  if (consIssue) {
    latchedAdvice = null;
    setStatus(msg("status.editConsFailed", { edit: editSummary, err: consIssue }));
    renderVisualBoard({
      reading,
      ourScore,
      theirScore,
      turn: "ours",
      lockedSlots: locked,
      warning: consIssue,
      bannerTitle: msg("banner.cons.title"),
      bannerDetail: consIssue,
    });
    return;
  }

  const meta = { inGame: true, ourScore, theirScore, turn: strategyMode === "houseBook" ? observedTurn ?? "unknown" : "ours" };
  stateMachine.correct(reading, meta, locked, editedSlot);
  acceptedRead = reading;
  acceptedMeta = meta;
  if (strategyMode === "houseBook" && routeFrame(reading, meta)) {
    certifiedDealerFrame = true;
    dealerRoutes?.observe(reading, meta);
  }
  if (ourScore === null || theirScore === null) {
    latchedAdvice = null;
    setStatus(msg("status.editNeedScores", { edit: editSummary }));
    renderVisualBoard({
      reading,
      ourScore,
      theirScore,
      turn: "ours",
      lockedSlots: locked,
      bannerTitle: msg("banner.needScores.title"),
      bannerDetail: msg("banner.needScores.detail"),
    });
    return;
  }

  evaluateAndRender({
    reading,
    ours: ourScore,
    theirs: theirScore,
    locked,
    statusPrefix: editSummary,
  });
}

function cycleBoardTile(slotIdx) {
  closeCardPopover();
  const reading = ensureEditableReading();
  const cur = reading.board[slotIdx];
  const rank = RANKS[slotIdx];
  const counts = countOther20Cards(reading, "board", slotIdx);

  const order = [".", rank, "*"];
  const curPos = order.indexOf(cur);
  const startIdx = curPos >= 0 ? (curPos + 1) % 3 : 1;
  let chosen = ".";
  for (let step = 0; step < 3; step++) {
    const cand = order[(startIdx + step) % 3];
    if (cand === ".") {
      chosen = ".";
      break;
    }
    if (cand === rank && (counts.get(rank) ?? 0) < 4) {
      chosen = rank;
      break;
    }
    if (cand === "*" && (counts.get("Joker") ?? 0) < 4) {
      chosen = "*";
      break;
    }
  }

  reading.board[slotIdx] = chosen;
  lastReading = reading;
  const what = chosen === "." ? msg("edit.boardEmpty") : chosen === "*" ? msg("card.joker") : chosen;
  commitInteractiveEdit(msg("edit.board", { rank, what }), null, slotIdx);
}

function openHandCardPopover(zone, idx, triggerTile) {
  const pop = $("card-popover");
  if (!pop) return;
  const doc = pop.ownerDocument || document;
  const reading = ensureEditableReading();
  lastReading = reading;
  activePickerTarget = { zone, idx };

  const stage = $("board-stage");
  if (stage) {
    for (const el of stage.querySelectorAll(".is-anchor-trigger")) {
      el.classList.remove("is-anchor-trigger");
    }
  }
  triggerTile.classList.add("is-anchor-trigger");

  const counts = countOther20Cards(reading, zone, idx);
  const currentVal = reading[zone][idx];

  $("card-popover-title").textContent = tr(zone === "ours" ? "pop.titleOurs" : "pop.titleTheirs", { n: idx + 1 });
  const grid = $("card-popover-grid");
  grid.innerHTML = "";

  const candidates = [...RANKS, "Joker", "?"];
  for (const val of candidates) {
    const used = val === "?" ? 0 : (counts.get(val) ?? 0);
    const isFull = val !== "?" && used >= 4;
    const isCurrent = currentVal === val;
    const disp = tileLabel(val);

    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "picker-card-btn";
    if (val === "Joker") btn.classList.add("is-joker");
    if (isCurrent) btn.classList.add("is-current");
    if (isFull) {
      btn.classList.add("is-full");
      btn.disabled = true;
      btn.title = tr("pop.fullTitle", { card: cardName(val) });
    }

    const mainSpan = doc.createElement("span");
    mainSpan.textContent = disp;
    const subSpan = doc.createElement("span");
    subSpan.className = "picker-card-sub";
    subSpan.textContent = isFull ? tr("pop.full") : val === "?" ? tr("pop.pending") : `${used}/4`;
    btn.append(mainSpan, subSpan);

    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const next = ensureEditableReading();
      next[zone][idx] = val;
      lastReading = next;
      closeCardPopover();
      const card = val === "Joker" ? msg("card.joker") : val === "?" ? msg("card.unknownQ") : val;
      commitInteractiveEdit(msg("edit.hand", { side: sideName(zone), n: idx + 1, card }));
    });
    grid.appendChild(btn);
  }

  const foot = $("card-popover-foot");
  const lockBtn = $("btn-toggle-slot-lock");
  if (zone === "ours") {
    foot.classList.remove("hidden");
    const locked = getActiveLockedSet();
    const isLocked = locked.has(idx);
    lockBtn.textContent = tr(isLocked ? "pop.lockOn" : "pop.lockOff", { n: idx + 1 });
    lockBtn.classList.toggle("is-locked", isLocked);
  } else {
    foot.classList.add("hidden");
  }

  if (typeof pop.showPopover === "function") {
    try {
      if (!pop.matches(":popover-open")) pop.showPopover();
    } catch {
      pop.classList.add("fallback-open");
    }
  } else {
    pop.classList.add("fallback-open");
  }
}

function startInlineScoreEdit(side) {
  if (editingScoreSide === side) return;
  const prevInput = $("board-stage")?.querySelector(".inline-score-input");
  if (prevInput) {
    prevInput.blur();
  }
  closeCardPopover();
  const valEl = side === "ours" ? $("our-score-val") : $("opp-score-val");
  if (!valEl) return;
  const doc = valEl.ownerDocument || document;
  const { ourScore, theirScore } = getActiveScores();
  const prevVal = side === "ours" ? ourScore : theirScore;
  editingScoreSide = side;

  valEl.innerHTML = "";
  const input = doc.createElement("input");
  input.type = "number";
  input.min = "0";
  input.max = "84";
  input.className = "inline-score-input";
  input.defaultValue = prevVal !== null ? String(prevVal) : "0";
  input.setAttribute("aria-label", tr(side === "ours" ? "table.scoreOursAria" : "table.scoreOppAria"));
  valEl.appendChild(input);

  let finished = false;
  const restore = () => {
    if (editingScoreSide === side) editingScoreSide = null;
    valEl.textContent = prevVal !== null ? tr("unit.points", { n: prevVal }) : "--";
  };
  const commit = (onBlur = false) => {
    if (finished) return;
    finished = true;
    if (editingScoreSide === side) editingScoreSide = null;
    const parsed = parseScoreField(input.value);
    if (onBlur && input.value === input.defaultValue) return restore();
    if (parsed === null) {
      restore();
      setStatus(msg("status.scoreRange"));
      return;
    }
    const field = side === "ours" ? $("in-our-score") : $("in-their-score");
    if (field) field.value = String(parsed);
    const otherField = side === "ours" ? $("in-their-score") : $("in-our-score");
    const otherFallback = side === "ours" ? theirScore : ourScore;
    if (otherField && otherField.value.trim() === "" && otherFallback !== null) {
      otherField.value = String(otherFallback);
    }
    valEl.textContent = tr("unit.points", { n: parsed });
    commitInteractiveEdit(msg("edit.score", { side: sideName(side === "ours" ? "ours" : "theirs"), n: parsed }));
  };

  input.addEventListener("click", (ev) => ev.stopPropagation());
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") {
      ev.preventDefault();
      commit();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      finished = true;
      restore();
    }
  });
  input.addEventListener("blur", () => commit(true));
  input.focus();
  input.select();
}

/** Text arguments (banner*, warning) are specs; reasonKey is an i18n reason id (see search_engine.explainSearchRecommendation). */
function renderVisualBoard(args) {
  lastBoardArgs = args;
  let {
    reading = null,
    ourScore = null,
    theirScore = null,
    turn = "unknown",
    lockedSlots = new Set(),
    topOption = null,
    alternatives = [],
    isLockedWin = false,
    reasonKey = "",
    isCloseTie = false,
    bannerBadge = null,
    bannerTitle = null,
    bannerDetail = null,
    warning = null,
    themeOverride = null,
    yieldToPlayer = false,
    dealerFallback = false,
    bookAdvice = false,
    bookOutcome = null,
    searching = false,
  } = args;
  if (!bannerTitle) {
    bannerBadge = bannerBadge ?? msg("hero.waiting");
    bannerTitle = msg("hero.idleTitle");
    bannerDetail = bannerDetail ?? msg("hero.idleDetail");
  }
  const lang = getLang();
  const hero = $("hero-card");
  if (!hero) return;
  const doc = hero.ownerDocument || document;
  if (searching && !topOption) {
    if (!hero.classList?.contains?.("is-searching") && hero.style) {
      const prevH = typeof hero.getBoundingClientRect === "function"
        ? Math.round(hero.getBoundingClientRect().height) : 0;
      if (prevH > 0) hero.style.minHeight = `${prevH}px`;
    }
  } else if (hero.style) {
    hero.style.minHeight = "";
  }
  hero.className = `hero-card ${themeClassFor(topOption?.action, isLockedWin, themeOverride)}${searching && !topOption ? " is-searching" : ""}`;

  const warnEl = $("hero-warning");
  if (warning) {
    warnEl.textContent = tr("hero.warnPrefix", { text: resolve(warning, lang) });
    warnEl.classList.remove("hidden");
  } else {
    warnEl.classList.add("hidden");
  }

  const badgeEl = $("hero-badge");
  const reasonEl = $("hero-reason");
  const tieEl = $("hero-tie");
  const actionEl = $("hero-action");
  const immEl = $("hero-imm");
  const subEl = $("hero-sub");
  const winBox = $("hero-win-box");
  const altsEl = $("hero-alts");
  const ctaEl = $("hero-cta");
  if (ctaEl) {
    const idleKey = args.bannerTitle?.key;
    const activeStream = typeof mediaStream !== "undefined" ? mediaStream : null;
    const showCta = !activeStream && !topOption && !searching && (!args.bannerTitle || idleKey === "status.ended" || idleKey === "hero.idleTitle");
    ctaEl.classList.toggle("hidden", !showCta);
  }

  const boardArr = reading?.board ?? Array(13).fill(".");
  const oppArr = reading?.theirs ?? Array(4).fill("?");
  const ourArr = reading?.ours ?? Array(4).fill("?");

  let srcIdx = null;
  let dstSlot = null;
  let hlClass = "";
  let tagClass = "";
  let tagText = "";
  if (topOption) {
    const act = topOption.action;
    const suffix = isLockedWin ? "locked-win" : act.kind;
    hlClass = `hl-${suffix}`;
    tagClass = `tag-${suffix}`;
    tagText = tr(`tag.${act.kind}`);
    if (act.kind === "tradeOne") {
      srcIdx = act.index;
    } else if (act.kind === "play") {
      const rankStr = act.card === 13 ? "Joker" : RANKS[act.card];
      srcIdx = Number.isInteger(act.index) && ourArr[act.index] === rankStr ? act.index
        : ourArr.findIndex((c, i) => !lockedSlots.has(i) && c === rankStr);
      if (srcIdx < 0) srcIdx = ourArr.indexOf(rankStr);
      dstSlot = act.slot;
    } else if (act.kind === "reclaim") {
      const rankStr = RANKS[act.slot];
      srcIdx = ourArr.findIndex((c, i) => !lockedSlots.has(i) && c === rankStr);
      if (srcIdx < 0) srcIdx = ourArr.indexOf(rankStr);
      dstSlot = act.slot;
    }
  }

  if (bookAdvice && topOption) {
    const act = topOption.action;
    badgeEl.textContent = tr("hero.book.badge");
    actionEl.textContent = actionText(act, lang);
    subEl.textContent = bookOutcome ? tr(`hero.book.${bookOutcome}`) : tr("hero.book.move");
    for (const el of [reasonEl, tieEl, immEl, winBox, altsEl]) el.classList.add("hidden");
  } else if (topOption) {
    const act = topOption.action;
    badgeEl.textContent = dealerFallback ? tr("strategy.generalFallback") : yieldToPlayer ? tr("hero.yieldBadge") : tr(act.kind === "play" && isLockedWin ? "hero.badge.lockedWin" : `hero.badge.${act.kind}`);
    const reasonLabel = reasonKey ? reasonText(reasonKey, lang) : "";
    if (reasonLabel) {
      reasonEl.textContent = reasonLabel;
      reasonEl.classList.remove("hidden");
    } else {
      reasonEl.classList.add("hidden");
    }
    tieEl.classList.toggle("hidden", !isCloseTie);

    actionEl.textContent = actionText(topOption.action, lang);

    const imm = topOption.immediatePoints;
    immEl.textContent = tr("hero.points", { n: `${imm >= 0 ? "+" : ""}${imm}` });
    immEl.style.color = imm >= 7 ? "#f59e0b" : imm > 0 ? "#22c55e" : imm === 0 ? "#06b6d4" : "#f97316";
    immEl.style.background = imm >= 7 ? "rgba(245,158,11,0.2)" : imm > 0 ? "rgba(34,197,94,0.2)" : imm === 0 ? "rgba(6,182,212,0.2)" : "rgba(249,115,22,0.2)";
    immEl.classList.remove("hidden");

    const pct = Math.round(topOption.meanWinShare * 100);
    const marginStr = `${topOption.meanMargin >= 0 ? "+" : ""}${topOption.meanMargin.toFixed(1)}`;
    subEl.textContent = yieldToPlayer ? tr("hero.yieldDetail") : tr("hero.sub", { margin: marginStr });

    winBox.classList.toggle("hidden", yieldToPlayer);
    const c = winColor(pct);
    $("hero-win-pct").textContent = `${pct}%`;
    $("hero-win-pct").style.color = c;
    $("hero-win-fill").style.width = `${Math.max(4, pct)}%`;
    $("hero-win-fill").style.background = c;

    if (alternatives.length > 0) {
      altsEl.classList.remove("hidden");
      altsEl.innerHTML = "";
      alternatives.slice(0, 3).forEach((alt, idx) => {
        const pill = doc.createElement("div");
        pill.className = `alt-pill${isCloseTie && idx === 0 ? " is-close-alt" : ""}`;
        const lbl = doc.createElement("span");
        lbl.className = "alt-pill-label";
        const d = alt.immediatePoints >= 0 ? `+${alt.immediatePoints}` : `${alt.immediatePoints}`;
        lbl.textContent = `${actionText(alt.action, lang)} ${d}`;
        const p = doc.createElement("span");
        p.className = "alt-pill-pct";
        const ap = Math.round(alt.meanWinShare * 100);
        p.textContent = `${ap}%`;
        p.style.color = winColor(ap);
        pill.append(lbl, p);
        altsEl.appendChild(pill);
      });
    } else {
      altsEl.classList.add("hidden");
    }
  } else {
    badgeEl.textContent = resolve(bannerBadge ?? bannerTitle, lang);
    reasonEl.classList.add("hidden");
    tieEl.classList.add("hidden");
    actionEl.textContent = resolve(bannerTitle, lang);
    immEl.classList.add("hidden");
    subEl.textContent = resolve(bannerDetail, lang);
    if (searching) {
      winBox.classList.remove("hidden");
      $("hero-win-pct").textContent = "--%";
      $("hero-win-pct").style.color = "";
      $("hero-win-fill").style.width = "";
      $("hero-win-fill").style.background = "";
    } else {
      winBox.classList.add("hidden");
    }
    altsEl.classList.add("hidden");
  }

  // Render 4-slot hand indicator strip for Compact Pill Mode
  const compactStrip = $("compact-hand-strip");
  if (compactStrip) {
    compactStrip.innerHTML = "";
    const isTradeAll = topOption?.action?.kind === "tradeAll";
    const targetKind = isLockedWin ? "locked-win" : topOption?.action?.kind ?? "";
    for (let i = 0; i < 4; i++) {
      const c = ourArr[i];
      const isLocked = lockedSlots.has(i);
      const isTarget = srcIdx === i;
      const chip = doc.createElement("span");
      chip.className = "hand-slot-chip";
      if (isLocked) chip.classList.add("is-locked");
      if (isTarget && targetKind) chip.classList.add(`is-target-${targetKind}`);
      else if (isTradeAll) chip.classList.add("is-target-tradeAll");

      const rankPart = reading && c && c !== "?" ? `·${tileLabel(c, lang)}` : "";
      const lockPart = isLocked ? tr("chip.lock") : "";
      const starPart = isTarget ? "★" : "";
      chip.textContent = `[${starPart}${i + 1}${rankPart}${lockPart}]`;
      compactStrip.appendChild(chip);
    }
  }

  // Scores & turn badges (skip overwriting active inline editor)
  if (editingScoreSide !== "theirs") {
    $("opp-score-val").textContent = theirScore !== null ? tr("unit.points", { n: theirScore }) : "--";
  }
  if (editingScoreSide !== "ours") {
    $("our-score-val").textContent = ourScore !== null ? tr("unit.points", { n: ourScore }) : "--";
  }
  $("opp-score-badge").classList.toggle("active", turn === "theirs");
  $("our-score-badge").classList.toggle("active", turn === "ours");

  const oppRow = $("opp-cards");
  const boardRow = $("board-cards");
  const ourRow = $("our-cards");
  oppRow.innerHTML = "";
  boardRow.innerHTML = "";
  ourRow.innerHTML = "";
  $("arrow-overlay").innerHTML = "";
  lastConnector = null;

  for (let i = 0; i < 4; i++) {
    const c = oppArr[i];
    const tile = doc.createElement("div");
    const isPlaceholder = !reading && c === "?";
    tile.className = `card-tile opp-card ${isPlaceholder ? "card-placeholder" : c === "?" ? "card-unknown" : c === "Joker" ? "card-joker" : "card-normal"}`;
    tile.textContent = isPlaceholder ? "\u2013" : tileLabel(c, lang);
    tile.title = tr("tile.opp", { n: i + 1 });
    tile.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openHandCardPopover("theirs", i, tile);
    });
    oppRow.appendChild(tile);
  }

  let targetEl = null;
  for (let i = 0; i < 13; i++) {
    const c = boardArr[i];
    const tile = doc.createElement("div");
    tile.className = "card-tile board-tile";
    tile.title = tr("tile.board", { rank: RANKS[i] });
    if (c === "?") {
      tile.classList.add("card-unknown");
      tile.textContent = "?";
    } else if (c === ".") {
      tile.classList.add("card-empty");
      const rSpan = doc.createElement("span");
      rSpan.textContent = RANKS[i];
      tile.appendChild(rSpan);
      const pts = reading ? slotPoints(boardArr, i) : null;
      if (pts !== null) {
        const pSpan = doc.createElement("span");
        pSpan.className = `card-empty-pts pts-${pts}`;
        pSpan.textContent = `+${pts}`;
        tile.appendChild(pSpan);
      }
    } else if (c === "*") {
      tile.classList.add("card-joker");
      tile.textContent = tr("card.jokerShort");
      const sub = doc.createElement("span");
      sub.className = "card-joker-sub";
      sub.textContent = tr("tile.jokerSub", { rank: RANKS[i] });
      tile.appendChild(sub);
    } else {
      tile.classList.add("card-normal");
      tile.textContent = c;
    }

    if (dstSlot === i) {
      tile.classList.add(hlClass);
      const mk = doc.createElement("span");
      mk.className = "target-marker";
      mk.textContent = "▼";
      mk.style.color = isLockedWin ? "#f59e0b" : topOption?.action.kind === "reclaim" ? "#06b6d4" : "#22c55e";
      tile.appendChild(mk);
      targetEl = tile;
    }
    tile.addEventListener("click", (ev) => {
      ev.stopPropagation();
      cycleBoardTile(i);
    });
    boardRow.appendChild(tile);
  }

  let sourceEl = null;
  for (let i = 0; i < 4; i++) {
    const c = ourArr[i];
    const tile = doc.createElement("div");
    const isPlaceholder = !reading && c === "?";
    tile.className = `card-tile our-card ${isPlaceholder ? "card-placeholder" : c === "?" ? "card-unknown" : c === "Joker" ? "card-joker" : "card-normal"}`;
    tile.textContent = isPlaceholder ? "\u2013" : tileLabel(c, lang);
    tile.title = tr("tile.our", { n: i + 1 });
    if (lockedSlots.has(i)) {
      tile.classList.add("card-locked");
      tile.dataset.lockLabel = tr("tile.lockBadge");
    }
    if (srcIdx === i) {
      tile.classList.add("card-lifted", hlClass);
      const tag = doc.createElement("span");
      tag.className = `card-tag ${tagClass}`;
      tag.textContent = tagText;
      tile.appendChild(tag);
      sourceEl = tile;
    }
    tile.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openHandCardPopover("ours", i, tile);
    });
    ourRow.appendChild(tile);
  }

  if (sourceEl && targetEl && !isCompactMode) {
    lastConnector = {
      srcEl: sourceEl,
      dstEl: targetEl,
      color: isLockedWin ? "#f59e0b" : topOption?.action.kind === "reclaim" ? "#06b6d4" : "#22c55e",
    };
    redrawConnector();
  } else if (sourceEl && targetEl) {
    lastConnector = {
      srcEl: sourceEl,
      dstEl: targetEl,
      color: isLockedWin ? "#f59e0b" : topOption?.action.kind === "reclaim" ? "#06b6d4" : "#22c55e",
    };
  }
}

function redrawConnector() {
  if (!lastConnector || isCompactMode) return;
  const { srcEl, dstEl, color } = lastConnector;
  if (!srcEl.isConnected || !dstEl.isConnected) return;
  const win = srcEl.ownerDocument?.defaultView || activeWindow();
  win.requestAnimationFrame(() => {
    if (lastConnector?.srcEl === srcEl && !isCompactMode) drawConnector(srcEl, dstEl, color);
  });
}

function drawConnector(srcEl, dstEl, color) {
  const svg = $("arrow-overlay");
  const miniTable = $("mini-table");
  if (!svg || !miniTable || isCompactMode) return;
  const tableRect = miniTable.getBoundingClientRect();
  const sRect = srcEl.getBoundingClientRect();
  const dRect = dstEl.getBoundingClientRect();
  if (!tableRect.width || !sRect.width || !dRect.width) return;

  const x1 = sRect.left + sRect.width / 2 - tableRect.left;
  const y1 = sRect.top - tableRect.top - 5;
  const x2 = dRect.left + dRect.width / 2 - tableRect.left;
  const y2 = dRect.bottom - tableRect.top + 4;
  const cy = (y1 + y2) / 2;

  svg.setAttribute("viewBox", `0 0 ${tableRect.width} ${tableRect.height}`);
  svg.innerHTML = `
    <path d="M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}"
      fill="none" stroke="${color}" stroke-width="2.4" stroke-opacity="0.78" />
    <polygon points="${x2},${y2} ${x2 - 4.5},${y2 + 7} ${x2 + 4.5},${y2 + 7}"
      fill="${color}" fill-opacity="0.92" />
  `;
}

function initManualPickers() {
  // `label` is {key, params} (re-translated on language switch) or a plain string (rank symbols).
  const mkSelect = (items, handler) => {
    const sel = document.createElement("select");
    for (const { value, label } of items) {
      const opt = document.createElement("option");
      opt.value = value;
      if (typeof label === "string") {
        opt.textContent = label;
      } else {
        opt.dataset.i18n = label.key;
        opt.dataset.i18nParams = JSON.stringify(label.params ?? {});
        opt.textContent = tr(label.key, label.params);
      }
      sel.appendChild(opt);
    }
    sel.addEventListener("change", handler);
    return sel;
  };

  const handItems = handOptions.map((h) => ({
    value: h,
    label: h === "?" ? msg("card.unknown") : h === "Joker" ? msg("card.joker") : h,
  }));
  const onHandEdit = (event) => {
    const ours = [...$("pick-ours").querySelectorAll("select")].map((s) => s.value);
    const theirs = [...$("pick-theirs").querySelectorAll("select")].map((s) => s.value);
    const board = [...$("pick-board").querySelectorAll("select")].map((s) => s.value);
    lastReading = { board, ours, theirs };
    const index = [...$("pick-board").querySelectorAll("select")].indexOf(event.target);
    commitInteractiveEdit(msg("edit.manual"), null, index < 0 ? null : index);
  };

  for (let i = 0; i < 4; i++) $("pick-ours").appendChild(mkSelect(handItems, onHandEdit));
  for (let i = 0; i < 4; i++) $("pick-theirs").appendChild(mkSelect(handItems, onHandEdit));
  for (let i = 0; i < 13; i++) {
    const r = RANKS[i];
    $("pick-board").appendChild(
      mkSelect(
        [
          { value: "?", label: `${r}:?` },
          { value: ".", label: msg("drawer.slotEmpty", { rank: r }) },
          { value: r, label: msg("drawer.slotCard", { rank: r }) },
          { value: "*", label: msg("drawer.slotJoker", { rank: r }) },
        ],
        onHandEdit
      )
    );
  }
}

function syncManualPickers(reading, meta, locked, preserveManual) {
  const oursSels = $("pick-ours").querySelectorAll("select");
  const theirsSels = $("pick-theirs").querySelectorAll("select");
  const boardSels = $("pick-board").querySelectorAll("select");
  reading.ours.forEach((v, i) => { if (oursSels[i]) oursSels[i].value = v; });
  reading.theirs.forEach((v, i) => { if (theirsSels[i]) theirsSels[i].value = v; });
  reading.board.forEach((v, i) => { if (boardSels[i]) boardSels[i].value = v; });

  if (!preserveManual) {
    if (meta) {
      $("in-our-score").value = meta.ourScore !== null && meta.ourScore !== undefined ? String(meta.ourScore) : "";
      $("in-their-score").value = meta.theirScore !== null && meta.theirScore !== undefined ? String(meta.theirScore) : "";
    }
    $("in-locked").value = [...locked].sort((a, b) => a - b).map((i) => String(i + 1)).join("");
  }
}

function sameLockedSet(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function computeTurnAdviceSignature({ reading, warning = null }) {
  const dealerFallback = strategyMode === "houseBook";
  const validDealerFrame = !dealerFallback || (
    certifiedDealerFrame &&
    reading === acceptedRead &&
    acceptedMeta?.turn === "ours" &&
    Boolean(routeFrame(reading, acceptedMeta)) &&
    !warning
  );
  const book = dealerFallback && validDealerFrame ? dealerRoutes?.current() ?? null : null;
  const dealerLoading = dealerFallback && validDealerFrame && !book ? Boolean(dealerRoutes?.loading()) : false;
  return {
    strategyMode,
    dealerFallback,
    validDealerFrame,
    book,
    dealerLoading,
  };
}

function adviceMatchesTurnSignature(advice, sig, reading, ours, theirs, locked, warning = null) {
  if (!advice || advice.bookAdvice || !sig.validDealerFrame || sig.book || sig.dealerLoading) return false;
  return advice.strategyMode === sig.strategyMode &&
    Boolean(advice.dealerFallback) === Boolean(sig.dealerFallback) &&
    advice.ourScore === ours &&
    advice.theirScore === theirs &&
    sameLockedSet(advice.lockedSlots, locked) &&
    (advice.warning ?? null) === (warning ?? null) &&
    sameReading(advice, reading);
}

function applyReusedTurnAdvice(reusable, turnInput) {
  const { reading, ours, theirs, warning = null, stepIndex = null, matchID = null, statusPrefix = null } = turnInput;
  const locked = new Set(turnInput.locked);
  const lockedArr = [...locked].sort((a, b) => a - b);
  const top = reusable.topOption;
  const topPct = Math.round(top.meanWinShare * 100);
  const yieldToPlayer = Boolean(reusable.yieldToPlayer);
  const dealerFallback = Boolean(reusable.dealerFallback);

  if (stepIndex !== null && !yieldToPlayer && !dealerFallback) {
    recorder.attachAdvice(
      {
        searchAction: top.label,
        searchActionData: top.action,
        searchImmediate: top.immediatePoints,
        searchWinPct: topPct,
      },
      stepIndex,
      matchID
    );
  }

  latchedAdvice = {
    ...reusable,
    board: reading.board.slice(),
    ours: reading.ours.slice(),
    theirs: reading.theirs.slice(),
    ourScore: ours,
    theirScore: theirs,
    lockedSlots: new Set(locked),
    warning,
    heldUntil: undefined,
  };

  setStatus((lang) => {
    const head = [tr("status.score", { ours, theirs }, lang), statusPrefix ? resolve(statusPrefix, lang) : null]
      .filter(Boolean)
      .join(" · ");
    if (dealerFallback) return `${head} · ${tr("strategy.generalFallback", {}, lang)} · ${tr("status.best", { action: actionText(top.action, lang) }, lang)}`;
    if (yieldToPlayer) return `${head} · ${tr("hero.yieldBadge", {}, lang)}`;
    const reason = reusable.reasonKey ? ` [${reasonText(reusable.reasonKey, lang)}]` : "";
    const tie = reusable.isCloseTie ? tr("status.tieNote", {}, lang) : "";
    return `${head} · ${tr("status.best", { action: actionText(top.action, lang) }, lang)}${reason}${tie}`;
  });

  renderVisualBoard({
    reading,
    ourScore: ours,
    theirScore: theirs,
    turn: "ours",
    lockedSlots: locked,
    topOption: top,
    alternatives: reusable.alternatives,
    isLockedWin: reusable.isLockedWin,
    reasonKey: reusable.reasonKey,
    isCloseTie: reusable.isCloseTie,
    warning,
    yieldToPlayer,
    dealerFallback,
  });

  const voicePrompt = voiceText(top.action, reading.ours, locked, getLang());
  const voiceSig = `${reading.board.join(",")}|${reading.ours.join(",")}|${ours}:${theirs}|${lockedArr.join(",")}|${voicePrompt}`;
  if (!isPaused) maybeSpeakPrompt(voicePrompt, voiceSig);
}

async function evaluateAndRender({
  reading,
  ours,
  theirs,
  locked,
  warning = null,
  stepIndex = null,
  matchID = null,
  statusPrefix = null,
}) {
  locked = new Set(locked);
  const dealerFallback = strategyMode === "houseBook";
  if (dealerFallback) {
    if (!certifiedDealerFrame || reading !== acceptedRead || acceptedMeta?.turn !== "ours" ||
        !routeFrame(reading, acceptedMeta) || warning) {
      cancelSearch();
      latchedAdvice = null;
      const title = msg("status.confirming");
      setStatus(title);
      renderVisualBoard({ reading, ourScore: ours, theirScore: theirs, lockedSlots: locked, bannerTitle: title });
      return;
    }
    const book = dealerRoutes?.current();
    if (book) {
      cancelSearch();
      const { action, scores } = book;
      const topOption = { action };
      const bookOutcome = scores ? (scores[0] > scores[1] ? "win" : scores[0] === scores[1] ? "tie" : "loss")
        : book.outcome ?? null;
      latchedAdvice = { ...reading, ourScore: ours, theirScore: theirs, lockedSlots: locked, topOption, bookAdvice: true };
      setStatus(lang => `${tr("hero.book.badge", {}, lang)} · ${actionText(action, lang)}`);
      renderVisualBoard({ reading, ourScore: ours, theirScore: theirs, turn: "ours", lockedSlots: locked,
        topOption, bookAdvice: true, bookOutcome });
      const prompt = voiceText(action, reading.ours, locked, getLang());
      if (!isPaused) maybeSpeakPrompt(prompt, `book|${reading.board.join()}|${reading.ours.join()}|${reading.theirs.join()}|${ours}:${theirs}|${[...locked].sort().join()}|${prompt}`);
      return;
    }
    if (dealerRoutes?.loading()) {
      cancelSearch();
      latchedAdvice = null;
      const title = msg("strategy.bookMode");
      setStatus(title);
      renderVisualBoard({ reading, ourScore: ours, theirScore: theirs, turn: "ours", lockedSlots: locked, bannerTitle: title });
      return;
    }
  }
  const yieldToPlayer = strategyMode === "yield";
  const request = { ...reading, ourScore: ours, theirScore: theirs, lockedSlots: locked, strategyMode, dealerFallback, warning, stepIndex, matchID };
  pendingAdvice = request;
  latchedAdvice = null;
  const lockedArr = [...locked].sort((a, b) => a - b);
  const left = Math.max(0, 4 - lockedArr.length);
  const pos = PortauPosition.read(reading, ours, theirs, lockedArr, left, 4);
  if (!pos) {
    showUnavailable(msg("status.confirming"));
    return;
  }
  let options;
  try {
    const task = search.run(reading, ours, theirs, lockedArr, yieldToPlayer);
    // A confirmed board can be displayed before its recommendation is ready.
    const title = msg(dealerFallback ? "strategy.generalFallback" : "status.searching");
    setStatus(title);
    renderVisualBoard({ reading, ourScore: ours, theirScore: theirs, turn: "ours",
      lockedSlots: locked, bannerBadge: msg("banner.pending.badge"), bannerTitle: title,
      bannerDetail: msg("hero.searchingDetail"), searching: true });
    options = await task;
  } catch (error) {
    if (pendingAdvice === request) showUnavailable(msg("status.error", { err: error.message }));
    return;
  }
  if (pendingAdvice !== request) return;
  pendingAdvice = null;
  if (dealerFallback && (!certifiedDealerFrame || reading !== acceptedRead || dealerRoutes?.current() || dealerRoutes?.loading())) return;
  if (!options?.length) {
    setStatus(msg("banner.noMoves.title"));
    latchedAdvice = null;
    renderVisualBoard({
      reading,
      ourScore: ours,
      theirScore: theirs,
      turn: "ours",
      lockedSlots: locked,
      bannerTitle: msg("banner.noMoves.title"),
      bannerDetail: msg("banner.noMoves.detail"),
    });
    return;
  }

  const top = options[0];
  const isLockedWin = !yieldToPlayer && top.meanWinShare >= 0.999 && top.action.kind === "play";
  const topPct = Math.round(top.meanWinShare * 100);
  const { reasonKey, isCloseTie } = yieldToPlayer ? { reasonKey: "", isCloseTie: false } : explainSearchRecommendation(pos, options);
  const voicePrompt = voiceText(top.action, reading.ours, locked, getLang());
  const alternatives = yieldToPlayer ? [] : visibleAlternativeOptions(options);

  if (request.stepIndex !== null && !yieldToPlayer && !dealerFallback) {
    recorder.attachAdvice(
      {
        searchAction: top.label,
        searchActionData: top.action,
        searchImmediate: top.immediatePoints,
        searchWinPct: topPct,
      },
      request.stepIndex,
      request.matchID
    );
  }

  latchedAdvice = {
    board: reading.board.slice(),
    ours: reading.ours.slice(),
    theirs: reading.theirs.slice(),
    ourScore: ours,
    theirScore: theirs,
    lockedSlots: new Set(locked),
    topOption: top,
    alternatives,
    isLockedWin,
    reasonKey,
    isCloseTie,
    warning,
    strategyMode,
    yieldToPlayer,
    dealerFallback,
  };

  setStatus((lang) => {
    const head = [tr("status.score", { ours, theirs }, lang), statusPrefix ? resolve(statusPrefix, lang) : null]
      .filter(Boolean)
      .join(" · ");
    if (dealerFallback) return `${head} · ${tr("strategy.generalFallback", {}, lang)} · ${tr("status.best", { action: actionText(top.action, lang) }, lang)}`;
    if (yieldToPlayer) return `${head} · ${tr("hero.yieldBadge", {}, lang)}`;
    const reason = reasonKey ? ` [${reasonText(reasonKey, lang)}]` : "";
    const tie = isCloseTie ? tr("status.tieNote", {}, lang) : "";
    return `${head} · ${tr("status.best", { action: actionText(top.action, lang) }, lang)}${reason}${tie}`;
  });

  renderVisualBoard({
    reading,
    ourScore: ours,
    theirScore: theirs,
    turn: "ours",
    lockedSlots: locked,
    topOption: top,
    alternatives,
    isLockedWin,
    reasonKey,
    isCloseTie,
    warning,
    yieldToPlayer,
    dealerFallback,
  });

  const voiceSig = `${reading.board.join(",")}|${reading.ours.join(",")}|${ours}:${theirs}|${lockedArr.join(",")}|${voicePrompt}`;
  if (!isPaused) maybeSpeakPrompt(voicePrompt, voiceSig);
}

function settlementTitle(outcome, opponentName, ourScore, theirScore) {
  return msg("settle.title", {
    outcome: msg(["win", "loss", "tie"].includes(outcome) ? `settle.${outcome}` : "settle.generic"),
    opp: opponentName === "house" ? msg("opp.house") : opponentName || msg("rec.unknownOpp"),
    ours: ourScore ?? "?",
    theirs: theirScore ?? "?",
  });
}

async function pollOnce() {
  if (!mediaStream || isPaused || isPolling) return;
  if (editingScoreSide !== null || activePickerTarget !== null) return;
  const input = source?.take();
  if (!input) return;
  isPolling = true;
  const stamp = revision;
  const start = performance.now();
  try {
    const task = source.recognize(input, { reset: resetCache, recheck });
    recheck = [];
    resetCache = false;
    const sample = await task;
    if (stamp !== revision || isPaused || editingScoreSide !== null || activePickerTarget !== null) return;
    if (!sample) {
      resetCache = true;
      return;
    }
    source.recordCost(start);
    const { det, meta: current } = sample;
    const guarded = manualOverrideActive && current.inGame &&
      rawSigOf(det.reading, current, det.visualLockedSlots) === manualGuardRawSig;
    const advice = pendingAdvice ?? latchedAdvice;
    const dealerContradicted = !advice && strategyMode === "houseBook" && certifiedDealerFrame &&
      acceptedRead && acceptedMeta && (
        Boolean(current.settlement) ||
        addsLocks(det.visualLockedSlots, current) ||
        (current.turn !== "unknown" && current.turn !== acceptedMeta.turn) ||
        (current.ourScore !== null && current.ourScore !== acceptedMeta.ourScore) ||
        (current.theirScore !== null && current.theirScore !== acceptedMeta.theirScore) ||
        ["board", "ours", "theirs"].some((z) => det.reading[z].some((c, i) => c !== "?" && c !== acceptedRead[z][i]))
      );
    if (!guarded && (dealerContradicted || (advice && shouldRetireAdvice(advice, det.reading, current, det.visualLockedSlots)))) {
      withdrawAdvice();
    }
    if (!samples.length && current.inGame) {
      if (!automaticInvalid && nextRecheck === null && guarded) {
        lastConfirmed = source.lastResult;
        return;
      }
      if (!automaticInvalid && nextRecheck === null && !manualOverrideActive && acceptedMeta &&
          acceptedMeta.ourScore === current.ourScore && acceptedMeta.theirScore === current.theirScore &&
          acceptedMeta.turn === current.turn && sameReading(det.reading, acceptedRead) &&
          !addsLocks(det.visualLockedSlots, current)) {
        consecutiveOutOfGame = 0;
        lastConfirmed = source.lastResult;
        return;
      }
    }

    if (samples.length > 0 && Boolean(current.settlement) !== Boolean(samples.at(-1)?.meta?.settlement)) {
      samples = [];
    }
    samples.push(sample);
    if (current.inGame && samples.length < 3) {
      if (automaticInvalid || manualOverrideActive ||
          !canConfirmPair(samples, stateMachine.lastCommitted, stateMachine.lockedSlots)) {
        recheck = slotsToRecheck(samples.map((s) => s.det.reading), acceptedRead);
        return;
      }
    }
    if (current.settlement && samples.length < 2) return;
    if (current.inGame && samples.length >= 3 && samples.length < JOKER_CONFIRM_FRAMES) {
      const batch = samples.map(s => s.det);
      if (samples.every(s => s.meta.inGame && !s.meta.settlement) &&
          stateMachine.jokerCandidate(det.reading, batch) !== null &&
          !hasKnownConflict(batch.map(f => f.reading)) && !needsMoreMeta(samples.map(s => s.meta))) {
        recheck = slotsToRecheck(batch.map(f => f.reading), acceptedRead);
        return;
      }
    }
    const detailedFrames = samples.map((s) => s.det);
    const frames = detailedFrames.map((d) => d.reading);
    const metas = samples.map((s) => s.meta);
    const visLocks = detailedFrames.map((d) => d.visualLockedSlots);
    const lastPatches = det.ourPatches;
    const latestConf = det.minAcceptedConfidence;
    // Keep the latest two observations across a transition, so the next
    // stable frame can confirm a move without waiting for another full batch.
    const cardConflict = hasKnownConflict(frames);
    const metaConflict = current.inGame && needsMoreMeta(metas);
    let reading = fuseDetailedReadings(detailedFrames);
    if (current.inGame && samples.length === 2 && !sameReading(reading, frames[1])) {
      recheck = slotsToRecheck([...frames, reading], acceptedRead);
      return;
    }
    samples = (cardConflict || metaConflict) && current.inGame ? samples.slice(-2) : [];
    let meta = fuseMetaReadings(metas);
    meta = resolveMetaScoresWithPrior(meta, metas, reading, stateMachine.lastCommitted);
    const fusedLocks = fuseVisualLockedSlots(visLocks);
    if (reading.board.includes("?") && stateMachine.lastCommitted && detailedFrames.length > 0) {
      const avgBoardEmptyProbs = new Array(13).fill(1);
      const avgBoardJokerProbs = new Array(13).fill(1);
      for (let s = 0; s < 13; s++) {
        let sumE = 0, sumJ = 0, cnt = 0;
        for (const f of detailedFrames) {
          const p = f.boardProbs?.[s] ?? f.boardPredictions?.[s]?.probs;
          if (p && p.length >= 15) {
            sumE += p[14];
            sumJ += p[13];
            cnt++;
          }
        }
        if (cnt > 0) {
          avgBoardEmptyProbs[s] = sumE / cnt;
          avgBoardJokerProbs[s] = sumJ / cnt;
        }
      }
      reading = recoverSameMatchBoardRanks(
        reading,
        avgBoardEmptyProbs,
        avgBoardJokerProbs,
        stateMachine.lastCommitted,
        meta
      );
    }
    if ((reading.ours.includes("?") || reading.theirs.includes("?")) && stateMachine.lastCommitted && detailedFrames.length > 0) {
      const avgSlotProbs = (pick) => Array.from({ length: 4 }, (_, i) => {
        const sum = new Float32Array(15);
        let cnt = 0;
        for (const f of detailedFrames) {
          const p = pick(f, i);
          if (p && p.length >= 15) {
            for (let c = 0; c < 15; c++) sum[c] += p[c];
            cnt++;
          }
        }
        if (cnt <= 0) return null;
        for (let c = 0; c < 15; c++) sum[c] /= cnt;
        return sum;
      });
      const avgOurProbs = avgSlotProbs((f, i) => f.ourProbs?.[i] ?? f.ourPredictions?.[i]?.probs);
      const avgTheirProbs = avgSlotProbs((f, i) => f.theirProbs?.[i] ?? f.theirPredictions?.[i]?.probs);
      reading = recoverSameMatchHandRanks(
        reading,
        avgOurProbs,
        lastPatches,
        stateMachine.lastCommitted,
        meta,
        avgTheirProbs,
        det.theirPatches
      );
    }
    const currentRawSig = rawSigOf(reading, meta, fusedLocks);
    lastRawCameraSig = currentRawSig;

    if (!meta.inGame) {
      holdDealerFrame();
      if (meta.settlement) {
        cancelSearch();
        nextRecheck = null;
        consecutiveOutOfGame = 2;
        automaticInvalid = true;
        latchedAdvice = null;
        cachedTurnAdvice = null;
        manualOverrideActive = false;
        manualGuardRawSig = null;
        lastSpokenSig = null;

        const settlementInfo = recorder.mergeSettlement(meta.settlement);
        if (typeof maybeShowHouseModeHint === "function") maybeShowHouseModeHint(settlementInfo.opponentName);
        const heroTitle = settlementTitle(settlementInfo.outcome, settlementInfo.opponentName, settlementInfo.ourScore, settlementInfo.theirScore);
        const settleSig = `${settlementInfo.outcome}|${settlementInfo.ourScore}:${settlementInfo.theirScore}|${settlementInfo.opponentName}`;

        if (lastHandledSettlementSig !== settleSig) {
          let savedInfo = null;
          if ($("chk-autorecord")?.checked && recorder.steps.length > 0) {
            savedInfo = await persistMatchReport("auto_settlement", null, settlementInfo);
            if (stamp !== revision) return;
          }
          lastHandledSettlementSig = settleSig;
          if (recorder.steps.length) recorder.settlement = settlementInfo;
          stateMachine.resetMatch();
          acceptedRead = null;
          acceptedMeta = null;
          resetCache = true;

          const dirNote = savedInfo?.syncedDirName ? msg("banner.settle.dirNote", { dir: savedInfo.syncedDirName }) : "";
          const detail = savedInfo
            ? msg("banner.settle.saved", { stem: savedInfo.stem, dir: dirNote })
            : msg("banner.settle.reset");
          lastSettlementBanner = {
            heroTitle,
            outcome: settlementInfo.outcome,
            ourScore: settlementInfo.ourScore,
            theirScore: settlementInfo.theirScore,
            detail,
          };
        }

        const detailText = lastSettlementBanner?.detail ?? msg("banner.settle.reset");
        setStatus(detailText);
        renderVisualBoard({
          reading: lastReading,
          ourScore: settlementInfo.ourScore,
          theirScore: settlementInfo.theirScore,
          bannerBadge: msg("banner.settlement.badge"),
          bannerTitle: heroTitle,
          bannerDetail: detailText,
          themeOverride: `theme-settlement-${settlementInfo.outcome}`,
        });
        return;
      }

      const boardKnownCount = reading.board.filter((c) => c !== "?").length;
      const boardStillMatchesLatch = boardKnownCount >= 10 &&
        (meta.ourScore !== null || meta.theirScore !== null) && canHoldHoverLatch(reading, meta);
      if (boardStillMatchesLatch) {
        consecutiveOutOfGame = 0;
        automaticInvalid = true;
        resetCache = true;
        setStatus(msg("status.latched"));
        return;
      }

      consecutiveOutOfGame++;
      if (acceptedMeta?.inGame && consecutiveOutOfGame < 2) {
        return;
      }
      cancelSearch();
      automaticInvalid = true;
      nextRecheck = null;
      latchedAdvice = null;
      manualOverrideActive = false;
      manualGuardRawSig = null;
      lastSpokenSig = null;

      if ($("chk-autorecord")?.checked && recorder.shouldCheckpoint()) {
        await persistMatchReport("auto_interrupted");
        if (stamp !== revision) return;
        setStatus(msg("status.matchOverSaved"));
      } else if (lastSettlementBanner) {
        setStatus(lastSettlementBanner.detail);
      } else {
        setStatus(msg("status.noGame"));
      }
      resetCache = true;
      if (lastSettlementBanner) {
        renderVisualBoard({
          reading: lastReading,
          ourScore: lastSettlementBanner.ourScore,
          theirScore: lastSettlementBanner.theirScore,
          bannerBadge: msg("banner.settlement.badge"),
          bannerTitle: lastSettlementBanner.heroTitle,
          bannerDetail: lastSettlementBanner.detail,
          themeOverride: `theme-settlement-${lastSettlementBanner.outcome}`,
        });
      } else {
        renderVisualBoard({
          reading: lastReading,
          ourScore: acceptedMeta?.ourScore ?? null,
          theirScore: acceptedMeta?.theirScore ?? null,
          bannerTitle: msg("banner.noGame.title"),
          bannerDetail: msg("banner.noGame.detail"),
        });
      }
      return;
    }

    consecutiveOutOfGame = 0;
    lastHandledSettlementSig = null;
    lastSettlementBanner = null;

    if (manualOverrideActive && currentRawSig === manualGuardRawSig) {
      if (automaticInvalid || nextRecheck !== null) commitInteractiveEdit(msg("edit.manual"));
      lastConfirmed = source.lastResult;
      return;
    }
    manualOverrideActive = false;
    manualGuardRawSig = null;
    const dec = computeSoftFollowDecision(cardConflict || metaConflict, reading, acceptedRead);
    if (dec === "wait") {
      automaticInvalid = true;
      recheck = slotsToRecheck([...frames, reading], acceptedRead);
      if (!cardConflict && !metaConflict && !addsLocks(fusedLocks, meta) && frames.every((r, i) => canHoldHoverLatch(r, metas[i]))) {
        setStatus(msg("status.latched"));
        return;
      }
      if (latchedAdvice?.topOption && !latchedAdvice.bookAdvice) {
        cachedTurnAdvice = { ...latchedAdvice, heldUntil: undefined };
      }
      if (strategyMode === "houseBook") holdDealerFrame();
      cancelSearch();
      latchedAdvice = null;

      const fusedWait = describeWaitSlots([reading]);
      const waitInfo = cardConflict
        ? describeWaitSlots(frames)
        : (fusedWait.summary ? fusedWait : describeWaitSlots(frames));
      // Slot names depend on the language, so keep the frames and rebuild the summary at render time.
      const waitFrames = cardConflict ? frames : (fusedWait.summary ? [reading] : frames);
      const waitSummary = (lang) => describeWaitSlots(waitFrames, lang).summary;
      if (metaConflict && !cardConflict) {
        setStatus(msg("status.waitUnknownDefault"));
      } else if (cardConflict) {
        recorder.recordAnomaly(
          "conflict",
          tr("anomaly.conflict", { detail: waitInfo.summary ? tr("anomaly.conflictDetail", { summary: waitInfo.summary }, "zh-CN") : "" }, "zh-CN"),
          new Date(),
          msg("anomaly.conflict", {
            detail: (lang) => (waitSummary(lang) ? tr("anomaly.conflictDetail", { summary: waitSummary(lang) }, lang) : ""),
          })
        );
        setStatus((lang) =>
          tr("status.waitConflict", { what: waitSummary(lang) || tr("status.waitConflictDefault", {}, lang) }, lang)
        );
      } else {
        setStatus((lang) =>
          tr("status.waitUnknown", { what: waitSummary(lang) || tr("status.waitUnknownDefault", {}, lang) }, lang)
        );
      }
      if (detailedFrames.length >= 3) {
        const activeLocks = getActiveLockedSet();
        if (!cardConflict || !lastReading) lastReading = reading;
        syncManualPickers(reading, meta, activeLocks, false);
        renderVisualBoard({
          reading,
          ourScore: meta.ourScore,
          theirScore: meta.theirScore,
          turn: meta.turn,
          lockedSlots: activeLocks,
          bannerBadge: msg("banner.pending.badge"),
          bannerTitle: (lang) =>
            tr("banner.pending.title", { what: waitSummary(lang) || tr("banner.pending.titleDefault", {}, lang) }, lang),
          bannerDetail: msg("banner.pending.detail"),
        });
      }
      return;
    }

    if (
      dec === "unchanged" &&
      nextRecheck === null &&
      !addsLocks(fusedLocks, meta) &&
      !automaticInvalid &&
      acceptedMeta &&
      acceptedMeta.inGame === meta.inGame &&
      acceptedMeta.ourScore === meta.ourScore &&
      acceptedMeta.theirScore === meta.theirScore &&
      acceptedMeta.turn === meta.turn
    ) {
      return;
    }

    const consIssue = validateConservationIssue(reading);
    if (consIssue) {
      recorder.recordAnomaly("conservation", resolve(consIssue, "zh-CN"), new Date(), consIssue);
      showUnavailable(msg("status.consFailed", { err: consIssue }));
      return;
    }

    // On slower three-frame confirmations, a single ordinary card seen
    // during a deal must not become a permanent baseline.
    const prior = stateMachine.lastCommitted?.reading.board;
    if (prior && reading.board.some((v, i) => v === RANKS[i] && prior[i] !== v &&
        detailedFrames.filter(f => f.inferred[8 + i] && f.reading.board[i] === v).length < 2)) {
      showUnavailable(msg("status.confirming"));
      return;
    }
    if (
      stateMachine.lastCommitted &&
      reading.board.includes(".") &&
      reading.board.every((v, i) => v === stateMachine.lastCommitted.reading.board[i]) &&
      stateMachine.lastCommitted.ourScore != null &&
      meta.ourScore != null &&
      stateMachine.lastCommitted.theirScore != null &&
      meta.theirScore != null
    ) {
      const dOur = meta.ourScore - stateMachine.lastCommitted.ourScore;
      const dTheir = meta.theirScore - stateMachine.lastCommitted.theirScore;
      const isPlayDelta = (d) => d === 2 || d === 4 || d === 7;
      if (((isPlayDelta(dOur) && dTheir === 0) || (isPlayDelta(dTheir) && dOur === 0)) && scoreAheadWaits < 2) {
        scoreAheadWaits++;
        showUnavailable(msg("status.confirming"));
        return;
      }
    }

    const evidence = metas.every(m => m.inGame && !m.settlement) ? detailedFrames : [];
    const outcome = stateMachine.step(reading, meta, lastPatches, fusedLocks, evidence);
    if (outcome.kind === "ignored") {
      recorder.recordAnomaly("transition", outcome.reason, new Date(), outcome.reasonSpec);
      const { key, params } = outcome.reasonSpec;
      if (key === "sm.illegalRollback" && params.new === "*") {
        showUnavailable(msg("status.jokerConflict", { rank: params.rank }));
      } else {
        showUnavailable(msg("status.transBlocked", { reason: outcome.reasonSpec }));
      }
      return;
    }

    scoreAheadWaits = 0;
    automaticInvalid = false;
    nextRecheck = null;
    lastConfirmed = source.lastResult;
    acceptedRead = reading;
    acceptedMeta = meta;
    lastReading = reading;
    if (recorder.startsTrajectory(reading, outcome.isNewMatch)) {
      if (typeof hideModeHint === "function") hideModeHint();
      dealerRoutes?.reset();
      cancelSearch();
      latchedAdvice = null;
      cachedTurnAdvice = null;
      lastSpokenSig = null;
      // The old report is already snapshotted. Don't stall a new deal on storage.
      void flushInterruptedMatch();
      recorder.startNewMatch();
      resetCache = true;
    } else if (recorder.settlement && (reading.board.includes(".") || !recorder.steps.at(-1)?.board.includes("."))) {
      // Ignore residual frames from a game already settled.
      cancelSearch();
      return;
    }

    const stepIdx = recorder.recordStep({
      reading,
      meta,
      lockedSlots: outcome.lockedSlots,
      minConfidence: latestConf,
      warning: outcome.warning,
      warningSpec: outcome.warningSpec,
      correctedJokerSlot: outcome.correctedJokerSlot,
    });
    const activeMatchID = recorder.matchID;
    certifiedDealerFrame = Boolean(!outcome.warning && !outcome.warningSpec && routeFrame(reading, meta));
    syncManualPickers(reading, meta, outcome.lockedSlots, manualOverrideActive);
    if (certifiedDealerFrame) dealerRoutes?.observe(reading, meta, { auto: true });
    else holdDealerFrame();

    if (!reading.board.includes(".")) {
      cancelSearch();
      latchedAdvice = null;
      cachedTurnAdvice = null;
      lastSpokenSig = null;
      if (recorder.settlement) recorder.settlement = recorder.mergeSettlement(recorder.settlement);
      if ($("chk-autorecord")?.checked && recorder.settlement) {
        await persistMatchReport("auto_settlement", null, recorder.settlement);
        if (stamp !== revision) return;
      } else if ($("chk-autorecord")?.checked && recorder.steps.length >= 3 && meta.ourScore !== null && meta.theirScore !== null) {
        // The score can settle a few frames after the last card. Update the same review.
        const saved = await persistMatchReport("auto_board_full");
        if (stamp !== revision) return;
        setStatus(msg("status.boardFullSaved", { ours: meta.ourScore, theirs: meta.theirScore, stem: saved.stem }));
      }
      const { ourScore, theirScore, opponentName, outcome: result } = recorder.settlement ?? meta;
      const outKey = result ?? MatchRecorder.scoreOutcome(ourScore, theirScore);
      renderVisualBoard({
        reading,
        ourScore,
        theirScore,
        turn: meta.turn,
        lockedSlots: outcome.lockedSlots,
        bannerBadge: msg("banner.boardFull.badge"),
        bannerTitle: settlementTitle(outKey, opponentName, ourScore, theirScore),
        bannerDetail: msg("banner.boardFull.detail"),
        themeOverride: outKey ? `theme-settlement-${outKey}` : null,
      });
      return;
    }

    if (meta.turn === "theirs") {
      cancelSearch();
      latchedAdvice = null;
      cachedTurnAdvice = null;
      lastSpokenSig = null;
      setStatus(msg("status.theirTurn", { ours: meta.ourScore ?? "?", theirs: meta.theirScore ?? "?" }));
      renderVisualBoard({
        reading,
        ourScore: meta.ourScore,
        theirScore: meta.theirScore,
        turn: "theirs",
        lockedSlots: outcome.lockedSlots,
        bannerTitle: msg("banner.theirTurn.title"),
        bannerDetail: msg("banner.theirTurn.detail"),
      });
      return;
    }

    if (meta.turn === "unknown") {
      cancelSearch();
      latchedAdvice = null;
      lastSpokenSig = null;
      setStatus(msg("status.turnUnknown"));
      renderVisualBoard({
        reading,
        ourScore: meta.ourScore,
        theirScore: meta.theirScore,
        turn: "unknown",
        lockedSlots: outcome.lockedSlots,
        bannerTitle: msg("banner.turnUnknown.title"),
        bannerDetail: msg("banner.turnUnknown.detail"),
      });
      return;
    }

    if (meta.ourScore !== null && meta.theirScore !== null) {
      const turnWarning = outcome.warningSpec ?? outcome.warning ?? null;
      const turnInput = {
        reading,
        ours: meta.ourScore,
        theirs: meta.theirScore,
        locked: outcome.lockedSlots,
        warning: turnWarning,
        stepIndex: stepIdx,
        matchID: activeMatchID,
      };
      const sig = computeTurnAdviceSignature(turnInput);
      if (adviceMatchesTurnSignature(pendingAdvice, sig, reading, meta.ourScore, meta.theirScore, outcome.lockedSlots, turnWarning)) {
        pendingAdvice.stepIndex = stepIdx;
        pendingAdvice.matchID = activeMatchID;
        return;
      }
      cancelSearch();
      const reusable = latchedAdvice?.topOption && !latchedAdvice.bookAdvice ? latchedAdvice : cachedTurnAdvice;
      if (adviceMatchesTurnSignature(reusable, sig, reading, meta.ourScore, meta.theirScore, outcome.lockedSlots, turnWarning)) {
        applyReusedTurnAdvice(reusable, turnInput);
        return;
      }
      evaluateAndRender(turnInput);
    } else {
      cancelSearch();
      latchedAdvice = null;
      setStatus(msg("status.scoresUnknown"));
      renderVisualBoard({
        reading,
        ourScore: meta.ourScore,
        theirScore: meta.theirScore,
        turn: "ours",
        lockedSlots: outcome.lockedSlots,
        bannerTitle: msg("banner.scoresUnknown.title"),
        bannerDetail: msg("banner.needScores.detail"),
      });
    }
  } catch (err) {
    if (stamp !== revision) return;
    console.error("[Portau] pollOnce error:", err);
    showUnavailable(msg("status.error", { err: err?.message ?? String(err) }));
  } finally {
    isPolling = false;
    if (source && source.seq !== source.consumed) pollOnce();
  }
}

function stopCapture() {
  certifiedDealerFrame = false;
  dealerRoutes?.reset();
  void flushInterruptedMatch();
  clearPollLoop();
  invalidateSamples();
  closeCardPopover();
  source?.close();
  source = null;
  lastConfirmed = null;
  updateDiagnostics();
  consecutiveOutOfGame = 0;
  lastRawCameraSig = null;
  latchedAdvice = null;
  cachedTurnAdvice = null;
  manualOverrideActive = false;
  manualGuardRawSig = null;
  lastHandledSettlementSig = null;
  lastSettlementBanner = null;
  lastSpokenSig = null;
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  const video = $("capture-video");
  if (video) video.srcObject = null;
  $("btn-toggle").disabled = true;
  $("btn-stop-share")?.classList.add("hidden");
  bindText("btn-share", "btn.share");
}

async function startCapture() {
  try {
    if (!models) {
      setStatus(msg("status.loading"));
      return;
    }
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: CAPTURE_FPS, max: 30 }, cursor: "never" },
      audio: false,
    });
    stopCapture();
    mediaStream = stream;
    isPaused = false;
    stateMachine.resetMatch();
    recorder.startNewMatch();
    resetCache = true;
    acceptedRead = null;
    acceptedMeta = null;
    latchedAdvice = null;
    cachedTurnAdvice = null;
    lastHandledSettlementSig = null;
    lastSettlementBanner = null;

    const track = stream.getVideoTracks()[0];
    const video = $("capture-video");
    lastReading = null;
    source = new FrameSource(stream, video, pollOnce, () =>
      showUnavailable(msg(track.muted ? "status.trackMuted" : "status.stalled")), checkCapture, models);
    track.addEventListener("mute", () => {
      if (mediaStream !== stream) return;
      source.stall();
    });
    track.addEventListener("unmute", () => {
      if (mediaStream !== stream) return;
      source.resetRefresh();
      source.arrival = performance.now();
      source.requestRefresh(source.arrival);
    });
    track.addEventListener("ended", () => {
      if (mediaStream !== stream) return;
      stopCapture();
      showUnavailable(msg("status.ended"));
    });

    $("btn-toggle").disabled = false;
    $("btn-stop-share")?.classList.remove("hidden");
    bindText("btn-toggle", "btn.pause");
    bindText("btn-share", "btn.shareSwitch");
    showUnavailable(msg("status.connected"));
    startPollLoop();
    source.start();
    if (track.muted) source.stall();
  } catch (err) {
    setStatus(msg("status.captureFail", { err: err.message }));
  }
}

async function togglePiP() {
  if (pipWindow) {
    pipWindow.close();
    return;
  }
  if (!("documentPictureInPicture" in window)) {
    setStatus(msg("status.pipUnsupported"));
    return;
  }
  try {
    closeCardPopover();
    const initDims = measureStageInnerSize(isCompactMode);
    const pip = await window.documentPictureInPicture.requestWindow(initDims);
    pipWindow = pip;
    copyStylesToPip(pip.document);
    pip.document.body.classList.add("is-pip");
    pip.document.body.classList.toggle("compact-pip", isCompactMode);

    const stage = $("board-stage");
    const anchor = $("manual-drawer");
    const video = $("capture-video");
    pip.document.body.appendChild(stage);
    pip.document.body.appendChild(video);
    source?.bindVideo();
    readPipChrome(pip);
    bindText("btn-pip", "btn.pipRestore");
    applyAllStatic();
    pip.addEventListener("resize", redrawConnector);
    pip.addEventListener("keydown", onWindowKeyDown);
    pip.addEventListener("blur", () => {
      closeCardPopover();
      pip.document.querySelector(".inline-score-input")?.blur();
    });
    startPollLoop();
    redrawConnector();
    pip.setTimeout(() => pollOnce(), 120);
    pip.addEventListener("pagehide", () => {
      closeCardPopover();
      document.querySelector(".shell").insertBefore(stage, anchor);
      document.body.appendChild(video);
      source?.bindVideo();
      pipWindow = null;
      bindText("btn-pip", "btn.pip");
      startPollLoop();
      redrawConnector();
    });
  } catch (err) {
    setStatus(msg("status.pipFail", { err: err.message }));
  }
}

function handleShortcutCommand(command) {
  if (command === "toggle-compact") {
    setCompactMode(!isCompactMode);
  } else if (command === "toggle-pause") {
    const btn = $("btn-toggle");
    if (btn && !btn.disabled) btn.click();
  } else if (command === "toggle-voice") {
    const chk = $("chk-voice");
    if (chk) {
      chk.checked = !chk.checked;
      chk.dispatchEvent(new Event("change"));
    }
  }
}

function onWindowKeyDown(ev) {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const target = ev.target;
  if (target && (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName))) return;
  const k = ev.key?.toLowerCase();
  if (k === "c") {
    ev.preventDefault();
    handleShortcutCommand("toggle-compact");
  } else if (k === "p") {
    ev.preventDefault();
    handleShortcutCommand("toggle-pause");
  } else if (k === "v") {
    ev.preventDefault();
    handleShortcutCommand("toggle-voice");
  }
}

function closeMoreMenu() {
  const menu = $("more-menu");
  if (!menu) return;
  if (typeof menu.hidePopover === "function") {
    try {
      if (menu.matches(":popover-open")) menu.hidePopover();
    } catch {}
  }
}

async function init() {
  const [, savedMode, uiPrefs] = await Promise.all([initLang(), loadStrategyModePref(), loadUiPrefs()]);
  strategyMode = savedMode;
  initManualPickers();
  applyAllStatic();
  if ($("chk-voice")) $("chk-voice").checked = uiPrefs.voice;
  if ($("chk-autorecord")) $("chk-autorecord").checked = uiPrefs.autorecord;
  if ($("chk-diagnostics")) {
    $("chk-diagnostics").checked = uiPrefs.diagnostics;
    $("live-diagnostics").hidden = !uiPrefs.diagnostics;
  }
  if (uiPrefs.compact) setCompactMode(true, { persist: false });
  setStatus(msg("status.initial"));
  renderVisualBoard({});
  await renderRecordsList();
  onLangChange(onLanguageChanged);
  $("btn-lang")?.addEventListener("click", () => setLang(getLang() === "zh-CN" ? "en" : "zh-CN"));

  if (!("documentPictureInPicture" in window)) {
    $("btn-pip").disabled = true;
    $("btn-pip").dataset.i18nTitle = "btn.pipUnsupported";
    $("btn-pip").title = tr("btn.pipUnsupported");
  }

  if (typeof window.showDirectoryPicker === "function") {
    $("btn-bind-dir")?.classList.remove("hidden");
  }

  try {
    const [cardRes, cardBinRes, digitRes, digitBinRes, uiRes, uiBinRes] = await Promise.all([
      fetch("assets/card_model.json"),
      fetch("assets/card_model.bin"),
      fetch("assets/digit_model.json"),
      fetch("assets/digit_model.bin"),
      fetch("assets/ui_model.json"),
      fetch("assets/ui_model.bin"),
    ]);
    const [cardManifest, cardBin, digitManifest, digitBin, uiManifest, uiBin] = await Promise.all([
      cardRes.json(),
      cardBinRes.arrayBuffer(),
      digitRes.json(),
      digitBinRes.arrayBuffer(),
      uiRes.json(),
      uiBinRes.arrayBuffer(),
    ]);
    models = {
      cards: loadFloat16Model(cardManifest, cardBin),
      digits: loadFloat16Model(digitManifest, digitBin),
      ui: loadFloat16Model(uiManifest, uiBin),
    };
    setStatus(msg("status.ready"));
  } catch (err) {
    console.warn("[Portau] Card reading could not start:", err);
    setStatus(msg("status.loadFail"));
  }

  $("btn-share").addEventListener("click", startCapture);
  $("hero-cta")?.addEventListener("click", startCapture);
  $("btn-stop-share")?.addEventListener("click", () => {
    stopCapture();
    showUnavailable(msg("status.ended"));
  });
  $("btn-toggle").addEventListener("click", () => {
    isPaused = !isPaused;
    if (isPaused) {
      holdDealerFrame();
      latchedAdvice = null;
      renderVisualBoard({ reading: lastReading, bannerTitle: msg("status.paused") });
    }
    invalidateSamples();
    automaticInvalid = true;
    bindText("btn-toggle", isPaused ? "btn.resume" : "btn.pause");
    setStatus(msg(isPaused ? "status.paused" : "status.resumed"));
    updateDiagnostics();
  });
  $("chk-diagnostics").addEventListener("change", (ev) => {
    $("live-diagnostics").hidden = !ev.target.checked;
    updateDiagnostics();
    syncPipWindowSize();
    saveUiPrefs();
  });
  $("chk-autorecord")?.addEventListener("change", () => saveUiPrefs());
  $("btn-pip").addEventListener("click", togglePiP);
  $("btn-stage-compact").addEventListener("click", () => setCompactMode(!isCompactMode));
  $("btn-bind-dir")?.addEventListener("click", async () => {
    closeMoreMenu();
    await bindLocalDirectory();
  });

  dealerRoutes = setupDealerRoutePanel({ getNode: $, getLang,
    getFrame: () => certifiedDealerFrame && !automaticInvalid && !isPaused ? routeFrame(acceptedRead, acceptedMeta) : null,
    allowAction: action => {
      if (action.kind !== "tradeOne" && action.kind !== "tradeAll") return true;
      const locked = getActiveLockedSet();
      if (action.kind === "tradeOne") return locked.size < 4 && !locked.has(action.index);
      const frame = acceptedMeta && acceptedRead;
      return frame && PortauPosition.read(frame, acceptedMeta.ourScore, acceptedMeta.theirScore,
        [...locked], Math.max(0, 4 - locked.size))?.actions().some(a => a.kind === "tradeAll");
    },
    onChange: refreshDealerAdvice });
  dealerRoutes.setEnabled(strategyMode === "houseBook");
  onLangChange(dealerRoutes.paint);
  const strategyControl = $("strategy-mode");
  strategyControl.value = strategyMode;
  strategyControl.addEventListener("change", (ev) => {
    const next = ev.target.value;
    if (!["houseBook", "player", "yield"].includes(next) || strategyMode === next) return;
    strategyMode = next;
    saveStrategyModePref(next);
    hideModeHint();
    dealerRoutes?.setEnabled(next === "houseBook");
    cancelSearch();
    latchedAdvice = null;
    cachedTurnAdvice = null;
    lastSpokenSig = null;
    window.speechSynthesis?.cancel();
    // Re-evaluate only a settled, valid frame; never force a turn on a stale one.
    const reading = acceptedRead, meta = acceptedMeta;
    if (next === "houseBook" && certifiedDealerFrame && !isPaused && !automaticInvalid && !manualOverrideActive &&
        meta?.inGame && reading && !validateConservationIssue(reading)) {
      dealerRoutes?.observe(reading, meta, { auto: true });
    }
    if (!isPaused && !automaticInvalid && meta?.inGame && meta.turn === "ours" &&
        meta.ourScore != null && meta.theirScore != null && reading?.board.includes(".") &&
        canScoreReading(reading) && !reading.theirs.includes("?") && !validateConservationIssue(reading)) {
      void evaluateAndRender({ reading, ours: meta.ourScore, theirs: meta.theirScore, locked: getActiveLockedSet() });
    } else if (lastBoardArgs?.topOption) {
      renderVisualBoard({ reading, ourScore: meta?.ourScore, theirScore: meta?.theirScore, turn: meta?.turn });
    }
  });
  $("btn-switch-dealer")?.addEventListener("click", () => {
    const sel = $("strategy-mode");
    if (!sel) return;
    sel.value = "houseBook";
    sel.dispatchEvent(new Event("change"));
  });
  $("btn-dismiss-mode-hint")?.addEventListener("click", () => hideModeHint());

  $("chk-voice")?.addEventListener("change", (ev) => {
    saveUiPrefs();
    if (!ev.target.checked) {
      lastSpokenSig = null;
      try { window.speechSynthesis?.cancel(); } catch {}
    } else if (latchedAdvice?.topOption) {
      const prompt = voiceText(latchedAdvice.topOption.action, latchedAdvice.ours, latchedAdvice.lockedSlots, getLang());
      maybeSpeakPrompt(prompt, `manual-voice-${Date.now()}`, true);
    }
  });

  $("card-popover-close")?.addEventListener("click", () => closeCardPopover());
  $("card-popover")?.addEventListener("toggle", (ev) => {
    if (ev.newState === "closed") {
      activePickerTarget = null;
    }
  });
  $("btn-toggle-slot-lock")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!activePickerTarget || activePickerTarget.zone !== "ours") return;
    const idx = activePickerTarget.idx;
    const locked = getActiveLockedSet();
    if (locked.has(idx)) locked.delete(idx);
    else locked.add(idx);
    const nowLocked = locked.has(idx);
    closeCardPopover();
    commitInteractiveEdit(msg("edit.lock", { n: idx + 1, state: msg(nowLocked ? "edit.lockOn" : "edit.lockOff") }), locked);
  });

  for (const [badgeId, side] of [["our-score-badge", "ours"], ["opp-score-badge", "theirs"]]) {
    const badge = $(badgeId);
    badge?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      startInlineScoreEdit(side);
    });
    badge?.addEventListener("keydown", (ev) => {
      if (ev.target !== badge) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        startInlineScoreEdit(side);
      }
    });
  }

  $("btn-save").addEventListener("click", async () => {
    closeMoreMenu();
    try {
      const saved = await persistMatchReport("manual");
      if (saved.syncedDirName) {
        setStatus(msg("status.savedDir", { dir: saved.syncedDirName, stem: saved.stem }));
      } else {
        downloadFile(`${saved.stem}.md`, saved.markdownText, "text/markdown;charset=utf-8");
        setStatus(msg("status.savedDownload", { stem: saved.stem }));
      }
    } catch (err) {
      setStatus(msg("status.saveFail", { err: err.message }));
    }
  });

  $("btn-apply").addEventListener("click", () => {
    if (!lastReading || !canScoreReading(lastReading)) {
      setStatus(msg("status.needCards"));
      return;
    }
    const o = parseInt($("in-our-score").value, 10);
    const th = parseInt($("in-their-score").value, 10);
    if (!Number.isInteger(o) || !Number.isInteger(th) || o < 0 || o > 84 || th < 0 || th > 84) {
      setStatus(msg("status.scoreRange"));
      return;
    }
    const lockStr = $("in-locked").value.trim();
    const locked = new Set();
    for (const ch of lockStr) {
      const n = parseInt(ch, 10);
      if (n >= 1 && n <= 4) locked.add(n - 1);
    }
    if (lastReading.theirs.includes("?")) {
      setStatus(msg("status.needTheirs"));
      return;
    }
    const consIssue = validateConservationIssue(lastReading);
    if (consIssue) {
      setStatus(msg("status.consFailed", { err: consIssue }));
      return;
    }
    commitInteractiveEdit(msg("edit.manualCalc"), locked);
  });

  $("btn-export-all")?.addEventListener("click", exportAllMatches);
  $("btn-menu-export-all")?.addEventListener("click", () => {
    closeMoreMenu();
    void exportAllMatches();
  });

  $("btn-clear-records").addEventListener("click", async () => {
    try {
      if (clearConfirmCount === null) {
        const list = await loadSavedMatches();
        if (!list.length) return;
        clearConfirmCount = list.length;
        $("btn-clear-records")?.classList.add("is-danger");
        bindText("btn-clear-records", "records.clearConfirm", { n: clearConfirmCount });
        clearConfirmTimer = setTimeout(resetClearConfirm, 3000);
        return;
      }
      resetClearConfirm();
      await queueReportWrite(() => storeSavedMatches([]));
      await renderRecordsList();
    } catch (err) {
      resetClearConfirm();
      setStatus(msg("status.saveFail", { err: err.message }));
    }
  });

  document.addEventListener("keydown", onWindowKeyDown);
  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (message?.type === "portau-command" && message.command) {
        handleShortcutCommand(message.command);
      }
    });
  }
}

init();
