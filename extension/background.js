const BOUNDS_KEY = "portau_window_bounds_v1";
const DEFAULT_WIDTH = 720;
const DEFAULT_HEIGHT = 650;

let appWindowId = null;

async function readSavedBounds() {
  try {
    const res = await chrome.storage?.local?.get([BOUNDS_KEY]);
    const b = res?.[BOUNDS_KEY];
    if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height) || b.width < 360 || b.height < 300) {
      return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
    }
    const opts = {
      width: Math.round(b.width),
      height: Math.round(b.height),
    };
    if (Number.isFinite(b.left) && Number.isFinite(b.top)) {
      opts.left = Math.round(b.left);
      opts.top = Math.round(b.top);
    }
    return opts;
  } catch {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  }
}

async function openOrFocusWindow() {
  const url = chrome.runtime.getURL("app.html");
  if (appWindowId !== null) {
    try {
      await chrome.windows.update(appWindowId, { focused: true });
      return;
    } catch {
      appWindowId = null;
    }
  }
  const existing = await chrome.windows.getAll({ populate: true });
  for (const win of existing) {
    if (win.tabs?.some((t) => t.url === url)) {
      appWindowId = win.id;
      await chrome.windows.update(win.id, { focused: true });
      return;
    }
  }
  const bounds = await readSavedBounds();
  let created;
  try {
    created = await chrome.windows.create({
      url,
      type: "popup",
      ...bounds,
    });
  } catch {
    created = await chrome.windows.create({
      url,
      type: "popup",
      width: DEFAULT_WIDTH,
      height: DEFAULT_HEIGHT,
    });
  }
  appWindowId = created?.id ?? null;
}

chrome.action.onClicked.addListener(() => {
  openOrFocusWindow();
});

chrome.windows.onRemoved.addListener((winId) => {
  if (winId === appWindowId) appWindowId = null;
});

chrome.windows.onBoundsChanged?.addListener(async (win) => {
  const winId = win?.id;
  if (winId == null) return;
  try {
    let target = win;
    if (winId !== appWindowId) {
      const url = chrome.runtime.getURL("app.html");
      const full = await chrome.windows.get(winId, { populate: true });
      if (!full?.tabs?.some((t) => t.url === url)) return;
      appWindowId = winId;
      target = full;
    }
    if (target.state === "minimized") return;
    const { left, top, width, height } = target;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 360 || height < 300) return;
    const bounds = { width: Math.round(width), height: Math.round(height) };
    if (Number.isFinite(left) && Number.isFinite(top)) {
      bounds.left = Math.round(left);
      bounds.top = Math.round(top);
    }
    await chrome.storage?.local?.set({ [BOUNDS_KEY]: bounds });
  } catch {}
});

chrome.commands?.onCommand?.addListener((command) => {
  chrome.runtime.sendMessage({ type: "portau-command", command }).catch(() => {});
});
