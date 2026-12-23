// Eagle I's voice layer: one way to talk, whatever voice engine is underneath.
//
// Every page that holds a spoken conversation (Talk mode, the meeting room) uses only this:
//   const v = await EagleVoice.create({ lang, onState, onHeard, onUtterance, onCutIn, onError, onIdle });
//   v.start()            listen from now on (call from a tap: phones only allow sound after one)
//   v.say(text)          speak; queued after anything already being said. Resolves { cut }
//   v.hush()             stop speaking now
//   v.pause() / resume() stop / start listening without ending (mute)
//   v.stop()             end everything
//   v.state              'idle' | 'listening' | 'hearing' | 'speaking'
// It listens the whole time, even while it speaks: when the person starts talking over it
// (words that aren't its own voice coming back through the speaker), it stops speaking
// and listens, like a phone call. A pause in their speech ends what they said.
//
// Engines: "browser" (below) uses the device's speech recognition and Eagle I's natural
// voice (public/talk.js → /api/tts), or the device's own voice. Another voice service can
// be added later with EagleVoice.register('<name>', (opts) => engine) giving the same
// methods and calling the same callbacks; the server picks it (lib/voiceEngines.js).
(function () {
  const engines = {};
  const register = (name, factory) => { engines[name] = factory; };
  const SRC = () => window.SpeechRecognition || window.webkitSpeechRecognition;

  async function create(opts = {}) {
    let name = 'browser', cfg = {};
    try { const r = await fetch('/api/crm/voice/config', { credentials: 'same-origin' }); if (r.ok) { cfg = await r.json(); if (engines[cfg.engine]) name = cfg.engine; } } catch (e) {}
    const eng = engines[name](Object.assign({}, opts, { config: cfg }));
    eng.engine = name;
    return eng;
  }
  // Can this device hold a spoken conversation with the browser engine?
  const can = () => !!SRC() && ('speechSynthesis' in window || !!window.Audio);

  // ---------- Eagle I's own ears (lib/stt.js) ----------
  // Where the browser's speech recognition doesn't work, the page records the voice itself and
  // the server turns it into words. Audio goes as 16 kHz 16-bit samples, base64.
  const down16 = (x, sr) => { const r = sr / 16000, n = Math.floor(x.length / r), o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = x[Math.floor(i * r)]; return o; };
  function pcm64(parts) {
    let len = 0; parts.forEach(p => { len += p.length; });
    const b = new Uint8Array(len * 2), dv = new DataView(b.buffer); let k = 0;
    for (const p of parts) for (let i = 0; i < p.length; i++) { const v = Math.max(-1, Math.min(1, p[i])); dv.setInt16(k, v < 0 ? v * 0x8000 : v * 0x7fff, true); k += 2; }
    let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }
  async function serverWords(parts, lang) {
    const r = await fetch('/api/crm/voice/transcribe', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audio: pcm64(parts), lang: String(lang || 'en').slice(0, 2) }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { off: 'error', message: (d.error && d.error.message) || ('HTTP ' + r.status) };
    return d;
  }
  // Record from a microphone stream for ms and return the words (the microphone test).
  function recordWords(stream, ms, lang) {
    return new Promise(done => {
      const ctx = new (window.AudioContext || window.webkitAudioContext)(), src = ctx.createMediaStreamSource(stream), pr = ctx.createScriptProcessor(4096, 1, 1), g = ctx.createGain();
      g.gain.value = 0; src.connect(pr); pr.connect(g); g.connect(ctx.destination);
      const parts = []; pr.onaudioprocess = e => parts.push(down16(e.inputBuffer.getChannelData(0), ctx.sampleRate));
      setTimeout(() => { pr.onaudioprocess = null; try { src.disconnect(); pr.disconnect(); ctx.close(); } catch (e) {} serverWords(parts, lang).then(done, e => done({ off: 'error', message: e.message })); }, ms);
    });
  }

  // ---------- the browser engine ----------
  const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9áéíóúñü' ]+/gi, ' ').split(/\s+/).filter(Boolean);
  // Words that mean "stop, let me talk", enough on their own to cut in.
  const CUT = /^(stop|wait|hold on|hang on|no+|nope|cancel|excuse me|hey|actually|sorry|one sec|one second|para|espera|oye)\b/i;

  function browser(o) {
    const lang = () => (o.lang ? o.lang() : 'en-US');
    const pauseMs = o.pauseMs || 1300;   // a pause this long ends what they said
    const idleMs = o.idleMs || 0;         // nothing said for this long: onIdle (0 = never)
    const cb = (k, ...a) => { try { if (o[k]) o[k](...a); } catch (e) { console.error(e); } };
    let on = false, paused = false, rec = null, gen = 0, state = 'idle';
    let speaking = false, own = new Set(), ownBi = new Set(), ownUntil = 0, sayGen = 0, queue = Promise.resolve();
    // What happened, for the "can't hear you" help and the voice check sent to Eagle I.
    const stats = { starts: 0, ends: 0, results: 0, heard: 0, utterances: 0, echo: 0, cutIns: 0, stuck: 0, errors: {}, lastError: null, since: Date.now() };
    let errRun = 0;
    // Chrome can also listen on the computer itself (no speech service needed). Used when it's
    // installed, and offered when the speech service can't be reached ("install" error).
    let local = false;
    const R0 = SRC();
    const localStatus = () => (R0 && R0.available ? R0.available({ langs: [lang()], processLocally: true }).catch(() => 'unavailable') : Promise.resolve('unavailable'));
    localStatus().then(st => { if (st === 'available') { local = true; stats.local = true; } });
    // The way of listening that worked in the microphone test is remembered on this device
    // (crm.html vcMicTest): eiVoiceLocal '1' on this computer / '0' Google's service;
    // eiVoiceTrack '1' hand the listener the microphone the page opened / '0' let it open its own.
    // On some Macs the on-device listener can't open the microphone itself and hears only
    // silence, so with on-device listening the page's microphone is handed over by default.
    const pref = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
    const useLocal = () => pref('eiVoiceLocal') === '0' ? false : local;
    const useTrack = () => pref('eiVoiceTrack') === '1' || (useLocal() && pref('eiVoiceTrack') !== '0');
    let mic = null, micWait = null;
    const micTrack = () => { const t = mic && mic.getAudioTracks()[0]; return t && t.readyState === 'live' ? t : null; };
    const openMic = () => micWait || (micWait = navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then(st => { mic = st; micWait = null; return st; }).catch(e => { micWait = null; stats.micErr = e.name; throw e; }));
    const closeMic = () => { if (mic) { mic.getTracks().forEach(t => t.stop()); mic = null; } };
    // Eagle I's own ears: used when this device was set to them (the microphone test), or
    // for this conversation when the browser's speech service can't be reached.
    let serverNow = false, ears = null, earsErr = false;
    const useServer = () => !!(o.config && o.config.serverEars) && pref('eiVoiceServer') !== '0' && (serverNow || pref('eiVoiceServer') === '1');
    function startEars() {
      if (ears || !on || paused) return;
      const my = ears = {};
      stats.mode = 'server';
      openMic().then(stream => {
        if (ears !== my || !on || paused) return;
        const ctx = new (window.AudioContext || window.webkitAudioContext)(), src = ctx.createMediaStreamSource(stream), pr = ctx.createScriptProcessor(4096, 1, 1), g = ctx.createGain();
        g.gain.value = 0; src.connect(pr); pr.connect(g); g.connect(ctx.destination);
        Object.assign(my, { ctx, src, pr });
        const sr = ctx.sampleRate; let floor = 0.008, pre = [], preLen = 0, talk = null, loudMs = 0, quietMs = 0;
        stats.starts++; if (!speaking) set('listening');
        pr.onaudioprocess = (e) => {
          if (ears !== my) return;
          const x = e.inputBuffer.getChannelData(0), ms = x.length / sr * 1000;
          let q = 0; for (let i = 0; i < x.length; i++) q += x[i] * x[i]; const lvl = Math.sqrt(q / x.length);
          const ds = down16(x, sr), thr = Math.max(0.012, floor * 3) * (speaking ? 2.5 : 1);
          if (!talk) {
            pre.push(ds); preLen += ds.length; while (preLen > 8000 && pre.length > 1) { preLen -= pre[0].length; pre.shift(); }
            if (lvl > thr) {
              loudMs += ms;
              if (loudMs >= (speaking ? 350 : 100)) {
                talk = { parts: pre, len: preLen }; pre = []; preLen = 0; quietMs = 0; stats.heard++;
                if (speaking) { stats.cutIns++; hush(); cb('onCutIn'); }
                set('hearing'); cb('onHeard', '…'); idleReset();
              }
            } else { loudMs = 0; floor = floor * 0.97 + Math.min(lvl, 0.05) * 0.03; }
          } else {
            talk.parts.push(ds); talk.len += ds.length;
            quietMs = lvl > thr * 0.7 ? 0 : quietMs + ms;
            if (quietMs >= pauseMs || talk.len > 16000 * 50) { const t = talk; talk = null; loudMs = 0; heardBy(t); }
          }
        };
      }).catch(() => { if (ears === my) { ears = null; on = false; cb('onError', 'mic'); set('idle'); } });
    }
    // Chrome's listener can fail silently: the microphone hears the person, no words come back.
    // Measured here; after 6 seconds of voice with not one word, switch to Eagle I's own ears
    // (remembered on this device), or say plainly that they aren't switched on yet.
    let watch = null;
    function startWatch() {
      if (watch || useServer()) return;
      const my = watch = { loud: 0, done: false };
      openMic().then(stream => {
        if (watch !== my) return;
        const ctx = new (window.AudioContext || window.webkitAudioContext)(), an = ctx.createAnalyser(), buf = new Float32Array(1024);
        ctx.createMediaStreamSource(stream).connect(an); my.ctx = ctx;
        my.t = setInterval(() => {
          if (watch !== my || my.done) return;
          an.getFloatTimeDomainData(buf); let q = 0; for (let i = 0; i < buf.length; i++) q += buf[i] * buf[i];
          if (stats.results > 0) { stopWatch(); return; }
          if (!speaking && !paused && on && Math.sqrt(q / buf.length) > 0.03) my.loud += 250;
          if (my.loud < 6000) return;
          my.done = true; stats.silentListener = true;
          const off = () => { if (!(o.config && o.config.serverEars) || pref('eiVoiceServer') === '0') return Promise.resolve({ ok: false });
            return fetch('/api/crm/voice/transcribe/check', { credentials: 'same-origin' }).then(r => r.json()).catch(() => ({ ok: false })); };
          off().then(c => {
            if (c.ok) { try { localStorage.setItem('eiVoiceServer', '1'); } catch (e) {} serverNow = true; stopWatch(); if (rec) { const r = rec; rec = null; gen++; try { r.onend = null; r.abort(); } catch (e) {} } if (on && !paused) begin(); }
            else cb('onError', 'sttoff');
          });
        }, 250);
      }).catch(() => {});
    }
    function stopWatch() { const w = watch; watch = null; if (w) { clearInterval(w.t); try { w.ctx && w.ctx.close(); } catch (e) {} } }
    function stopEars() { const e = ears; ears = null; if (e && e.pr) { e.pr.onaudioprocess = null; try { e.src.disconnect(); e.pr.disconnect(); e.ctx.close(); } catch (x) {} } }
    async function heardBy(t) {
      if (t.len < 16000 * 0.3) { if (!speaking) set('listening'); return; }
      const r = await serverWords(t.parts, lang()).catch(e => ({ off: 'error', message: e.message }));
      if (!on) return;
      if (r.off) {
        stats.errors['stt-' + r.off] = (stats.errors['stt-' + r.off] || 0) + 1; stats.lastError = 'stt-' + r.off;
        if (!earsErr) { earsErr = true; cb('onError', r.off === 'denied' || r.off === 'key' ? 'sttoff' : r.off === 'limit' ? 'sttlimit' : 'network'); }
        if (!speaking) set('listening'); return;
      }
      const text = String(r.text || '').trim(); stats.results++;
      if (!speaking && !paused) set('listening');
      if (!text) return;
      if (echo(text)) { stats.echo++; return; }
      stats.utterances++; idleReset(); cb('onUtterance', text);
    }
    let heard = '', quietTimer = null, idleTimer = null, lastStart = 0, fails = 0, drop = '';

    const set = (s) => { if (state !== s) { state = s; cb('onState', s); } };
    const idleReset = () => { clearTimeout(idleTimer); if (idleMs && on) idleTimer = setTimeout(() => cb('onIdle'), idleMs); };
    // Is this its own voice coming back through the speaker?
    // Its own words come back in its own order; a person's rarely do. Short bits: every word
    // its own. Longer: most pairs of words in a row are pairs it just said. Only the newest
    // few words count, so someone talking over the end of a sentence is heard.
    function echo(text) {
      if (!speaking && Date.now() > ownUntil) return false;
      const w = norm(text).slice(-5); if (!w.length) return true;
      if (w.length <= 2) return w.every(x => own.has(x));
      let n = 0; for (let i = 1; i < w.length; i++) if (ownBi.has(w[i - 1] + ' ' + w[i])) n++;
      return n / (w.length - 1) >= 0.75;
    }
    function cutIn(text) {
      // The recognizer often hears the end of its own sentence first, then the person:
      // leave out a run of 3+ of its own words at the start ("…send it" + "no, wait").
      const raw = text.split(' '); let k = 0;
      while (k < raw.length && !CUT.test(raw[k]) && norm(raw[k]).every(x => own.has(x))) k++;
      drop = k >= 3 && k < raw.length ? raw.slice(0, k).join(' ') : '';
      hush();
      cb('onCutIn');
      set('hearing');
    }
    function finish() {
      clearTimeout(quietTimer); quietTimer = null;
      const text = heard.trim(); heard = '';
      if (!text) return;
      stats.utterances++;
      // A fresh listen for the next thing they say (results restart, nothing carries over).
      restart();
      if (!speaking) set('listening');
      idleReset();
      cb('onUtterance', text);
    }
    function onResult(e, my) {
      if (my !== gen) return;
      let text = '';
      for (let i = 0; i < e.results.length; i++) text += e.results[i][0].transcript + ' ';
      text = text.replace(/\s+/g, ' ').trim();
      if (drop && text.startsWith(drop)) text = text.slice(drop.length).trim();
      if (!text) return;
      stats.results++; errRun = 0;
      if (speaking) {
        const w = norm(text);
        // Its own words coming back: start a clean listen once that bit is done.
        if (echo(text) && !(CUT.test(text.trim()) && w.length <= 3 && !w.every(x => own.has(x)))) { stats.echo++; if (e.results[e.results.length - 1].isFinal) restart(); return; }
        if (w.length >= 2 || CUT.test(text.trim())) { stats.cutIns++; cutIn(text); if (drop && text.startsWith(drop)) text = text.slice(drop.length).trim(); } else return;
      } else if (Date.now() < ownUntil && echo(text)) { stats.echo++; restart(); return; }
      heard = text; stats.heard++;
      set('hearing');
      cb('onHeard', heard);
      idleReset();
      clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, pauseMs);
    }
    function begin() {
      if (!on || paused || rec) return;
      if (useServer()) { startEars(); return; }
      const R = SRC(); if (!R) { cb('onError', 'unsupported'); return; }
      startWatch();
      // Hand over the page's microphone: open it first if it isn't yet.
      const wantTrack = useTrack() && !stats.micErr;
      if (wantTrack && !micTrack()) { openMic().then(() => begin(), () => begin()); return; }
      const my = ++gen; drop = '';
      const r = rec = new R();
      r.lang = lang(); r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
      if (useLocal()) { try { r.processLocally = true; } catch (e) {} }
      stats.mode = (useLocal() ? 'local' : 'cloud') + (wantTrack ? '+track' : '');
      r.onresult = (e) => onResult(e, my);
      // not-allowed: the microphone is blocked for the site. service-not-allowed: the device's
      // speech recognition is off (on a Mac with Safari: Dictation). audio-capture: no
      // microphone. network: the speech service can't be reached. The last two can pass, so
      // they're retried, and only reported when they keep happening.
      r.onerror = (e) => {
        const k = e.error || 'unknown'; stats.errors[k] = (stats.errors[k] || 0) + 1; stats.lastError = k;
        if (k === 'no-speech' || k === 'aborted') return;
        if (k === 'not-allowed' || k === 'service-not-allowed') { on = false; cb('onError', k === 'not-allowed' ? 'mic' : 'service'); set('idle'); return; }
        // The speech service can't be reached: listen on the computer instead, or offer to set that up.
        if (k === 'network' && !serverNow && o.config && o.config.serverEars && pref('eiVoiceServer') !== '0') {
          const was = on; on = false;
          fetch('/api/crm/voice/transcribe/check', { credentials: 'same-origin' }).then(r => r.json()).catch(() => ({})).then(c => {
            if (c.ok) { serverNow = true; on = was; errRun = 0; rec = null; if (on && !paused) begin(); return; }
            on = was; r.onerror({ error: 'network-local' });
          });
          return;
        }
        if ((k === 'network' || k === 'network-local') && !useLocal() && R0 && R0.available) {
          const was = on; on = false;
          localStatus().then(st => {
            if (st === 'available') { local = true; stats.local = true; on = was; errRun = 0; if (on && !paused) setTimeout(begin, 60); }
            else if (st === 'downloadable' || st === 'downloading') { stats.needsInstall = st; cb('onError', 'install'); set('idle'); }
            else { cb('onError', 'network'); set('idle'); }
          });
          return;
        }
        if (++errRun >= 3) { on = false; cb('onError', k === 'audio-capture' ? 'nomic' : k === 'network' ? 'network' : 'other'); set('idle'); }
      };
      r.onend = () => {
        if (my !== gen) return;
        stats.ends++;
        rec = null;
        if (heard) finish();
        // Phones end a listen every so often: start again straight away while it's on.
        if (on && !paused) {
          const quick = Date.now() - lastStart < 1000;
          fails = quick ? fails + 1 : 0;
          setTimeout(begin, fails > 3 ? 1500 : 60);
        }
      };
      lastStart = Date.now(); stats.starts++;
      try { const t = wantTrack ? micTrack() : null; if (t) r.start(t); else r.start(); if (!speaking && !heard) set('listening'); } catch (e) { rec = null; setTimeout(begin, 300); }
    }
    function restart() { if (ears) return; const r = rec; rec = null; gen++; drop = ''; if (r) { try { r.onend = null; r.abort(); } catch (e) {} } if (on && !paused) setTimeout(begin, 60); }

    // ---- speaking ----
    function deviceSay(text, alive) {
      return new Promise(res => {
        if (!('speechSynthesis' in window)) return res();
        const parts = text.match(/[^.!?]+[.!?]*/g) || [text]; let i = 0;
        const vs = speechSynthesis.getVoices().filter(v => v.lang && v.lang.replace('_', '-').toLowerCase().startsWith(lang().slice(0, 2)));
        const rank = v => (/natural|neural|premium|enhanced/i.test(v.name) ? 0 : /(Samantha|Ava|Allison|Aria|Jenny|Google US English|Google español|Zoe|Nicky|Paulina|Monica)/i.test(v.name) ? 1 : v.localService ? 2 : 3);
        const voice = vs.sort((a, b) => rank(a) - rank(b))[0] || null;
        const next = () => { if (!alive() || i >= parts.length) return res(); const u = new SpeechSynthesisUtterance(parts[i++].trim()); u.lang = lang(); if (voice) u.voice = voice; u.rate = 0.95; u.onend = next; u.onerror = () => res(); speechSynthesis.speak(u); };
        next();
      });
    }
    function sayOne(text, my) {
      const plain = window.EagleTalk ? EagleTalk.plain(text) : String(text || '');
      if (!plain || my !== sayGen || !on) return Promise.resolve({ cut: my !== sayGen });
      speaking = true; const ws = norm(plain); ws.forEach(w => own.add(w)); for (let i = 1; i < ws.length; i++) ownBi.add(ws[i - 1] + ' ' + ws[i]);
      set('speaking');
      const alive = () => on && my === sayGen;
      // If the device never says it finished (it happens with the browser's own voice), stop
      // waiting after a generous time, so it doesn't take everything heard for its own voice.
      const guard = setTimeout(() => { if (speaking && my === sayGen) { stats.stuck++; hush(); } }, Math.max(10000, plain.length * 110 + 5000));
      const cloud = window.EagleTalk && EagleTalk.cloud;
      return (cloud ? cloud.say(plain, { lang: lang().slice(0, 2), rate: 0.95, alive }) : Promise.resolve(false))
        .then(said => (said || !alive()) ? null : deviceSay(plain, alive))
        .then(() => { clearTimeout(guard); return { cut: my !== sayGen }; });
    }
    function say(text) {
      const my = sayGen;
      const p = queue.then(() => sayOne(text, my));
      queue = p.then(r => { if (my === sayGen) afterSpeak(); return r; }, () => {});
      return p;
    }
    // Done speaking: keep its words a moment longer (the tail of the echo), then listen.
    function afterSpeak() {
      speaking = false; ownUntil = Date.now() + 1200;
      setTimeout(() => { if (!speaking && Date.now() >= ownUntil) { own = new Set(); ownBi = new Set(); } }, 1300);
      if (state === 'speaking') set(heard ? 'hearing' : on && !paused ? 'listening' : 'idle');
    }
    function hush() {
      sayGen++; queue = Promise.resolve();
      try { if (window.EagleTalk) EagleTalk.cloud.stop(); } catch (e) {}
      try { speechSynthesis.cancel(); } catch (e) {}
      if (speaking) afterSpeak();
    }

    return {
      get state() { return state; },
      get speaking() { return speaking; },
      get paused() { return paused; },
      cutInSupported: true,
      stats,
      start() {
        errRun = 0;
        // A tap is what lets a phone speak: open the voice now.
        try { speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch (e) {}
        try { if (window.EagleTalk) EagleTalk.cloud.unlock(); } catch (e) {}
        if (useTrack()) openMic().catch(() => {}); // from the tap itself
        on = true; paused = false; idleReset(); begin();
      },
      stop() { on = false; clearTimeout(quietTimer); clearTimeout(idleTimer); heard = ''; hush(); const r = rec; rec = null; gen++; if (r) { try { r.abort(); } catch (e) {} } stopEars(); stopWatch(); closeMic(); set('idle'); },
      // Listen again with the way remembered on this device (after the microphone test).
      relisten() { errRun = 0; earsErr = false; stats.micErr = null; stopEars(); if (rec) { const r = rec; rec = null; gen++; try { r.onend = null; r.abort(); } catch (e) {} } if (on && !paused) setTimeout(begin, 60); },
      pause() { paused = true; stopEars(); clearTimeout(quietTimer); heard = ''; const r = rec; rec = null; gen++; if (r) { try { r.abort(); } catch (e) {} } if (!speaking) set('idle'); },
      resume() { if (!on) return this.start(); paused = false; idleReset(); begin(); },
      say, hush,
      // One-time setup so Chrome can listen on this computer (Google's download, from a tap).
      async installLocal() {
        if (!R0 || !R0.install) return false;
        const ok = await R0.install({ langs: [lang()], processLocally: true }).catch(() => false);
        if (ok || (await localStatus()) === 'available') { local = true; stats.local = true; return true; }
        return false;
      },
      get local() { return local; },
      // Send what they've said so far now (a "done" tap) instead of waiting for the pause.
      flush() { if (heard) finish(); }
    };
  }
  register('browser', browser);

  window.EagleVoice = { create, register, can, engines, recordWords };
})();
