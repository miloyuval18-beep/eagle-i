// Phase 11: worker ID cards (lib/crmWorkers.js) and the daily who's-working notice
// (lib/crmCrewNotices.js). The client's ID cards page and the PM's check of a draft are at
// /crew/<key> (no sign-in: the long random link is the key).
const express = require('express');
const path = require('path');
const Workers = require('../lib/crmWorkers');
const CN = require('../lib/crmCrewNotices');
const { requireAuth } = require('../auth');
const { query } = require('../db');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[workers]', e.message); } };
const hits = new Map();
const tooFast = (key, max = 10) => { const now = Date.now(); const h = (hits.get(key) || []).filter(t => now - t < 60000); h.push(now); hits.set(key, h); if (hits.size > 5000) hits.clear(); return h.length > max; };
const UUID = /^[0-9a-f-]{36}$/;
const sendPhoto = (res, p) => { res.set({ 'Content-Type': p.type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' }); res.send(p.buf); };
const myDeal = async (req) => UUID.test(req.params.id) && (await query(`SELECT 1 FROM crm_deals WHERE id = $1 AND tenant_id = $2`, [req.params.id, req.tenantId])).rows.length > 0;

// ---------- public: the ID cards page ----------
router.get('/crew/:token', (req, res) => { res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.sendFile(path.join(__dirname, '..', 'public', 'crew.html')); });
router.get('/api/crm-public/crew/:token', wrap('Failed to load', async (req, res) => { res.set('Cache-Control', 'no-store'); res.json(await CN.view(req.params.token)); }));
router.get('/api/crm-public/crew/:token/photo/:wid', wrap('Failed to load', async (req, res) => {
  const p = UUID.test(req.params.wid) ? await CN.photoFor(req.params.token, req.params.wid) : null;
  if (!p) return res.status(404).end();
  sendPhoto(res, p);
}));
// The PM's draft: the photos of people they might add.
router.get('/api/crm-public/crew/:token/card-photo/:wid', wrap('Failed to load', async (req, res) => {
  const n = await CN.byToken(req.params.token);
  const pm = n && Object.keys(n.token_users || {}).includes(require('crypto').createHash('sha256').update(String(req.params.token)).digest('hex'));
  const p = pm && UUID.test(req.params.wid) ? await Workers.photo(n.tenant_id, req.params.wid) : null;
  if (!p) return res.status(404).end();
  sendPhoto(res, p);
}));
router.post('/api/crm-public/crew/:token/decide', wrap('That didn’t go through', async (req, res) => {
  if (tooFast('c' + req.params.token)) return res.status(429).json({ error: { message: 'Slow down a little.' } });
  const b = req.body || {};
  if (!['approve', 'reject'].includes(b.decision)) return res.status(400).json({ error: { message: 'Approve it or choose “Don’t send”.' } });
  res.json(await CN.decideOnPage(req.params.token, { decision: b.decision, note: typeof b.note === 'string' ? b.note.slice(0, 1500) : null, remove: Array.isArray(b.remove) ? b.remove.slice(0, 50) : [], add: Array.isArray(b.add) ? b.add.slice(0, 50) : [] }));
}));

// ---------- the ID cards (the office) ----------
router.get('/api/crm/workers', requireAuth, wrap('Failed to load the ID cards', async (req, res) => res.json({ workers: await Workers.list(req.tenantId, { all: req.query.all === '1' }) })));
router.get('/api/crm/workers/:id', requireAuth, wrap('Failed to load', async (req, res) => res.json({ worker: await Workers.get(req.tenantId, req.params.id) })));
router.get('/api/crm/workers/:id/photo', requireAuth, wrap('Failed to load', async (req, res) => {
  const p = await Workers.photo(req.tenantId, req.params.id);
  if (!p) return res.status(404).end();
  sendPhoto(res, p);
}));
router.post('/api/crm/workers', requireAuth, wrap('Couldn’t save the ID card', async (req, res) => res.json({ ok: true, worker: await Workers.save({ tenantId: req.tenantId, body: req.body, userId: req.userId }) })));
router.patch('/api/crm/workers/:id', requireAuth, wrap('Couldn’t save the ID card', async (req, res) => res.json({ ok: true, worker: await Workers.save({ tenantId: req.tenantId, id: req.params.id, body: req.body, userId: req.userId }) })));
router.post('/api/crm/workers/:id/photo', requireAuth, wrap('Couldn’t save the photo', async (req, res) => {
  await Workers.setPhoto({ tenantId: req.tenantId, id: req.params.id, dataBase64: req.body && req.body.data, contentType: req.body && req.body.type });
  res.json({ ok: true, worker: await Workers.get(req.tenantId, req.params.id) });
}));
router.post('/api/crm/workers/:id/active', requireAuth, wrap('Couldn’t change it', async (req, res) => {
  await Workers.setActive({ tenantId: req.tenantId, id: req.params.id, active: !!(req.body && req.body.active) });
  res.json({ ok: true });
}));
router.post('/api/crm/workers/read-card', requireAuth, wrap('Couldn’t read that', async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: { message: 'Reading cards isn’t set up. Type it in instead.' } });
  res.json(await Workers.readCard({ tenantId: req.tenantId, dataBase64: req.body && req.body.data, contentType: req.body && req.body.type }));
}));

// ---------- a job's crew and notices ----------
router.get('/api/crm/deals/:id/crew', requireAuth, wrap('Failed to load', async (req, res) => {
  if (!(await myDeal(req))) return res.status(404).json({ error: { message: 'Not found.' } });
  res.json(await CN.forJob(req.tenantId, req.params.id));
}));
router.put('/api/crm/deals/:id/crew', requireAuth, wrap('Couldn’t save it', async (req, res) => {
  if (!(await myDeal(req))) return res.status(404).json({ error: { message: 'Not found.' } });
  res.json(await CN.assign({ tenantId: req.tenantId, dealId: req.params.id, key: req.body && req.body.key, workerIds: req.body && req.body.workerIds, userId: req.userId }));
}));
router.post('/api/crm/crew-notices/:id/link', requireAuth, wrap('Failed to open it', async (req, res) => {
  const n = UUID.test(req.params.id) ? (await query(`SELECT * FROM crm_crew_notices WHERE id = $1 AND tenant_id = $2`, [req.params.id, req.tenantId])).rows[0] : null;
  if (!n) return res.status(404).json({ error: { message: 'Not found.' } });
  const a = n.approval_id ? (await query(`SELECT approver_user_id FROM crm_approvals WHERE id = $1`, [n.approval_id])).rows[0] : null;
  const role = req.crmUser && req.crmUser.role;
  const mayDecide = n.pm_user_id === req.userId || ['owner', 'admin'].includes(role) || (a && a.approver_user_id === req.userId);
  // Someone who may decide gets the PM's page; anyone else on the team sees what the client sees.
  const { url } = await CN.newLink(n.id, mayDecide ? req.userId : null);
  res.json({ link: url.replace(/^https?:\/\/[^/]+/, '') });
}));

module.exports = router;
