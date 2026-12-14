import { RANKS } from "./geometry.js";
import { CONTRACT_LANG, actionText, resolve, t } from "./i18n.js";

const JOKER_RANK = 13;

// Actions are stored twice on purpose: `inferredNextAction` / `advice.searchAction` are stable
// strings (CONTRACT_LANG) compared for "did the player follow the tip", while the `*Data` objects
// ({kind, card, slot, index}, same shape as the search engine) let reports render in any language.
const cardIndex = (symbol) => (symbol === "Joker" ? JOKER_RANK : RANKS.indexOf(symbol));
const isTradeOne = (action) => action?.kind === "tradeOne";

function fileStamp(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export class MatchRecorder {
  constructor() {
    this.startNewMatch();
  }

  startNewMatch(now = new Date()) {
    this.startedAt = now;
    this.matchID = `${fileStamp(now)}-${Math.random().toString(16).slice(2, 8)}`;
    this.steps = [];
    this.anomalies = [];
    this.hasAutoSavedCurrentMatch = false;
    this.checkpointSteps = 0;
    this.settlement = null;
    this._lastKey = null;
  }

  recordStep({ reading, meta, lockedSlots, minConfidence, warning = null, warningSpec = null, correctedJokerSlot = null, now = new Date() }) {
    const sortedLocks = [...lockedSlots].sort((a, b) => a - b).map((i) => i + 1);
    const last = this.steps[this.steps.length - 1];
    if (
      last &&
      last.board.every((v, i) => v === reading.board[i]) &&
      last.ours.every((v, i) => v === reading.ours[i]) &&
      last.theirs.every((v, i) => v === reading.theirs[i]) &&
      last.ourScore === meta.ourScore &&
      last.theirScore === meta.theirScore &&
      last.turn === meta.turn &&
      last.lockedSlots.length === sortedLocks.length &&
      last.lockedSlots.every((v, i) => v === sortedLocks[i])
    ) {
      return last.stepIndex;
    }

    const stepIndex = this.steps.length;
    const step = {
      stepIndex,
      timestamp: now.toISOString(),
      turn: meta.turn,
      ourScore: meta.ourScore,
      theirScore: meta.theirScore,
      board: reading.board.slice(),
      ours: reading.ours.slice(),
      theirs: reading.theirs.slice(),
      lockedSlots: sortedLocks,
      minConfidence,
      warning,
      warningSpec,
      advice: null,
      inferredActor: null,
      inferredNextAction: null,
      inferredActionData: null,
      followedSearch: null,
    };

    if (this.steps.length > 0) {
      const prev = this.steps[this.steps.length - 1];
      const tr = MatchRecorder.inferTransitionAction(prev, step, correctedJokerSlot);
      if (tr) {
        prev.inferredActor = tr.actor;
        prev.inferredNextAction = tr.label;
        prev.inferredActionData = tr.action;
        MatchRecorder.recomputeAdherence(prev);
      }
    }

    this.steps.push(step);
    return stepIndex;
  }

  attachAdvice(advice, stepIndex, expectedMatchID = null) {
    if (expectedMatchID && expectedMatchID !== this.matchID) return;
    if (stepIndex < 0 || stepIndex >= this.steps.length) return;
    this.steps[stepIndex].advice = advice;
    MatchRecorder.recomputeAdherence(this.steps[stepIndex]);
  }

  /** `detail` is stable text (CONTRACT_LANG); `detailSpec` ({key, params}) lets reports render it in any language. */
  recordAnomaly(kind, detail, now = new Date(), detailSpec = null) {
    const key = `${kind}|${detail}`;
    if (this._lastKey === key && this._lastAt && now - this._lastAt < 5000) return;
    if (this.anomalies.length >= 100) return;
    this._lastKey = key;
    this._lastAt = now;
    this.anomalies.push({ timestamp: now.toISOString(), kind, detail, detailSpec });
  }

  canAutoSaveCompleteMatch(minSteps = 3) {
    return !this.hasAutoSavedCurrentMatch && this.steps.length >= minSteps;
  }

  // The state machine already accepts manual corrections within one game.
  // A score reset near the end can also be a misread, so check the board.
  startsTrajectory(reading, isNewMatch) {
    const last = this.steps.at(-1);
    if (!last) return isNewMatch;
    if (!isNewMatch && !this.settlement) return false;
    if (last.board.some((c, i) => c !== "." && reading.board[i] === ".")) return true;
    if (!reading.board.includes(".")) return false;
    if (this.settlement) {
      // The last captured step can be the opening deal of a game we lost sight of.
      return ["board", "ours", "theirs"].some(key => last[key].some((c, i) => c !== reading[key][i]));
    }
    return last.board.filter(c => c === ".").length > 2;
  }

  shouldCheckpoint() {
    const last = this.steps.at(-1);
    return this.canAutoSaveCompleteMatch(4) && this.steps.length > this.checkpointSteps &&
      last.board.filter(c => c === ".").length <= 2;
  }

  static scoreOutcome(ours, theirs) {
    if (ours == null || theirs == null) return null;
    return ours > theirs ? "win" : ours < theirs ? "loss" : "tie";
  }

  // A confirmed result outranks the board. Later partial readings may fill
  // gaps, but must never change a complete pair or contradict the outcome.
  mergeSettlement(info) {
    const prior = this.settlement;
    const result = {
      outcome: info.outcome,
      opponentName: info.opponentName || prior?.opponentName || null,
      ourScore: info.ourScore ?? null,
      theirScore: info.theirScore ?? null,
    };
    if (MatchRecorder.scoreOutcome(result.ourScore, result.theirScore) === result.outcome) return result;
    if (prior) {
      if (prior.outcome !== result.outcome) return prior;
      result.ourScore = prior.ourScore ?? result.ourScore;
      result.theirScore = prior.theirScore ?? result.theirScore;
    }
    const outcome = MatchRecorder.scoreOutcome(result.ourScore, result.theirScore);
    if (outcome && outcome !== result.outcome) return prior ?? { ...result, ourScore: null, theirScore: null };
    const last = this.steps.at(-1);
    if (last && !last.board.includes(".")) {
      const ours = result.ourScore ?? last.ourScore;
      const theirs = result.theirScore ?? last.theirScore;
      if (MatchRecorder.scoreOutcome(ours, theirs) === result.outcome) {
        return { ...result, ourScore: ours, theirScore: theirs };
      }
    }
    return result;
  }

  buildReport({ trigger = "manual", settlement = null, note = null, now = new Date(), lang = CONTRACT_LANG } = {}) {
    if (this.steps.length === 0 && this.anomalies.length === 0 && !settlement) {
      throw new Error(t("rec.noData", {}, lang));
    }
    const last = this.steps[this.steps.length - 1] ?? null;
    const finalOurScore = settlement?.ourScore ?? settlement?.finalOurScore ?? (settlement ? null : last?.ourScore ?? null);
    const finalTheirScore = settlement?.theirScore ?? settlement?.finalTheirScore ?? (settlement ? null : last?.theirScore ?? null);

    const outcome = settlement?.outcome ?? (last && !last.board.includes(".")
      ? MatchRecorder.scoreOutcome(finalOurScore, finalTheirScore) : null) ?? "unfinished";

    const ourTradeCount = this.steps.filter((s) => s.inferredActor === "ours" && isTradeOne(s.inferredActionData)).length;
    const theirTradeCount = this.steps.filter((s) => s.inferredActor === "theirs" && isTradeOne(s.inferredActionData)).length;
    const maxVisibleJokers = this.steps.reduce((mx, s) => {
      const cnt = s.board.filter((x) => x === "*").length + [...s.ours, ...s.theirs].filter((x) => x === "Joker").length;
      return Math.max(mx, cnt);
    }, 0);

    const evalSteps = this.steps.filter((s) => s.followedSearch !== null);
    const validConfs = this.steps.map((s) => s.minConfidence).filter((c) => c > 0);

    const report = {
      schemaVersion: 2,
      lang,
      appVersion: (globalThis.chrome?.runtime?.getManifest?.().version ?? "1.0.10") + "-ext",
      matchID: this.matchID,
      startedAt: this.startedAt.toISOString(),
      savedAt: now.toISOString(),
      trigger,
      outcome,
      opponentName: settlement?.opponentName ?? null,
      finalOurScore,
      finalTheirScore,
      totalSteps: this.steps.length,
      ourTradeCount,
      theirTradeCount,
      maxVisibleJokers,
      searchFollowedCount: evalSteps.filter((s) => s.followedSearch === true).length,
      searchEvaluatedCount: evalSteps.length,
      anomalyCount: this.anomalies.length,
      minConfidence: validConfs.length ? Math.min(...validConfs) : null,
      note,
      steps: this.steps.map((s) => withDisplayText(s, lang)),
      anomalies: this.anomalies.map((a) => ({ ...a, detailText: a.detailSpec ? resolve(a.detailSpec, lang) : a.detail })),
    };

    if (trigger.startsWith("auto_") && trigger !== "auto_interrupted") this.hasAutoSavedCurrentMatch = true;
    const ourLabel = finalOurScore ?? "x";
    const theirLabel = finalTheirScore ?? "x";
    const stem = `${fileStamp(now)}_${outcome}_${ourLabel}-${theirLabel}`;
    return {
      stem,
      report,
      jsonText: JSON.stringify(report, null, 2),
      markdownText: MatchRecorder.renderMarkdown(report, lang),
    };
  }

  /** Returns the inferred single-card trade as an engine-style action, or null. */
  static inferHandTrade(prevHand, currHand, prevLocks, currLocks) {
    if (prevHand.length !== 4 || currHand.length !== 4) return null;
    const trade = (k) => ({ kind: "tradeOne", index: k, card: cardIndex(prevHand[k]) });
    const diffs = [];
    for (let i = 0; i < 4; i++) if (prevHand[i] !== currHand[i]) diffs.push(i);
    if (diffs.length === 1) return trade(diffs[0]);
    for (let j = 0; j < 4; j++) {
      const shifted = prevHand.filter((_, idx) => idx !== j);
      if (shifted.every((v, idx) => currHand[idx] === v)) return trade(j);
    }
    const prevSet = new Set(prevLocks);
    const added = currLocks.filter((x) => !prevSet.has(x));
    if (added.length === 1 && added[0] >= 1 && added[0] <= 4) return trade(added[0] - 1);
    return null;
  }

  /** Returns `{actor, action, label}`: `action` is engine-style data, `label` its stable CONTRACT_LANG text. */
  static inferTransitionAction(prev, curr, correctedJokerSlot = null) {
    if (prev.board.length !== 13 || curr.board.length !== 13) return null;
    const result = (actor, action) => ({ actor, action, label: actionText(action, CONTRACT_LANG) });
    const diffs = [];
    for (let i = 0; i < 13; i++) {
      if (i === correctedJokerSlot && prev.board[i] === RANKS[i] && curr.board[i] === "*") continue;
      if (prev.board[i] !== curr.board[i]) diffs.push(i);
    }

    if (diffs.length === 1) {
      const s = diffs[0];
      const dOur = (curr.ourScore ?? 0) - (prev.ourScore ?? 0);
      const dTheir = (curr.theirScore ?? 0) - (prev.theirScore ?? 0);
      let actor = prev.turn;
      if (prev.ourScore !== null && prev.theirScore !== null) {
        if (dOur > 0 && dTheir === 0) actor = "ours";
        else if (dTheir > 0 && dOur === 0) actor = "theirs";
      }
      const oldCell = prev.board[s], newCell = curr.board[s];
      if (oldCell === "." && newCell === RANKS[s]) return result(actor, { kind: "play", card: s, slot: s });
      if (oldCell === "." && newCell === "*") return result(actor, { kind: "play", card: JOKER_RANK, slot: s });
      if (oldCell === "*" && newCell === RANKS[s]) return result(actor, { kind: "reclaim", slot: s });
    }

    if (diffs.length === 0) {
      if (prev.turn === "ours") {
        if (prev.ourScore !== null && curr.ourScore !== null && curr.ourScore === prev.ourScore - 1) {
          const act = MatchRecorder.inferHandTrade(prev.ours, curr.ours, prev.lockedSlots, curr.lockedSlots);
          if (act) return result("ours", act);
        } else if (prev.ours.every((v, i) => v !== curr.ours[i]) && prev.ourScore === curr.ourScore) {
          return result("ours", { kind: "tradeAll" });
        }
      }
      if (prev.turn === "theirs") {
        if (prev.theirScore !== null && curr.theirScore !== null && curr.theirScore === prev.theirScore - 1) {
          const act = MatchRecorder.inferHandTrade(prev.theirs, curr.theirs, [], []);
          if (act) return result("theirs", act);
        } else if (prev.theirs.every((v, i) => v !== curr.theirs[i]) && prev.theirScore === curr.theirScore) {
          return result("theirs", { kind: "tradeAll" });
        }
      }
    }
    return null;
  }

  static recomputeAdherence(step) {
    if (step.inferredActor === "ours" && step.advice?.searchAction && step.inferredNextAction) {
      step.followedSearch = step.inferredNextAction === step.advice.searchAction;
    } else {
      step.followedSearch = null;
    }
  }

  static renderMarkdown(report, lang = report.lang ?? CONTRACT_LANG) {
    const tr = (key, params) => t(key, params, lang);
    const outcomeText = tr(`rec.outcome.${report.outcome}`) === `rec.outcome.${report.outcome}`
      ? tr("rec.outcome.unfinished")
      : tr(`rec.outcome.${report.outcome}`);
    const triggerKey = `rec.trigger.${report.trigger}`;
    const triggerText = tr(triggerKey) === triggerKey ? tr("rec.trigger.manual") : tr(triggerKey);
    const oppText = report.opponentName === "house"
      ? tr("opp.house")
      : report.opponentName ?? tr("rec.unknownOpp");
    const scoreText = `${report.finalOurScore ?? "?"} : ${report.finalTheirScore ?? "?"}`;
    const minConfText = report.minConfidence !== null ? report.minConfidence.toFixed(3) : "—";
    const label = (key) => `**${tr(key)}**`;

    const lines = [
      `# ${tr("rec.title", { outcome: outcomeText })}`,
      "",
      `- **Match ID**: \`${report.matchID}\``,
      `- ${label("rec.lineTrigger")}: ${triggerText} | ${label("rec.lineOpp")}: ${oppText}`,
      `- ${label("rec.lineScore")}: ${scoreText}`,
      `- ${label("rec.lineSteps")}: ${tr("rec.stepsUnit", { n: report.totalSteps })} | ${label("rec.lineTrades")}: ${tr("rec.tradesValue", { ours: report.ourTradeCount, theirs: report.theirTradeCount })} | ${label("rec.lineJokers")}: ${tr("rec.jokersUnit", { n: report.maxVisibleJokers })}`,
      `- ${label("rec.lineFollowed")}: ${report.searchFollowedCount}/${report.searchEvaluatedCount}`,
      `- ${label("rec.lineAnomalies")}: ${tr("rec.timesUnit", { n: report.anomalyCount })} | ${label("rec.lineConf")}: ${minConfText}`,
      `- ${label("rec.lineStart")}: ${report.startedAt}`,
      `- ${label("rec.lineSaved")}: ${report.savedAt}`,
    ];
    if (report.note) lines.push(`- ${label("rec.lineNote")}: ${report.note}`);
    lines.push("", `## ${tr("rec.sectionTrace")}`, "");

    if (!report.steps.length) {
      lines.push(tr("rec.noSteps"));
    } else {
      for (const s of report.steps) {
        const sc = `${s.ourScore ?? "?"}:${s.theirScore ?? "?"}`;
        const locks = s.lockedSlots.length ? s.lockedSlots.join(",") : tr("rec.locksNone");
        const turn = tr(s.turn === "ours" ? "rec.turn.ours" : s.turn === "theirs" ? "rec.turn.theirs" : "rec.turn.unknown");
        const boardStr = s.board.map((c) => (c === "." ? "·" : c === "*" ? tr("rec.boardJoker") : c)).join(" ");
        lines.push(`### ${tr("rec.stepHeader", { n: s.stepIndex + 1, turn, score: sc, conf: s.minConfidence.toFixed(3) })}`);
        lines.push(`- ${tr("rec.hands", { ours: s.ours.join(" "), theirs: s.theirs.join(" "), locks })}`);
        lines.push(`- ${tr("rec.board", { board: boardStr })}`);
        if (s.advice?.searchAction) {
          const d = s.advice.searchImmediate >= 0 ? `+${s.advice.searchImmediate}` : `${s.advice.searchImmediate}`;
          const pct = s.advice.searchWinPct !== null ? tr("rec.advicePct", { pct: s.advice.searchWinPct }) : "";
          lines.push(`- ${tr("rec.advice", { action: s.advice.searchActionText ?? s.advice.searchAction, pts: d, pct })}`);
        }
        if (s.inferredNextAction) {
          const who = tr(s.inferredActor === "theirs" ? "rec.who.theirs" : "rec.who.ours");
          const tag = s.followedSearch === true ? tr("rec.followed") : s.followedSearch === false ? tr("rec.notFollowed") : "";
          lines.push(`- ${tr("rec.actual", { who, action: s.inferredNextActionText ?? s.inferredNextAction, tag })}`);
        }
        const warnText = s.warningSpec ? resolve(s.warningSpec, lang) : s.warning;
        if (warnText) lines.push(`- ${tr("rec.warning", { text: warnText })}`);
        lines.push("");
      }
    }

    if (report.anomalies?.length > 0) {
      lines.push(`## ${tr("rec.sectionAnomalies")}`, "");
      for (const a of report.anomalies) {
        lines.push(`- \`${a.timestamp}\` [${a.kind}] ${a.detailText ?? a.detail}`);
      }
    }
    return lines.join("\n") + "\n";
  }
}

/** Copy of a step with display text in `lang` added next to the stable action strings (for JSON / Markdown). */
function withDisplayText(step, lang) {
  const out = { ...step };
  if (step.inferredActionData) out.inferredNextActionText = actionText(step.inferredActionData, lang);
  if (step.advice?.searchActionData) {
    out.advice = { ...step.advice, searchActionText: actionText(step.advice.searchActionData, lang) };
  }
  if (step.warningSpec) out.warningText = resolve(step.warningSpec, lang);
  return out;
}
