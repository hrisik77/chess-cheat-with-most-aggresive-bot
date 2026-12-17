/* Web Worker hosting the Patricia WebAssembly module (engine/patricia.js,
 * built by patricia/engine/build-wasm.sh). It is a dumb pipe:
 *   page -> worker : {type:'init'} | {type:'cmd', line}
 *   worker -> page : {type:'loaded'} | {type:'line', line} | {type:'quit'} | {type:'fatal', message}
 * Each cmd line is passed verbatim to patricia_command(), i.e. the engine's own
 * UCI parser (uci_handle in uci.h). No engine behaviour is emulated here.
 * Searches run on Patricia's own pthreads (extra Web Workers), so this
 * thread stays free to receive `stop`. */
'use strict';

if (self.name === 'em-pthread') {
  const url = new URL('../engine/patricia.js', self.location.href).href;
  importScripts(url);
  self.createPatricia({
    locateFile: (p) => new URL('../engine/' + p, self.location.href).href,
  });
} else {
  let mod = null;
  const post = (m) => self.postMessage(m);

  self.onmessage = async (e) => {
    const m = e.data;
    try {
      if (m.type === 'init') {
        if (mod) return;
        if (typeof SharedArrayBuffer === 'undefined' || !self.crossOriginIsolated) {
          throw new Error('SharedArrayBuffer unavailable (page is not cross-origin isolated); Patricia needs threads.');
        }
        const url = new URL('../engine/patricia.js', self.location.href).href;
        importScripts(url);
        mod = await self.createPatricia({
          print: (line) => post({ type: 'line', line }),
          printErr: (line) => post({ type: 'line', line: 'info string [stderr] ' + line }),
          mainScriptUrlOrBlob: url,   // pthread workers must load patricia.js, not this file
          locateFile: (p) => new URL('../engine/' + p, self.location.href).href,
        });
        post({ type: 'loaded' });
      } else if (m.type === 'cmd') {
        if (!mod) return;
        const alive = mod.ccall('patricia_command', 'number', ['string'], [m.line]);
        if (!alive) { mod = null; post({ type: 'quit' }); self.close(); }
      }
    } catch (err) {
      post({ type: 'fatal', message: String((err && err.message) || err) });
    }
  };
}
