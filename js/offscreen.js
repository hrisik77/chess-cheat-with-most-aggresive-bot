/* Offscreen document controller hosting PatriciaEngine (cross-origin isolated).
 * Receives FEN analysis requests from js/background.js and returns the best UCI move. */
(function () {
  'use strict';

  const MAX_THREADS = 8;
  const DEFAULT_MOVETIME_MS = 600;
  const threads = Math.max(1, Math.min(4, MAX_THREADS, navigator.hardwareConcurrency || 2));

  const engine = new PatriciaEngine({
    idleUnloadMs: 5 * 60 * 1000,
    onStatus: (status, detail) => {
      chrome.runtime.sendMessage({
        target: 'background',
        type: 'engine-status',
        status,
        detail: detail || '',
      }).catch(() => {});
    },
  });

  engine.configure({
    Hash: 32,
    Threads: threads,
    MultiPV: 1,
    Skill_Level: 21,
  });

  let latestRequestId = 0;

  function hint(msg) {
    return /patricia\.js|Failed to|importScripts|load/i.test(msg)
      ? ' — build engine/patricia.js + engine/patricia.wasm first (see engine/README.txt).'
      : '';
  }

  async function handleAnalyse(msg) {
    const reqId = msg.requestId || ++latestRequestId;
    latestRequestId = Math.max(latestRequestId, reqId);

    if (engine.searching) {
      await engine.stop();
    }
    if (reqId !== latestRequestId) {
      return { ok: true, aborted: true, requestId: reqId };
    }

    const limit = msg.depth
      ? { depth: msg.depth }
      : { movetime: msg.movetimeMs || DEFAULT_MOVETIME_MS };

    const result = await engine.analyse({ fen: msg.fen }, limit);
    if (reqId !== latestRequestId || result.aborted) {
      return { ok: true, aborted: true, requestId: reqId };
    }
    const topLine = result.lines && result.lines[1] ? result.lines[1] : null;
    return {
      ok: true,
      aborted: false,
      requestId: reqId,
      bestmove: result.bestmove || null,
      ponder: result.ponder || null,
      score: topLine ? topLine.score : null,
      depth: topLine ? topLine.depth : null,
      pv: topLine ? topLine.pv : null,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen') return false;

    if (msg.type === 'analyse') {
      handleAnalyse(msg)
        .then((res) => sendResponse(res))
        .catch((err) => {
          const message = err && err.message ? err.message : String(err);
          sendResponse({ ok: false, requestId: msg.requestId, error: message + hint(message) });
        });
      return true;
    }

    if (msg.type === 'stop') {
      latestRequestId++;
      engine.stop().catch(() => {});
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'unload') {
      latestRequestId++;
      engine.stop()
        .then(() => engine.unload())
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    return false;
  });
})();
