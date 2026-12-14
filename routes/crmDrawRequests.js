// Phase 10: draw requests. The PM's page (/drq/<key>, no sign-in): check the amount and the note,
// approve and send it to the client and the office, or set it aside; its PDF. In the CRM: a fresh
// link to that page, the PDF, the job's draw schedule, and "read the schedule from the contract".
const express = require('express');
const path = require('path');
const DRQ = require('../lib/crmDrawRequests');
const { requireAuth } = require('../auth');
const { query } = require('../db');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[draw requests]', e.message); } };
const hits = new Map();
const tooFast = (key, max = 10) => { const now = Date.now(); const h = (hits.get(key) || []).filter(t => now - t < 60000); h.push(now); hits.set(key, h); if (hits.size > 5000) hits.clear(); return h.length > max; };
const sendPdf = (res, { buf, filename }) => { res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${filename.replace(/[^\w .()#-]/g, '')}"`, 'Cache-Control': 'no-store' }); res.send(buf); };
const UUID = /^[0-9a-f-]{36}$/;

router.get('/drq/:token', (req, res) => { res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.sendFile(path.join(__dirname, '..', 'public', 'draw-request.html')); });
router.get('/api/crm-public/drq/:token', wrap('Failed to load', async (req, res) => res.json(await DRQ.view(req.params.token))));
router.get('/api/crm-public/drq/:token/pdf', wrap('Failed to make the PDF', async (req, res) => {
  const r = await DRQ.byToken(req.params.token);
  if (!r) return res.status(404).json({ error: { message: 'This link has expired.' } });
  sendPdf(res, await DRQ.pdfFor(r.id));
}));
router.post('/api/crm-public/drq/:token/decide', wrap('That didn’t go through', async (req, res) => {
  if (tooFast('d' + req.params.token)) return res.status(429).json({ error: { message: 'Slow down a little.' } });
  const b = req.body || {};
  if (!['approve', 'reject'].includes(b.decision)) return res.status(400).json({ error: { message: 'Approve or set it aside.' } });
  res.json(await DRQ.decideOnPage(req.params.token, { decision: b.decision, letter: typeof b.letter === 'string' ? b.letter.slice(0, 4000) : null, amount: b.amount != null ? String(b.amount).slice(0, 20) : null }));
}));

// In the CRM.
const mine = async (req, id) => UUID.test(id) && (await query(`SELECT 1 FROM crm_draw_requests WHERE id = $1 AND tenant_id = $2`, [id, req.tenantId])).rows.length > 0;
router.get('/api/crm/draw-requests/:id/pdf', requireAuth, wrap('Failed to make the PDF', async (req, res) => {
  if (!(await mine(req, req.params.id))) return res.status(404).json({ error: { message: 'Not found.' } });
  sendPdf(res, await DRQ.pdfFor(req.params.id));
}));
router.post('/api/crm/draw-requests/:id/link', requireAuth, wrap('Failed to open it', async (req, res) => {
  if (!(await mine(req, req.params.id))) return res.status(404).json({ error: { message: 'Not found.' } });
  const r = await DRQ.load(req.params.id);
  // Only someone who may decide it (the PM, the owner, an admin or the backup) gets the page.
  const a = (await query(`SELECT * FROM crm_approvals WHERE id = $1`, [r.approval_id])).rows[0];
  const role = req.crmUser && req.crmUser.role;
  if (!(r.pm_user_id === req.userId || ['owner', 'admin'].includes(role) || (a && a.approver_user_id === req.userId))) return res.status(403).json({ error: { message: 'Only the job’s PM, the owner or an admin can approve this.' } });
  // The link is this person's: deciding on it is recorded as theirs.
  const link = await DRQ.newLink(r.id, req.userId);
  res.json({ link: link.replace(/^https?:\/\/[^/]+/, '') });
}));
// When a draw request must be paid: the company's days (the contract's, when it says) and how to pay.
router.get('/api/crm/draw-terms', requireAuth, wrap('Failed to load', async (req, res) => {
  const dealId = UUID.test(String(req.query.dealId || '')) && (await query(`SELECT 1 FROM crm_deals WHERE id = $1 AND tenant_id = $2`, [req.query.dealId, req.tenantId])).rows.length ? req.query.dealId : null;
  res.json({ terms: await DRQ.payTerms(req.tenantId, dealId), canEdit: require('../lib/crmTeam').can(req.crmUser, 'settings') && !req.viewOnly });
}));
router.patch('/api/crm/draw-terms', requireAuth, wrap('Failed to save', async (req, res) => {
  const T = require('../lib/crmTeam');
  if (req.viewOnly || !T.can(req.crmUser, 'settings')) return res.status(403).json({ error: { message: T.denyText('settings') } });
  const b = req.body || {};
  res.json({ terms: await DRQ.savePayTerms(req.tenantId, { dueDays: b.dueDays, howToPay: b.howToPay }) });
}));
router.get('/api/crm/deals/:id/draw-schedule', requireAuth, wrap('Failed to load the draws', async (req, res) => {
  if (!UUID.test(req.params.id) || !(await query(`SELECT 1 FROM crm_deals WHERE id = $1 AND tenant_id = $2`, [req.params.id, req.tenantId])).rows.length) return res.status(404).json({ error: { message: 'Not found.' } });
  const s = await DRQ.schedule(req.tenantId, req.params.id);
  const w = (await query(`SELECT next_ask, timeline, schedule_read_at, schedule_note FROM crm_draw_watch WHERE deal_id = $1`, [req.params.id])).rows[0] || null;
  const reqs = (await query(`SELECT id, number, title, amount, status, sent_at, created_at FROM crm_draw_requests WHERE deal_id = $1 ORDER BY number DESC`, [req.params.id])).rows;
  res.json({ contract: s.contract, requested: s.requested, items: s.items, watch: w, requests: reqs });
}));
router.post('/api/crm/deals/:id/draw-schedule/read', requireAuth, wrap('Couldn’t read the contract', async (req, res) => {
  if (!UUID.test(req.params.id) || !(await query(`SELECT 1 FROM crm_deals WHERE id = $1 AND tenant_id = $2`, [req.params.id, req.tenantId])).rows.length) return res.status(404).json({ error: { message: 'Not found.' } });
  res.json(await DRQ.readSchedule({ tenantId: req.tenantId, dealId: req.params.id, force: !!(req.body && req.body.force) }));
}));
router.post('/api/crm/deals/:id/draw-requests', requireAuth, wrap('Couldn’t draft it', async (req, res) => {
  if (!UUID.test(req.params.id) || !(await query(`SELECT 1 FROM crm_deals WHERE id = $1 AND tenant_id = $2`, [req.params.id, req.tenantId])).rows.length) return res.status(404).json({ error: { message: 'Not found.' } });
  const drawId = req.body && UUID.test(String(req.body.drawId || '')) ? req.body.drawId : null;
  const r = await DRQ.draft({ tenantId: req.tenantId, dealId: req.params.id, drawId, reason: 'manual', note: 'Started by hand in Eagle I', userId: req.userId });
  res.json({ ok: true, created: r.created, request: r.request ? { id: r.request.id, number: r.request.number } : null });
}));

module.exports = router;
