// Phase 7: accountability. The PM ledger read back, for the owner and admins only: a quarter's
// counts per PM (?quarter=2026-Q4, or ?from=&to=), and every row as a spreadsheet (CSV).
// The grade itself is worked out later from these.
const express = require('express');
const ACC = require('../lib/crmAccountability');
const { requireAuth } = require('../auth');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[accountability]', e.message); } };
const boss = (req, res, next) => (req.crmUser && ['owner', 'admin'].includes(req.crmUser.role) ? next() : res.status(403).json({ error: { message: 'Only the owner or an admin can see this.' } }));
const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
function period(q) {
  if (day(q.from) && day(q.to)) return { from: q.from, to: q.to, label: `${q.from} to ${q.to}` };
  const p = ACC.quarterOf(q.quarter || ACC.currentQuarter());
  if (!p) { const e = new Error('Use ?quarter=2026-Q4, or ?from=YYYY-MM-DD&to=YYYY-MM-DD.'); e.status = 400; throw e; }
  return p;
}

router.get('/api/crm/accountability', requireAuth, boss, wrap('Failed to load', async (req, res) => {
  const p = period(req.query || {});
  res.json({ period: p.label, ...(await ACC.scorecard({ tenantId: req.tenantId, from: p.from, to: p.to })) });
}));
router.get('/api/crm/accountability/export.csv', requireAuth, boss, wrap('Failed to export', async (req, res) => {
  const p = period(req.query || {});
  const kind = ACC.KINDS.includes(req.query.kind) ? req.query.kind : null;
  const userId = /^[0-9a-f-]{36}$/.test(String(req.query.userId || '')) ? req.query.userId : null;
  const csv = ACC.toCsv(await ACC.rowsFor({ tenantId: req.tenantId, from: p.from, to: p.to, userId, kind }));
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="pm-accountability-${p.label.replace(/\s+/g, '-')}.csv"`, 'Cache-Control': 'no-store' });
  res.send('﻿' + csv);
}));

// Phase 8: sub ratings (everyone in the CRM) and safety incidents (the owner and admins).
router.get('/api/crm/sub-ratings', requireAuth, wrap('Failed to load', async (req, res) => res.json({ subs: await require('../lib/crmJobChecks').subRatings(req.tenantId, { since: day(req.query.since) }) })));
router.get('/api/crm/safety-incidents', requireAuth, boss, wrap('Failed to load', async (req, res) => {
  const { query } = require('../db');
  res.json({ incidents: (await query(`SELECT i.id, i.day, i.kind, i.what, i.who, i.care, i.job_title, i.notified, COALESCE(u.name, u.email) AS reported_by, i.created_at FROM crm_safety_incidents i LEFT JOIN users u ON u.id = i.user_id
    WHERE i.tenant_id = $1 ORDER BY i.created_at DESC LIMIT 500`, [req.tenantId])).rows });
}));

// Phase 9: the jobs board (every active job with a green, yellow or red light), owner and admins.
router.get('/api/crm/leadership-brief', requireAuth, boss, wrap('Failed to load the summary', async (req, res) => {
  const L = require('../lib/crmLeadership');
  res.json({ html: L.render(await L.gather(req.tenantId)).html });
}));
// The owner and admins see every job; anyone else sees the jobs they're the PM on (none: an empty board).
const isBoss = (req) => !!(req.crmUser && ['owner', 'admin'].includes(req.crmUser.role));
router.get('/api/crm/job-board', requireAuth, wrap('Failed to load the jobs', async (req, res) => {
  const b = await require('../lib/crmJobBoard').board(req.tenantId);
  if (isBoss(req)) return res.json({ ...b, all: true });
  const jobs = req.crmUser && req.crmUser.allProjects ? b.jobs : b.jobs.filter(j => req.crmUser && j.pmUserId === req.crmUser.id);
  const count = (l) => jobs.filter(j => j.light === l).length;
  res.json({ day: b.day, counts: { red: count('red'), yellow: count('yellow'), green: count('green'), total: jobs.length }, jobs, all: false });
}));
router.get('/api/crm/job-board/:id', requireAuth, wrap('Failed to load the job', async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).json({ error: { message: 'Not found.' } });
  const d = await require('../lib/crmJobBoard').detail(req.tenantId, req.params.id);
  if (!isBoss(req) && !(req.crmUser && (req.crmUser.allProjects || d.job.pmUserId === req.crmUser.id))) return res.status(404).json({ error: { message: 'Not found.' } });
  res.json(d);
}));

module.exports = router;
