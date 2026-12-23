// Eagle I's own ears: Google Cloud Speech-to-Text, for computers where the browser's
// speech recognition doesn't work (on some Macs Chrome hears the microphone but never
// returns a word). The page records the voice itself (public/voice.js, "server" listening)
// and sends each thing said here as 16 kHz LINEAR16 audio.
//
// Uses GOOGLE_STT_API_KEY, else the natural voice's GOOGLE_TTS_API_KEY (the Google Cloud
// project needs the Speech-to-Text API turned on for that key). Seconds sent are counted
// per month in tts_usage under "stt-YYYY-MM", and at STT_MONTHLY_SECONDS (36,000 = 10
// hours unless set) it stops until next month; the page then says so and typing still works.
const { query } = require('../db');
const { monthNow } = require('./tts');

const key = () => process.env.GOOGLE_STT_API_KEY || process.env.GOOGLE_TTS_API_KEY || '';
const CAP = Math.max(0, parseInt(process.env.STT_MONTHLY_SECONDS || '36000', 10) || 0);
const RATE = 16000;
const MAX_SECONDS = 55; // Google's quick recognize takes up to a minute
const on = () => !!key() && CAP > 0;
const LANGS = { en: 'en-US', es: 'es-US' };

async function reserve(secs, now) {
  const r = await query(
    `INSERT INTO tts_usage (month, chars) VALUES ($1, $2)
     ON CONFLICT (month) DO UPDATE SET chars = tts_usage.chars + EXCLUDED.chars, updated_at = now()
       WHERE tts_usage.chars + EXCLUDED.chars <= $3
     RETURNING chars`, ['stt-' + monthNow(now), secs, CAP]);
  return r.rows.length > 0;
}

async function google(audio, lang, fetchImpl) {
  const res = await fetchImpl(`https://speech.googleapis.com/v1/speech:recognize?key=${encodeURIComponent(key())}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      config: { encoding: 'LINEAR16', sampleRateHertz: RATE, languageCode: LANGS[lang] || 'en-US', enableAutomaticPunctuation: true, model: 'latest_short' },
      audio: { content: audio.toString('base64') }
    })
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error((d.error && d.error.message) || `Google said ${res.status}`); e.google = res.status; throw e; }
  return (d.results || []).map(x => (x.alternatives && x.alternatives[0] && x.alternatives[0].transcript) || '').join(' ').replace(/\s+/g, ' ').trim();
}

// → { text } or { off: 'key' | 'limit' | 'denied' | 'error', message }
async function transcribe({ audio, lang = 'en', now = new Date(), fetchImpl = fetch } = {}) {
  if (!on()) return { off: 'key', message: 'Speech-to-text isn’t set up on the server.' };
  if (!Buffer.isBuffer(audio) || audio.length < RATE * 2 * 0.25) return { text: '' };
  const secs = Math.ceil(audio.length / (RATE * 2));
  if (secs > MAX_SECONDS) audio = audio.subarray(0, RATE * 2 * MAX_SECONDS);
  if (!(await reserve(Math.min(secs, MAX_SECONDS), now))) return { off: 'limit', message: 'This month’s speech-to-text time is used up.' };
  try { return { text: await google(audio, lang === 'es' ? 'es' : 'en', fetchImpl) }; }
  catch (e) {
    console.error('[stt] Google speech-to-text failed:', e.message);
    if (e.google === 403 || e.google === 400 && /API key|not been used|disabled/i.test(e.message)) return { off: 'denied', message: e.message };
    return { off: 'error', message: e.message };
  }
}

// Can the server turn speech into words right now? (A quarter second of silence; cached.)
let checked = null;
async function check({ fetchImpl = fetch } = {}) {
  if (!on()) return { ok: false, why: 'key' };
  if (checked && Date.now() - checked.at < (checked.ok ? 3600e3 : 120e3)) return checked.r;
  let r;
  try { await google(Buffer.alloc(RATE * 2 * 0.25), 'en', fetchImpl); r = { ok: true }; }
  catch (e) { r = { ok: false, why: e.google === 403 ? 'denied' : 'error', message: e.message }; }
  checked = { at: Date.now(), ok: r.ok, r };
  return r;
}

module.exports = { transcribe, check, on, RATE, MAX_SECONDS, _reset: () => { checked = null; } };
