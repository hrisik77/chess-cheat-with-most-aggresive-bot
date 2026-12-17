/* Content script for Chess.com and Lichess.org.
 * Reads the visible board DOM into a FEN, asks background -> offscreen Patricia
 * for the best move, and highlights the destination square in red. */
(function (root) {
  'use strict';

  const C = root.ChessLib || (typeof require === 'function' ? require('./chess.js') : null);
  const OVERLAY_ID = 'patricia-board-overlay';
  const TOAST_ID = 'patricia-toast';

  /* -------------------- pure helpers (unit-tested) -------------------- */

  function gridPosToSquare(col, row, flipped) {
    const c = Math.max(0, Math.min(7, col));
    const r = Math.max(0, Math.min(7, row));
    const file = flipped ? 7 - c : c;
    const rank = flipped ? r : 7 - r;
    return 'abcdefgh'[file] + (rank + 1);
  }

  function squareToGridPos(sq, flipped) {
    if (!sq || sq.length < 2) return null;
    const file = sq.charCodeAt(0) - 97;
    const rank = sq.charCodeAt(1) - 49;
    if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
    const col = flipped ? 7 - file : file;
    const row = flipped ? rank : 7 - rank;
    return { col, row, leftPct: col * 12.5, topPct: row * 12.5 };
  }

  function pieceGridToFenBoard(grid) {
    // grid[rank][file] where rank 0 = rank 1, file 0 = 'a'
    const rows = [];
    for (let rank = 7; rank >= 0; rank--) {
      let rowStr = '';
      let empty = 0;
      for (let file = 0; file < 8; file++) {
        const p = grid[rank][file];
        if (!p) {
          empty++;
        } else {
          if (empty) { rowStr += empty; empty = 0; }
          rowStr += p;
        }
      }
      if (empty) rowStr += empty;
      rows.push(rowStr);
    }
    return rows.join('/');
  }

  function emptyGrid() {
    return Array.from({ length: 8 }, () => Array(8).fill(null));
  }

  function getPieceAtSquare(grid, sq) {
    if (!sq || sq.length < 2) return null;
    const file = sq.charCodeAt(0) - 97;
    const rank = sq.charCodeAt(1) - 49;
    if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
    return grid[rank][file];
  }

  function inferTurnFromLastMove(lastMoveSquares, grid) {
    if (!lastMoveSquares || !lastMoveSquares.length) return null;
    const colors = new Set();
    for (const sq of lastMoveSquares) {
      const p = getPieceAtSquare(grid, sq);
      if (p) colors.add(p === p.toUpperCase() ? 'w' : 'b');
    }
    if (colors.size === 1) {
      const movedColor = [...colors][0];
      return movedColor === 'w' ? 'b' : 'w';
    }
    return null;
  }

  function inferEnPassant(lastMoveSquares, grid, turn) {
    if (!lastMoveSquares || lastMoveSquares.length !== 2) return '-';
    const [a, b] = lastMoveSquares;
    const pa = getPieceAtSquare(grid, a);
    const pb = getPieceAtSquare(grid, b);
    let from = null, to = null, piece = null;
    if (!pa && pb) { from = a; to = b; piece = pb; }
    else if (pa && !pb) { from = b; to = a; piece = pa; }
    else return '-';

    if (piece === 'P' && turn === 'b' && from[0] === to[0] && from[1] === '2' && to[1] === '4') {
      return to[0] + '3';
    }
    if (piece === 'p' && turn === 'w' && from[0] === to[0] && from[1] === '7' && to[1] === '5') {
      return to[0] + '6';
    }
    return '-';
  }

  function inferCastling(grid) {
    let c = '';
    if (grid[0][4] === 'K') {
      if (grid[0][7] === 'R') c += 'K';
      if (grid[0][0] === 'R') c += 'Q';
    }
    if (grid[7][4] === 'k') {
      if (grid[7][7] === 'r') c += 'k';
      if (grid[7][0] === 'r') c += 'q';
    }
    return c || '-';
  }

  function getUserColor(flipped) {
    return flipped ? 'b' : 'w';
  }

  function isUsersTurn(state, flipped) {
    return Boolean(state && state.turn === getUserColor(flipped));
  }

  function buildValidatedFen(grid, preferredTurn, lastMoveSquares) {
    const boardPart = pieceGridToFenBoard(grid);
    const castle = inferCastling(grid);
    const turns = preferredTurn === 'b' ? ['b', 'w'] : ['w', 'b'];

    for (const turn of turns) {
      const ep = inferEnPassant(lastMoveSquares, grid, turn);
      const raw = `${boardPart} ${turn} ${castle} ${ep} 0 1`;
      try {
        const st = C.parseFen(raw);
        return { fen: C.toFen(st), state: st };
      } catch (_) {
        // try alternate turn if side-not-to-move was in check
      }
    }
    return null;
  }

  /* -------------------- DOM site readers -------------------- */

  const LICHESS_ROLE = { king: 'k', queen: 'q', rook: 'r', bishop: 'b', knight: 'n', pawn: 'p' };

  function turnFromMoveNode(el) {
    if (!el) return null;
    const plyEl = el.closest('[data-ply]') || el;
    if (plyEl.dataset && plyEl.dataset.ply) {
      return Number(plyEl.dataset.ply) % 2 === 1 ? 'b' : 'w';
    }
    if (/\bwhite\b|white-move/i.test(plyEl.className)) return 'b';
    if (/\bblack\b|black-move/i.test(plyEl.className)) return 'w';
    return null;
  }

  function pickLargestBoard(selector) {
    let best = null;
    let bestArea = 0;
    for (const el of document.querySelectorAll(selector)) {
      const r = el.getBoundingClientRect();
      if (r.width >= 40 && r.height >= 40) {
        const area = r.width * r.height;
        if (area > bestArea) {
          bestArea = area;
          best = el;
        }
      }
    }
    return best;
  }

  function readChessCom() {
    const board = pickLargestBoard('wc-chess-board, chess-board, .board-layout-chessboard .board');
    if (!board) return null;
    const dom = board.shadowRoot || board;
    if (dom.querySelector('.piece.dragging')) return { pending: true };

    const rect = board.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return null;

    const flipped = board.classList.contains('flipped');
    const grid = emptyGrid();
    let pieceCount = 0;

    for (const el of dom.querySelectorAll('.piece')) {
      let pieceChar = null;
      let sqCode = null;
      for (const cls of el.classList) {
        if (!pieceChar) {
          const pm = /^([wb])([pnbrqk])$/.exec(cls);
          if (pm) pieceChar = pm[1] === 'w' ? pm[2].toUpperCase() : pm[2];
        }
        if (!sqCode) {
          const sm = /^square-([1-8])([1-8])$/.exec(cls);
          if (sm) sqCode = { file: Number(sm[1]) - 1, rank: Number(sm[2]) - 1 };
        }
      }
      if (!pieceChar) continue;
      if (!sqCode) {
        const pr = el.getBoundingClientRect();
        if (pr.width <= 0 || pr.height <= 0) continue;
        const col = Math.floor((pr.left + pr.width / 2 - rect.left) / (rect.width / 8));
        const row = Math.floor((pr.top + pr.height / 2 - rect.top) / (rect.height / 8));
        const sq = gridPosToSquare(col, row, flipped);
        sqCode = { file: sq.charCodeAt(0) - 97, rank: sq.charCodeAt(1) - 49 };
      }
      grid[sqCode.rank][sqCode.file] = pieceChar;
      pieceCount++;
    }
    if (pieceCount < 2) return null;

    // Last move highlights on Chess.com
    const lastMoveSquares = [];
    for (const hl of dom.querySelectorAll('.highlight')) {
      for (const cls of hl.classList) {
        const sm = /^square-([1-8])([1-8])$/.exec(cls);
        if (sm) {
          lastMoveSquares.push('abcdefgh'[Number(sm[1]) - 1] + sm[2]);
          break;
        }
      }
    }

    const nodes = [...document.querySelectorAll(
      'wc-simple-move-list .node, .move-list-wrapper .node, .vertical-move-list .node, [data-ply]'
    )];
    const selectedMove = document.querySelector(
      'wc-simple-move-list .selected, .move-list-wrapper .selected, .vertical-move-list .selected, [data-ply].selected, [data-ply] .selected'
    );
    const selectedPlyEl = selectedMove ? (selectedMove.closest('[data-ply]') || selectedMove) : null;
    const selectedIdx = selectedPlyEl ? nodes.indexOf(selectedPlyEl) : -1;
    const reviewingHistory = selectedIdx >= 0 && selectedIdx < nodes.length - 1;

    let turn = null;
    // 1. If reviewing earlier history in the move list, use the selected move
    if (reviewingHistory) {
      turn = turnFromMoveNode(selectedPlyEl);
    }
    // 2. Last-move highlight squares on the board (updates synchronously with pieces)
    if (!turn && lastMoveSquares.length === 2) {
      turn = inferTurnFromLastMove(lastMoveSquares, grid);
    }
    // 3. Active clock
    if (!turn) {
      const activeClock = document.querySelector('.clock-player-turn');
      if (activeClock) {
        if (activeClock.closest('.board-layout-bottom, [class*="player-bottom"]')) turn = flipped ? 'b' : 'w';
        else if (activeClock.closest('.board-layout-top, [class*="player-top"]')) turn = flipped ? 'w' : 'b';
      }
    }
    // 4. Selected or latest move node in move list
    if (!turn && selectedPlyEl) {
      turn = turnFromMoveNode(selectedPlyEl);
    }
    if (!turn && nodes.length) {
      turn = turnFromMoveNode(nodes[nodes.length - 1]);
    }

    const built = buildValidatedFen(grid, turn || 'w', lastMoveSquares);
    if (!built) return null;
    return { boardEl: board, flipped, fen: built.fen, state: built.state, site: 'chess.com' };
  }

  function readLichess() {
    const board = pickLargestBoard('cg-board');
    if (!board) return null;
    if (board.querySelector('piece.dragging, piece.anim')) return { pending: true };

    const rect = board.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return null;

    const wrap = board.closest('.cg-wrap');
    const flipped = !!(wrap && wrap.classList.contains('orientation-black'));
    const sqW = rect.width / 8;
    const sqH = rect.height / 8;

    const grid = emptyGrid();
    let pieceCount = 0;

    for (const piece of board.querySelectorAll('piece')) {
      if (piece.classList.contains('ghost')) continue;
      let color = null;
      let role = null;
      for (const cls of piece.classList) {
        if (cls === 'white' || cls === 'black') color = cls;
        else if (LICHESS_ROLE[cls]) role = LICHESS_ROLE[cls];
      }
      if (!color || !role) continue;

      const pr = piece.getBoundingClientRect();
      if (pr.width <= 0 || pr.height <= 0) continue;
      const col = Math.floor((pr.left + pr.width / 2 - rect.left) / sqW);
      const row = Math.floor((pr.top + pr.height / 2 - rect.top) / sqH);
      const sq = gridPosToSquare(col, row, flipped);
      const file = sq.charCodeAt(0) - 97;
      const rank = sq.charCodeAt(1) - 49;
      grid[rank][file] = color === 'white' ? role.toUpperCase() : role;
      pieceCount++;
    }
    if (pieceCount < 2) return null;

    const lastMoveSquares = [];
    for (const sqEl of board.querySelectorAll('square.last-move')) {
      const sr = sqEl.getBoundingClientRect();
      if (sr.width <= 0 || sr.height <= 0) continue;
      const col = Math.floor((sr.left + sr.width / 2 - rect.left) / sqW);
      const row = Math.floor((sr.top + sr.height / 2 - rect.top) / sqH);
      lastMoveSquares.push(gridPosToSquare(col, row, flipped));
    }

    let turn = inferTurnFromLastMove(lastMoveSquares, grid);

    if (!turn) {
      const activeClock = document.querySelector('.rclock.running');
      if (activeClock) {
        if (activeClock.classList.contains('rclock-bottom')) turn = flipped ? 'b' : 'w';
        else if (activeClock.classList.contains('rclock-top')) turn = flipped ? 'w' : 'b';
      }
    }

    if (!turn) {
      const activeMove = document.querySelector('l4x kwdb.active, rm6 kwdb.active, .tview2 move.active');
      if (activeMove) {
        const list = activeMove.closest('l4x, rm6, .tview2');
        if (list) {
          const moves = [...list.querySelectorAll('kwdb, move')].filter((el) => el.textContent.trim() !== '...');
          const idx = moves.indexOf(activeMove);
          if (idx >= 0) turn = idx % 2 === 0 ? 'b' : 'w';
        }
      }
    }

    const built = buildValidatedFen(grid, turn || 'w', lastMoveSquares);
    if (!built) return null;
    return { boardEl: board, flipped, fen: built.fen, state: built.state, site: 'lichess.org' };
  }

  function readBoardFromDom() {
    const host = (typeof location !== 'undefined' && location.hostname) || '';
    if (/chess\.com$/i.test(host)) return readChessCom();
    if (/lichess\.org$/i.test(host)) return readLichess();
    return readChessCom() || readLichess();
  }

  /* -------------------- overlay & toast rendering -------------------- */

  const api = {
    gridPosToSquare,
    squareToGridPos,
    pieceGridToFenBoard,
    emptyGrid,
    inferTurnFromLastMove,
    inferEnPassant,
    inferCastling,
    getUserColor,
    isUsersTurn,
    buildValidatedFen,
    readBoardFromDom,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
    return;
  }
  root.BoardReader = api;

  if (root.__patriciaContentLoaded) return;
  root.__patriciaContentLoaded = true;

  let active = false;
  let observer = null;
  let debounceTimer = null;
  let pollTimer = null;
  let rafAlign = null;
  let lastFen = null;
  let currentTarget = null; // { boardEl, flipped, toSq, fen }
  let activeRequestToken = 0;

  function ensureOverlay() {
    let ov = document.getElementById(OVERLAY_ID);
    if (!ov) {
      ov = document.createElement('div');
      ov.id = OVERLAY_ID;
      ov.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;margin:0;padding:0;overflow:hidden;';

      const fromSqEl = document.createElement('div');
      fromSqEl.dataset.role = 'from-sq';
      fromSqEl.style.cssText = [
        'position:absolute',
        'width:12.5%',
        'height:12.5%',
        'box-sizing:border-box',
        'background:rgba(59, 130, 246, 0.42)',
        'box-shadow:inset 0 0 0 3px rgba(37, 99, 235, 0.96)',
        'border-radius:2px',
        'pointer-events:none',
      ].join(';');

      const toSqEl = document.createElement('div');
      toSqEl.dataset.role = 'to-sq';
      toSqEl.style.cssText = [
        'position:absolute',
        'width:12.5%',
        'height:12.5%',
        'box-sizing:border-box',
        'background:rgba(235, 38, 38, 0.56)',
        'box-shadow:inset 0 0 0 3px rgba(255, 45, 45, 0.96)',
        'border-radius:2px',
        'pointer-events:none',
      ].join(';');

      ov.append(fromSqEl, toSqEl);
      (document.body || document.documentElement).appendChild(ov);
    }
    return ov;
  }

  function clearHighlight() {
    currentTarget = null;
    const ov = document.getElementById(OVERLAY_ID);
    if (ov) ov.remove();
  }

  function positionSquareEl(el, pos) {
    el.style.left = pos.leftPct + '%';
    el.style.top = pos.topPct + '%';
  }

  function renderHighlight(boardEl, flipped, bestmove, fen) {
    if (!bestmove || bestmove.length < 4 || !boardEl || !boardEl.isConnected) {
      clearHighlight();
      return;
    }
    const fromSq = bestmove.slice(0, 2);
    const toSq = bestmove.slice(2, 4);
    const fromPos = squareToGridPos(fromSq, flipped);
    const toPos = squareToGridPos(toSq, flipped);
    if (!fromPos || !toPos) { clearHighlight(); return; }

    const rect = boardEl.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) { clearHighlight(); return; }

    currentTarget = { boardEl, flipped, fromSq, toSq, fen };
    const ov = ensureOverlay();
    ov.style.left = rect.left + 'px';
    ov.style.top = rect.top + 'px';
    ov.style.width = rect.width + 'px';
    ov.style.height = rect.height + 'px';

    positionSquareEl(ov.querySelector('[data-role="from-sq"]'), fromPos);
    positionSquareEl(ov.querySelector('[data-role="to-sq"]'), toPos);
  }

  function realignHighlight() {
    if (!active || !currentTarget) return;
    if (rafAlign) return;
    rafAlign = requestAnimationFrame(() => {
      rafAlign = null;
      if (!active || !currentTarget) return;
      const { boardEl, flipped, fromSq, toSq } = currentTarget;
      if (!boardEl || !boardEl.isConnected) { clearHighlight(); return; }
      const fromPos = squareToGridPos(fromSq, flipped);
      const toPos = squareToGridPos(toSq, flipped);
      const rect = boardEl.getBoundingClientRect();
      const ov = document.getElementById(OVERLAY_ID);
      if (!ov || !fromPos || !toPos || rect.width < 40) return;
      ov.style.left = rect.left + 'px';
      ov.style.top = rect.top + 'px';
      ov.style.width = rect.width + 'px';
      ov.style.height = rect.height + 'px';
      positionSquareEl(ov.querySelector('[data-role="from-sq"]'), fromPos);
      positionSquareEl(ov.querySelector('[data-role="to-sq"]'), toPos);
    });
  }

  function showToast(text, isError) {
    let t = document.getElementById(TOAST_ID);
    if (!t) {
      t = document.createElement('div');
      t.id = TOAST_ID;
      t.style.cssText = [
        'position:fixed',
        'top:14px',
        'right:14px',
        'z-index:2147483647',
        'max-width:340px',
        'padding:10px 14px',
        'border-radius:8px',
        'font:13px/1.4 system-ui,sans-serif',
        'color:#fff',
        'box-shadow:0 4px 16px rgba(0,0,0,.35)',
        'pointer-events:auto',
        'cursor:pointer',
      ].join(';');
      t.title = 'Click to dismiss';
      t.addEventListener('click', () => t.remove());
      (document.body || document.documentElement).appendChild(t);
    }
    t.style.background = isError ? '#b91c1c' : '#1f2937';
    t.textContent = text;
  }

  function clearToast() {
    const t = document.getElementById(TOAST_ID);
    if (t) t.remove();
  }

  async function scanAndSuggest() {
    if (!active) return;

    const info = readBoardFromDom();
    if (info && info.pending) return; // piece mid-drag; wait for next mutation
    if (!info) {
      lastFen = null;
      clearHighlight();
      chrome.runtime.sendMessage({ target: 'background', type: 'no-board' }).catch(() => {});
      return;
    }

    const stateKey = info.fen + '|' + (info.flipped ? 1 : 0);
    if (stateKey === lastFen) {
      if (currentTarget) {
        currentTarget.boardEl = info.boardEl;
        currentTarget.flipped = info.flipped;
        realignHighlight();
      }
      return;
    }

    lastFen = stateKey;
    clearHighlight();
    clearToast();

    const status = C.gameStatus(info.state);
    if (status === 'checkmate' || status === 'stalemate') {
      activeRequestToken++;
      chrome.runtime.sendMessage({ target: 'background', type: 'game-over', status }).catch(() => {});
      return;
    }

    if (!isUsersTurn(info.state, info.flipped)) {
      activeRequestToken++;
      chrome.runtime.sendMessage({
        target: 'background',
        type: 'waiting-turn',
        turn: info.state.turn,
        userColor: getUserColor(info.flipped),
      }).catch(() => {});
      return;
    }

    const token = ++activeRequestToken;
    try {
      let res = await chrome.runtime.sendMessage({
        target: 'background',
        type: 'analyse-fen',
        fen: info.fen,
        movetimeMs: 600,
      });

      if (!active || token !== activeRequestToken || lastFen !== stateKey) return;
      if (!res || res.aborted) {
        // Allow next scan/poll to retry if our still-current request was aborted
        lastFen = null;
        return;
      }

      if (!res.ok) {
        showToast('Patricia: ' + (res.error || 'Analysis failed'), true);
        return;
      }

      if (res.bestmove) {
        renderHighlight(info.boardEl, info.flipped, res.bestmove, info.fen);
      }
    } catch (err) {
      if (!active || token !== activeRequestToken || lastFen !== stateKey) return;
      const msg = err && err.message ? err.message : String(err);
      if (/message port closed|Receiving end does not exist/i.test(msg)) {
        lastFen = null;
        return;
      }
      showToast('Patricia: ' + msg, true);
    }
  }

  function scheduleScan() {
    if (!active || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      scanAndSuggest();
    }, 100);
  }

  function isOwnOverlayNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return node.id === OVERLAY_ID || node.id === TOAST_ID || Boolean(node.closest && node.closest('#' + OVERLAY_ID + ', #' + TOAST_ID));
  }

  function activate() {
    lastFen = null;
    if (!active) {
      active = true;
      observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (isOwnOverlayNode(m.target)) continue;
          scheduleScan();
          return;
        }
      });
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style'],
      });
      pollTimer = setInterval(scanAndSuggest, 1000);
      window.addEventListener('scroll', realignHighlight, true);
      window.addEventListener('resize', realignHighlight);
    }
    scanAndSuggest();
  }

  function deactivate() {
    active = false;
    activeRequestToken++;
    lastFen = null;
    clearTimeout(debounceTimer);
    debounceTimer = null;
    clearInterval(pollTimer);
    pollTimer = null;
    if (observer) { observer.disconnect(); observer = null; }
    window.removeEventListener('scroll', realignHighlight, true);
    window.removeEventListener('resize', realignHighlight);
    clearHighlight();
    clearToast();
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'content') return false;
    if (msg.type === 'activate') {
      activate();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'deactivate') {
      deactivate();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})(typeof self !== 'undefined' ? self : this);
