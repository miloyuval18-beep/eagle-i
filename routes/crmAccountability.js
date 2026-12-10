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

module.exports = router;
