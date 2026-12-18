// Portau Assistant UI language layer (zh-CN + en).
//
// Design rule: game logic and cross-platform test vectors (tests/golden-vectors.json) use stable
// canonical identifiers. Anything the player reads goes through this module.
//   - Engine APIs take an explicit `lang` argument and default to CONTRACT_LANG ("zh-CN"),
//     so their output never depends on the UI language the player picked.
//   - The UI passes getLang() (or a "spec" that is resolved at render time, see resolve()).
import { RANKS } from "./geometry.js";

export const SUPPORTED_LANGS = ["zh-CN", "en"];
export const CONTRACT_LANG = "zh-CN";
export const LANG_STORAGE_KEY = "portau_lang_v1";
const JOKER_RANK = 13;

const ZH = {
  // ---- page / toolbar ----
  "app.title": "波陶助手",
  "app.subtitle": "完全本地离线 · 自动识牌算分 · 点牌即可纠错",
  "btn.share": "选择游戏窗口",
  "btn.shareSwitch": "切换游戏窗口",
  "btn.pause": "暂停识别",
  "btn.resume": "继续识别",
  "btn.toggleTitle": "暂停或继续自动识牌（快捷键：P）",
  "btn.pip": "画中画置顶",
  "btn.pipRestore": "还原窗口",
  "btn.pipUnsupported": "需要最新版 Chrome 或 Edge",
  "btn.compact": "极简胶囊",
  "btn.full": "完整面板",
  "btn.compactTitle": "一键切换极简胶囊 / 完整面板（快捷键：C）",
  "btn.more": "更多 ▾",
  "btn.stopShare": "结束共享",
  "btn.save": "保存本局",
  "btn.bindDir": "绑定本地目录",
  "btn.bindDirTitle": "选一个文件夹，之后每次保存复盘都会同步写入 .md 和 .json",
  "btn.bindDirBound": "已绑：{name}",
  "btn.bindDirBoundTitle": "复盘会同步写入「{name}」（点击可更换）",
  "sw.voice": "语音播报",
  "sw.yield": "Tenno · 尽量输",
  "mode.label": "对手",
  "strategy.label": "选择当前对局的对手模式；也可选择「Tenno · 尽量输」",
  "strategy.houseBook": "庄家",
  "strategy.player": "玩家",
  "strategy.generalFallback": "通用估算 · 非牌谱",
  "strategy.bookMode": "正在核对庄家牌谱，请查看顶部状态。",
  "hero.book.badge": "庄家牌谱",
  "hero.book.move": "牌谱走法",
  "hero.book.win": "牌谱结局：胜",
  "hero.book.tie": "牌谱结局：平",
  "hero.book.loss": "牌谱结局：负",
  "sw.voiceTitle": "用本机语音播报新建议（快捷键：V）。没有当前语言的本机语音时保持静音。",
  "sw.autorecord": "自动记局",
  "sw.diagnostics": "识别诊断",
  "status.searching": "正在计算建议…",
  "hero.searchingDetail": "正在计算合适的打法，请稍候…",
  "status.confirming": "正在识别新局面…",
  "status.worker": "独立采集",
  "status.muted": "共享暂停",
  "status.reader": "直读",
  "status.video": "备用视频",
  "status.diagnostics": "{channel} · 切换 {retries} · 源/接收 {incoming}/{fps} 帧/秒 · 最长检查间隔 {gap} ms · 读图/识别/总计 {draw}/{infer}/{cost} ms · 搜索 {search} ms · 上次识别 {result}s 前 · 上次确认 {confirmed}s 前",
  "lang.title": "切换语言 / Switch language",
  "hint.houseDetected": "检测到对手是庄家，当前为「{mode}」。",
  "hint.switchDealer": "切到庄家",
  "hint.dismiss": "关闭提示",

  // ---- hero card / table ----
  "hero.waiting": "等待连接",
  "hero.idleTitle": "尚未连接画面",
  "hero.idleDetail": "支持无边框全屏或窗口模式。全程本地运行，不联网，不改游戏。",
  "hero.warnPrefix": "提示：{text}",
  "hero.winCaption": "胜算估计",
  "hero.tie": "两手均可",
  "hero.points": "{n} 分",
  "hero.sub": "预计最终分差 {margin} 分",
  "hero.yieldBadge": "Tenno · 尽量输",
  "hero.yieldDetail": "尽量让对方赢，正常打完。无法保证输局。",
  "hero.badge.play": "主推 · 出牌",
  "hero.badge.lockedWin": "收官争胜 · 出牌",
  "hero.badge.reclaim": "主推 · 收鬼",
  "hero.badge.tradeOne": "主推 · 单换",
  "hero.badge.tradeAll": "主推 · 全换",
  "tag.play": "出",
  "tag.reclaim": "收鬼",
  "tag.tradeOne": "单换",
  "tag.tradeAll": "全换",
  "table.our": "我方",
  "table.opp": "对方",
  "table.hint": "点牌或比分即可纠错",
  "table.oursChipsAria": "我方四格手牌位置指示",
  "table.scoreOursTitle": "点击输入我方比分（0–84）",
  "table.scoreOppTitle": "点击输入对方比分（0–84）",
  "table.scoreOursAria": "输入我方比分 0 到 84",
  "table.scoreOppAria": "输入对方比分 0 到 84",
  "unit.points": "{n} 分",
  "card.jokerShort": "鬼",
  "card.joker": "鬼牌",
  "card.unknown": "未识别",
  "card.unknownQ": "未识别(?)",
  "chip.lock": "锁",
  "tile.lockBadge": "锁",
  "tile.opp": "对方第 {n} 张（点击改牌）",
  "tile.our": "我方第 {n} 张（点击改牌或锁定单换）",
  "tile.board": "桌面 {rank} 位（点击切换：空 / {rank} / 鬼牌）",
  "tile.jokerSub": "{rank}位",
  "side.ours": "我方",
  "side.theirs": "对方",

  // ---- card picker popover ----
  "pop.titleOurs": "我方第 {n} 张",
  "pop.titleTheirs": "对方第 {n} 张",
  "pop.default": "选择手牌",
  "pop.close": "关闭",
  "pop.closeAria": "关闭选牌浮层",
  "pop.full": "满",
  "pop.pending": "待定",
  "pop.fullTitle": "{card} 已在其余格子里出现 4 张",
  "pop.lockOn": "第 {n} 张已锁（点击解锁）",
  "pop.lockOff": "第 {n} 张未锁（点击锁定为已单换）",
  "pop.lockDefault": "切换单换锁",

  // ---- manual drawer / records ----
  "drawer.summary": "手动校对与对局复盘记录",
  "drawer.ourScore": "我方比分",
  "drawer.theirScore": "对方比分",
  "drawer.locked": "已单换位置(1-4)",
  "drawer.lockedPlaceholder": "留空自动",
  "drawer.apply": "按当前输入重新计算",
  "drawer.ours": "我方手牌",
  "drawer.theirs": "对方手牌",
  "drawer.board": "桌面 13 位",
  "drawer.slotEmpty": "{rank}:空",
  "drawer.slotCard": "{rank}:牌",
  "drawer.slotJoker": "{rank}:鬼",
  "records.heading": "最近复盘记录（.md / .json）",
  "records.headingDir": "最近复盘记录（同步到：{name}）",
  "records.clear": "清空记录",
  "records.clearConfirm": "确认清空 {n} 局？",
  "records.exportAll": "全部导出",
  "records.capWarn": "已存 {n}/40 局（满 40 局会自动覆盖最旧记录，可绑定目录或全部导出备份）。",
  "records.empty": "暂无已保存对局。",
  "records.loadFail": "无法读取复盘记录。{err}",
  "records.steps": "{n}步",
  "records.oppTag": " 对阵 {opp}",
  "records.win": "胜",
  "records.loss": "负",
  "records.tie": "平",
  "records.unfinished": "未完",

  // ---- status bar ----
  "status.initial": "正在准备本地识牌…",
  "status.ready": "准备就绪，请选择 Warframe 游戏窗口。",
  "status.loadFail": "暂时无法识牌，请重新打开助手。",
  "status.loading": "正在准备识牌，请稍候…",
  "status.connected": "已连接游戏画面，正在自动识牌…",
  "status.captureFail": "未能开始捕获画面：{err}",
  "status.trackMuted": "画面暂停（游戏窗口可能已最小化，或不在无边框模式）…",
  "status.ended": "屏幕共享已结束。",
  "status.paused": "已暂停自动识别。",
  "status.resumed": "已恢复自动识别…",
  "status.pipUnsupported": "当前浏览器不支持画中画置顶，请使用最新版 Chrome 或 Edge。",
  "status.pipFail": "无法打开画中画置顶：{err}",
  "status.error": "识别异常：{err}",
  "status.latched": "已锁定本手建议（鼠标悬停时不会抖动，出牌或单换后自动刷新）",
  "status.dirBound": "已绑定本地目录「{name}」，之后每次保存都会同步写入 .md 和 .json。",
  "status.dirFail": "绑定本地目录失败：{err}",
  "status.savedDir": "已保存并同步写入「{dir}」：{stem}.md / .json",
  "status.savedDownload": "已保存并导出复盘：{stem}.md",
  "status.exportedAll": "已导出全部 {n} 条复盘记录：{file}",
  "status.saveFail": "无法保存：{err}",
  "status.needCards": "请先识别或填全我方手牌与桌面 13 位。",
  "status.needTheirs": "请先补全对方 4 张手牌再重新计算。",
  "status.scoreRange": "比分请填写 0–84 之间的整数。",
  "status.noGame": "未检测到波陶牌局画面，等待开局…",
  "status.matchOverSaved": "画面中断，已暂存本局，等待恢复或结算…",
  "status.boardFullSaved": "终局封盘（{ours}:{theirs}），已自动记录：{stem}",
  "status.theirTurn": "比分 {ours}:{theirs} · 对方回合，等待中…",
  "status.turnUnknown": "没能确认轮到谁；如果轮到我方，直接点牌或比分即可得到建议。",
  "status.scoresUnknown": "已识别我方回合，但比分没认全；点击左侧比分框输入即可。",
  "status.consFailed": "牌数核对未通过：{err}",
  "status.jokerConflict": "{rank} 位可能是鬼牌，仍保留原记录。可点击该牌位纠正。",
  "status.transBlocked": "牌面变化不合理，已忽略这一帧：{reason}",
  "status.waitConflict": "牌面还在变动（{what}），等待稳定…",
  "status.waitUnknown": "部分牌位没看清（{what}），正在重读…",
  "status.waitConflictDefault": "牌面变动",
  "status.waitUnknownDefault": "读取中",
  "status.stalled": "画面中断，正在尝试恢复。若持续无画面，请重新选择游戏窗口。",
  "status.score": "比分 {ours}:{theirs}",
  "status.best": "主推：{action}",
  "status.tieNote": "（两手均可）",
  "status.editNeedOurs": "{edit} · 请继续点选带 ? 的我方手牌或桌面格（桌面至少要有 1 张牌）。",
  "status.editNeedTheirs": "{edit} · 请点击上方带 ? 的对方手牌补全。",
  "status.editConsFailed": "{edit} · 牌数核对未通过：{err}",
  "status.editNeedScores": "{edit} · 请点击左侧「我方 / 对方」比分框，输入 0–84。",

  // ---- banners (hero card without a recommendation) ----
  "banner.fillBoard.title": "待补全牌面",
  "banner.fillBoard.detail": "点击带 ? 的牌位直接选牌，补全后自动计算。",
  "banner.fillTheirs.title": "待补全对方手牌",
  "banner.fillTheirs.detail": "点击对方手牌选好点数，建议会立即更新。",
  "banner.cons.title": "牌数核对未通过",
  "banner.needScores.title": "比分待输入",
  "banner.needScores.detail": "点击牌桌左侧「我方 / 对方」比分，输入 0–84 即可。",
  "banner.scoresUnknown.title": "比分未认全",
  "banner.noMoves.title": "暂无可计算的动作",
  "banner.noMoves.detail": "牌局已结束，或牌面不构成有效局面。",
  "banner.noGame.title": "未在对局中",
  "banner.noGame.detail": "请确认游戏为无边框全屏或窗口模式，并已进入波陶牌局。",
  "banner.theirTurn.title": "对方回合（等待中）",
  "banner.theirTurn.detail": "等待对手出牌；轮到我方后会自动给出推荐。",
  "banner.turnUnknown.title": "回合待确认",
  "banner.turnUnknown.detail": "没有看到清晰的回合提示；可以直接点牌面，或展开下方校对栏。",
  "banner.pending.badge": "牌位待确认",
  "banner.pending.title": "待确认：{what}",
  "banner.pending.titleDefault": "部分牌位",
  "banner.pending.detail": "正在自动重读；牌位被遮挡时，可直接点击红色 ? 牌位补全。",
  "banner.settlement.badge": "对局结算",
  "banner.boardFull.badge": "终局封盘",
  "banner.boardFull.detail": "桌面已满，等待结算或下一局开局。",
  "banner.settle.saved": "已自动保存复盘（{stem}{dir}），牌局已重置，等待下一局…",
  "banner.settle.dirNote": " · 已同步到「{dir}」",
  "banner.settle.reset": "已识别结算画面，等待下一局开局…",
  "settle.win": "终局胜出",
  "settle.loss": "终局落败",
  "settle.tie": "终局平局",
  "settle.generic": "终局结算",
  "settle.title": "{outcome} · 对阵 {opp}（{ours} : {theirs}）",
  "opp.house": "庄家",

  // ---- edit summaries ----
  "edit.board": "桌面 {rank} 位改为{what}",
  "edit.boardEmpty": "空位",
  "edit.hand": "{side}第 {n} 张改为 {card}",
  "edit.score": "{side}比分改为 {n} 分",
  "edit.manual": "已从校对栏修改牌面",
  "edit.lock": "我方第 {n} 张单换锁已{state}",
  "edit.lockOn": "开启",
  "edit.lockOff": "解除",
  "edit.manualCalc": "手动校对计算",

  // ---- tactical reasons (21) ----
  "reason.winningFinish": "收官争胜",
  "reason.lostPlay": "败局已定 · 直接出牌",
  "reason.lostReclaim": "败局已定 · 换鬼结束回合",
  "reason.lostTradeAll": "无牌可出 · 全换结束回合",
  "reason.lostTradeOne": "无牌可出 · 单换过牌",
  "reason.exactWin": "有望拿下残局",
  "reason.exactTie": "残局胜算五五开",
  "reason.endgameTrade": "残局搏关键牌",
  "reason.endgameReclaim": "回收鬼牌续命",
  "reason.exactBest": "残局首选",
  "reason.guardCloseout": "防对手下轮收官",
  "reason.avoidJokerBack": "避免送鬼牌被换回",
  "reason.guardSeven": "防对手下一手拿 7 分",
  "reason.grabSeven": "先抢能拿 7 分的位置",
  "reason.starveOpp": "压制对手无牌可出",
  "reason.jokerPosition": "鬼牌机动卡位",
  "reason.steadyPoints": "稳健拿分控场",
  "reason.freeReclaim": "零成本回收鬼牌",
  "reason.tradeDud": "无牌可出 · 换废牌搏生机",
  "reason.tradeWeak": "弃低效牌搏更高胜率",
  "reason.tradeAllStuck": "全手卡死 · 全部重抽",

  // ---- action labels (also the stable zh contract used by golden vectors) ----
  "act.play": "出{card} → {slot} 位",
  "act.reclaim": "用 {slot} 换回鬼牌",
  "act.tradeOne": "单换第 {n} 张（{card}）",
  "act.tradeAll": "全部交换并结束回合",
  "voice.playK": "第{k}张{card}放{slot}",
  "voice.play": "{card}放{slot}",
  "voice.reclaimK": "第{k}张{slot}换回鬼牌",
  "voice.reclaim": "{slot}换回鬼牌",
  "voice.tradeOne": "单换第{n}张{card}",
  "voice.tradeAll": "全部交换",
  "voice.lang": "zh-CN",

  // ---- state machine messages ----
  "cons.count": "牌位数量异常",
  "cons.unknown": "仍有未识别牌位",
  "cons.emptyBoard": "桌面不能全为空位",
  "cons.illegalRank": "桌面 {rank} 位出现无效点数 {cell}",
  "cons.illegalHand": "手牌出现无效牌面 {card}",
  "cons.rankMax": "点数 {rank} 出现 {count} 张，超过牌堆上限 4 张",
  "cons.jokerMax": "鬼牌总数 {count} 张，超过上限 4 张",
  "sm.notInGame": "未在对局中",
  "sm.consFailed": "牌数核对未通过：{err}",
  "sm.unscoredHover": "桌面 {rank} 位尚未计分落定，等待确认",
  "sm.illegalRollback": "桌面 {rank} 位出现不合理的回退（{old} -> {new}）",
  "sm.scoreMismatch": "桌面新增 {rank} 位理论得 +{pts} 分，与比分变化（我方 {dOur} / 对方 {dTheir}）不完全吻合",
  "slot.board": "桌面{rank}",
  "slot.ours": "我方第{n}张",
  "slot.theirs": "对方第{n}张",
  "list.sep": "、",
  "list.more": "{list}等{n}处",
  "anomaly.conflict": "连续帧牌面读取存在冲突{detail}",
  "anomaly.conflictDetail": "：{summary}",

  // ---- review export ----
  "rec.noData": "当前还没有可记录的对局数据。",
  "rec.title": "波陶对局复盘（{outcome}）",
  "rec.outcome.win": "胜局",
  "rec.outcome.loss": "败局",
  "rec.outcome.tie": "平局",
  "rec.outcome.unfinished": "未打完 / 中途记录",
  "rec.trigger.auto_interrupted": "画面中断时保存",
  "rec.trigger.auto_settlement": "结算页自动保存",
  "rec.trigger.auto_board_full": "终局满格自动保存",
  "rec.trigger.manual": "手动保存",
  "rec.unknownOpp": "未知",
  "rec.lineTrigger": "触发方式",
  "rec.lineOpp": "对手",
  "rec.lineScore": "最终比分（我方 : 对方）",
  "rec.lineSteps": "记录步数",
  "rec.stepsUnit": "{n} 步",
  "rec.lineTrades": "单换次数",
  "rec.tradesValue": "我方 {ours} 次 / 对方 {theirs} 次",
  "rec.lineJokers": "单帧最大可见鬼牌",
  "rec.jokersUnit": "{n} 张",
  "rec.lineFollowed": "主推采纳",
  "rec.lineAnomalies": "识别异常",
  "rec.timesUnit": "{n} 次",
  "rec.lineConf": "最低识别可信度",
  "rec.lineStart": "开始时间",
  "rec.lineSaved": "保存时间",
  "rec.lineNote": "备注",
  "rec.sectionTrace": "逐手轨迹",
  "rec.noSteps": "（暂无已确认的步骤记录）",
  "rec.stepHeader": "第 {n} 步（{turn} | 比分 {score} | 置信度 {conf}）",
  "rec.turn.ours": "我方回合",
  "rec.turn.theirs": "对方回合",
  "rec.turn.unknown": "未知回合",
  "rec.hands": "我方：`{ours}` | 对方：`{theirs}` | 已单换：`{locks}`",
  "rec.locksNone": "无",
  "rec.board": "桌面：`{board}`",
  "rec.advice": "助手主推：`{action}`（{pts}{pct}）",
  "rec.advicePct": "，胜算估计 {pct}%",
  "rec.actual": "实际动作：{who}`{action}`{tag}",
  "rec.who.ours": "[我方] ",
  "rec.who.theirs": "[对方] ",
  "rec.followed": "（采纳主推）",
  "rec.notFollowed": "（未采纳主推）",
  "rec.warning": "警告：{text}",
  "rec.sectionAnomalies": "识别异常记录",
  "rec.boardJoker": "鬼",
};

const EN = {
  // ---- page / toolbar ----
  "app.title": "Portau Assistant",
  "app.subtitle": "Fully offline · Reads cards and scores for you · Click to correct",
  "btn.share": "Pick game window",
  "btn.shareSwitch": "Switch window",
  "btn.pause": "Pause",
  "btn.resume": "Resume",
  "btn.toggleTitle": "Pause or resume card reading (Shortcut: P)",
  "btn.pip": "Pin on top",
  "btn.pipRestore": "Unpin",
  "btn.pipUnsupported": "Needs a recent Chrome or Edge",
  "btn.compact": "Mini capsule",
  "btn.full": "Full panel",
  "btn.compactTitle": "Switch between mini capsule and full panel (C)",
  "btn.more": "More ▾",
  "btn.stopShare": "Stop sharing",
  "btn.save": "Save match",
  "btn.bindDir": "Link folder",
  "btn.bindDirTitle": "Pick a folder; every saved review is also written there as .md and .json",
  "btn.bindDirBound": "Linked: {name}",
  "btn.bindDirBoundTitle": "Reviews are also saved to \"{name}\" (click to change)",
  "sw.voice": "Voice",
  "sw.yield": "Tenno · Try to lose",
  "mode.label": "Opponent",
  "strategy.label": "Choose the opponent mode (or Tenno · Try to lose)",
  "strategy.houseBook": "Dealer",
  "strategy.player": "Player",
  "strategy.generalFallback": "General estimate · off-book",
  "strategy.bookMode": "Checking the dealer book. See the status above.",
  "hero.book.badge": "Dealer book",
  "hero.book.move": "Book move",
  "hero.book.win": "Book outcome: win",
  "hero.book.tie": "Book outcome: draw",
  "hero.book.loss": "Book outcome: loss",
  "sw.voiceTitle": "Read new tips aloud using an on-device voice (Shortcut: V). Silent if your language has no on-device voice.",
  "sw.autorecord": "Auto-record",
  "sw.diagnostics": "Diagnostics",
  "status.searching": "Calculating the next move…",
  "hero.searchingDetail": "Checking possible moves…",
  "status.confirming": "Checking the new position…",
  "status.worker": "Worker",
  "status.muted": "Muted",
  "status.reader": "Direct",
  "status.video": "Video",
  "status.diagnostics": "{channel} · Switches {retries} · Source/received {incoming}/{fps} fps · Max gap {gap} ms · Draw/infer/total {draw}/{infer}/{cost} ms · Search {search} ms · Read {result}s ago · Confirmed {confirmed}s ago",
  "lang.title": "切换语言 / Switch language",
  "hint.houseDetected": "Opponent is the House; current mode is \"{mode}\".",
  "hint.switchDealer": "Switch to Dealer",
  "hint.dismiss": "Dismiss",

  // ---- hero card / table ----
  "hero.waiting": "Waiting",
  "hero.idleTitle": "Not connected yet",
  "hero.idleDetail": "Works with Borderless Fullscreen or Windowed mode. Runs 100% locally offline without touching the game.",
  "hero.warnPrefix": "Heads-up: {text}",
  "hero.winCaption": "Estimated win odds",
  "hero.tie": "Close Call",
  "hero.points": "{n} pts",
  "hero.sub": "Estimated final score difference: {margin} pts",
  "hero.yieldBadge": "Tenno · Try to lose",
  "hero.yieldDetail": "Try to let the other player win and finish the match normally. Losing is not guaranteed.",
  "hero.badge.play": "Best · Play",
  "hero.badge.lockedWin": "Go for the win · Play",
  "hero.badge.reclaim": "Best · Take Joker",
  "hero.badge.tradeOne": "Best · Trade 1",
  "hero.badge.tradeAll": "Best · Trade all",
  "tag.play": "Play",
  "tag.reclaim": "Joker",
  "tag.tradeOne": "Trade",
  "tag.tradeAll": "All",
  "table.our": "You",
  "table.opp": "Opp.",
  "table.hint": "Click cards or scores to correct",
  "table.oursChipsAria": "Your four hand slots",
  "table.scoreOursTitle": "Click to enter your score (0–84)",
  "table.scoreOppTitle": "Click to enter the opponent's score (0–84)",
  "table.scoreOursAria": "Enter your score, 0 to 84",
  "table.scoreOppAria": "Enter the opponent's score, 0 to 84",
  "unit.points": "{n} pts",
  "card.jokerShort": "JK",
  "card.joker": "Joker",
  "card.unknown": "Unknown",
  "card.unknownQ": "Unknown (?)",
  "chip.lock": "🔒",
  "tile.lockBadge": "Lock",
  "tile.opp": "Opponent card {n} (click to change)",
  "tile.our": "Your card {n} (click to change or lock)",
  "tile.board": "Slot {rank} (click to cycle: empty / {rank} / Joker)",
  "tile.jokerSub": "{rank}",
  "side.ours": "Your",
  "side.theirs": "Opponent",

  // ---- card picker popover ----
  "pop.titleOurs": "Your card {n}",
  "pop.titleTheirs": "Opponent card {n}",
  "pop.default": "Pick a card",
  "pop.close": "Close",
  "pop.closeAria": "Close card picker",
  "pop.full": "Full",
  "pop.pending": "TBD",
  "pop.fullTitle": "All 4 copies of {card} are already placed",
  "pop.lockOn": "Card {n} locked (click to unlock)",
  "pop.lockOff": "Card {n} unlocked (click to mark as traded)",
  "pop.lockDefault": "Toggle trade lock",

  // ---- manual drawer / records ----
  "drawer.summary": "Edit cards and view reviews",
  "drawer.ourScore": "Your score",
  "drawer.theirScore": "Opponent score",
  "drawer.locked": "Traded cards (1-4)",
  "drawer.lockedPlaceholder": "Auto if empty",
  "drawer.apply": "Recalculate",
  "drawer.ours": "Your hand",
  "drawer.theirs": "Opponent's hand",
  "drawer.board": "Board (13 slots)",
  "drawer.slotEmpty": "{rank}: empty",
  "drawer.slotCard": "{rank}: card",
  "drawer.slotJoker": "{rank}: Joker",
  "records.heading": "Recent reviews (.md / .json)",
  "records.headingDir": "Recent reviews (also saved to: {name})",
  "records.clear": "Clear",
  "records.clearConfirm": "Clear {n} reviews?",
  "records.exportAll": "Export all",
  "records.capWarn": "{n}/40 matches saved (older ones roll off past 40 — link a folder or export all to back up).",
  "records.empty": "No saved matches yet.",
  "records.loadFail": "Couldn't load saved reviews. {err}",
  "records.steps": "{n} steps",
  "records.oppTag": " vs {opp}",
  "records.win": "Win",
  "records.loss": "Loss",
  "records.tie": "Draw",
  "records.unfinished": "Unfinished",

  // ---- status bar ----
  "status.initial": "Preparing local card reader…",
  "status.ready": "Ready — pick the Warframe window to start.",
  "status.loadFail": "Couldn't start reading cards. Try reopening the assistant.",
  "status.loading": "Getting ready to read cards…",
  "status.connected": "Connected. Reading cards automatically…",
  "status.captureFail": "Couldn't start capturing: {err}",
  "status.trackMuted": "Video paused (the game may be minimized, or not in Borderless mode)…",
  "status.ended": "Screen sharing ended.",
  "status.paused": "Paused.",
  "status.resumed": "Resumed…",
  "status.pipUnsupported": "This browser can't pin the window on top. Use a recent Chrome or Edge.",
  "status.pipFail": "Couldn't pin the window: {err}",
  "status.error": "Recognition error: {err}",
  "status.latched": "Tip held steady while your mouse hovers. It refreshes after you play or trade.",
  "status.dirBound": "Folder \"{name}\" linked. Every saved review is also written there as .md and .json.",
  "status.dirFail": "Couldn't link the folder: {err}",
  "status.savedDir": "Saved to \"{dir}\": {stem}.md / .json",
  "status.savedDownload": "Saved and exported: {stem}.md",
  "status.exportedAll": "Exported all {n} saved reviews: {file}",
  "status.saveFail": "Couldn't save: {err}",
  "status.needCards": "Read or fill in your 4 cards and all 13 board slots first.",
  "status.needTheirs": "Fill in the opponent's 4 cards first, then recalculate.",
  "status.scoreRange": "Enter a whole number from 0 to 84 for each score.",
  "status.noGame": "No Portau match on screen. Waiting for a match…",
  "status.matchOverSaved": "Capture interrupted. Review saved locally while waiting for play or results.",
  "status.boardFullSaved": "Board full ({ours}:{theirs}). Review saved: {stem}",
  "status.theirTurn": "Score {ours}:{theirs} · Opponent's turn, waiting…",
  "status.turnUnknown": "Can't tell whose turn it is. If it's yours, click a card or score to get a tip.",
  "status.scoresUnknown": "Your turn, but the scores weren't clear. Click the score box on the left to enter them.",
  "status.consFailed": "Card count check failed: {err}",
  "status.jokerConflict": "Possible Joker in slot {rank}. Keeping the previous card. Click the slot to correct it.",
  "status.transBlocked": "Impossible board change, frame ignored: {reason}",
  "status.waitConflict": "Cards still moving ({what}). Waiting for a stable view…",
  "status.waitUnknown": "Some cards unclear ({what}). Re-reading…",
  "status.waitConflictDefault": "cards changing",
  "status.waitUnknownDefault": "reading",
  "status.stalled": "Waiting for video to resume. If it stays frozen, select the game window again.",
  "status.score": "Score {ours}:{theirs}",
  "status.best": "Best: {action}",
  "status.tieNote": " (Close Call)",
  "status.editNeedOurs": "{edit} · Pick the cards marked \"?\" in your hand or on the board (at least 1 board card).",
  "status.editNeedTheirs": "{edit} · Click the opponent's \"?\" cards above to fill them in.",
  "status.editConsFailed": "{edit} · Card count check failed: {err}",
  "status.editNeedScores": "{edit} · Click the You / Opp. score box on the left and enter 0–84.",

  // ---- banners (hero card without a recommendation) ----
  "banner.fillBoard.title": "Cards incomplete",
  "banner.fillBoard.detail": "Click any \"?\" slot to pick a card. The tip appears once everything is filled.",
  "banner.fillTheirs.title": "Opponent's cards needed",
  "banner.fillTheirs.detail": "Click an opponent card to set it. The tip updates instantly.",
  "banner.cons.title": "Card count mismatch",
  "banner.needScores.title": "Scores needed",
  "banner.needScores.detail": "Click the You / Opp. score on the left of the table and enter 0–84.",
  "banner.scoresUnknown.title": "Scores unclear",
  "banner.noMoves.title": "No moves to analyze",
  "banner.noMoves.detail": "The match is over, or the cards don't form a valid position.",
  "banner.noGame.title": "Not in a match",
  "banner.noGame.detail": "Make sure Warframe is in Borderless Fullscreen or Windowed mode and a Portau match is open.",
  "banner.theirTurn.title": "Opponent's turn",
  "banner.theirTurn.detail": "Waiting for the opponent. Your tip appears when it's your turn.",
  "banner.turnUnknown.title": "Turn unclear",
  "banner.turnUnknown.detail": "No clear turn indicator. Click any card, or open the panel below.",
  "banner.pending.badge": "Checking cards",
  "banner.pending.title": "Checking: {what}",
  "banner.pending.titleDefault": "some cards",
  "banner.pending.detail": "Re-reading automatically. If a card is hidden, click the red ? to set it.",
  "banner.settlement.badge": "Match result",
  "banner.boardFull.badge": "Board full",
  "banner.boardFull.detail": "Board is full. Waiting for the result screen or the next match.",
  "banner.settle.saved": "Review saved automatically ({stem}{dir}). Waiting for the next match…",
  "banner.settle.dirNote": " · also saved to \"{dir}\"",
  "banner.settle.reset": "Result screen detected. Waiting for the next match…",
  "settle.win": "You won",
  "settle.loss": "You lost",
  "settle.tie": "Draw",
  "settle.generic": "Match over",
  "settle.title": "{outcome} vs {opp} ({ours} : {theirs})",
  "opp.house": "the House",

  // ---- edit summaries ----
  "edit.board": "Slot {rank} set to {what}",
  "edit.boardEmpty": "empty",
  "edit.hand": "{side} card {n} set to {card}",
  "edit.score": "{side} score set to {n}",
  "edit.manual": "Cards edited in the manual panel",
  "edit.lock": "Card {n} trade lock {state}",
  "edit.lockOn": "on",
  "edit.lockOff": "off",
  "edit.manualCalc": "Manual recalculation",

  // ---- tactical reasons (21) ----
  "reason.winningFinish": "Go for the win",
  "reason.lostPlay": "Game lost · just play",
  "reason.lostReclaim": "Game lost · take Joker, end turn",
  "reason.lostTradeAll": "No playable card · trade all, end turn",
  "reason.lostTradeOne": "No playable card · trade one",
  "reason.exactWin": "Likely endgame win",
  "reason.exactTie": "Even odds in the endgame",
  "reason.endgameTrade": "Endgame · fish for a key card",
  "reason.endgameReclaim": "Take the Joker back to stay alive",
  "reason.exactBest": "Best endgame move",
  "reason.guardCloseout": "Stop opp's closing move",
  "reason.avoidJokerBack": "Don't hand over the Joker",
  "reason.guardSeven": "Stop your opponent from scoring 7 next turn",
  "reason.grabSeven": "Take the 7-point slot first",
  "reason.starveOpp": "Leave opp no play",
  "reason.jokerPosition": "Joker positioning",
  "reason.steadyPoints": "Steady points, keep control",
  "reason.freeReclaim": "Free Joker take-back",
  "reason.tradeDud": "No playable card · swap a dud",
  "reason.tradeWeak": "Drop a weak card for better odds",
  "reason.tradeAllStuck": "Hand stuck · redraw all",

  // ---- action labels ----
  "act.play": "Play {card} → {slot} slot",
  "act.reclaim": "Play {slot} to take back Joker",
  "act.tradeOne": "Trade card {n} ({card})",
  "act.tradeAll": "Trade all and end turn",
  "voice.playK": "Card {k}: {card} to {slot}",
  "voice.play": "{card} to {slot}",
  "voice.reclaimK": "Card {k}: {slot} takes the Joker",
  "voice.reclaim": "{slot} takes the Joker",
  "voice.tradeOne": "Trade card {n}: {card}",
  "voice.tradeAll": "Trade all",
  "voice.lang": "en-US",

  // ---- state machine messages ----
  "cons.count": "Wrong number of card slots",
  "cons.unknown": "Some cards are still unread",
  "cons.emptyBoard": "The board can't be completely empty",
  "cons.illegalRank": "Slot {rank} holds an impossible card ({cell})",
  "cons.illegalHand": "Invalid hand card \"{card}\"",
  "cons.rankMax": "Rank {rank} appears {count} times (max 4)",
  "cons.jokerMax": "{count} Jokers found (max 4)",
  "sm.notInGame": "Not in a match",
  "sm.consFailed": "Card count check failed: {err}",
  "sm.unscoredHover": "Slot {rank} has not been scored yet; waiting to confirm",
  "sm.illegalRollback": "Slot {rank} reverted unexpectedly ({old} -> {new})",
  "sm.scoreMismatch": "A card landed on slot {rank} (worth +{pts}), but the score change (you {dOur} / opp {dTheir}) doesn't match",
  "slot.board": "Board {rank}",
  "slot.ours": "Your card {n}",
  "slot.theirs": "Opp. card {n}",
  "list.sep": ", ",
  "list.more": "{list} and more ({n} total)",
  "anomaly.conflict": "Frames disagree on the cards{detail}",
  "anomaly.conflictDetail": ": {summary}",

  // ---- review export ----
  "rec.noData": "There is no match data to record yet.",
  "rec.title": "Portau Match Review ({outcome})",
  "rec.outcome.win": "Win",
  "rec.outcome.loss": "Loss",
  "rec.outcome.tie": "Draw",
  "rec.outcome.unfinished": "Unfinished / partial",
  "rec.trigger.auto_interrupted": "Saved during a capture interruption",
  "rec.trigger.auto_settlement": "Auto-saved at the result screen",
  "rec.trigger.auto_board_full": "Auto-saved when the board filled up",
  "rec.trigger.manual": "Saved manually",
  "rec.unknownOpp": "Unknown",
  "rec.lineTrigger": "Saved by",
  "rec.lineOpp": "Opponent",
  "rec.lineScore": "Final score (you : opponent)",
  "rec.lineSteps": "Steps recorded",
  "rec.stepsUnit": "{n}",
  "rec.lineTrades": "Trades",
  "rec.tradesValue": "you {ours} / opponent {theirs}",
  "rec.lineJokers": "Most Jokers visible at once",
  "rec.jokersUnit": "{n}",
  "rec.lineFollowed": "Tips followed",
  "rec.lineAnomalies": "Issues",
  "rec.timesUnit": "{n}",
  "rec.lineConf": "Lowest read confidence",
  "rec.lineStart": "Started",
  "rec.lineSaved": "Saved",
  "rec.lineNote": "Note",
  "rec.sectionTrace": "Move by move",
  "rec.noSteps": "(No confirmed steps yet)",
  "rec.stepHeader": "Step {n} ({turn} | score {score} | confidence {conf})",
  "rec.turn.ours": "your turn",
  "rec.turn.theirs": "opponent's turn",
  "rec.turn.unknown": "turn unknown",
  "rec.hands": "You: `{ours}` | Opponent: `{theirs}` | Traded: `{locks}`",
  "rec.locksNone": "none",
  "rec.board": "Board: `{board}`",
  "rec.advice": "Suggested: `{action}` ({pts}{pct})",
  "rec.advicePct": ", estimated win odds {pct}%",
  "rec.actual": "Actually played: {who}`{action}`{tag}",
  "rec.who.ours": "[you] ",
  "rec.who.theirs": "[opponent] ",
  "rec.followed": " (followed the tip)",
  "rec.notFollowed": " (different from the tip)",
  "rec.warning": "Warning: {text}",
  "rec.sectionAnomalies": "Recognition issues",
  "rec.boardJoker": "JK",
};

export const DICTIONARIES = { "zh-CN": ZH, en: EN };

// ---- reason keys (one per tactical label; order = documentation order) ----
export const REASON_KEYS = Object.keys(ZH)
  .filter((k) => k.startsWith("reason."))
  .map((k) => k.slice("reason.".length));

// ---- language state ----
let currentLang = detectBrowserLang();
const listeners = new Set();

export function normalizeLang(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  return v.startsWith("zh") ? "zh-CN" : "en";
}

export function detectBrowserLang() {
  try {
    const nav = typeof navigator !== "undefined" ? navigator : null;
    const first = nav?.languages?.[0] ?? nav?.language;
    return normalizeLang(first) ?? "en";
  } catch {
    return "en";
  }
}

export function getLang() {
  return currentLang;
}

export function setLang(lang, { persist = true } = {}) {
  const next = SUPPORTED_LANGS.includes(lang) ? lang : normalizeLang(lang) ?? "en";
  const changed = next !== currentLang;
  currentLang = next;
  if (persist) {
    try { localStorage.setItem(LANG_STORAGE_KEY, next); } catch {}
    try { globalThis.chrome?.storage?.local?.set?.({ [LANG_STORAGE_KEY]: next }); } catch {}
  }
  if (changed) for (const cb of listeners) cb(next);
  return next;
}

export function onLangChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Restores the saved language (chrome.storage.local, then localStorage); falls back to the browser language. */
export async function initLang() {
  let saved = null;
  try { saved = normalizeLang(localStorage.getItem(LANG_STORAGE_KEY)); } catch {}
  try {
    const store = globalThis.chrome?.storage?.local;
    if (store?.get) {
      const res = await new Promise((resolve) => store.get([LANG_STORAGE_KEY], resolve));
      saved = normalizeLang(res?.[LANG_STORAGE_KEY]) ?? saved;
    }
  } catch {}
  currentLang = saved ?? detectBrowserLang();
  return currentLang;
}

// ---- translation ----
/** A spec is a deferred message: a plain string, {key, params}, or a function returning a string. */
export function msg(key, params) {
  return { key, params };
}

export function resolve(spec, lang = currentLang) {
  if (spec === null || spec === undefined) return "";
  if (typeof spec === "string") return spec;
  if (typeof spec === "function") return String(spec(lang));
  if (typeof spec === "object" && typeof spec.key === "string") return t(spec.key, spec.params, lang);
  return String(spec);
}

export function t(key, params = {}, lang = currentLang) {
  const dict = DICTIONARIES[lang] ?? DICTIONARIES.en;
  const raw = dict[key] ?? DICTIONARIES.en[key] ?? key;
  return raw.replace(/\{(\w+)\}/g, (m, name) => {
    if (!(name in (params ?? {}))) return m;
    return resolve(params[name], lang);
  });
}

// ---- cards, actions, reasons ----
export function cardName(symbol, lang = currentLang) {
  if (symbol === "Joker" || symbol === "*" || symbol === JOKER_RANK) return t("card.joker", {}, lang);
  if (symbol === "?") return t("card.unknownQ", {}, lang);
  return typeof symbol === "number" ? RANKS[symbol] : String(symbol);
}

function cardOfAction(card, lang) {
  return card === JOKER_RANK ? t("card.joker", {}, lang) : RANKS[card];
}

/** Display text for an engine action `{kind, card?, slot?, index?}` (card/slot are RANKS indices, 13 = Joker). */
export function actionText(action, lang = CONTRACT_LANG) {
  switch (action.kind) {
    case "play":
      return t("act.play", { card: cardOfAction(action.card, lang), slot: RANKS[action.slot] }, lang);
    case "reclaim":
      return t("act.reclaim", { slot: RANKS[action.slot] }, lang);
    case "tradeOne":
      return t("act.tradeOne", { n: action.index + 1, card: cardOfAction(action.card, lang) }, lang);
    case "tradeAll":
      return t("act.tradeAll", {}, lang);
    default:
      return "";
  }
}

export function reasonText(reasonKey, lang = currentLang) {
  return reasonKey ? t(`reason.${reasonKey}`, {}, lang) : "";
}

const SPOKEN_RANK_EN = { A: "Ace", J: "Jack", Q: "Queen", K: "King" };

function spokenRank(symbol, lang) {
  if (symbol === "Joker") return t("card.joker", {}, lang);
  return lang === "en" ? SPOKEN_RANK_EN[symbol] ?? symbol : symbol;
}

/** Short spoken prompt; `k` is the 1-based hand position, preferring unlocked cards of the same rank. */
export function voiceText(action, oursHand, lockedSlots = new Set(), lang = CONTRACT_LANG) {
  const locked = lockedSlots instanceof Set ? lockedSlots : new Set(lockedSlots ?? []);
  const findK = (symbol) => {
    for (let i = 0; i < oursHand.length; i++) if (!locked.has(i) && oursHand[i] === symbol) return i + 1;
    for (let i = 0; i < oursHand.length; i++) if (oursHand[i] === symbol) return i + 1;
    return null;
  };
  switch (action.kind) {
    case "play": {
      const symbol = action.card === JOKER_RANK ? "Joker" : RANKS[action.card];
      const k = Number.isInteger(action.index) && oursHand[action.index] === symbol
        ? action.index + 1 : findK(symbol);
      const params = { k, card: spokenRank(symbol, lang), slot: spokenRank(RANKS[action.slot], lang) };
      return t(k !== null ? "voice.playK" : "voice.play", params, lang);
    }
    case "reclaim": {
      const slotSymbol = RANKS[action.slot];
      const k = findK(slotSymbol);
      const params = { k, slot: spokenRank(slotSymbol, lang) };
      return t(k !== null ? "voice.reclaimK" : "voice.reclaim", params, lang);
    }
    case "tradeOne": {
      const symbol = action.card === JOKER_RANK ? "Joker" : RANKS[action.card];
      return t("voice.tradeOne", { n: action.index + 1, card: spokenRank(symbol, lang) }, lang);
    }
    case "tradeAll":
      return t("voice.tradeAll", {}, lang);
    default:
      return "";
  }
}

/** Rank/Joker symbol (as stored in readings: "A".."K", "Joker", "*") to a short tile label. */
export function tileLabel(symbol, lang = currentLang) {
  return symbol === "Joker" || symbol === "*" ? t("card.jokerShort", {}, lang) : symbol;
}

/** Name of a board slot / hand card used in "waiting for cards" hints. */
export function slotName(flatIndex, lang = CONTRACT_LANG) {
  if (flatIndex < 13) return t("slot.board", { rank: RANKS[flatIndex] }, lang);
  if (flatIndex < 17) return t("slot.ours", { n: flatIndex - 12 }, lang);
  return t("slot.theirs", { n: flatIndex - 16 }, lang);
}

// ---- DOM helpers ----
/** Applies data-i18n / data-i18n-title / data-i18n-aria / data-i18n-placeholder to a document subtree. */
export function applyStatic(root, lang = currentLang) {
  if (!root?.querySelectorAll) return;
  const params = (el) => {
    try { return el.dataset.i18nParams ? JSON.parse(el.dataset.i18nParams) : {}; } catch { return {}; }
  };
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n, params(el), lang);
  for (const el of root.querySelectorAll("[data-i18n-title]")) el.title = t(el.dataset.i18nTitle, params(el), lang);
  for (const el of root.querySelectorAll("[data-i18n-aria]")) el.setAttribute("aria-label", t(el.dataset.i18nAria, params(el), lang));
  for (const el of root.querySelectorAll("[data-i18n-placeholder]")) el.setAttribute("placeholder", t(el.dataset.i18nPlaceholder, params(el), lang));
}

const dealerRouteLabels = {
  zh: {
    title:"庄家牌谱", hint:"识别完整的 0:0 开局后自动匹配；也可手动确认。",
    start:"确认当前开局", startShort:"确认开局", startFirst:"确认（我先）", startSecond:"确认（庄先）",
    startFirstTitle:"确认开局（我方先手）", startSecondTitle:"确认开局（庄家先手）",
    resume:"恢复本局牌谱路线", resumeShort:"恢复",
    stop:"停止本局牌谱路线", stopShort:"停止", idle:"进入 0:0 开局后会自动匹配庄家牌谱。", loading:"正在核对开局牌面…",
    need:"需要完整的 0:0 开局且已识别先手方。", nomatch:"未在牌谱中找到该开局，已改用通用估算。",
    conflict:"牌面已偏离牌谱路线，改用通用估算。", held:"牌面确认中，暂时隐藏建议。",
    error:"未能读取本地牌谱，已改用通用估算。", tracking:"当前局面正在按牌谱跟进。",
    stopped:"已手动停止本局牌谱路线，点击「恢复」可继续使用。",
    confirmed:"推荐走法：", provisional:"暂定走法：",
    pillIdle:"等待开局", pillLoading:"核对开局…", pillHeld:"核对牌面…",
    pillConfirmed:"牌谱已确认", pillProvisional:"牌谱已匹配", pillTracking:"路线跟进中", pillFallback:"通用估算", pillStopped:"路线已停",
    result:(a,b)=>`预计终局：${a}:${b}（${a===b?"平局":a<b?`输 ${b-a} 分`:"赢"}）`,
  },
  en: {
    title:"Dealer book", hint:"Automatically matches a complete 0:0 opening. You can also confirm manually.",
    start:"Confirm opening", startShort:"Confirm", startFirst:"You 1st", startSecond:"Dealer 1st",
    startFirstTitle:"Confirm opening (you go first)", startSecondTitle:"Confirm opening (dealer goes first)",
    resume:"Resume dealer route for this match", resumeShort:"Resume",
    stop:"Stop route for this match", stopShort:"Stop", idle:"Matches the dealer book automatically at a 0:0 opening.",loading:"Checking the opening deal…",
    need:"Needs a complete 0:0 opening and a clear first turn.",nomatch:"Opening not in book — using general estimate.",
    conflict:"Board moved off the book route — using general estimate.",held:"Checking cards — advice paused until clear.",
    error:"Couldn't read the local dealer book — using general estimate.",tracking:"Following the matched route.",
    stopped:"Route stopped for this match. Click Resume to restore guidance.",
    confirmed:"Suggested move: ",provisional:"Tentative move: ",
    pillIdle:"Waiting for opening", pillLoading:"Matching…", pillHeld:"Checking…",
    pillConfirmed:"Book confirmed", pillProvisional:"Book matched", pillTracking:"Following route", pillFallback:"General estimate", pillStopped:"Route stopped",
    result:(a,b)=>`Expected final score: ${a}:${b} (${a===b?"draw":a<b?`loss by ${b-a}`:"win"})`,
  }
};
export const dealerRouteCopy = lang => dealerRouteLabels[lang === "zh-CN" ? "zh" : "en"];
