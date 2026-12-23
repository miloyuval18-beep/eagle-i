// "Ask Eagle I" (lib/crmAssistant.js), bid requests (lib/crmBids.js) and the
// end-of-day check-in switch (lib/crmCheckins.js).
//
// /api/crm/* routes sit behind routes/crm.js's sign-in and "company has the
// CRM" check (mounted after it). /bid/<token> is the sub's page.
const express = require('express');
const path = require('path');
const { requireAuth } = require('../auth');
const assistant = require('../lib/crmAssistant');
const bids = require('../lib/crmBids');
const team = require('../lib/crmTeam');
const { query } = require('../db');

const router = express.Router();
const baseUrlOf = (req) => `${req.protocol}://${req.get('host')}`;
function fail(res, err, what) {
  const status = err.status || 500;
  if (/invalid input syntax for type uuid/.test(err.message || '')) return res.status(404).json({ error: { message: 'Not found.' } });
  res.status(status).json({ error: { message: status === 500 ? `${what}: ${err.message}` : err.message } });
}
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (err) { fail(res, err, what); } };
const ctxOf = (req) => ({ tenantId: req.tenantId, userId: req.userId, name: (req.crmUser && (req.crmUser.name || req.crmUser.email)) || 'someone', role: (req.crmUser && req.crmUser.role) || 'member', manager: team.isManager(req.crmUser && req.crmUser.role), perms: team.aiPermsOf(req.crmUser), user: req.crmUser || null, baseUrl: baseUrlOf(req) });

// Owners and admins can check the AI key and which model answers.
router.post('/api/crm/assistant/test', requireAuth, wrap('The AI didn’t answer', async (req, res) => {
  if (!team.can(req.crmUser, 'settings')) return res.status(403).json({ error: { message: team.denyText('settings') } });
  res.json(await require('../lib/anthropic').checkConnection());
}));
router.get('/api/crm/assistant/home', requireAuth, wrap('Failed to load', async (req, res) => res.json(await assistant.home(ctxOf(req)))));
router.get('/api/crm/assistant/threads', requireAuth, wrap('Failed to load', async (req, res) => res.json({ threads: await assistant.listThreads(ctxOf(req), { q: req.query.q, limit: req.query.limit, before: req.query.before }) })));
router.patch('/api/crm/assistant/threads/:tid', requireAuth, wrap('Failed to rename', async (req, res) => res.json(await assistant.renameThread(ctxOf(req), req.params.tid, (req.body || {}).title))));
// A practice meeting's chat: { practice: true, title }.
router.post('/api/crm/assistant/threads', requireAuth, wrap('Failed to start', async (req, res) => {
  const b = req.body || {};
  if (b.practice === true) return res.json({ thread: await assistant.createThread(ctxOf(req), String(b.title || 'Practice meeting').slice(0, 70), 'practice') });
  res.json({ thread: await assistant.createThread(ctxOf(req)) });
}));
// Seeing the CRM as someone else (view only): only a practice meeting's own chat can be used.
async function practiceOnlyOk(req, res, next) {
  if (!req.practiceOnly) return next();
  try {
  const { query } = require('../db');
  const ok = req.params.tid
    ? (await query(`SELECT 1 FROM crm_ai_threads WHERE id = $1 AND tenant_id = $2 AND kind = 'practice'`, [req.params.tid, req.tenantId])).rows.length
    : (await query(`SELECT 1 FROM crm_ai_actions a JOIN crm_ai_threads t ON t.id = a.thread_id WHERE a.id = $1 AND a.tenant_id = $2 AND t.kind = 'practice'`, [req.params.aid, req.tenantId])).rows.length;
  if (!ok) return res.status(403).json({ error: { message: 'You’re seeing the CRM as someone else sees it, so nothing can be changed here. A practice meeting works, though.', code: 'view_only' } });
  } catch (e) { return fail(res, e, 'Failed'); }
  next();
}
router.get('/api/crm/assistant/threads/:tid', requireAuth, wrap('Failed to load', async (req, res) => res.json(await assistant.threadView(ctxOf(req), req.params.tid))));
router.delete('/api/crm/assistant/threads/:tid', requireAuth, wrap('Failed to delete', async (req, res) => {
  // Only your own chat goes in the bin (deleteThread checks it's yours first).
  const own = (await query('SELECT 1 FROM crm_ai_threads WHERE id::text = $1 AND tenant_id = $2 AND user_id = $3', [req.params.tid, req.tenantId, req.userId])).rows.length;
  if (!own) return res.status(404).json({ error: { message: 'Conversation not found.' } });
  const r = await require('../lib/crmTrash').around({ tenantId: req.tenantId, kind: 'chat', id: req.params.tid, userId: req.userId }, () => assistant.deleteThread(ctxOf(req), req.params.tid));
  res.json({ ok: true, undo: r.undo });
}));
router.post('/api/crm/assistant/files', requireAuth, wrap('Failed to attach the file', async (req, res) => res.json({ file: await assistant.saveChatUpload(ctxOf(req), req.body || {}) })));
router.post('/api/crm/assistant/actions/:aid/undo', requireAuth, wrap('Failed to undo', async (req, res) => res.json(await assistant.undoAction(ctxOf(req), req.params.aid))));
router.post('/api/crm/assistant/actions/:aid', requireAuth, practiceOnlyOk, wrap('Failed', async (req, res) => res.json(await assistant.decideAction(ctxOf(req), req.params.aid, !!(req.body || {}).approve))));

// The voice engine the page talks with (lib/voiceEngines.js); room for another voice service later.
router.get('/api/crm/voice/config', requireAuth, (req, res) => res.json(require('../lib/voiceEngines').config()));
// Eagle I's own ears (lib/stt.js): what the page recorded, as words. Used where the browser's
// speech recognition doesn't work. Body: { audio: base64 16 kHz LINEAR16, lang }.
router.get('/api/crm/voice/transcribe/check', requireAuth, wrap('Could not check', async (req, res) => res.json(await require('../lib/stt').check())));
router.post('/api/crm/voice/transcribe', requireAuth, wrap('Could not hear that', async (req, res) => {
  const b = req.body || {};
  const audio = typeof b.audio === 'string' && b.audio.length < 4e6 ? Buffer.from(b.audio, 'base64') : null;
  if (!audio) return res.status(400).json({ error: { message: 'No audio.' } });
  res.json(await require('../lib/stt').transcribe({ audio, lang: b.lang === 'es' ? 'es' : 'en' }));
}));
router.post('/api/crm/voice/session', requireAuth, wrap('Could not start the voice', async (req, res) => res.json(await require('../lib/voiceEngines').session(ctxOf(req)))));

// A message: progress lines stream back as it works (newline-separated JSON).
router.post('/api/crm/assistant/threads/:tid/messages', requireAuth, practiceOnlyOk, async (req, res) => {
  const b = req.body || {};
  if (!process.env.ANTHROPIC_API_KEY && !require('../lib/anthropic').hasClientOverride?.()) {
    return res.status(503).json({ error: { message: 'The assistant isn’t switched on yet: the server needs its AI key (ANTHROPIC_API_KEY).' } });
  }
  try { await require('../lib/crmBilling').checkAi(req.tenantId); } catch (e) { return res.status(e.status || 402).json({ error: { message: e.message } }); }
  res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const line = (o) => { try { res.write(JSON.stringify(o) + '\n'); } catch (e) { /* closed */ } };
  try {
    const r = await assistant.runTurn(ctxOf(req), { threadId: req.params.tid, text: b.text, chatFileIds: Array.isArray(b.fileIds) ? b.fileIds.slice(0, 10) : [], onEvent: line, voice: !!b.voice, meeting: !!b.meeting, helper: b.helper === 'setup' ? 'setup' : null, step: /^[a-z]{1,12}$/.test(String(b.step || '')) ? b.step : null });
    line({ type: 'done', ...r });
  } catch (err) {
    line({ type: 'error', message: err.status && err.status < 500 ? err.message : `Something went wrong: ${err.message}` });
  }
  res.end();
});

router.get('/api/crm/me/checkin', requireAuth, wrap('Failed to load', async (req, res) => {
  const u = (await query('SELECT crm_checkin_off FROM users WHERE id = $1', [req.userId])).rows[0];
  res.json({ on: !(u && u.crm_checkin_off), byEmail: !!process.env.RESEND_INBOUND_DOMAIN });
}));
router.patch('/api/crm/me/checkin', requireAuth, wrap('Failed to save', async (req, res) => res.json(await require('../lib/crmCheckins').setCheckin(req.userId, !!(req.body || {}).on))));

// ---------- bids ----------
router.get('/api/crm/deals/:id/bids', requireAuth, wrap('Failed to load bids', async (req, res) => {
  if (!(await query('SELECT 1 FROM crm_deals WHERE id = $1 AND tenant_id = $2', [req.params.id, req.tenantId])).rows.length) return res.status(404).json({ error: { message: 'Deal not found.' } });
  res.json({ bids: await bids.listBids(req.tenantId, req.params.id) });
}));
router.post('/api/crm/bids/:bid/award', requireAuth, wrap('Failed', async (req, res) => res.json(await bids.award({ tenantId: req.tenantId, id: req.params.bid, userId: req.userId }))));

router.get('/bid/:token', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
  res.sendFile(path.join(__dirname, '..', 'public', 'bid.html'));
});
const hits = new Map();
function limited(ip) { const now = Date.now(); const l = (hits.get(ip) || []).filter(t => now - t < 3600000); l.push(now); hits.set(ip, l); return l.length > 40; }
router.get('/api/crm-public/bid/:token', wrap('Failed to load', async (req, res) => {
  const info = await bids.bidInfo(req.params.token);
  if (!info) return res.status(404).json({ error: { message: 'This link is no longer active.' } });
  res.json(info);
}));
router.get('/api/crm-public/bid/:token/files/:fid', wrap('Failed to load the file', async (req, res) => {
  const f = await bids.bidFile(req.params.token, req.params.fid);
  if (!f) return res.status(404).type('text/plain').send('Not found.');
  res.set({ 'Content-Type': f.content_type, 'Content-Disposition': `inline; filename="${String(f.filename).replace(/[^\w.\- ]/g, '_')}"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  const data = await require('../lib/crmPortal').fileData(f);
  if (!data) return res.status(404).type('text/plain').send('Not found.');
  res.send(data);
}));
router.post('/api/crm-public/bid/:token', wrap('Failed to send your price', async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: { message: 'Too many attempts. Please try again later.' } });
  const b = req.body || {};
  res.json({ ok: true, ...(await bids.submitBid({ token: req.params.token, amount: b.amount, note: b.note, decline: !!b.decline, lines: Array.isArray(b.lines) ? b.lines.slice(0, 300) : null, leadTime: b.leadTime })) });
}));

module.exports = router;
