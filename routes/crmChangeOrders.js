// Phase 4: change orders. The PM's page (/co/<key>, no sign-in), the office's page (/co-office/<key>,
// no sign-in), and the CRM's buttons: start one by talking, mark one invoiced.
const express = require('express');
const path = require('path');
const COS = require('../lib/crmChangeOrders');
const { requireAuth } = require('../auth');
const { query } = require('../db');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[change orders]', e.message); } };
const hits = new Map();
const tooFast = (key, max = 30) => { const now = Date.now(); const h = (hits.get(key) || []).filter(t => now - t < 60000); h.push(now); hits.set(key, h); if (hits.size > 5000) hits.clear(); return h.length > max; };
const page = (file) => (req, res) => { res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.sendFile(path.join(__dirname, '..', 'public', file)); };
const sendPdf = (res, { buf, filename }) => { res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${filename.replace(/[^\w .()#-]/g, '')}"`, 'Cache-Control': 'no-store' }); res.send(buf); };

router.get('/co/:token', page('change-order.html'));
router.get('/co-office/:token', page('co-office.html'));

// The PM's change order conversation.
router.get('/api/crm-public/co/:token', wrap('Failed to load', async (req, res) => res.json(await COS.open(req.params.token))));
router.post('/api/crm-public/co/:token/message', wrap('Eagle I didn’t answer', async (req, res) => {
  if (tooFast('c' + req.params.token)) return res.status(429).json({ error: { message: 'Slow down a little.' } });
  const b = req.body || {};
  res.json(await COS.message(req.params.token, b.text, { voice: !!b.voice }));
}));
router.post('/api/crm-public/co/:token/decide', wrap('That didn’t go through', async (req, res) => {
  const b = req.body || {};
  if (!['change_order', 'quote'].includes(b.what) || !['approve', 'reject'].includes(b.decision)) return res.status(400).json({ error: { message: 'Approve or reject.' } });
  if (b.what === 'quote' && !/^[0-9a-f-]{36}$/.test(String(b.id || ''))) return res.status(400).json({ error: { message: 'Which quote?' } });
  res.json(await COS.decideOnPage(req.params.token, { what: b.what, id: b.id || null, decision: b.decision, reason: b.reason || null }));
}));
router.get('/api/crm-public/co/:token/pdf', wrap('Failed to make the PDF', async (req, res) => {
  const s = await COS.byToken(req.params.token);
  if (!s || !s.change_order_id) return res.status(404).json({ error: { message: 'Not filled in yet.' } });
  sendPdf(res, await COS.pdfFor(s.change_order_id));
}));

// The office: see it, open the PDF, mark it invoiced.
router.get('/api/crm-public/co-office/:token', wrap('Failed to load', async (req, res) => res.json(await COS.officeView(req.params.token))));
router.get('/api/crm-public/co-office/:token/pdf', wrap('Failed to make the PDF', async (req, res) => {
  const co = await COS.byOfficeToken(req.params.token);
  if (!co) return res.status(404).json({ error: { message: 'Not found.' } });
  sendPdf(res, await COS.pdfFor(co.id));
}));
router.post('/api/crm-public/co-office/:token/invoiced', wrap('That didn’t save', async (req, res) => {
  if (tooFast('o' + req.params.token, 10)) return res.status(429).json({ error: { message: 'Slow down a little.' } });
  const co = await COS.byOfficeToken(req.params.token);
  if (!co) return res.status(404).json({ error: { message: 'This link isn’t right.' } });
  const b = req.body || {};
  await COS.markInvoiced({ coId: co.id, invoiceNo: b.invoiceNo || null, by: b.name || 'the office' });
  res.json(await COS.officeView(req.params.token));
}));

// In the CRM: start one by talking (opens the PM's page), mark one invoiced, open its PDF.
const own = async (req, table, id) => /^[0-9a-f-]{36}$/.test(String(id)) && (await query(`SELECT 1 FROM ${table} WHERE id = $1 AND tenant_id = $2`, [id, req.tenantId])).rows.length > 0;
router.post('/api/crm/deals/:id/co-sessions', requireAuth, wrap('Failed to start the change order', async (req, res) => {
  if (!(await own(req, 'crm_deals', req.params.id))) return res.status(404).json({ error: { message: 'Not found.' } });
  const b = req.body || {};
  const r = await COS.startSession({ tenantId: req.tenantId, dealId: req.params.id, userId: req.userId, seed: { title: b.title, description: b.description } });
  res.json({ link: r.link });
}));
router.post('/api/crm/change-orders/:coId/invoiced', requireAuth, wrap('That didn’t save', async (req, res) => {
  if (!(await own(req, 'crm_change_orders', req.params.coId))) return res.status(404).json({ error: { message: 'Not found.' } });
  const u = (await query(`SELECT COALESCE(name, email) AS n FROM users WHERE id = $1`, [req.userId])).rows[0];
  res.json(await COS.markInvoiced({ coId: req.params.coId, invoiceNo: (req.body || {}).invoiceNo || null, by: u && u.n }));
}));
router.get('/api/crm/change-orders/:coId/pdf', requireAuth, wrap('Failed to make the PDF', async (req, res) => {
  if (!(await own(req, 'crm_change_orders', req.params.coId))) return res.status(404).json({ error: { message: 'Not found.' } });
  sendPdf(res, await COS.pdfFor(req.params.coId));
}));

module.exports = router;
