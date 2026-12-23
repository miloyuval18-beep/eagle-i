// Which voice engine the CRM talks with (Talk mode and meetings).
//
// The page's voice layer (public/voice.js) has one interface for every engine: listen all
// the time, hear the person cut in, speak, stop speaking. Today the only engine is
// "browser": the phone's or computer's own speech recognition, and Google's natural
// voice for speaking (lib/tts.js) with the device's voice as the fallback.
//
// To add another voice service later (a realtime speech-to-speech API, a separate
// speech-to-text or text-to-speech provider):
//   1. Add it to ENGINES below with `ready()` (its key is set) and, if the page needs a
//      short-lived token, `session(ctx)` returning what the page needs (never the key).
//   2. Register the page side in public/voice.js: EagleVoice.register('<name>', factory).
//   3. Pick it with VOICE_ENGINE=<name> (or per company later). If it isn't ready, the
//      browser engine is used, so a missing key never takes talking down.
// The meeting room, Talk mode and the assistant don't change: they only use the interface.

const ENGINES = {
  browser: { ready: () => true, session: null }
};

function current() {
  const want = String(process.env.VOICE_ENGINE || 'browser').trim().toLowerCase();
  const e = ENGINES[want];
  return e && e.ready() ? want : 'browser';
}

// What the page needs to start talking.
function config() {
  return { engine: current(), naturalVoice: !!process.env.GOOGLE_TTS_API_KEY, serverEars: require('./stt').on() };
}

// A short-lived session for engines that need one (none today).
async function session(ctx) {
  const name = current();
  const e = ENGINES[name];
  if (!e.session) { const err = new Error('This voice engine needs no session.'); err.status = 404; throw err; }
  return { engine: name, ...(await e.session(ctx)) };
}

module.exports = { config, session, current, ENGINES };
