/* Analysis page controller. All engine work goes through PatriciaEngine
 * (single lazily-created Worker). User-supplied text (FEN/PGN) is only ever
 * inserted with textContent. */
(function () {
  'use strict';
  const C = ChessLib, F = Fmt;
  const $ = (id) => document.getElementById(id);
  const MAX_THREADS = 8;   // must not exceed MAX_THREADS in patricia/engine/build-wasm.sh (pthread pool size)
  const DEFAULTS = { Hash: 32, Threads: 1, MultiPV: 1, Skill_Level: 21, UCI_Chess960: false };
  const OPTION_UI = { Hash: [1, 512], Threads: [1, Math.min(MAX_THREADS, navigator.hardwareConcurrency || 2)], MultiPV: [1, 10], Skill_Level: [1, 21] };
  const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟', K: '♚', Q: '♛', R: '♜', B: '♝', N: '♞', P: '♟' };

  /* ---------- state ---------- */
  let positions = [{ fen: C.START_FEN, san: null, uci: null }];   // [0] = start of game / set position
  let cursor = 0, gameEvals = [], flipped = false, runToken = 0, running = false, gameRun = false, lastBest = null;
  let settings = loadSettings();

  const engine = new PatriciaEngine({ onStatus: setStatus, idleUnloadMs: 5 * 60 * 1000 });

  /* ---------- settings ---------- */
  function loadSettings() {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('patricia-settings') || '{}')); }
    catch (e) { return Object.assign({}, DEFAULTS); }
  }
  function saveSettings() { try { localStorage.setItem('patricia-settings', JSON.stringify(settings)); } catch (e) { /* storage unavailable */ } }
  function initSettingsUi() {
    for (const [name, [lo, hi]] of Object.entries(OPTION_UI)) {
      const el = $('o_' + name); el.min = lo; el.max = hi; el.value = clamp(settings[name], lo, hi);
      settings[name] = +el.value;
      el.addEventListener('change', () => {
        const v = clamp(Math.round(+el.value || lo), lo, hi); el.value = v; settings[name] = v; saveSettings();
        applySettings({ [name]: v });
      });
    }
    const c = $('o_UCI_Chess960'); c.checked = !!settings.UCI_Chess960;
    c.addEventListener('change', () => { settings.UCI_Chess960 = c.checked; saveSettings(); applySettings({ UCI_Chess960: c.checked }); });
    $('cfgNote').textContent = 'Limits: Hash ≤ 512 MB and Threads ≤ ' + OPTION_UI.Threads[1] + ' (browser memory / worker pool); MultiPV ≤ 10. Patricia itself allows more.';
    engine.configure(settings);   // remembered; applied when the engine is first started
  }
  async function applySettings(partial) {
    try {
      const applied = await engine.configure(partial);
      if (Object.keys(applied).length) say('Applied: ' + Object.entries(applied).map(([k, v]) => k + '=' + v).join(', '), 'ok');
      if (running && $('follow').checked) restartAnalysis();
    } catch (e) { say(e.message, 'err'); }
  }
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /* ---------- status / messages ---------- */
  function setStatus(s, detail) {
    const text = { idle: 'Engine not loaded', loading: 'Loading Patricia…', ready: 'Ready' + (detail ? ' — ' + detail : ''), analysing: 'Analysing…', error: 'Engine error: ' + (detail || 'unknown') }[s] || s;
    $('dot').className = 'dot ' + s; $('statusText').textContent = text;
  }
  function say(t, kind) { const m = $('msg'); m.textContent = t || ''; m.className = 'msg' + (kind ? ' ' + kind : ''); }

  /* ---------- board ---------- */
  function renderBoard(hl) {
    const st = C.parseFen(positions[cursor].fen), b = $('board'); b.textContent = '';
    for (let i = 0; i < 64; i++) {
      const r = flipped ? i >> 3 : 7 - (i >> 3), f = flipped ? 7 - (i & 7) : i & 7, sq = r * 16 + f;
      const d = document.createElement('div'); d.className = 'sq ' + ((r + f) % 2 ? 'l' : 'd');
      if (hl && (hl.from === sq || hl.to === sq)) d.classList.add('hl');
      const p = st.b[sq]; if (p) { d.textContent = GLYPH[p]; d.classList.add(p === p.toUpperCase() ? 'pw' : 'pb'); }
      b.appendChild(d);
    }
    $('fenNow').textContent = positions[cursor].fen;
    $('fenInput').value = positions[cursor].fen;
  }
  function highlightBest(uci) {
    if (!uci || uci.length < 4) return renderBoard(null);
    renderBoard({ from: C.sqFrom(uci.slice(0, 2)), to: C.sqFrom(uci.slice(2, 4)) });
  }

  /* ---------- move list ---------- */
  function renderMoves() {
    const box = $('moves'); box.textContent = '';
    const add = (i, label) => {
      const btn = document.createElement('button'); btn.textContent = label; if (i === cursor) btn.className = 'cur';
      btn.addEventListener('click', () => goTo(i)); box.appendChild(btn);
      if (gameEvals[i]) { const e = document.createElement('span'); e.className = 'ev'; e.textContent = F.formatScore(gameEvals[i]); box.appendChild(e); }
    };
    if (positions.length > 1) add(0, 'start');
    for (let i = 1; i < positions.length; i++) {
      const stBefore = C.parseFen(positions[i - 1].fen);
      if (stBefore.turn === 'w' || i === 1) { const n = document.createElement('span'); n.className = 'no'; n.textContent = stBefore.full + (stBefore.turn === 'w' ? '.' : '…'); box.appendChild(n); }
      add(i, positions[i].san);
    }
  }

  /* ---------- navigation ---------- */
  function goTo(i) {
    i = clamp(i, 0, positions.length - 1);
    cursor = i; lastBest = null; clearResult(); renderBoard(null); renderMoves();
    if (running && $('follow').checked && !gameRun) restartAnalysis();
  }
  function clearResult() { $('best').textContent = '–'; $('evalTxt').textContent = '–'; $('stats').textContent = ''; $('pvs').textContent = ''; $('evalfill').style.height = '50%'; }

  /* ---------- input ---------- */
  function setFen() {
    try {
      const raw = $('fenInput').value.trim();
      const st = C.parseFen(raw);
      if (/[A-Ha-h]/.test(st.castle) && !settings.UCI_Chess960) throw new Error('This FEN uses Chess960 castling notation; tick UCI_Chess960 in Engine configuration first.');
      stopAll().then(() => {
        positions = [{ fen: C.toFen(st), san: null, uci: null }]; gameEvals = []; $('gameSelect').hidden = true;
        goTo(0); say('Position set.', 'ok');
      });
    } catch (e) { say('Invalid FEN: ' + e.message, 'err'); }
  }
  let parsedGames = [];
  function importPgn(text) {
    try {
      parsedGames = C.splitPgnGames(text);
      if (!parsedGames.length) throw new Error('No PGN game found');
      const sel = $('gameSelect'); sel.textContent = '';
      parsedGames.forEach((g, i) => { const o = document.createElement('option'); o.value = i;
        o.textContent = (i + 1) + '. ' + (g.headers.White || '?') + ' – ' + (g.headers.Black || '?') + (g.headers.Result ? ' (' + g.headers.Result + ')' : ''); sel.appendChild(o); });
      sel.hidden = parsedGames.length < 2; sel.value = '0'; loadGame(0);
    } catch (e) { say('PGN error: ' + e.message, 'err'); }
  }
  function loadGame(i) {
    try {
      const g = C.replayGame(parsedGames[i]);
      stopAll().then(() => {
        positions = [{ fen: g.startFen, san: null, uci: null }].concat(g.plies.map((p) => ({ fen: p.fen, san: p.san, uci: p.uci })));
        gameEvals = []; goTo(0);
        say(g.error ? 'Imported ' + g.plies.length + ' plies; stopped at: ' + g.error : 'Imported ' + g.plies.length + ' plies.', g.error ? 'err' : 'ok');
      });
    } catch (e) { say('PGN error: ' + e.message, 'err'); }
  }

  /* ---------- analysis ---------- */
  function limit() {
    const m = $('mode').value;
    if (m === 'depth') return { depth: clamp(+$('depth').value || 16, 1, 40) };
    if (m === 'time') return { movetime: clamp(+$('seconds').value || 5, 1, 600) * 1000 };
    return { infinite: true };
  }
  function setRunning(r) { running = r; $('btnStartA').disabled = r; $('btnStopA').disabled = !r; $('btnGame').disabled = r; }

  function showInfo(state, byPv) {
    const ol = $('pvs'); ol.textContent = '';
    const keys = Object.keys(byPv).map(Number).sort((a, b) => a - b);
    for (const k of keys) {
      const info = byPv[k]; const ws = F.whiteScore(info.score, state.turn);
      const li = document.createElement('li'); const sc = document.createElement('span'); sc.className = 'sc mono'; sc.textContent = F.formatScore(ws);
      const mv = document.createElement('span'); mv.className = 'mono'; mv.textContent = ' ' + F.pvToSan(C, state, info.pv, 14);
      const dp = document.createElement('span'); dp.className = 'small'; dp.textContent = '  d' + info.depth; li.append(sc, mv, dp); ol.appendChild(li);
    }
    const top = byPv[1]; if (!top) return;
    const ws = F.whiteScore(top.score, state.turn);
    $('evalTxt').textContent = F.formatScore(ws); $('evalfill').style.height = F.evalPercent(ws) + '%';
    const m = C.findMoveByUci(state, top.pv[0]);
    $('best').textContent = m ? C.moveToSan(state, m) + ' (' + top.pv[0] + ')' : top.pv[0];
    $('stats').textContent = 'depth ' + top.depth + '/' + (top.seldepth || '?') + ' · ' + (top.nodes || 0).toLocaleString() + ' nodes · ' + Math.round((top.nps || 0) / 1000) + ' knps · ' + ((top.time || 0) / 1000).toFixed(1) + ' s';
    lastBest = top.pv[0]; highlightBest(lastBest);
  }

  async function startAnalysis() {
    if (running) return;
    const fen = positions[cursor].fen, st = C.parseFen(fen), status = C.gameStatus(st);
    if (status === 'checkmate' || status === 'stalemate') { clearResult(); $('best').textContent = status === 'checkmate' ? 'Checkmate' : 'Stalemate'; say('Game is over in this position — nothing to analyse.'); return; }
    const my = ++runToken; setRunning(true); say('');
    try {
      const r = await engine.analyse({ fen }, limit(), (info, byPv) => { if (my === runToken && cursor !== null) showInfo(st, byPv); });
      if (my === runToken && r.bestmove && !r.aborted) { showInfo(st, r.lines); if (r.lines[1]) { lastBest = r.bestmove; highlightBest(r.bestmove); } }
    } catch (e) { say('Engine error: ' + e.message + hint(e.message), 'err'); }
    finally { if (my === runToken) setRunning(false); }
  }
  const hint = (m) => /patricia\.js|Failed to|importScripts|load/i.test(m) ? ' — has the engine been built into extension/engine/? See README.' : '';

  async function stopAnalysis() { runToken++; gameRun = false; await engine.stop(); setRunning(false); }
  async function stopAll() { if (running || gameRun) await stopAnalysis(); }
  async function restartAnalysis() { await stopAnalysis(); startAnalysis(); }

  async function analyseGame() {
    if (running || positions.length < 2) { if (positions.length < 2) say('Import a PGN first.'); return; }
    const lim = limit().infinite ? { movetime: 1000 } : limit();
    gameRun = true; setRunning(true); gameEvals = []; const my = ++runToken; engine.newGame();
    try {
      for (let i = 0; i < positions.length && gameRun && my === runToken; i++) {
        const st = C.parseFen(positions[i].fen), status = C.gameStatus(st);
        if (status === 'checkmate') continue;                                   // game over, no engine move
        if (status === 'stalemate') { gameEvals[i] = { type: 'cp', value: 0 }; continue; }
        const r = await engine.analyse({ fen: positions[i].fen }, lim);
        if (!gameRun || my !== runToken || !r.lines[1]) break;
        gameEvals[i] = F.whiteScore(r.lines[1].score, st.turn);
        say('Analysed position ' + (i + 1) + ' of ' + positions.length); renderMoves();
      }
    } catch (e) { say('Engine error: ' + e.message + hint(e.message), 'err'); }
    finally { if (my === runToken) { gameRun = false; setRunning(false); } renderMoves(); }
  }

  /* ---------- wiring ---------- */
  function wire() {
    $('btnSetFen').addEventListener('click', setFen);
    $('fenInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') setFen(); });
    $('btnReset').addEventListener('click', () => { $('fenInput').value = C.START_FEN; setFen(); });
    $('btnImport').addEventListener('click', () => importPgn($('pgnInput').value));
    $('pgnFile').addEventListener('change', async (e) => { const f = e.target.files[0]; if (f) { const t = await f.text(); $('pgnInput').value = t; importPgn(t); } });
    $('gameSelect').addEventListener('change', (e) => loadGame(+e.target.value));
    $('btnStartA').addEventListener('click', startAnalysis);
    $('btnStopA').addEventListener('click', stopAnalysis);
    $('btnGame').addEventListener('click', analyseGame);
    $('btnUnload').addEventListener('click', async () => { await stopAnalysis(); await engine.unload(); say('Engine unloaded; it will start again on demand.'); });
    $('btnStart').addEventListener('click', () => goTo(0));
    $('btnPrev').addEventListener('click', () => goTo(cursor - 1));
    $('btnNext').addEventListener('click', () => goTo(cursor + 1));
    $('btnEnd').addEventListener('click', () => goTo(positions.length - 1));
    $('btnFlip').addEventListener('click', () => { flipped = !flipped; highlightBest(lastBest); });
    $('mode').addEventListener('change', () => { const m = $('mode').value; $('depthLbl').hidden = m !== 'depth'; $('timeLbl').hidden = m !== 'time'; });
    document.addEventListener('keydown', (e) => {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      if (e.key === 'ArrowLeft') goTo(cursor - 1); else if (e.key === 'ArrowRight') goTo(cursor + 1);
    });
    window.addEventListener('pagehide', () => { engine.unload(); });   // never leave a worker behind
  }

  setStatus('idle');
  initSettingsUi(); wire(); renderBoard(null); renderMoves();
})();
