// Phase 6: the weekly client report. The PM's page (/wr/<key>, no sign-in): read it, change the
// note, approve and send it to the client, or skip this week; and its PDF.
const express = require('express');
const path = require('path');
const WR = require('../lib/crmWeeklyReports');
const { requireAuth } = require('../auth');
const { query } = require('../db');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[weekly reports]', e.message); } };
const hits = new Map();
const tooFast = (key, max = 10) => { const now = Date.now(); const h = (hits.get(key) || []).filter(t => now - t < 60000); h.push(now); hits.set(key, h); if (hits.size > 5000) hits.clear(); return h.length > max; };
const sendPdf = (res, { buf, filename }) => { res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${filename.replace(/[^\w .()#-]/g, '')}"`, 'Cache-Control': 'no-store' }); res.send(buf); };

router.get('/wr/:token', (req, res) => { res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.sendFile(path.join(__dirname, '..', 'public', 'weekly-report.html')); });
router.get('/api/crm-public/wr/:token', wrap('Failed to load', async (req, res) => res.json(await WR.view(req.params.token))));
router.get('/api/crm-public/wr/:token/pdf', wrap('Failed to make the PDF', async (req, res) => {
  const r = await WR.byToken(req.params.token);
  if (!r) return res.status(404).json({ error: { message: 'This link has expired.' } });
  sendPdf(res, await WR.pdfFor(r.id));
}));
router.post('/api/crm-public/wr/:token/decide', wrap('That didn’t go through', async (req, res) => {
  if (tooFast('w' + req.params.token)) return res.status(429).json({ error: { message: 'Slow down a little.' } });
  const b = req.body || {};
  if (!['approve', 'reject'].includes(b.decision)) return res.status(400).json({ error: { message: 'Approve or skip.' } });
  res.json(await WR.decideOnPage(req.params.token, { decision: b.decision, letter: typeof b.letter === 'string' ? b.letter.slice(0, 4000) : null }));
}));

// In the CRM: a week's report as a PDF (from Approvals or the job).
router.get('/api/crm/weekly-reports/:id/pdf', requireAuth, wrap('Failed to make the PDF', async (req, res) => {
  if (!/^[0-9a-f-]{36}$/.test(req.params.id) || !(await query(`SELECT 1 FROM crm_client_reports WHERE id = $1 AND tenant_id = $2`, [req.params.id, req.tenantId])).rows.length) return res.status(404).json({ error: { message: 'Not found.' } });
  sendPdf(res, await WR.pdfFor(req.params.id));
}));

module.exports = router;
