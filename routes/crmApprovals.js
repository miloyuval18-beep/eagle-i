// The approval queue (lib/crmApprovals.js): what's waiting, deciding (approve, edit, reject),
// the log of every decision, and who's reminded and when.
const express = require('express');
const approvals = require('../lib/crmApprovals');
const team = require('../lib/crmTeam');
const { requireAuth } = require('../auth');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[approvals]', e.message); } };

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
