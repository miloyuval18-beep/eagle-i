// The client survey (lib/crmSurveys.js): the client's page (/survey/<key>, no sign-in), and on the
// job page how often it goes, the answers, and "Send one now".
const express = require('express');
const path = require('path');
const SV = require('../lib/crmSurveys');
const { requireAuth } = require('../auth');
const { query } = require('../db');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[surveys]', e.message); } };
const hits = new Map();
const tooFast = (key, max = 10) => { const now = Date.now(); const h = (hits.get(key) || []).filter(t => now - t < 60000); h.push(now); hits.set(key, h); if (hits.size > 5000) hits.clear(); return h.length > max; };
const UUID = /^[0-9a-f-]{36}$/;
const myDeal = async (req) => UUID.test(req.params.id) && (await query(`SELECT 1 FROM crm_deals WHERE id = $1 AND tenant_id = $2`, [req.params.id, req.tenantId])).rows.length > 0;

router.get('/survey/:token', (req, res) => { res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.sendFile(path.join(__dirname, '..', 'public', 'survey.html')); });
router.get('/api/crm-public/survey/:token', wrap('Failed to load', async (req, res) => { res.set('Cache-Control', 'no-store'); res.json(await SV.view(req.params.token)); }));
router.post('/api/crm-public/survey/:token', wrap('That didn’t go through', async (req, res) => {
  if (tooFast('s' + req.params.token)) return res.status(429).json({ error: { message: 'Slow down a little.' } });
  res.json(await SV.answer(req.params.token, req.body || {}));
}));

router.get('/api/crm/deals/:id/survey', requireAuth, wrap('Failed to load', async (req, res) => {
  if (!(await myDeal(req))) return res.status(404).json({ error: { message: 'Not found.' } });
  res.json(await SV.forJob(req.tenantId, req.params.id));
}));
router.put('/api/crm/deals/:id/survey', requireAuth, wrap('Couldn’t save it', async (req, res) => {
  if (!(await myDeal(req))) return res.status(404).json({ error: { message: 'Not found.' } });
  res.json(await SV.setEvery({ tenantId: req.tenantId, dealId: req.params.id, every: String((req.body || {}).every || '') }));
}));
router.post('/api/crm/deals/:id/survey/send', requireAuth, wrap('Couldn’t send it', async (req, res) => {
  if (!(await myDeal(req))) return res.status(404).json({ error: { message: 'Not found.' } });
  const r = await SV.sendNow({ tenantId: req.tenantId, dealId: req.params.id, userId: req.userId });
  res.json({ ok: true, sent: !!r.sent });
}));

module.exports = router;
