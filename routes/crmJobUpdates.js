// Phase 2: the PM's daily job update page (/u/<key>, no sign-in), the Gantt upload page
// (/g/<key>), and the project window's list of daily updates.
const express = require('express');
const path = require('path');
const updates = require('../lib/crmJobUpdates');
const gantt = require('../lib/crmGantt');
const { requireAuth } = require('../auth');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[job updates]', e.message); } };
const raw = (limit) => (req, res, next) => express.raw({ type: 'application/octet-stream', limit })(req, res, (err) => err ? res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: { message: err.type === 'entity.too.large' ? 'That file is too big.' : 'The upload didn’t come through. Try again.' } }) : next());
const nameOf = (req) => { const v = req.get('X-Filename'); try { return v ? decodeURIComponent(v) : 'file'; } catch (e) { return v || 'file'; } };
// A few uploads and messages a minute per link at most.
const hits = new Map();
const tooFast = (key, max = 30) => { const now = Date.now(); const h = (hits.get(key) || []).filter(t => now - t < 60000); h.push(now); hits.set(key, h); if (hits.size > 5000) hits.clear(); return h.length > max; };

const page = (file) => (req, res) => { res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.sendFile(path.join(__dirname, '..', 'public', file)); };
router.get('/u/:token', page('job-update.html'));
router.get('/g/:token', page('gantt-upload.html'));

router.get('/api/crm-public/update/:token', wrap('Failed to load', async (req, res) => res.json(await updates.open(req.params.token))));
router.post('/api/crm-public/update/:token/message', wrap('Eagle I didn’t answer', async (req, res) => {
  if (tooFast('m' + req.params.token)) return res.status(429).json({ error: { message: 'Slow down a little.' } });
  const b = req.body || {};
  res.json(await updates.message(req.params.token, b.text, { voice: !!b.voice, photoIds: Array.isArray(b.photoIds) ? b.photoIds.filter(x => /^[0-9a-f-]{36}$/.test(String(x))) : [] }));
}));
router.post('/api/crm-public/update/:token/photo', raw('52mb'), wrap('The photo didn’t upload', async (req, res) => {
  if (tooFast('p' + req.params.token, 40)) return res.status(429).json({ error: { message: 'Slow down a little.' } });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: { message: 'Choose a photo.' } });
  const area = (() => { const v = req.get('X-Area'); try { return v ? decodeURIComponent(v) : null; } catch (e) { return v || null; } })();
  res.json(await updates.addPhoto(req.params.token, { filename: nameOf(req), buf: req.body, area }));
}));
router.post('/api/crm-public/update/:token/finish', wrap('Failed to finish', async (req, res) => res.json({ summary: await updates.finishByToken(req.params.token) })));

router.get('/api/crm-public/gantt/:token', wrap('Failed to load', async (req, res) => res.json(await gantt.pageFor(req.params.token))));
router.post('/api/crm-public/gantt/:token', raw('52mb'), wrap('Couldn’t read that file', async (req, res) => {
  if (tooFast('g' + req.params.token, 20)) return res.status(429).json({ error: { message: 'Slow down a little.' } });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: { message: 'Choose a file.' } });
  res.json(await gantt.uploadByToken(req.params.token, { filename: nameOf(req), buf: req.body }));
}));

// The project window: daily updates and the newest Gantt chart.
const jobOf = async (req) => {
  if (!/^[0-9a-f-]{36}$/.test(req.params.id) || !(await require('../lib/crm').getDeal(req.tenantId, req.params.id))) { const e = new Error('Not found.'); e.status = 404; throw e; }
};
router.get('/api/crm/deals/:id/updates', requireAuth, wrap('Failed to load', async (req, res) => {
  await jobOf(req);
  const g = await gantt.latestFor(req.params.id);
  res.json({ updates: await updates.forDeal(req.params.id), gantt: g ? { received: g.received_at, file: g.filename, phases: g.phases, notes: g.notes } : null });
}));

// The job's Gantt chart: the newest version (a PM's file, a change made here, or an approved daily update).
router.get('/api/crm/deals/:id/gantt', requireAuth, wrap('Failed to load the Gantt chart', async (req, res) => {
  await jobOf(req);
  const { query } = require('../db');
  const n = (await query(`SELECT COUNT(*)::int AS n FROM crm_gantts WHERE deal_id = $1`, [req.params.id])).rows[0].n;
  res.json({ gantt: gantt.view(await gantt.latestFor(req.params.id)), versions: n, canEdit: !req.viewOnly });
}));
router.put('/api/crm/deals/:id/gantt', requireAuth, wrap('The Gantt chart didn’t save', async (req, res) => {
  await jobOf(req);
  if (req.viewOnly) return res.status(403).json({ error: { message: 'This is view only.' } });
  const b = req.body || {};
  await gantt.save({ tenantId: req.tenantId, dealId: req.params.id, userId: req.userId, phases: b.phases, notes: b.notes });
  res.json({ gantt: gantt.view(await gantt.latestFor(req.params.id)) });
}));
// Undo: the version before the newest comes back (as a new version, so nothing is lost).
router.post('/api/crm/deals/:id/gantt/undo', requireAuth, wrap('That didn’t undo', async (req, res) => {
  await jobOf(req);
  if (req.viewOnly) return res.status(403).json({ error: { message: 'This is view only.' } });
  const { query } = require('../db');
  const prev = (await query(`SELECT phases FROM crm_gantts WHERE deal_id = $1 ORDER BY received_at DESC, id DESC OFFSET 1 LIMIT 1`, [req.params.id])).rows[0];
  if (!prev) return res.status(409).json({ error: { message: 'There’s no earlier version to go back to.' } });
  await gantt.save({ tenantId: req.tenantId, dealId: req.params.id, userId: req.userId, phases: prev.phases, filename: 'Undone in Eagle I' });
  res.json({ gantt: gantt.view(await gantt.latestFor(req.params.id)) });
}));

module.exports = router;
