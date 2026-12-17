/* Minimal chess rules: FEN, legal moves, SAN, PGN. Standard chess only.
 * 0x88 board; square = rank*16 + file, rank 0 = rank 1.
 * Used to (a) validate FENs before they reach the engine, (b) turn PGN
 * games into FEN/UCI positions, (c) render PVs as SAN. Verified by
 * tests/chess.test.js (perft vs known values and vs Patricia's own perft). */
(function (root) {
  'use strict';
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const N = [-33, -31, -18, -14, 14, 18, 31, 33];
  const K = [-17, -16, -15, -1, 1, 15, 16, 17];
  const B = [-17, -15, 15, 17];
  const R = [-16, -1, 1, 16];
  const isWhite = (p) => p === p.toUpperCase();
  const colorOf = (p) => (isWhite(p) ? 'w' : 'b');
  const sqName = (s) => 'abcdefgh'[s & 15] + ((s >> 4) + 1);
  const sqFrom = (n) => (n.charCodeAt(1) - 49) * 16 + (n.charCodeAt(0) - 97);
  const onBoard = (s) => (s & 0x88) === 0;

  function emptyState() {
    return { b: new Array(128).fill(null), turn: 'w', castle: '', ep: -1, half: 0, full: 1 };
  }

  function parseFen(fen) {
    if (typeof fen !== 'string') throw new Error('FEN must be a string');
    let f = fen.trim().split(/\s+/);
    if (f.length < 2 || f.length > 6) throw new Error('FEN needs 2 to 6 space-separated fields');
    while (f.length < 6) f.push(['w', '-', '-', '0', '1'][f.length - 1] || '-');
    // fill defaults for missing trailing fields: castling '-', ep '-', 0, 1
    if (fen.trim().split(/\s+/).length === 2) { f[2] = '-'; f[3] = '-'; f[4] = '0'; f[5] = '1'; }
    const st = emptyState();
    const rows = f[0].split('/');
    if (rows.length !== 8) throw new Error('FEN board must have 8 ranks');
    const counts = { w: { P: 0, total: 0, K: 0 }, b: { P: 0, total: 0, K: 0 } };
    for (let r = 0; r < 8; r++) {
      let file = 0;
      for (const ch of rows[r]) {
        if (/[1-8]/.test(ch)) { file += +ch; continue; }
        if (!/[pnbrqkPNBRQK]/.test(ch)) throw new Error("Invalid piece '" + ch + "' in FEN");
        if (file > 7) throw new Error('Rank ' + (8 - r) + ' has too many squares');
        const rank = 7 - r;
        if ((ch === 'p' || ch === 'P') && (rank === 0 || rank === 7)) throw new Error('Pawn on first or last rank');
        st.b[rank * 16 + file] = ch;
        const c = colorOf(ch);
        counts[c].total++;
        if (ch.toUpperCase() === 'P') counts[c].P++;
        if (ch.toUpperCase() === 'K') counts[c].K++;
        file++;
      }
      if (file !== 8) throw new Error('Rank ' + (8 - r) + ' does not have 8 squares');
    }
    for (const c of ['w', 'b']) {
      if (counts[c].K !== 1) throw new Error((c === 'w' ? 'White' : 'Black') + ' must have exactly one king');
      if (counts[c].P > 8) throw new Error('Too many ' + (c === 'w' ? 'white' : 'black') + ' pawns');
      if (counts[c].total > 16) throw new Error('Too many ' + (c === 'w' ? 'white' : 'black') + ' pieces');
    }
    if (f[1] !== 'w' && f[1] !== 'b') throw new Error("Side to move must be 'w' or 'b'");
    st.turn = f[1];
    if (f[2] !== '-') {
      if (!/^[KQkqA-Ha-h]+$/.test(f[2])) throw new Error('Invalid castling field');
      st.castle = f[2];
    }
    if (f[3] !== '-') {
      if (!/^[a-h][36]$/.test(f[3])) throw new Error('Invalid en passant square');
      st.ep = sqFrom(f[3]);
    }
    if (!/^\d+$/.test(f[4]) || !/^\d+$/.test(f[5])) throw new Error('Invalid move counters');
    st.half = +f[4]; st.full = Math.max(1, +f[5]);
    // the side NOT to move must not be in check (illegal position)
    const other = st.turn === 'w' ? 'b' : 'w';
    if (inCheck(st, other)) throw new Error('Illegal position: the side not to move is in check');
    // standard-chess castling rights must match king/rook placement
    if (/^[KQkq]+$/.test(st.castle)) {
      const need = { K: ['e1', 'K', 'h1', 'R'], Q: ['e1', 'K', 'a1', 'R'], k: ['e8', 'k', 'h8', 'r'], q: ['e8', 'k', 'a8', 'r'] };
      let kept = '';
      for (const c of st.castle) {
        const [ks, kp, rs, rp] = need[c];
        if (st.b[sqFrom(ks)] === kp && st.b[sqFrom(rs)] === rp) kept += c;
      }
      st.castle = kept;
    }
    return st;
  }

  function normalizeFen(fen) { return toFen(parseFen(fen)); }

  function toFen(st) {
    let out = '';
    for (let r = 7; r >= 0; r--) {
      let e = 0;
      for (let f = 0; f < 8; f++) {
        const p = st.b[r * 16 + f];
        if (!p) e++; else { if (e) { out += e; e = 0; } out += p; }
      }
      if (e) out += e;
      if (r) out += '/';
    }
    let ep = '-';
    if (st.ep >= 0 && epCapturable(st)) ep = sqName(st.ep);
    return [out, st.turn, st.castle || '-', ep, st.half, st.full].join(' ');
  }

  function epCapturable(st) {
    const pawn = st.turn === 'w' ? 'P' : 'p';
    const d = st.turn === 'w' ? [-15, -17] : [15, 17]; // squares from which a pawn attacks ep
    for (const o of d) { const s = st.ep + o; if (onBoard(s) && st.b[s] === pawn) return true; }
    return false;
  }

  function attacked(st, sq, by) {
    const b = st.b;
    const pawn = by === 'w' ? 'P' : 'p';
    const po = by === 'w' ? [-15, -17] : [15, 17];
    for (const o of po) { const s = sq + o; if (onBoard(s) && b[s] === pawn) return true; }
    const kn = by === 'w' ? 'N' : 'n', kg = by === 'w' ? 'K' : 'k';
    for (const o of N) { const s = sq + o; if (onBoard(s) && b[s] === kn) return true; }
    for (const o of K) { const s = sq + o; if (onBoard(s) && b[s] === kg) return true; }
    const bs = by === 'w' ? 'B' : 'b', rk = by === 'w' ? 'R' : 'r', qn = by === 'w' ? 'Q' : 'q';
    for (const o of B) { let s = sq + o; while (onBoard(s)) { const p = b[s]; if (p) { if (p === bs || p === qn) return true; break; } s += o; } }
    for (const o of R) { let s = sq + o; while (onBoard(s)) { const p = b[s]; if (p) { if (p === rk || p === qn) return true; break; } s += o; } }
    return false;
  }

  function kingSq(st, c) { const k = c === 'w' ? 'K' : 'k'; for (let s = 0; s < 128; s++) if (!(s & 0x88) && st.b[s] === k) return s; return -1; }
  function inCheck(st, c) { const k = kingSq(st, c); return k >= 0 && attacked(st, k, c === 'w' ? 'b' : 'w'); }

  function pseudoMoves(st) {
    const out = [], b = st.b, me = st.turn, them = me === 'w' ? 'b' : 'w';
    const push = (from, to, piece, extra) => out.push(Object.assign({ from, to, piece, captured: b[to] || null }, extra));
    for (let from = 0; from < 128; from++) {
      if (from & 0x88) { from += 7; continue; }
      const p = b[from];
      if (!p || colorOf(p) !== me) continue;
      const t = p.toUpperCase();
      if (t === 'P') {
        const dir = me === 'w' ? 16 : -16, startRank = me === 'w' ? 1 : 6, lastRank = me === 'w' ? 6 : 1;
        const one = from + dir;
        const addPawn = (to, extra) => {
          if ((from >> 4) === lastRank) for (const pr of 'QRBN') push(from, to, p, Object.assign({ promo: pr }, extra));
          else push(from, to, p, extra);
        };
        if (onBoard(one) && !b[one]) {
          addPawn(one);
          const two = one + dir;
          if ((from >> 4) === startRank && !b[two]) push(from, two, p, { double: true });
        }
        for (const o of [dir - 1, dir + 1]) {
          const to = from + o;
          if (!onBoard(to)) continue;
          if (b[to] && colorOf(b[to]) === them) addPawn(to);
          else if (to === st.ep && !b[to]) push(from, to, p, { ep: true, captured: me === 'w' ? 'p' : 'P' });
        }
      } else if (t === 'N' || t === 'K') {
        for (const o of t === 'N' ? N : K) {
          const to = from + o;
          if (onBoard(to) && (!b[to] || colorOf(b[to]) === them)) push(from, to, p);
        }
        if (t === 'K') {
          const home = me === 'w' ? 4 : 0x74;
          if (from === home && !inCheck(st, me)) {
            const kc = me === 'w' ? 'K' : 'k', qc = me === 'w' ? 'Q' : 'q', rook = me === 'w' ? 'R' : 'r';
            if (st.castle.includes(kc) && !b[home + 1] && !b[home + 2] && b[home + 3] === rook &&
                !attacked(st, home + 1, them) && !attacked(st, home + 2, them)) push(from, home + 2, p, { castle: 'K' });
            if (st.castle.includes(qc) && !b[home - 1] && !b[home - 2] && !b[home - 3] && b[home - 4] === rook &&
                !attacked(st, home - 1, them) && !attacked(st, home - 2, them)) push(from, home - 2, p, { castle: 'Q' });
          }
        }
      } else {
        const dirs = t === 'B' ? B : t === 'R' ? R : B.concat(R);
        for (const o of dirs) {
          let to = from + o;
          while (onBoard(to)) {
            if (!b[to]) push(from, to, p);
            else { if (colorOf(b[to]) === them) push(from, to, p); break; }
            to += o;
          }
        }
      }
    }
    return out;
  }

  function applyMove(st, m) {
    const b = st.b.slice();
    const me = st.turn;
    b[m.to] = m.promo ? (me === 'w' ? m.promo : m.promo.toLowerCase()) : m.piece;
    b[m.from] = null;
    if (m.ep) b[m.to + (me === 'w' ? -16 : 16)] = null;
    if (m.castle === 'K') { b[m.to - 1] = b[m.to + 1]; b[m.to + 1] = null; }
    if (m.castle === 'Q') { b[m.to + 1] = b[m.to - 2]; b[m.to - 2] = null; }
    let castle = st.castle;
    const strip = (s) => { castle = castle.split(s).join(''); };
    if (m.piece === 'K') { strip('K'); strip('Q'); }
    if (m.piece === 'k') { strip('k'); strip('q'); }
    for (const [sq, c] of [[0, 'Q'], [7, 'K'], [0x70, 'q'], [0x77, 'k']]) if (m.from === sq || m.to === sq) strip(c);
    return {
      b, turn: me === 'w' ? 'b' : 'w', castle,
      ep: m.double ? m.from + (me === 'w' ? 16 : -16) : -1,
      half: (m.piece.toUpperCase() === 'P' || m.captured) ? 0 : st.half + 1,
      full: st.full + (me === 'b' ? 1 : 0),
    };
  }

  function legalMoves(st) {
    const out = [];
    for (const m of pseudoMoves(st)) {
      const ns = applyMove(st, m);
      if (!inCheck(ns, st.turn)) out.push(m);
    }
    return out;
  }

  const moveToUci = (m) => sqName(m.from) + sqName(m.to) + (m.promo ? m.promo.toLowerCase() : '');

  function moveToSan(st, m, legal) {
    legal = legal || legalMoves(st);
    let san;
    if (m.castle) san = m.castle === 'K' ? 'O-O' : 'O-O-O';
    else {
      const t = m.piece.toUpperCase();
      if (t === 'P') {
        san = m.captured ? 'abcdefgh'[m.from & 15] + 'x' + sqName(m.to) : sqName(m.to);
        if (m.promo) san += '=' + m.promo;
      } else {
        san = t;
        const others = legal.filter((o) => o.piece === m.piece && o.to === m.to && o.from !== m.from);
        if (others.length) {
          const sameFile = others.some((o) => (o.from & 15) === (m.from & 15));
          const sameRank = others.some((o) => (o.from >> 4) === (m.from >> 4));
          if (!sameFile) san += 'abcdefgh'[m.from & 15];
          else if (!sameRank) san += (m.from >> 4) + 1;
          else san += sqName(m.from);
        }
        if (m.captured) san += 'x';
        san += sqName(m.to);
      }
    }
    const ns = applyMove(st, m);
    if (inCheck(ns, ns.turn)) san += legalMoves(ns).length ? '+' : '#';
    return san;
  }

  function findMoveByUci(st, uci, legal) {
    legal = legal || legalMoves(st);
    return legal.find((m) => moveToUci(m) === uci) || null;
  }

  function findMoveBySan(st, token) {
    const legal = legalMoves(st);
    let t = token.replace(/[+#!?]+$/g, '').replace(/^0-0-0$/, 'O-O-O').replace(/^0-0$/, 'O-O').replace(/e\.p\./, '');
    const exact = legal.filter((m) => moveToSan(st, m, legal).replace(/[+#]$/, '') === t);
    if (exact.length === 1) return exact[0];
    // lenient form: Piece? file? rank? x? target =promo?
    const r = /^([NBRQK])?([a-h])?([1-8])?[x:-]?([a-h][1-8])(?:=?([NBRQnbrq]))?$/.exec(t);
    if (!r) return null;
    const piece = r[1] || 'P', to = sqFrom(r[4]), promo = r[5] ? r[5].toUpperCase() : null;
    const c = legal.filter((m) => m.piece.toUpperCase() === piece && m.to === to && !m.castle &&
      (promo ? m.promo === promo : !m.promo) &&
      (!r[2] || (m.from & 15) === r[2].charCodeAt(0) - 97) && (!r[3] || (m.from >> 4) === +r[3] - 1));
    return c.length === 1 ? c[0] : null;
  }

  /** 'checkmate' | 'stalemate' | 'fifty-move' | 'insufficient' | null */
  function gameStatus(st) {
    const lm = legalMoves(st);
    if (!lm.length) return inCheck(st, st.turn) ? 'checkmate' : 'stalemate';
    if (st.half >= 100) return 'fifty-move';
    const pcs = []; for (let s = 0; s < 128; s++) if (!(s & 0x88) && st.b[s] && st.b[s].toUpperCase() !== 'K') pcs.push(st.b[s].toUpperCase());
    if (!pcs.length || (pcs.length === 1 && (pcs[0] === 'N' || pcs[0] === 'B'))) return 'insufficient';
    return null;
  }

  function perft(st, depth) {
    if (depth === 0) return 1;
    const lm = legalMoves(st);
    if (depth === 1) return lm.length;
    let n = 0;
    for (const m of lm) n += perft(applyMove(st, m), depth - 1);
    return n;
  }

  /* ---------------------------- PGN ---------------------------- */
  function splitPgnGames(text) {
    text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const games = []; let cur = null, inMoves = false;
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (/^\[[A-Za-z0-9_]+\s+".*"\]$/.test(t)) {
        if (!cur || inMoves) { cur = { headers: {}, movetext: '' }; games.push(cur); inMoves = false; }
        const m = /^\[([A-Za-z0-9_]+)\s+"(.*)"\]$/.exec(t);
        cur.headers[m[1]] = m[2].replace(/\\(["\\])/g, '$1');
      } else if (t === '' && !inMoves) { /* blank between headers and moves */ }
      else if (t[0] === '%') { /* escape line */ }
      else if (t !== '') {
        if (!cur) { cur = { headers: {}, movetext: '' }; games.push(cur); }
        inMoves = true; cur.movetext += line + '\n';
      }
    }
    return games.filter((g) => g.movetext.trim() !== '' || Object.keys(g.headers).length);
  }

  function movetextTokens(mt) {
    let s = '', depth = 0, brace = false;
    for (let i = 0; i < mt.length; i++) {
      const ch = mt[i];
      if (brace) { if (ch === '}') brace = false; continue; }
      if (ch === '{') { brace = true; continue; }
      if (ch === ';') { while (i < mt.length && mt[i] !== '\n') i++; continue; }
      if (ch === '(') { depth++; continue; }
      if (ch === ')') { if (depth) depth--; continue; }
      if (depth) continue;
      s += ch;
    }
    return s.replace(/\$\d+/g, ' ').replace(/\d+\s*\.(\s*\.\.)?/g, ' ').split(/\s+/)
      .filter((t) => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t) && !/^[!?]+$/.test(t));
  }

  /** Replay one parsed PGN game. Returns {startFen, plies:[{san,uci,fen}], error|null, result}. */
  function replayGame(game) {
    const hdr = game.headers || {};
    if (/chess960|fischerandom/i.test(hdr.Variant || '')) throw new Error('Chess960 PGN games are not supported (standard chess only)');
    if (hdr.Variant && !/^standard$/i.test(hdr.Variant)) throw new Error('Unsupported PGN variant: ' + hdr.Variant);
    let st = hdr.FEN ? parseFen(hdr.FEN) : parseFen(START_FEN);
    const startFen = toFen(st);
    const plies = []; let error = null;
    for (const tok of movetextTokens(game.movetext)) {
      const m = findMoveBySan(st, tok);
      if (!m) { error = 'Illegal or unreadable move "' + tok + '" after ' + plies.length + ' plies'; break; }
      const san = moveToSan(st, m);
      st = applyMove(st, m);
      plies.push({ san, uci: moveToUci(m), fen: toFen(st) });
    }
    return { startFen, plies, error, result: hdr.Result || '*' };
  }

  const api = { START_FEN, parseFen, normalizeFen, toFen, legalMoves, applyMove, moveToUci, moveToSan,
    findMoveByUci, findMoveBySan, gameStatus, inCheck, perft, splitPgnGames, replayGame, movetextTokens, sqName, sqFrom };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.ChessLib = api;
})(typeof self !== 'undefined' ? self : this);
