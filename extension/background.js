let appWindowId = null;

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
  const created = await chrome.windows.create({
    url,
    type: "popup",
    width: 720,
    height: 650,
  });
  appWindowId = created.id ?? null;
}

chrome.action.onClicked.addListener(() => {
  openOrFocusWindow();
});

chrome.windows.onRemoved.addListener((winId) => {
  if (winId === appWindowId) appWindowId = null;
});
