// Eagle I as the boss's right hand (lib/crmBoss.js): each person's "Do these now", Catch up,
// and for the owner and admins the team scorecard and "Nudge them".
const express = require('express');
const B = require('../lib/crmBoss');
const { requireAuth } = require('../auth');

const router = express.Router();
const wrap = (what, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: { message: e.status ? e.message : what } }); if (!e.status) console.error('[boss]', e.message); } };
const me = (req) => ({ ...req.crmUser, id: req.crmUser.id || req.userId });
const lead = (req, res) => { if (['owner', 'admin'].includes(req.crmUser.role)) return true; res.status(403).json({ error: { message: 'Only the owner or an admin can see this.' } }); return false; };

router.get('/api/crm/boss/now', requireAuth, wrap('Failed to load', async (req, res) => {
  const boss = await B.bossOf(req.tenantId);
  res.json({ ...(await B.nowList({ tenantId: req.tenantId, user: me(req) })), boss: !!boss && boss.id === me(req).id, lead: ['owner', 'admin'].includes(req.crmUser.role) }); }));
router.get('/api/crm/boss/catchup', requireAuth, wrap('Failed to load', async (req, res) => res.json(await B.catchUp({ tenantId: req.tenantId, user: me(req) }))));
router.post('/api/crm/boss/nudge/:taskId', requireAuth, wrap('Couldn’t send it', async (req, res) => {
  if (!lead(req, res)) return;
  res.json(await B.nudge({ tenantId: req.tenantId, taskId: req.params.taskId, by: me(req).id }));
}));
router.get('/api/crm/boss/scorecard', requireAuth, wrap('Failed to load', async (req, res) => {
  if (!lead(req, res)) return;
  res.json(await B.scorecard({ tenantId: req.tenantId }));
}));

module.exports = router;
