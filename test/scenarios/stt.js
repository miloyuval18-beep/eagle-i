// Eagle I's own ears (lib/stt.js): seconds sent to Google are counted by month and it stops
// at the cap; too-short audio isn't sent; Google refusing the key reads as "denied" (the
// page then says the backup listening isn't switched on); the check is cached.
const { R } = require('./_local');
const assert = require('assert/strict');
process.env.GOOGLE_TTS_API_KEY = 'test-only';
process.env.STT_MONTHLY_SECONDS = '10';
const { query, pool } = require(R + '/db');
const stt = require(R + '/lib/stt');
let calls = 0, mode = 'ok';
const fake = async (url, opts) => { calls++; const b = JSON.parse(opts.body);
  assert.match(url, /speech:recognize\?key=test-only/); assert.equal(b.config.encoding, 'LINEAR16'); assert.equal(b.config.sampleRateHertz, 16000);
  if (mode === 'denied') return { ok: false, status: 403, json: async () => ({ error: { message: 'Permission denied on the service.' } }) };
  return { ok: true, status: 200, json: async () => ({ results: [{ alternatives: [{ transcript: 'make Patel' }] }, { alternatives: [{ transcript: ' 68,000' }] }] }) }; };
const OCT = new Date('2099-10-15T12:00:00Z');
const secs = (n) => Buffer.alloc(Math.round(16000 * 2 * n));
const used = async () => Number(((await query(`SELECT chars FROM tts_usage WHERE month = 'stt-2099-10'`)).rows[0] || {}).chars || 0);

(async () => {
  try {
    await query(`DELETE FROM tts_usage WHERE month LIKE 'stt-2099-%'`);
    let r = await stt.transcribe({ audio: secs(0.1), now: OCT, fetchImpl: fake });
    assert.equal(r.text, ''); assert.equal(calls, 0, 'a click or a cough is not sent');
    r = await stt.transcribe({ audio: secs(2.5), now: OCT, fetchImpl: fake });
    assert.equal(r.text, 'make Patel 68,000'); assert.equal(await used(), 3);
    r = await stt.transcribe({ audio: secs(6), now: OCT, fetchImpl: fake });
    assert.ok(r.text); assert.equal(await used(), 9);
    r = await stt.transcribe({ audio: secs(2), now: OCT, fetchImpl: fake });
    assert.equal(r.off, 'limit', 'past the monthly cap: stops'); assert.equal(calls, 2);
    mode = 'denied';
    r = await stt.transcribe({ audio: secs(1), now: new Date('2099-11-02T12:00:00Z'), fetchImpl: fake });
    assert.equal(r.off, 'denied');
    stt._reset();
    assert.deepEqual((await stt.check({ fetchImpl: fake })).ok, false);
    mode = 'ok'; const before = calls;
    assert.equal((await stt.check({ fetchImpl: fake })).ok, false, 'a "no" is remembered for two minutes');
    assert.equal(calls, before);
    stt._reset(); assert.equal((await stt.check({ fetchImpl: fake })).ok, true);
    delete process.env.GOOGLE_TTS_API_KEY;
    assert.equal((await stt.transcribe({ audio: secs(1), fetchImpl: fake })).off, 'key');
    console.log('STT SCENARIO PASSED');
  } catch (e) { console.error('STT SCENARIO FAILED:', e); process.exitCode = 1; }
  finally { await query(`DELETE FROM tts_usage WHERE month LIKE 'stt-2099-%'`).catch(() => {}); await pool.end(); }
})();
