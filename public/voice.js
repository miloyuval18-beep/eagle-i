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
      const R = SRC(); if (!R) { cb('onError', 'unsupported'); return; }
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
        if (k === 'network' && !useLocal() && R0 && R0.available) {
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
    function restart() { const r = rec; rec = null; gen++; drop = ''; if (r) { try { r.onend = null; r.abort(); } catch (e) {} } if (on && !paused) setTimeout(begin, 60); }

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
      stop() { on = false; clearTimeout(quietTimer); clearTimeout(idleTimer); heard = ''; hush(); const r = rec; rec = null; gen++; if (r) { try { r.abort(); } catch (e) {} } closeMic(); set('idle'); },
      // Listen again with the way remembered on this device (after the microphone test).
      relisten() { errRun = 0; stats.micErr = null; if (on && !paused) restart(); },
      pause() { paused = true; clearTimeout(quietTimer); heard = ''; const r = rec; rec = null; gen++; if (r) { try { r.abort(); } catch (e) {} } if (!speaking) set('idle'); },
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

  window.EagleVoice = { create, register, can, engines };
})();
