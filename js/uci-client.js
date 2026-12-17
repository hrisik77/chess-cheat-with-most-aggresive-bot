/* UCI client. Transport-agnostic: a transport is
 *   { send(line: string), onLine(cb: (line: string) => void), close() }
 * so the same code drives the WASM Worker in the browser and a native
 * Patricia process in tests/. Nothing here fakes engine output: every
 * value comes from lines the engine printed.
 *
 * Patricia specifics handled here (verified against the source and a real run):
 *  - `position fen` needs all 6 FEN fields (caller passes normalised FENs).
 *  - bound lines look like `score cp 38 lowerbound nodes ...` (no tbhits).
 *  - the options it advertises are the ONLY ones this client will set.
 *  - it replies `bestmove` after `stop`, which ends the pending search.
 */
(function (root) {
  'use strict';

  function parseOptionLine(line) {
    // option name <id> type <t> [default <x>] [min <n>] [max <n>] [var <v>]...
    const m = /^option name (.+?) type (\w+)(.*)$/.exec(line);
    if (!m) return null;
    const o = { name: m[1], type: m[2], vars: [] };
    const toks = m[3].trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < toks.length; i++) {
      if (toks[i] === 'default') { o.default = toks[++i]; }
      else if (toks[i] === 'min') o.min = Number(toks[++i]);
      else if (toks[i] === 'max') o.max = Number(toks[++i]);
      else if (toks[i] === 'var') o.vars.push(toks[++i]);
    }
    return o;
  }

  function parseInfo(line) {
    const t = line.trim().split(/\s+/);
    if (t[0] !== 'info') return null;
    const info = { multipv: 1 };
    for (let i = 1; i < t.length; i++) {
      switch (t[i]) {
        case 'depth': info.depth = +t[++i]; break;
        case 'seldepth': info.seldepth = +t[++i]; break;
        case 'multipv': info.multipv = +t[++i]; break;
        case 'nodes': info.nodes = +t[++i]; break;
        case 'nps': info.nps = +t[++i]; break;
        case 'tbhits': info.tbhits = +t[++i]; break;
        case 'time': info.time = +t[++i]; break;
        case 'hashfull': info.hashfull = +t[++i]; break;
        case 'score': {
          const kind = t[++i], val = +t[++i];
          info.score = { type: kind, value: val };
          if (t[i + 1] === 'lowerbound' || t[i + 1] === 'upperbound') info.score.bound = t[++i];
          break;
        }
        case 'pv': info.pv = t.slice(i + 1); i = t.length; break;
        case 'string': info.string = t.slice(i + 1).join(' '); i = t.length; break;
        default: break;
      }
    }
    return info;
  }

  class UciClient {
    constructor(transport) {
      this.t = transport;
      this.options = new Map();   // advertised options
      this.id = {};
      this.waiters = [];          // {test, resolve}
      this.search = null;         // pending search {resolve, onInfo, lines}
      this.rawLog = [];
      this.closed = false;
      transport.onLine((l) => this._line(l));
    }

    _send(cmd) { if (this.closed) throw new Error('Engine closed'); this.t.send(cmd); }

    _line(raw) {
      const line = String(raw).replace(/\r$/, '').trim();
      if (!line) return;
      if (this.rawLog.length < 200) this.rawLog.push(line);
      if (line.startsWith('id name ')) this.id.name = line.slice(8);
      else if (line.startsWith('id author ')) this.id.author = line.slice(10);
      else if (line.startsWith('option ')) { const o = parseOptionLine(line); if (o) this.options.set(o.name, o); }
      else if (line.startsWith('info ')) {
        const info = parseInfo(line);
        if (info && this.search && info.pv && info.score) {
          this.search.lastByPv[info.multipv] = info;
          if (this.search.onInfo) this.search.onInfo(info, this.search.lastByPv);
        }
      } else if (line.startsWith('bestmove')) {
        const p = line.split(/\s+/);
        const s = this.search; this.search = null;
        if (s) s.resolve({ bestmove: p[1], ponder: p[2] === 'ponder' ? p[3] : null, lines: s.lastByPv });
      }
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        if (this.waiters[i].test(line)) { const w = this.waiters[i]; this.waiters.splice(i, 1); w.resolve(line); }
      }
    }

    _waitFor(test, ms, what) {
      return new Promise((resolve, reject) => {
        const w = { test, resolve: (v) => { clearTimeout(tm); resolve(v); } };
        const tm = setTimeout(() => {
          const i = this.waiters.indexOf(w); if (i >= 0) this.waiters.splice(i, 1);
          reject(new Error('Timed out waiting for ' + what));
        }, ms);
        this.waiters.push(w);
      });
    }

    /** `uci` -> `uciok`, collect id/options, then `isready` -> `readyok`. */
    async handshake(timeoutMs = 30000) {
      const ok = this._waitFor((l) => l === 'uciok', timeoutMs, 'uciok');
      this._send('uci');
      await ok;
      await this.isReady(timeoutMs);
      return { id: this.id, options: this.options };
    }

    async isReady(timeoutMs = 30000) {
      const ok = this._waitFor((l) => l === 'readyok', timeoutMs, 'readyok');
      this._send('isready');
      await ok;
    }

    hasOption(name) { return this.options.has(name); }

    /** Sets only options the engine advertised; clamps spin values to its range. Returns value actually sent. */
    setOption(name, value) {
      const o = this.options.get(name);
      if (!o) throw new Error('Engine does not support option "' + name + '"');
      let v = value;
      if (o.type === 'spin') {
        v = Math.round(Number(value));
        if (!Number.isFinite(v)) throw new Error('Option ' + name + ' needs a number');
        if (o.min !== undefined) v = Math.max(o.min, v);
        if (o.max !== undefined) v = Math.min(o.max, v);
      } else if (o.type === 'check') v = value === true || value === 'true' ? 'true' : 'false';
      else if (o.type === 'combo' && !o.vars.includes(String(value))) throw new Error('Invalid value for ' + name);
      this._send('setoption name ' + name + ' value ' + v);
      return v;
    }

    newGame() { this._send('ucinewgame'); }

    /**
     * Start a search and resolve when the engine prints `bestmove`.
     * pos: {fen} or {startpos:true, moves:[uci...]} (moves optional with fen too)
     * limit: {depth} | {movetime} | {infinite:true}
     */
    go(pos, limit, onInfo) {
      if (this.search) return Promise.reject(new Error('A search is already running'));
      const posCmd = pos.fen
        ? 'position fen ' + pos.fen + (pos.moves && pos.moves.length ? ' moves ' + pos.moves.join(' ') : '')
        : 'position startpos' + (pos.moves && pos.moves.length ? ' moves ' + pos.moves.join(' ') : '');
      let goCmd = 'go';
      if (limit.depth) goCmd += ' depth ' + Math.max(1, Math.floor(limit.depth));
      else if (limit.movetime) goCmd += ' movetime ' + Math.max(1, Math.floor(limit.movetime));
      else goCmd += ' infinite';
      return new Promise((resolve) => {
        this.search = { resolve, onInfo, lastByPv: {} };
        this._send(posCmd);
        this._send(goCmd);
      });
    }

    get searching() { return !!this.search; }

    /** Ask the engine to stop; the pending go() promise resolves with its bestmove. */
    stop() { if (this.search) this._send('stop'); }

    /** `quit` then close the transport. */
    quit() {
      if (this.closed) return;
      try { this.t.send('quit'); } catch (e) { /* transport already gone */ }
      this.closed = true;
      if (this.search) { const s = this.search; this.search = null; s.resolve({ bestmove: null, aborted: true, lines: s.lastByPv }); }
      for (const w of this.waiters.splice(0)) w.resolve('');
      setTimeout(() => this.t.close(), 50);
    }
  }

  const api = { UciClient, parseInfo, parseOptionLine };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.UciLib = api;
})(typeof self !== 'undefined' ? self : this);
