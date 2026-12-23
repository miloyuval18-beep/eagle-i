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
    let speaking = false, own = new Set(), ownUntil = 0, sayGen = 0, queue = Promise.resolve();
    let heard = '', quietTimer = null, idleTimer = null, lastStart = 0, fails = 0, drop = '';

    const set = (s) => { if (state !== s) { state = s; cb('onState', s); } };
    const idleReset = () => { clearTimeout(idleTimer); if (idleMs && on) idleTimer = setTimeout(() => cb('onIdle'), idleMs); };
    // Is this its own voice coming back through the speaker?
    function echo(text) {
      if (!speaking && Date.now() > ownUntil) return false;
      const w = norm(text); if (!w.length) return true;
      const mine = w.filter(x => own.has(x)).length;
      return mine / w.length >= 0.6;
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
      if (speaking) {
        const w = norm(text);
        // Its own words coming back: start a clean listen once that bit is done.
        if (echo(text) && !(CUT.test(text.trim()) && w.length <= 3 && !w.every(x => own.has(x)))) { if (e.results[e.results.length - 1].isFinal) restart(); return; }
        if (w.length >= 2 || CUT.test(text.trim())) { cutIn(text); if (drop && text.startsWith(drop)) text = text.slice(drop.length).trim(); } else return;
      } else if (Date.now() < ownUntil && echo(text)) { restart(); return; }
      heard = text;
      set('hearing');
      cb('onHeard', heard);
      idleReset();
      clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, pauseMs);
    }
    function begin() {
      if (!on || paused || rec) return;
      const R = SRC(); if (!R) { cb('onError', 'unsupported'); return; }
      const my = ++gen; drop = '';
      const r = rec = new R();
      r.lang = lang(); r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
      r.onresult = (e) => onResult(e, my);
      r.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture') { on = false; cb('onError', 'mic'); set('idle'); }
      };
      r.onend = () => {
        if (my !== gen) return;
        rec = null;
        if (heard) finish();
        // Phones end a listen every so often: start again straight away while it's on.
        if (on && !paused) {
          const quick = Date.now() - lastStart < 1000;
          fails = quick ? fails + 1 : 0;
          setTimeout(begin, fails > 3 ? 1500 : 60);
        }
      };
      lastStart = Date.now();
      try { r.start(); if (!speaking && !heard) set('listening'); } catch (e) { rec = null; setTimeout(begin, 300); }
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
      speaking = true; norm(plain).forEach(w => own.add(w));
      set('speaking');
      const alive = () => on && my === sayGen;
      const cloud = window.EagleTalk && EagleTalk.cloud;
      return (cloud ? cloud.say(plain, { lang: lang().slice(0, 2), rate: 0.95, alive }) : Promise.resolve(false))
        .then(said => (said || !alive()) ? null : deviceSay(plain, alive))
        .then(() => ({ cut: my !== sayGen }));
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
      setTimeout(() => { if (!speaking && Date.now() >= ownUntil) own = new Set(); }, 1300);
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
      start() {
        // A tap is what lets a phone speak: open the voice now.
        try { speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch (e) {}
        try { if (window.EagleTalk) EagleTalk.cloud.unlock(); } catch (e) {}
        on = true; paused = false; idleReset(); begin();
      },
      stop() { on = false; clearTimeout(quietTimer); clearTimeout(idleTimer); heard = ''; hush(); const r = rec; rec = null; gen++; if (r) { try { r.abort(); } catch (e) {} } set('idle'); },
      pause() { paused = true; clearTimeout(quietTimer); heard = ''; const r = rec; rec = null; gen++; if (r) { try { r.abort(); } catch (e) {} } if (!speaking) set('idle'); },
      resume() { if (!on) return this.start(); paused = false; idleReset(); begin(); },
      say, hush,
      // Send what they've said so far now (a "done" tap) instead of waiting for the pause.
      flush() { if (heard) finish(); }
    };
  }
  register('browser', browser);

  window.EagleVoice = { create, register, can, engines };
})();
