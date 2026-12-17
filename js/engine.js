/* PatriciaEngine: main-thread controller.
 * - Worker + WASM are created lazily on first use (ensureStarted()).
 * - Exactly one Worker exists at a time; concurrent ensureStarted() calls share
 *   one promise, and a search is never started while another is pending.
 * - unload() sends `quit`, then terminates the Worker (which also tears down
 *   Patricia's pthread helpers) so nothing keeps running in the background.
 * - Optional idle timeout unloads the engine to release memory. */
(function (root) {
  'use strict';

  function workerTransport(url) {
    const w = new Worker(url);
    let cb = () => {};
    let onFatal = () => {};
    const t = {
      worker: w,
      send: (line) => w.postMessage({ type: 'cmd', line }),
      onLine: (f) => { cb = f; },
      onFatal: (f) => { onFatal = f; },
      close: () => w.terminate(),
      loaded: null,
    };
    t.loaded = new Promise((resolve, reject) => {
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'loaded') resolve();
        else if (m.type === 'line') cb(m.line);
        else if (m.type === 'fatal') { reject(new Error(m.message)); onFatal(m.message); }
      };
      w.onerror = (e) => { const msg = e.message || 'Worker failed to load (is engine/patricia.js built?)'; reject(new Error(msg)); onFatal(msg); };
      w.postMessage({ type: 'init' });
    });
    return t;
  }

  class PatriciaEngine {
    /**
     * opts.createTransport(): returns a transport with optional .loaded promise
     *   (default: Web Worker running js/engine-worker.js)
     * opts.onStatus(status, detail): 'idle'|'loading'|'ready'|'analysing'|'error'
     * opts.idleUnloadMs: unload after this much idle time (0 = never)
     */
    constructor(opts = {}) {
      this.createTransport = opts.createTransport || (() => workerTransport('js/engine-worker.js'));
      this.onStatus = opts.onStatus || (() => {});
      this.idleUnloadMs = opts.idleUnloadMs || 0;
      this.client = null; this.transport = null; this.startPromise = null;
      this.settings = {}; this.idleTimer = null; this.busy = Promise.resolve();
      this.workersCreated = 0;     // exposed for tests: must stay 1 per load
    }

    get loaded() { return !!this.client; }
    get searching() { return !!(this.client && this.client.searching); }
    get info() { return this.client ? { id: this.client.id, options: this.client.options } : null; }

    ensureStarted() {
      this._touch();
      if (this.client) return Promise.resolve(this.client);
      if (this.startPromise) return this.startPromise;
      this.onStatus('loading');
      this.startPromise = (async () => {
        const transport = this.createTransport();
        this.workersCreated++;
        const client = new root.UciLib.UciClient(transport);
        try {
          if (transport.loaded) await transport.loaded;
          await client.handshake();
          for (const [k, v] of Object.entries(this.settings)) this._applyOne(client, k, v);
          await client.isReady();
        } catch (e) {
          try { transport.close(); } catch (_) { /* ignore */ }
          this.startPromise = null;
          this.onStatus('error', e.message);
          throw e;
        }
        this.transport = transport; this.client = client; this.startPromise = null;
        if (transport.onFatal) transport.onFatal((m) => { this._dead(m); });
        this.onStatus('ready', client.id.name);
        return client;
      })();
      return this.startPromise;
    }

    _dead(msg) { this.client = null; this.transport = null; this.onStatus('error', msg); }

    _applyOne(client, name, value) {
      if (!client.hasOption(name)) return null;   // never send options Patricia does not advertise
      return client.setOption(name, value);
    }

    /** Remember settings; apply now if the engine is loaded and idle. Returns applied values. */
    async configure(settings) {
      Object.assign(this.settings, settings);
      if (!this.client) return {};
      if (this.client.searching) await this.stop();
      const applied = {};
      for (const [k, v] of Object.entries(settings)) { const r = this._applyOne(this.client, k, v); if (r !== null) applied[k] = r; }
      await this.client.isReady();
      return applied;
    }

    /** Run one search; resolves with {bestmove, lines}. Serialised: waits for any prior search. */
    analyse(pos, limit, onInfo) {
      const run = async () => {
        const client = await this.ensureStarted();
        this._touch();
        this.onStatus('analysing');
        try {
          return await client.go(pos, limit, onInfo);
        } finally {
          this._touch();
          if (this.client) this.onStatus('ready', this.client.id.name);
        }
      };
      const p = this.busy.then(run, run);
      this.busy = p.catch(() => {});
      return p;
    }

    async stop() {
      if (!this.client || !this.client.searching) return;
      this.client.stop();
      await this.busy;
    }

    newGame() { if (this.client && !this.client.searching) this.client.newGame(); }

    _touch() {
      clearTimeout(this.idleTimer);
      if (this.idleUnloadMs && this.client && !this.client.searching) {
        this.idleTimer = setTimeout(() => this.unload(), this.idleUnloadMs);
      }
    }

    /** Quit the engine and terminate the Worker (and with it every pthread helper). */
    async unload() {
      clearTimeout(this.idleTimer);
      if (this.startPromise) { try { await this.startPromise; } catch (_) { return; } }
      const c = this.client;
      if (!c) return;
      this.client = null; this.transport = null;
      c.quit();
      this.onStatus('idle');
    }
  }

  root.PatriciaEngine = PatriciaEngine;
  if (typeof module !== 'undefined' && module.exports) module.exports = { PatriciaEngine };
})(typeof self !== 'undefined' ? self : globalThis);
