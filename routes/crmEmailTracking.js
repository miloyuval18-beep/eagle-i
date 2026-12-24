// Email tracking (phase 1): every client email sorted to its job, how often each PM writes to
// each client, the emails still to sort, and whose mailboxes Eagle I can read.
const express = require('express');
const team = require('../lib/crmTeam');
const stats = require('../lib/crmEmailStats');
const sorter = require('../lib/crmEmailSort');
const { query } = require('../db');
const { requireAuth } = require('../auth');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[email tracking]', e.message); } };
// The owner, admins and anyone with company reports see every PM; a PM sees their own jobs.
const seesAll = (u) => ['owner', 'admin'].includes(u.role) || team.can(u, 'reports') && u.role !== 'project_manager';

router.get('/api/crm/email-tracking', requireAuth, wrap('Failed to load', async (req, res) => {
  const o = await stats.overview(req.tenantId, { days: req.query.days });
  if (!seesAll(req.crmUser)) { o.pms = o.pms.filter(p => p.id === req.userId); o.jobs = o.jobs.filter(j => j.pmId === req.userId); }
  res.json({ ...o, all: seesAll(req.crmUser) });
}));
router.get('/api/crm/email-tracking/unsorted', requireAuth, wrap('Failed to load', async (req, res) => res.json({ items: await sorter.unsorted(req.tenantId) })));
router.post('/api/crm/email-tracking/:id/sort', requireAuth, wrap('Failed to sort it', async (req, res) => {
  const b = req.body || {};
  if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: { message: 'Email not found.' } });
  res.json(await sorter.place({ tenantId: req.tenantId, emailId: req.params.id, dealId: b.dealId || null, party: b.party, by: 'person', userId: req.userId }));
}));
router.get('/api/crm/email-tracking/coverage', requireAuth, wrap('Failed to load', async (req, res) => res.json({ people: await stats.coverage(req.tenantId) })));
// Asking someone on the team to connect their Gmail (a person sends it, so it goes out).
router.post('/api/crm/email-tracking/ask/:userId', requireAuth, wrap('Couldn’t send it', async (req, res) => {
  if (!['owner', 'admin'].includes(req.crmUser.role)) return res.status(403).json({ error: { message: 'The owner or an admin can ask.' } });
  const u = (await query(`SELECT id, email, name FROM users WHERE id::text = $1 AND tenant_id = $2 AND disabled_at IS NULL`, [req.params.userId, req.tenantId])).rows[0];
  if (!u) return res.status(404).json({ error: { message: 'Not on the team.' } });
  const who = req.crmUser.name || req.crmUser.email;
  const link = `${require('../lib/appUrl').appUrl() || `${req.protocol}://${req.get('host')}`}/crm/app#connect-gmail`;
  const first = String(u.name || '').split(' ')[0] || 'there';
  await require('../lib/email').sendEmail({ to: u.email, subject: `${who} asked you to connect your email to Eagle I`,
    text: `Hi ${first},\n\n${who} asked you to connect your work email to Eagle I, so every email with a client lands on the right job by itself.\n\nIt takes a minute: open this link, tap “Connect my Gmail”, sign in with your work Google account and tap Allow:\n${link}\n\nEagle I only reads it. It never sends, deletes or changes anything in your email.\n\nThank you`,
    html: `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;line-height:1.55;max-width:560px"><p>Hi ${first},</p><p>${who} asked you to connect your work email to Eagle I, so every email with a client lands on the right job by itself.</p><p>It takes a minute: open the link, tap “Connect my Gmail”, sign in with your work Google account and tap Allow.</p><p><a href="${link}" style="display:inline-block;background:#1f4e79;color:#fff;padding:14px 22px;border-radius:8px;font-weight:700;text-decoration:none">Connect my email</a></p><p style="color:#55636f">Eagle I only reads it. It never sends, deletes or changes anything in your email.</p></div>` });
  await require('../lib/crmAudit').log({ tenantId: req.tenantId, actor: req.crmUser, action: 'ask_gmail', targetId: u.id, targetName: u.name || u.email });
  res.json({ ok: true });
}));
router.get('/api/crm/deals/:id/emails', requireAuth, wrap('Failed to load', async (req, res) => {
  if (!/^[0-9a-f-]{36}$/.test(req.params.id)) return res.status(404).json({ error: { message: 'Not found.' } });
  res.json(await stats.forDeal(req.tenantId, req.params.id));
}));

// The daily report (the 5pm email, kept as a page) and its "Is this right?" questions (lib/crmDayReports.js).
const DR = require('../lib/crmDayReports');
const meOf = (req) => ({ tenantId: req.tenantId, email: req.crmUser.email, userId: req.crmUser.id || req.userId, role: req.crmUser.role });
router.get('/api/crm/day-reports', requireAuth, wrap('Failed to load', async (req, res) => {
  const m = meOf(req);
  res.json({ reports: await DR.list(m), facts: await DR.openFor(m) });
}));
router.get('/api/crm/day-reports/:id', requireAuth, wrap('Failed to load', async (req, res) => {
  const m = meOf(req);
  res.json({ report: await DR.get({ ...m, id: req.params.id }), facts: await DR.openFor(m), reports: await DR.list({ ...m, limit: 14 }) });
}));
router.post('/api/crm/email-facts/:id', requireAuth, wrap('Couldn’t save it', async (req, res) => {
  const b = req.body || {};
  res.json(await DR.decide({ ...meOf(req), id: req.params.id, action: b.action, value: b.value }));
}));

module.exports = router;
