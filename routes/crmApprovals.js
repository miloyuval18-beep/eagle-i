// The approval queue (lib/crmApprovals.js): what's waiting, deciding (approve, edit, reject),
// the log of every decision, and who's reminded and when.
const express = require('express');
const approvals = require('../lib/crmApprovals');
const team = require('../lib/crmTeam');
const { requireAuth } = require('../auth');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[approvals]', e.message); } };

// From the reminder email, no sign-in: the page, what's waiting, and Approve / Reject.
const path = require('path');
router.get('/ap/:token', (req, res) => { res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.sendFile(path.join(__dirname, '..', 'public', 'approve.html')); });
router.get('/api/crm-public/approval/:token', wrap('Failed to load', async (req, res) => { res.set('Cache-Control', 'no-store'); res.json(await approvals.linkView(req.params.token)); }));
router.post('/api/crm-public/approval/:token', wrap('That didn’t go through', async (req, res) => {
  const b = req.body || {};
  res.json(await approvals.decideByLink(req.params.token, { decision: b.decision, reason: typeof b.reason === 'string' ? b.reason.slice(0, 1000) : null }));
}));
// "Tell Eagle I what to change": the draft is rewritten and still waits for approval (lib/crmRevise.js).
router.post('/api/crm/approvals/:id/revise', requireAuth, wrap('Eagle I couldn’t change it', async (req, res) => {
  if (req.viewOnly) return res.status(403).json({ error: { message: 'This is view only.' } });
  res.json(await require('../lib/crmRevise').revise({ tenantId: req.tenantId, user: req.crmUser, id: req.params.id, said: (req.body || {}).said }));
}));
router.post('/api/crm-public/approval/:token/revise', wrap('Eagle I couldn’t change it', async (req, res) => res.json(await approvals.reviseByLink(req.params.token, (req.body || {}).said))));
const REV_PAGES = { drq: './crmDrawRequests', wr: './crmWeeklyReports', crew: './crmCrewNotices' };
router.post('/api/crm-public/:page(drq|wr|crew)/:token/revise', wrap('Eagle I couldn’t change it', async (req, res) =>
  res.json(await require('../lib/crmRevise').onPage(REV_PAGES[req.params.page], req.params.token, (req.body || {}).said))));
router.get('/api/crm/approvals', requireAuth, wrap('Failed to load', async (req, res) => res.json(await approvals.pending({ tenantId: req.tenantId, user: req.crmUser, all: req.query.all === '1' }))));
router.get('/api/crm/approvals/log', requireAuth, wrap('Failed to load', async (req, res) => {
  const dealId = /^[0-9a-f-]{36}$/.test(String(req.query.dealId || '')) ? req.query.dealId : null;
  res.json({ items: await approvals.log({ tenantId: req.tenantId, user: req.crmUser, dealId }) });
}));
router.get('/api/crm/approvals/settings', requireAuth, wrap('Failed to load', async (req, res) => res.json({ settings: await approvals.settingsOf(req.tenantId), canEdit: team.can(req.crmUser, 'settings') })));
router.patch('/api/crm/approvals/settings', requireAuth, wrap('Failed to save', async (req, res) => {
  if (!team.can(req.crmUser, 'settings')) return res.status(403).json({ error: { message: team.denyText('settings') } });
  res.json({ settings: await approvals.saveSettings(req.tenantId, req.body || {}) });
}));
router.post('/api/crm/approvals/:id', requireAuth, wrap('Failed to save', async (req, res) => {
  const b = req.body || {};
  if (!['approve', 'reject'].includes(b.decision)) return res.status(400).json({ error: { message: 'Approve or reject.' } });
  res.json({ item: await approvals.decide({ tenantId: req.tenantId, user: req.crmUser, id: req.params.id, decision: b.decision, reason: b.reason,
    edits: b.subject !== undefined || b.text !== undefined ? { subject: b.subject, text: b.text } : null }) });
}));

module.exports = router;
