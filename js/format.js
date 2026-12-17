/* Pure display helpers (unit-tested in tests/format.test.js). */
(function (root) {
  'use strict';
  /** UCI score is from the side to move; convert to White's perspective. */
  function whiteScore(score, turn) {
    const sign = turn === 'w' ? 1 : -1;
    return { type: score.type, value: score.value * sign, bound: score.bound };
  }
  function formatScore(ws) {
    let s;
    if (ws.type === 'mate') s = (ws.value > 0 ? '+' : '-') + '#' + Math.abs(ws.value);
    else s = (ws.value >= 0 ? '+' : '-') + (Math.abs(ws.value) / 100).toFixed(2);
    if (ws.bound === 'lowerbound') s += '↑'; else if (ws.bound === 'upperbound') s += '↓';
    return s;
  }
  /** 0..100 (% of bar filled for White) */
  function evalPercent(ws) {
    if (ws.type === 'mate') return ws.value > 0 ? 100 : 0;
    return 100 / (1 + Math.exp(-ws.value / 400));
  }
  /** Convert a UCI PV to SAN from a parsed state; falls back to raw UCI if a move cannot be mapped. */
  function pvToSan(C, state, pv, max) {
    const out = []; let st = state;
    for (const u of pv.slice(0, max || 12)) {
      const m = C.findMoveByUci(st, u);
      if (!m) { out.push(u); break; }
      let san = C.moveToSan(st, m);
      if (st.turn === 'w') san = st.full + '. ' + san;
      else if (!out.length) san = st.full + '... ' + san;
      out.push(san); st = C.applyMove(st, m);
    }
    return out.join(' ');
  }
  const api = { whiteScore, formatScore, evalPercent, pvToSan };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Fmt = api;
})(typeof self !== 'undefined' ? self : this);
