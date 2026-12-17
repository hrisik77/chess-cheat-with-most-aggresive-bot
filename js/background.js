/* Service worker: toggles live board suggestion on Chess.com / Lichess.org
 * without opening a new tab, and routes FEN analysis to the offscreen Patricia engine. */
'use strict';

const OFFSCREEN_PATH = 'offscreen.html';
const SUPPORTED_RE = /^https:\/\/(?:www\.)?(?:chess\.com|lichess\.org)\//i;
const MENU_OFFLINE_ID = 'open-offline-analysis';
const STORAGE_KEY = 'activeTabIds';

const activeTabs = new Map(); // tabId -> { requestSeq }
let offscreenCreating = null;
let loadedPromise = null;

async function loadActiveTabs() {
  if (!loadedPromise) {
    loadedPromise = (async () => {
      try {
        if (chrome.storage && chrome.storage.session) {
          const data = await chrome.storage.session.get(STORAGE_KEY);
          const ids = Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
          for (const id of ids) {
            if (typeof id === 'number' && !activeTabs.has(id)) {
              activeTabs.set(id, { requestSeq: 0 });
            }
          }
        }
      } catch (_) { /* storage unavailable */ }
    })();
  }
  await loadedPromise;
}

function saveActiveTabs() {
  try {
    if (chrome.storage && chrome.storage.session) {
      chrome.storage.session.set({ [STORAGE_KEY]: [...activeTabs.keys()] }).catch(() => {});
    }
  } catch (_) { /* storage unavailable */ }
}

function isSupportedUrl(url) {
  return typeof url === 'string' && SUPPORTED_RE.test(url);
}

async function setBadge(tabId, text, color, title) {
  try {
    await chrome.action.setBadgeText({ tabId, text: text || '' });
    if (color) await chrome.action.setBadgeBackgroundColor({ tabId, color });
    if (title) await chrome.action.setTitle({ tabId, title });
  } catch (_) { /* tab may already be closed */ }
}

async function hasOffscreen() {
  if (!chrome.runtime.getContexts) return false;
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return existing.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (offscreenCreating) {
    await offscreenCreating;
    return;
  }
  offscreenCreating = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['WORKERS'],
    justification: 'Run Patricia WebAssembly chess engine worker in a cross-origin isolated context.',
  });
  try {
    await offscreenCreating;
  } catch (err) {
    if (!/single offscreen/i.test(String(err && err.message))) throw err;
  } finally {
    offscreenCreating = null;
  }
}

async function sendToOffscreen(msg) {
  await ensureOffscreen();
  try {
    const res = await chrome.runtime.sendMessage(msg);
    if (res !== undefined) return res;
  } catch (err) {
    if (!/Receiving end does not exist|message port closed/i.test(String(err && err.message))) throw err;
  }
  await new Promise((r) => setTimeout(r, 60));
  await ensureOffscreen();
  return await chrome.runtime.sendMessage(msg);
}

async function stopOffscreenIfPresent() {
  if (await hasOffscreen()) {
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' }).catch(() => {});
  }
}

async function sendToTab(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch (_) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['js/chess.js', 'js/content.js'],
    });
    return await chrome.tabs.sendMessage(tabId, msg);
  }
}

async function openOfflineBoard() {
  const url = chrome.runtime.getURL('analysis.html');
  const existing = await chrome.tabs.query({ url });
  if (existing.length) {
    await chrome.tabs.update(existing[0].id, { active: true });
    await chrome.windows.update(existing[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

function setupContextMenu() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_OFFLINE_ID,
      title: 'Open Offline Analysis Board',
      contexts: ['action'],
    });
  });
}

chrome.runtime.onInstalled.addListener(setupContextMenu);
chrome.runtime.onStartup.addListener(setupContextMenu);

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener((info) => {
    if (info.menuItemId === MENU_OFFLINE_ID) openOfflineBoard();
  });
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  const tabId = tab.id;
  await loadActiveTabs();

  if (!isSupportedUrl(tab.url)) {
    await setBadge(tabId, 'N/A', '#6b6b66', 'Patricia: Open Chess.com or Lichess.org to suggest moves (right-click for offline analysis)');
    setTimeout(() => {
      if (!activeTabs.has(tabId)) {
        setBadge(tabId, '', null, 'Toggle Patricia move suggestion on this board');
      }
    }, 2500);
    return;
  }

  if (activeTabs.has(tabId)) {
    activeTabs.delete(tabId);
    saveActiveTabs();
    await setBadge(tabId, '', null, 'Toggle Patricia move suggestion on this board');
    chrome.tabs.sendMessage(tabId, { target: 'content', type: 'deactivate' }).catch(() => {});
    if (activeTabs.size === 0) {
      stopOffscreenIfPresent();
    }
    return;
  }

  activeTabs.set(tabId, { requestSeq: 0 });
  saveActiveTabs();
  await setBadge(tabId, '...', '#d9a400', 'Patricia: Reading board...');
  try {
    await sendToTab(tabId, { target: 'content', type: 'activate' });
  } catch (err) {
    activeTabs.delete(tabId);
    saveActiveTabs();
    const msg = err && err.message ? err.message : String(err);
    await setBadge(tabId, 'ERR', '#c0392b', 'Patricia error: ' + msg);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await loadActiveTabs();
  if (activeTabs.delete(tabId)) {
    saveActiveTabs();
    if (activeTabs.size === 0) stopOffscreenIfPresent();
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  await loadActiveTabs();
  if (!activeTabs.has(tabId)) return;
  if (changeInfo.url && !isSupportedUrl(changeInfo.url)) {
    activeTabs.delete(tabId);
    saveActiveTabs();
    setBadge(tabId, '', null, 'Toggle Patricia move suggestion on this board');
    if (activeTabs.size === 0) stopOffscreenIfPresent();
  } else if (changeInfo.status === 'complete' || changeInfo.url) {
    sendToTab(tabId, { target: 'content', type: 'activate' }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'background') return false;

  if (msg.type === 'analyse-fen') {
    const tabId = sender.tab && sender.tab.id;
    if (!tabId) {
      sendResponse({ ok: true, aborted: true });
      return false;
    }

    (async () => {
      await loadActiveTabs();
      if (!activeTabs.has(tabId)) {
        return { ok: true, aborted: true };
      }

      const state = activeTabs.get(tabId);
      const requestId = ++state.requestSeq;

      await setBadge(tabId, '...', '#2f7bd9', 'Patricia: Analysing position...');
      const res = await sendToOffscreen({
        target: 'offscreen',
        type: 'analyse',
        requestId,
        fen: msg.fen,
        movetimeMs: msg.movetimeMs || 600,
      });

      if (!activeTabs.has(tabId) || activeTabs.get(tabId).requestSeq !== requestId) {
        return { ok: true, aborted: true };
      }

      if (!res || !res.ok) {
        const errText = (res && res.error) || 'Engine returned no response';
        await setBadge(tabId, 'ERR', '#c0392b', 'Patricia error: ' + errText);
        return { ok: false, error: errText };
      }

      if (res.aborted || !res.bestmove) {
        return { ok: true, aborted: true };
      }

      const label = (msg.sanHint || res.bestmove).slice(0, 4);
      await setBadge(tabId, label, '#2e9e5b', 'Patricia suggestion: ' + res.bestmove);
      return res;
    })()
      .then((res) => sendResponse(res))
      .catch(async (err) => {
        if (!activeTabs.has(tabId)) {
          sendResponse({ ok: true, aborted: true });
          return;
        }
        const errText = err && err.message ? err.message : String(err);
        await setBadge(tabId, 'ERR', '#c0392b', 'Patricia error: ' + errText);
        sendResponse({ ok: false, error: errText });
      });
    return true;
  }

  const tabId = sender.tab && sender.tab.id;
  if (!tabId) return false;

  loadActiveTabs().then(() => {
    if (!activeTabs.has(tabId)) return;
    if (msg.type === 'no-board') {
      setBadge(tabId, '--', '#6b6b66', 'Patricia: No board detected on page yet');
    } else if (msg.type === 'waiting-turn') {
      activeTabs.get(tabId).requestSeq++;
      setBadge(tabId, 'WAIT', '#6b6b66', "Patricia: Waiting for opponent's move");
      stopOffscreenIfPresent();
    } else if (msg.type === 'game-over') {
      activeTabs.get(tabId).requestSeq++;
      setBadge(tabId, 'END', '#6b6b66', 'Patricia: ' + (msg.status || 'Game over'));
    }
  });

  return false;
});
