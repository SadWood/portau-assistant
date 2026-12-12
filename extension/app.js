import { RANKS } from "./src/geometry.js";
import { loadFloat16Model, runModelCPU } from "./src/cnn.js";
import { createWebGLCardRunner } from "./src/cnn_webgl.js";
import { recognizeCards, recognizeMeta, fuseDetailedReadings } from "./src/recognizer.js";
import {
  MatchStateMachine,
  slotPoints,
  canScoreReading,
  validateConservationIssue,
  hasKnownConflict,
  describeWaitSlots,
  fuseVisualLockedSlots,
  fuseMetaReadings,
  recoverSameMatchBoardRanks,
} from "./src/state_machine.js";
import {
  PortauPosition,
  searchPortauV2,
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

let cardModel = null;
let digitModel = null;
let uiModel = null;
let mediaStream = null;
let captureMode = "none";
let frameReader = null;
let latestVideoFrame = null;
let latestFrameSeq = 0;
let latestFrameArrivedAt = 0;
let lastProcessedFrameSeq = -1;
let consecutiveOutOfGame = 0;
let trackMuted = false;
let isPolling = false;
let isPaused = false;
let pollTimer = null;
let pollTimerOwner = null;
let pipWindow = null;
let isCompactMode = false;
let lastConnector = null;
let lastFrameSig = null;
let lastFrameChangeAt = 0;

function clearPollLoop() {
  if (pollTimer !== null) {
    (pollTimerOwner || window).clearInterval(pollTimer);
    pollTimer = null;
    pollTimerOwner = null;
  }
}

function startPollLoop() {
  clearPollLoop();
  if (!mediaStream) return;
  const owner = activeWindow();
  pollTimerOwner = owner;
  pollTimer = owner.setInterval(pollOnce, 350);
}

function sleepActive(ms) {
  return new Promise((resolve) => {
    const owner = activeWindow();
    let settled = false;
    let ownerTimer = null;
    let fallbackTimer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (ownerTimer !== null) {
        try { owner.clearTimeout(ownerTimer); } catch {}
      }
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
      }
      if (owner !== window) {
        try { owner.removeEventListener("pagehide", done); } catch {}
      }
      resolve();
    };
    if (owner !== window) {
      owner.addEventListener("pagehide", done, { once: true });
      fallbackTimer = window.setTimeout(done, ms + 250);
    }
    ownerTimer = owner.setTimeout(done, ms);
  });
}

const stateMachine = new MatchStateMachine();
const recorder = new MatchRecorder();
const slotCache = {};

function clearSlotCache() {
  delete slotCache.patches;
  delete slotCache.probs;
  delete slotCache.chosenK;
}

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
let lastHandledSettlementSig = null;
let lastSettlementBanner = null;
let lastSpokenSig = null;
let boundDirHandle = null;
let activePickerTarget = null;
let editingScoreSide = null;
let analysisToken = 0;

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

function rawSigOf(reading, meta) {
  if (!reading || !meta) return "";
  return `${reading.board.join(",")}|${reading.ours.join(",")}|${reading.theirs.join(",")}|${meta.inGame ? 1 : 0}:${meta.ourScore ?? "?"}:${meta.theirScore ?? "?"}:${meta.turn}`;
}

function computeSoftFollowDecision(detailedFrames, rawFrames, fusedReading, previous) {
  if (detailedFrames.length < 3 || hasKnownConflict(rawFrames)) return "wait";
  if (!canScoreReading(fusedReading) || fusedReading.theirs.includes("?")) return "wait";
  if (previous && sameReading(previous, fusedReading)) return "unchanged";
  return "update";
}

function canHoldHoverLatch(reading, meta) {
  if (!latchedAdvice) return false;
  if (!meta.inGame) return false;
  if (meta.turn === "theirs") return false;
  if (meta.ourScore !== null && meta.ourScore !== latchedAdvice.ourScore) return false;
  if (meta.theirScore !== null && meta.theirScore !== latchedAdvice.theirScore) return false;
  for (let s = 0; s < 13; s++) {
    const cell = reading.board[s];
    if (cell !== "?" && cell !== latchedAdvice.board[s]) {
      return false;
    }
  }
  return true;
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
  return new Promise((resolve) => {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      chrome.storage.local.get([STORAGE_KEY], (res) => resolve(res[STORAGE_KEY] ?? []));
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
  return new Promise((resolve) => {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      chrome.storage.local.set({ [STORAGE_KEY]: capped }, resolve);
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
  } catch (err) {
    if (err?.name !== "AbortError") {
      setStatus(msg("status.dirFail", { err: err?.message ?? String(err) }));
    }
  }
}

async function persistMatchReport(trigger, note = null, settlement = null) {
  const built = recorder.buildReport({ trigger, settlement, note, lang: getLang() });
  const list = await loadSavedMatches();
  list.unshift({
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
  built.syncedDirName = await syncReportToBoundDir(built, trigger === "manual");
  await renderRecordsList();
  return built;
}

async function renderRecordsList() {
  const el = $("records-list");
  if (!el) return;
  const list = await loadSavedMatches();
  if (!list.length) {
    el.textContent = tr("records.empty");
    return;
  }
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

function setCompactMode(next) {
  isCompactMode = Boolean(next);
  const stage = $("board-stage");
  if (stage) stage.classList.toggle("is-compact", isCompactMode);
  for (const id of ["btn-compact", "btn-stage-compact"]) {
    const btn = $(id);
    if (btn) {
      bindText(id, isCompactMode ? "btn.full" : "btn.compact");
      btn.setAttribute("aria-pressed", String(isCompactMode));
    }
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
function commitInteractiveEdit(editSummary, nextLocked = null) {
  const reading = ensureEditableReading();
  lastReading = reading;
  manualOverrideActive = true;
  manualGuardRawSig = lastRawCameraSig;

  const { ourScore, theirScore } = getActiveScores();
  const locked = nextLocked ?? getActiveLockedSet();
  stateMachine.setManualLockedSlots(locked);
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

  stateMachine.step(reading, { inGame: true, ourScore, theirScore, turn: "ours" }, [], locked);
  acceptedRead = reading;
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
  commitInteractiveEdit(msg("edit.board", { rank, what }));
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
  input.value = prevVal !== null ? String(prevVal) : "0";
  input.setAttribute("aria-label", tr(side === "ours" ? "table.scoreOursAria" : "table.scoreOppAria"));
  valEl.appendChild(input);

  let finished = false;
  const restore = () => {
    if (editingScoreSide === side) editingScoreSide = null;
    valEl.textContent = prevVal !== null ? tr("unit.points", { n: prevVal }) : "--";
  };
  const commit = () => {
    if (finished) return;
    finished = true;
    if (editingScoreSide === side) editingScoreSide = null;
    const parsed = parseScoreField(input.value);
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
  input.addEventListener("blur", () => commit());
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
  hero.className = `hero-card ${themeClassFor(topOption?.action, isLockedWin, themeOverride)}`;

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
      srcIdx = ourArr.findIndex((c, i) => !lockedSlots.has(i) && c === rankStr);
      if (srcIdx < 0) srcIdx = ourArr.indexOf(rankStr);
      dstSlot = act.slot;
    } else if (act.kind === "reclaim") {
      const rankStr = RANKS[act.slot];
      srcIdx = ourArr.findIndex((c, i) => !lockedSlots.has(i) && c === rankStr);
      if (srcIdx < 0) srcIdx = ourArr.indexOf(rankStr);
      dstSlot = act.slot;
    }
  }

  if (topOption) {
    const act = topOption.action;
    badgeEl.textContent = tr(act.kind === "play" && isLockedWin ? "hero.badge.lockedWin" : `hero.badge.${act.kind}`);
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
    subEl.textContent = tr("hero.sub", { margin: marginStr });

    winBox.classList.remove("hidden");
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
    winBox.classList.add("hidden");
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
    tile.className = `card-tile opp-card ${c === "?" ? "card-unknown" : c === "Joker" ? "card-joker" : "card-normal"}`;
    tile.textContent = tileLabel(c, lang);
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
    tile.className = `card-tile our-card ${c === "?" ? "card-unknown" : c === "Joker" ? "card-joker" : "card-normal"}`;
    tile.textContent = tileLabel(c, lang);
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
  win.requestAnimationFrame(() => drawConnector(srcEl, dstEl, color));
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
  const onHandEdit = () => {
    const ours = [...$("pick-ours").querySelectorAll("select")].map((s) => s.value);
    const theirs = [...$("pick-theirs").querySelectorAll("select")].map((s) => s.value);
    const board = [...$("pick-board").querySelectorAll("select")].map((s) => s.value);
    lastReading = { board, ours, theirs };
    commitInteractiveEdit(msg("edit.manual"));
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

function evaluateAndRender({
  reading,
  ours,
  theirs,
  locked,
  warning = null,
  stepIndex = null,
  matchID = null,
  statusPrefix = null,
}) {
  const token = ++analysisToken;
  const lockedArr = [...locked].sort((a, b) => a - b);
  const left = Math.max(0, 4 - lockedArr.length);
  const pos = PortauPosition.read(reading, ours, theirs, lockedArr, left, 4);
  const options = pos && !pos.finished ? searchPortauV2(pos, 256) : [];
  if (token !== analysisToken) return;

  if (!options.length) {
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
  const isLockedWin = top.meanWinShare >= 0.999 && top.action.kind === "play";
  const topPct = Math.round(top.meanWinShare * 100);
  const { reasonKey, isCloseTie } = explainSearchRecommendation(pos, options);
  const voicePrompt = voiceText(top.action, reading.ours, locked, getLang());
  const alternatives = visibleAlternativeOptions(options);

  if (stepIndex !== null) {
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
  };

  setStatus((lang) => {
    const head = [tr("status.score", { ours, theirs }, lang), statusPrefix ? resolve(statusPrefix, lang) : null]
      .filter(Boolean)
      .join(" · ");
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
  });

  const voiceSig = `${reading.board.join(",")}|${reading.ours.join(",")}|${ours}:${theirs}|${lockedArr.join(",")}|${voicePrompt}`;
  maybeSpeakPrompt(voicePrompt, voiceSig);
}

const capCanvas = typeof OffscreenCanvas !== "undefined"
  ? new OffscreenCanvas(1, 1)
  : document.createElement("canvas");
const capCtx = capCanvas.getContext("2d", { willReadFrequently: true });

function computeFrameSig(rgba, w, h) {
  const sig = new Int32Array(64);
  let k = 0;
  for (let gy = 0; gy < 8; gy++) {
    const y = Math.min(h - 1, Math.floor(((gy + 1) / 9) * h));
    for (let gx = 0; gx < 8; gx++) {
      const x = Math.min(w - 1, Math.floor(((gx + 1) / 9) * w));
      const off = (y * w + x) * 4;
      sig[k++] = (rgba[off] << 16) | (rgba[off + 1] << 8) | rgba[off + 2];
    }
  }
  return sig;
}

function frameSigChanged(a, b) {
  if (!a || !b || a.length !== b.length) return true;
  let changed = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const d =
      Math.abs(((a[i] >> 16) & 0xff) - ((b[i] >> 16) & 0xff)) +
      Math.abs(((a[i] >> 8) & 0xff) - ((b[i] >> 8) & 0xff)) +
      Math.abs((a[i] & 0xff) - (b[i] & 0xff));
    if (d > 12 && ++changed >= 2) return true;
  }
  return false;
}

function closeLatestVideoFrame() {
  if (latestVideoFrame) {
    try { latestVideoFrame.close(); } catch {}
    latestVideoFrame = null;
  }
}

function drawSourceRGBA(source, srcW, srcH) {
  if (!srcW || !srcH) return null;
  const scale = Math.min(1, 2048 / srcW);
  const w = Math.max(320, Math.round(srcW * scale));
  const h = Math.max(200, Math.round(srcH * scale));
  if (capCanvas.width !== w || capCanvas.height !== h) {
    capCanvas.width = w;
    capCanvas.height = h;
  }
  capCtx.drawImage(source, 0, 0, w, h);
  return { rgba: capCtx.getImageData(0, 0, w, h).data, w, h };
}

function startMstpPump(stream, track) {
  const processor = new MediaStreamTrackProcessor({ track });
  const reader = processor.readable.getReader();
  frameReader = reader;
  (async () => {
    try {
      while (mediaStream === stream) {
        const { value: vf, done } = await reader.read();
        if (done || mediaStream !== stream) {
          if (vf) {
            try { vf.close(); } catch {}
          }
          break;
        }
        if (!vf) continue;
        closeLatestVideoFrame();
        latestVideoFrame = vf;
        latestFrameSeq++;
        latestFrameArrivedAt = Date.now();
        if (latestFrameSeq === 1) {
          pollOnce();
        }
      }
    } catch {
      if (mediaStream === stream && latestFrameSeq === 0 && captureMode === "mstp") {
        captureMode = "video";
        const video = $("capture-video");
        if (video) {
          video.srcObject = stream;
          video.play().catch(() => {});
        }
      }
    } finally {
      if (frameReader === reader) frameReader = null;
    }
  })();
}

function grabVideoRGBA() {
  const track = mediaStream?.getVideoTracks?.()[0];
  if (!track || track.readyState !== "live") return null;
  if (trackMuted || Boolean(track.muted)) {
    return { rgba: null, w: 0, h: 0, trackMuted: true, source: "muted", frameSeq: -1 };
  }

  let frame = null;
  let frameSeq = -1;
  if (captureMode === "mstp") {
    if (!latestVideoFrame) return null;
    const srcW = latestVideoFrame.displayWidth || latestVideoFrame.codedWidth;
    const srcH = latestVideoFrame.displayHeight || latestVideoFrame.codedHeight;
    frame = drawSourceRGBA(latestVideoFrame, srcW, srcH);
    frameSeq = latestFrameSeq;
  } else if (captureMode === "video") {
    const video = $("capture-video");
    if (!video) return null;
    if (video.paused) video.play().catch(() => {});
    if (!video.videoWidth || !video.videoHeight) return null;
    frame = drawSourceRGBA(video, video.videoWidth, video.videoHeight);
  }
  if (!frame) return null;

  const sig = computeFrameSig(frame.rgba, frame.w, frame.h);
  if (frameSigChanged(sig, lastFrameSig)) {
    lastFrameSig = sig;
    lastFrameChangeAt = Date.now();
  }
  return { ...frame, trackMuted: false, source: captureMode, frameSeq };
}

function settlementTitle(outcome, opponentName, ourScore, theirScore) {
  return msg("settle.title", {
    outcome: msg(["win", "loss", "tie"].includes(outcome) ? `settle.${outcome}` : "settle.generic"),
    opp: opponentName === "house" ? msg("opp.house") : opponentName,
    ours: ourScore ?? "?",
    theirs: theirScore ?? "?",
  });
}

async function pollOnce() {
  if (!mediaStream || isPaused || isPolling) return;
  if (editingScoreSide !== null || activePickerTarget !== null) return;
  if (
    !automaticInvalid &&
    acceptedRead &&
    acceptedMeta &&
    captureMode === "mstp" &&
    latestFrameSeq > 0 &&
    latestFrameSeq === lastProcessedFrameSeq
  ) {
    return;
  }
  isPolling = true;
  const streamRef = mediaStream;
  try {
    const detailedFrames = [];
    const frames = [];
    const metas = [];
    const visLocks = [];
    let lastPatches = [];
    let latestConf = 0;
    let lastSampleSeq = -1;
    let droppedTail = false;
    const maxSamples = 4;

    for (let i = 0; i < maxSamples && detailedFrames.length < 3; i++) {
      if (i > 0) await sleepActive(120);
      if (mediaStream !== streamRef || isPaused) return;
      const frame = grabVideoRGBA();
      if (!frame) return;
      if (frame.trackMuted) {
        automaticInvalid = true;
        clearSlotCache();
        setStatus(msg("status.trackMuted"));
        return;
      }
      lastSampleSeq = frame.frameSeq;
      const det = recognizeCards(frame.rgba, frame.w, frame.h, cardModel, slotCache);
      const meta = recognizeMeta(frame.rgba, frame.w, frame.h, det.reading, digitModel, det.viewport, uiModel);
      detailedFrames.push(det);
      frames.push(det.reading);
      metas.push(meta);
      visLocks.push(det.visualLockedSlots);
      lastPatches = det.ourPatches;
      latestConf = det.minAcceptedConfidence;

      if (!meta.inGame && !meta.settlement && detailedFrames.length === 1) break;
      if (!meta.inGame && meta.settlement && detailedFrames.length >= 2) break;

      if (
        detailedFrames.length === 1 &&
        !droppedTail &&
        manualOverrideActive &&
        meta.inGame &&
        rawSigOf(det.reading, meta) === manualGuardRawSig
      ) {
        lastProcessedFrameSeq = lastSampleSeq;
        return;
      }

      if (
        detailedFrames.length === 1 &&
        !droppedTail &&
        !automaticInvalid &&
        !manualOverrideActive &&
        acceptedRead &&
        acceptedMeta &&
        acceptedMeta.inGame === meta.inGame &&
        acceptedMeta.ourScore === meta.ourScore &&
        acceptedMeta.theirScore === meta.theirScore &&
        acceptedMeta.turn === meta.turn &&
        sameReading(det.reading, acceptedRead)
      ) {
        lastProcessedFrameSeq = lastSampleSeq;
        return;
      }
      if (hasKnownConflict(frames)) {
        if (!droppedTail && detailedFrames.length === 2) {
          droppedTail = true;
          detailedFrames.shift();
          frames.shift();
          metas.shift();
          visLocks.shift();
          clearSlotCache();
        } else {
          break;
        }
      }
    }

    let reading = fuseDetailedReadings(detailedFrames);
    const meta = fuseMetaReadings(metas);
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
    const currentRawSig = rawSigOf(reading, meta);
    lastRawCameraSig = currentRawSig;

    if (!meta.inGame) {
      if (meta.settlement) {
        consecutiveOutOfGame = 2;
        automaticInvalid = true;
        latchedAdvice = null;
        manualOverrideActive = false;
        manualGuardRawSig = null;
        lastSpokenSig = null;

        const settlementInfo = {
          ...meta.settlement,
          opponentName: meta.settlement.opponentName || "house",
          ourScore: meta.settlement.ourScore ?? acceptedMeta?.ourScore ?? null,
          theirScore: meta.settlement.theirScore ?? acceptedMeta?.theirScore ?? null,
        };
        const heroTitle = settlementTitle(settlementInfo.outcome, settlementInfo.opponentName, settlementInfo.ourScore, settlementInfo.theirScore);
        const settleSig = `${settlementInfo.outcome}|${settlementInfo.ourScore}:${settlementInfo.theirScore}|${settlementInfo.opponentName}`;

        if (lastHandledSettlementSig !== settleSig) {
          lastHandledSettlementSig = settleSig;
          let savedInfo = null;
          if ($("chk-autorecord")?.checked && !recorder.hasAutoSavedCurrentMatch) {
            try {
              savedInfo = await persistMatchReport("auto_settlement", null, settlementInfo);
            } catch {}
          }
          stateMachine.resetMatch();
          recorder.startNewMatch();
          acceptedRead = null;
          acceptedMeta = null;
          clearSlotCache();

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
      const boardStillMatchesLatch =
        latchedAdvice !== null &&
        boardKnownCount >= 10 &&
        meta.turn !== "theirs" &&
        (meta.ourScore !== null || meta.theirScore !== null) &&
        (meta.ourScore === null || meta.ourScore === latchedAdvice.ourScore) &&
        (meta.theirScore === null || meta.theirScore === latchedAdvice.theirScore) &&
        reading.board.every((cell, s) => cell === "?" || cell === latchedAdvice.board[s]);
      if (boardStillMatchesLatch) {
        consecutiveOutOfGame = 0;
        automaticInvalid = true;
        clearSlotCache();
        setStatus(msg("status.latched"));
        return;
      }

      consecutiveOutOfGame++;
      if (acceptedMeta?.inGame && consecutiveOutOfGame < 2) {
        return;
      }
      automaticInvalid = true;
      latchedAdvice = null;
      manualOverrideActive = false;
      manualGuardRawSig = null;
      lastSpokenSig = null;

      const wasNearEnd = (stateMachine.lastCommitted?.reading.board.filter((c) => c !== ".").length ?? 0) >= 11;
      if ($("chk-autorecord")?.checked && recorder.canAutoSaveCompleteMatch(4) && wasNearEnd) {
        await persistMatchReport("auto_settlement").catch(() => {});
        setStatus(msg("status.matchOverSaved"));
      } else if (lastSettlementBanner) {
        setStatus(lastSettlementBanner.detail);
      } else {
        setStatus(msg("status.noGame"));
      }
      if (wasNearEnd) {
        stateMachine.resetMatch();
        recorder.startNewMatch();
        acceptedRead = null;
        acceptedMeta = null;
        clearSlotCache();
      }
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

    const dec = computeSoftFollowDecision(detailedFrames, frames, reading, acceptedRead);
    if (dec === "wait") {
      automaticInvalid = true;
      clearSlotCache();
      if (canHoldHoverLatch(reading, meta)) {
        setStatus(msg("status.latched"));
        return;
      }
      latchedAdvice = null;

      const fusedWait = describeWaitSlots([reading]);
      const waitInfo = hasKnownConflict(frames)
        ? describeWaitSlots(frames)
        : (fusedWait.summary ? fusedWait : describeWaitSlots(frames));
      const now = Date.now();
      const frozen = now - lastFrameChangeAt >= 4000 && (captureMode !== "mstp" || now - latestFrameArrivedAt >= 4000);
      // Slot names depend on the language, so keep the frames and rebuild the summary at render time.
      const waitFrames = hasKnownConflict(frames) ? frames : (fusedWait.summary ? [reading] : frames);
      const waitSummary = (lang) => describeWaitSlots(waitFrames, lang).summary;
      const freezeHint = (lang) => (frozen ? tr("status.freezeHint", {}, lang) : "");
      if (hasKnownConflict(frames)) {
        recorder.recordAnomaly(
          "conflict",
          tr("anomaly.conflict", { detail: waitInfo.summary ? tr("anomaly.conflictDetail", { summary: waitInfo.summary }, "zh-CN") : "" }, "zh-CN"),
          new Date(),
          msg("anomaly.conflict", {
            detail: (lang) => (waitSummary(lang) ? tr("anomaly.conflictDetail", { summary: waitSummary(lang) }, lang) : ""),
          })
        );
        setStatus((lang) =>
          tr("status.waitConflict", { what: waitSummary(lang) || tr("status.waitConflictDefault", {}, lang), hint: freezeHint(lang) }, lang)
        );
      } else {
        setStatus((lang) =>
          tr("status.waitUnknown", { what: waitSummary(lang) || tr("status.waitUnknownDefault", {}, lang), hint: freezeHint(lang) }, lang)
        );
      }
      if (meta.inGame && detailedFrames.length >= 3 && !hasKnownConflict(frames) && !manualOverrideActive) {
        const activeLocks = getActiveLockedSet();
        lastReading = reading;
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

    if (manualOverrideActive) {
      if (currentRawSig === manualGuardRawSig) {
        lastProcessedFrameSeq = lastSampleSeq;
        return;
      }
      manualOverrideActive = false;
      manualGuardRawSig = null;
    }

    if (
      dec === "unchanged" &&
      !automaticInvalid &&
      acceptedMeta &&
      acceptedMeta.inGame === meta.inGame &&
      acceptedMeta.ourScore === meta.ourScore &&
      acceptedMeta.theirScore === meta.theirScore &&
      acceptedMeta.turn === meta.turn
    ) {
      lastProcessedFrameSeq = lastSampleSeq;
      return;
    }

    const consIssue = validateConservationIssue(reading);
    if (consIssue) {
      automaticInvalid = true;
      latchedAdvice = null;
      recorder.recordAnomaly("conservation", resolve(consIssue, "zh-CN"), new Date(), consIssue);
      setStatus(msg("status.consFailed", { err: consIssue }));
      return;
    }

    const outcome = stateMachine.step(reading, meta, lastPatches, fusedLocks);
    if (outcome.kind === "ignored") {
      automaticInvalid = true;
      latchedAdvice = null;
      recorder.recordAnomaly("transition", outcome.reason, new Date(), outcome.reasonSpec);
      setStatus(msg("status.transBlocked", { reason: outcome.reasonSpec }));
      return;
    }

    automaticInvalid = false;
    acceptedRead = reading;
    acceptedMeta = meta;
    lastReading = reading;
    lastProcessedFrameSeq = lastSampleSeq;
    if (outcome.isNewMatch) {
      latchedAdvice = null;
      lastSpokenSig = null;
      recorder.startNewMatch();
      clearSlotCache();
    }

    const stepIdx = recorder.recordStep({
      reading,
      meta,
      lockedSlots: outcome.lockedSlots,
      minConfidence: latestConf,
      warning: outcome.warning,
      warningSpec: outcome.warningSpec,
    });
    const activeMatchID = recorder.matchID;
    syncManualPickers(reading, meta, outcome.lockedSlots, manualOverrideActive);

    if (!reading.board.includes(".")) {
      latchedAdvice = null;
      lastSpokenSig = null;
      if ($("chk-autorecord")?.checked && recorder.canAutoSaveCompleteMatch(3) && meta.ourScore !== null && meta.theirScore !== null) {
        const saved = await persistMatchReport("auto_board_full");
        setStatus(msg("status.boardFullSaved", { ours: meta.ourScore, theirs: meta.theirScore, stem: saved.stem }));
      }
      const outKey = (meta.ourScore ?? 0) > (meta.theirScore ?? 0) ? "win" : (meta.ourScore ?? 0) === (meta.theirScore ?? 0) ? "tie" : "loss";
      renderVisualBoard({
        reading,
        ourScore: meta.ourScore,
        theirScore: meta.theirScore,
        turn: meta.turn,
        lockedSlots: outcome.lockedSlots,
        bannerBadge: msg("banner.boardFull.badge"),
        bannerTitle: settlementTitle(outKey, "house", meta.ourScore, meta.theirScore),
        bannerDetail: msg("banner.boardFull.detail"),
        themeOverride: `theme-settlement-${outKey}`,
      });
      return;
    }

    if (meta.turn === "theirs") {
      latchedAdvice = null;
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
      evaluateAndRender({
        reading,
        ours: meta.ourScore,
        theirs: meta.theirScore,
        locked: outcome.lockedSlots,
        warning: outcome.warningSpec ?? outcome.warning,
        stepIndex: stepIdx,
        matchID: activeMatchID,
      });
    } else {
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
    console.error("[Portau] pollOnce error:", err);
    setStatus(msg("status.error", { err: err?.message ?? String(err) }));
  } finally {
    isPolling = false;
  }
}

function stopCapture() {
  clearPollLoop();
  clearSlotCache();
  closeCardPopover();
  if (frameReader) {
    frameReader.cancel().catch(() => {});
    frameReader = null;
  }
  closeLatestVideoFrame();
  captureMode = "none";
  latestFrameSeq = 0;
  lastProcessedFrameSeq = -1;
  consecutiveOutOfGame = 0;
  trackMuted = false;
  lastFrameSig = null;
  latchedAdvice = null;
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
  bindText("btn-share", "btn.share");
}

async function startCapture() {
  try {
    if (!cardModel || !digitModel || !uiModel) {
      setStatus(msg("status.loading"));
      return;
    }
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 10, max: 15 }, cursor: "never" },
      audio: false,
    });
    stopCapture();
    mediaStream = stream;
    isPaused = false;
    stateMachine.resetMatch();
    recorder.startNewMatch();
    clearSlotCache();
    acceptedRead = null;
    acceptedMeta = null;
    latchedAdvice = null;
    lastHandledSettlementSig = null;
    lastSettlementBanner = null;

    const track = stream.getVideoTracks()[0];
    trackMuted = Boolean(track?.muted);
    lastFrameSig = null;
    lastFrameChangeAt = Date.now();
    latestFrameSeq = 0;
    latestFrameArrivedAt = Date.now();
    lastProcessedFrameSeq = -1;
    consecutiveOutOfGame = 0;

    if (track) {
      track.addEventListener("mute", () => {
        if (mediaStream !== stream) return;
        trackMuted = true;
        setStatus(msg("status.trackMuted"));
      });
      track.addEventListener("unmute", () => {
        if (mediaStream !== stream) return;
        trackMuted = false;
        lastFrameChangeAt = Date.now();
        latestFrameArrivedAt = Date.now();
        pollOnce();
      });
      track.addEventListener("ended", () => {
        if (mediaStream !== stream) return;
        stopCapture();
        setStatus(msg("status.ended"));
      });
    }

    const video = $("capture-video");
    if (track && typeof MediaStreamTrackProcessor === "function") {
      captureMode = "mstp";
      if (video) video.srcObject = null;
      startMstpPump(stream, track);
    } else {
      captureMode = "video";
      if (video) {
        video.srcObject = stream;
        await video.play();
      }
    }

    $("btn-toggle").disabled = false;
    bindText("btn-toggle", "btn.pause");
    bindText("btn-share", "btn.shareSwitch");
    setStatus(msg("status.connected"));
    startPollLoop();
    pollOnce();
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
    if (video) {
      pip.document.body.appendChild(video);
      if (captureMode === "video" && mediaStream) {
        if (video.srcObject !== mediaStream) video.srcObject = mediaStream;
        video.play().catch(() => {});
      }
    }
    readPipChrome(pip);
    bindText("btn-pip", "btn.pipRestore");
    applyAllStatic();
    pip.addEventListener("resize", redrawConnector);
    startPollLoop();
    redrawConnector();
    pip.setTimeout(() => pollOnce(), 120);
    pip.addEventListener("pagehide", () => {
      closeCardPopover();
      document.querySelector(".shell").insertBefore(stage, anchor);
      if (video) {
        document.body.appendChild(video);
        if (captureMode === "video" && mediaStream) {
          if (video.srcObject !== mediaStream) video.srcObject = mediaStream;
          video.play().catch(() => {});
        }
      }
      pipWindow = null;
      bindText("btn-pip", "btn.pip");
      startPollLoop();
      redrawConnector();
    });
  } catch (err) {
    setStatus(msg("status.pipFail", { err: err.message }));
  }
}

async function init() {
  await initLang();
  initManualPickers();
  applyAllStatic();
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
    cardModel = loadFloat16Model(cardManifest, cardBin);
    cardModel._gpuRunner = createWebGLCardRunner(cardModel, runModelCPU);
    digitModel = loadFloat16Model(digitManifest, digitBin);
    uiModel = loadFloat16Model(uiManifest, uiBin);
    setStatus(msg("status.ready"));
  } catch (err) {
    console.warn("[Portau] Card reading could not start:", err);
    setStatus(msg("status.loadFail"));
  }

  $("btn-share").addEventListener("click", startCapture);
  $("btn-toggle").addEventListener("click", () => {
    isPaused = !isPaused;
    bindText("btn-toggle", isPaused ? "btn.resume" : "btn.pause");
    setStatus(msg(isPaused ? "status.paused" : "status.resumed"));
  });
  $("btn-pip").addEventListener("click", togglePiP);
  $("btn-compact").addEventListener("click", () => setCompactMode(!isCompactMode));
  $("btn-stage-compact").addEventListener("click", () => setCompactMode(!isCompactMode));
  $("btn-bind-dir")?.addEventListener("click", bindLocalDirectory);

  $("chk-voice")?.addEventListener("change", (ev) => {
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
    manualOverrideActive = true;
    manualGuardRawSig = lastRawCameraSig;
    stateMachine.setManualLockedSlots(locked);
    stateMachine.step(lastReading, { inGame: true, ourScore: o, theirScore: th, turn: "ours" }, [], locked);
    acceptedRead = lastReading;
    evaluateAndRender({ reading: lastReading, ours: o, theirs: th, locked, statusPrefix: msg("edit.manualCalc") });
  });

  $("btn-clear-records").addEventListener("click", async () => {
    await storeSavedMatches([]);
    await renderRecordsList();
  });
}

init();
