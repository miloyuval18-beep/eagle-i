// Eagle I as the boss's right hand (lib/crmBoss.js): every task gets a person and a date; late tasks
// are chased (the person after 1 workday, the owner after 3, once each, never about the owner himself);
// promises close themselves once the team writes back; clients not contacted on time get a task that
// closes when they are; photo checks group per job; "Do these now" is short and ranked; Catch up lists
// the backlog; the Friday scorecard goes into the owner's report.
const { R, endOfDay } = require('./_local');
const assert = require('assert/strict');
const sent = [];
const realEmail = require(R + '/lib/email');
require.cache[require.resolve(R + '/lib/email')].exports = { ...realEmail, sendEmail: async (m) => { sent.push(m); return { id: 'e' + sent.length }; } };
const { query, pool } = require(R + '/db');
const B = require(R + '/lib/crmBoss');
const tag = Date.now().toString(36);
const DAY = 86400000;

(async () => {
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Boss Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const add = async (local, name, role, extra = '') => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app${extra ? ', checkin_excluded' : ''}) VALUES ($1, $2, 'x', $3, $4, 'crm'${extra ? ', true' : ''}) RETURNING *`, [t, `${local}@b${tag}.test`, name, role])).rows[0];
    const it = await add('it', 'IT login', 'owner', 'x');
    const boss = await add('moran', 'Moran Levi', 'owner'), pm = await add('josh', 'Joshua Hill', 'project_manager'), office = await add('maria', 'Maria Diaz', 'member');
    assert.equal((await B.bossOf(t)).id, boss.id, 'the boss is the owner, not the login kept out');
    const c = (await query(`INSERT INTO crm_contacts (tenant_id, name, email) VALUES ($1, 'Ana Ruiz', 'ana@home.test') RETURNING id`, [t])).rows[0];
    const deal = (await query(`INSERT INTO crm_deals (tenant_id, contact_id, title, stage, value, pm_user_id, owner_user_id) VALUES ($1, $2, 'Ruiz kitchen', 'production', 90000, $3, $4) RETURNING id`, [t, c.id, pm.id, boss.id])).rows[0];
    const task = async (title, f = {}) => (await query(`INSERT INTO crm_tasks (tenant_id, deal_id, title, due_at, assignee_user_id, created_by, auto_key, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, now())) RETURNING *`,
      [t, f.deal === null ? null : deal.id, title, f.due || null, f.who === undefined ? null : f.who, f.by || null, f.key || null, f.created || null])).rows[0];
    const get = async (id) => (await query('SELECT * FROM crm_tasks WHERE id = $1', [id])).rows[0];

    // Monday 10am Central. The chase clock starts a week earlier, as if switched on then.
    const mon = new Date('2026-12-14T16:00:00Z');
    await query(`INSERT INTO app_flags (key, value) VALUES ($1, $2), ($3, $2)`, [`boss_chase_start:${t}`, JSON.stringify({ at: '2026-12-01T00:00:00Z' }), `boss_touch_start:${t}`]);

    // 1. Every task has a person and a date: the job's PM, else the creator; due in 2 workdays (Wednesday 5pm).
    const a = await task('Order the tile'), b = await task('Call the city', { deal: null, by: office.id }), n = await task('Nothing known', { deal: null });
    assert.equal(await B.fillTasks(t, mon), 3);
    assert.equal((await get(a.id)).assignee_user_id, pm.id, 'the job’s PM');
    assert.equal((await get(b.id)).assignee_user_id, office.id, 'whoever made it');
    assert.equal((await get(n.id)).assignee_user_id, boss.id, 'else the boss');
    assert.equal((await get(a.id)).due_at.toISOString(), '2026-12-16T23:00:00.000Z', 'Wednesday 5pm');

    // 2. The chase: Joshua's task due last Wednesday (3 workdays late on Monday), Maria's due Friday (1 late), Moran's own (never reported).
    const late3 = await task('Send the framing schedule', { who: pm.id, due: new Date('2026-12-09T23:00:00Z') });
    const late1 = await task('Book the inspection', { who: office.id, due: new Date('2026-12-11T23:00:00Z'), deal: null });
    await task('Sign the bank papers', { who: boss.id, due: new Date('2026-12-01T23:00:00Z'), deal: null });
    await task('Old IT thing', { who: it.id, due: new Date('2026-12-01T23:00:00Z'), deal: null });
    let r = await B.chase(t, { now: mon, appUrl: 'https://x.test' });
    assert.deepEqual(r, { reminded: 2, told: 1 }, 'Josh and Maria reminded, Moran told about Josh only');
    r = await B.chase(t, { now: mon, appUrl: 'https://x.test' });
    assert.deepEqual(r, { reminded: 0, told: 0 }, 'once each');
    const told = (await query(`SELECT * FROM crm_inbox WHERE tenant_id = $1 AND kind = 'boss_late' AND status = 'open'`, [t])).rows;
    assert.equal(told.length, 1); assert.match(told[0].title, /Joshua is 3 workdays late: Send the framing schedule/);
    const crm = require(R + '/lib/crm');
    const seen = async (u) => (await crm.listInbox(t, { now: mon, user: u })).filter(i => i.kind === 'boss_late').length;
    assert.equal(await seen(boss), 1, 'the owner sees it'); assert.equal(await seen(pm), 0, 'not the PM');
    const held = (await query(`SELECT to_email, subject FROM crm_team_mail WHERE tenant_id = $1 ORDER BY id`, [t]).catch(() => ({ rows: [] }))).rows;
    sent.length = 0;
    await endOfDay(t);
    const toJosh = sent.find(m => m.to === pm.email), toBoss = sent.find(m => m.to === boss.email);
    assert.ok(toJosh && toBoss, 'both get it in their 5pm email' + JSON.stringify(held));
    // Done: off the owner's list on the next run.
    await require(R + '/lib/crmTasks').updateTask({ tenantId: t, id: late3.id, patch: { done: true } });
    await B.chase(t, { now: mon });
    assert.equal(await seen(boss), 0, 'gone once it’s done');

    // 3. Do these now: ranked, short; Catch up: the backlog, one at a time.
    for (let i = 0; i < 9; i++) await task('Thing ' + i, { who: office.id, due: new Date(mon.getTime() - (i + 1) * DAY), deal: null });
    const now = await B.nowList({ tenantId: t, user: { ...office, role: 'member' }, now: mon });
    assert.equal(now.items.length, 7, 'seven at most'); assert.ok(now.more >= 3);
    assert.equal(now.items[0].title, 'Thing 8', 'the latest first');
    const cu = await B.catchUp({ tenantId: t, user: { ...office, role: 'member' }, now: mon });
    assert.equal(cu.items.filter(x => x.type === 'task').length, 10);

    // 4. Promises: a task made from an email closes itself once the team writes back in that conversation.
    const th = (await query(`INSERT INTO crm_mail_threads (tenant_id, mailbox_email, user_id, thread_id, counterpart_email, counterpart_name, subject, last_dir, last_at, state, status, deal_id)
      VALUES ($1, $2, $3, $4, 'ana@home.test', 'Ana Ruiz', 'Tile', 'in', now(), 'to_reply', 'open', $5) RETURNING id`, [t, pm.email, pm.id, 'g' + tag, deal.id])).rows[0];
    const p = await task('Send Ana the tile options', { who: pm.id, due: new Date(mon.getTime() + DAY), key: `mw:${th.id}:2026-12-15`, created: new Date(mon.getTime() - DAY) });
    assert.equal(await B.closeKept(t), 0, 'not yet');
    await query(`INSERT INTO crm_emails (tenant_id, message_key, mailbox_email, direction, from_email, to_emails, subject, sent_at, thread_id, deal_id, party) VALUES ($1, $2, $3, 'out', $3, '{ana@home.test}', 'Re: Tile', now(), $4, $5, 'client')`, [t, 'k' + tag, pm.email, 'g' + tag, deal.id]);
    assert.ok(await B.closeKept(t) >= 1);
    assert.ok((await get(p.id)).done_at, 'closed by Eagle I');

    // 5. Keeping in touch: the clock started Dec 1; Josh just emailed Ana, so this job is fine. A proposal not touched for 3+ days gets a task.
    const c2 = (await query(`INSERT INTO crm_contacts (tenant_id, name, email) VALUES ($1, 'Ben Ortiz', 'ben@home.test') RETURNING id`, [t])).rows[0];
    const prop = (await query(`INSERT INTO crm_deals (tenant_id, contact_id, title, stage, owner_user_id, stage_entered_at) VALUES ($1, $2, 'Ortiz addition', 'proposal', $3, now() - interval '10 days') RETURNING id`, [t, c2.id, boss.id])).rows[0];
    assert.equal(await B.keepInTouch(t, new Date()), 1, 'only the proposal');
    assert.equal(await B.keepInTouch(t, new Date()), 0, 'once');
    const tt = (await query(`SELECT * FROM crm_tasks WHERE tenant_id = $1 AND auto_key LIKE 'touch:%'`, [t])).rows[0];
    assert.equal(tt.assignee_user_id, boss.id); assert.match(tt.title, /Get in touch with Ben Ortiz \(proposal/);
    await query(`INSERT INTO crm_activities (tenant_id, deal_id, kind, actor, body, created_at) VALUES ($1, $2, 'note', 'owner', 'Called Ben', now() + interval '1 second')`, [t, prop.id]);
    await B.closeKept(t);
    assert.ok((await get(tt.id)).done_at, 'closed once they were in touch');

    // 6. Photo checks: three or more on a job become one item, and later ones join it.
    for (let i = 0; i < 4; i++) await crm.addInboxItem({ tenantId: t, dealId: deal.id, kind: 'photo_check', dedupeKey: `photocheck:f${i}${tag}`, title: 'A photo' });
    assert.equal(await B.groupPhotoChecks(t), 4);
    let ph = (await query(`SELECT title FROM crm_inbox WHERE tenant_id = $1 AND kind = 'photo_check' AND status = 'open'`, [t])).rows;
    assert.equal(ph.length, 1); assert.match(ph[0].title, /^4 photos on Ruiz kitchen/);
    await crm.addInboxItem({ tenantId: t, dealId: deal.id, kind: 'photo_check', dedupeKey: `photocheck:f9${tag}`, title: 'A photo' });
    await B.groupPhotoChecks(t);
    ph = (await query(`SELECT title FROM crm_inbox WHERE tenant_id = $1 AND kind = 'photo_check' AND status = 'open'`, [t])).rows;
    assert.equal(ph.length, 1); assert.match(ph[0].title, /^5 photos/);

    // 7. The scorecard: Friday 3–5pm, once, into the owner's report; everyone but the owner and the kept-out login.
    const sc = await B.scorecard({ tenantId: t, now: mon });
    assert.deepEqual(sc.people.map(x => x.name).sort(), ['Joshua Hill', 'Maria Diaz']);
    assert.ok(sc.people.find(x => x.name === 'Maria Diaz').lateNow >= 10);
    const fri = new Date('2026-12-18T21:30:00Z');
    assert.equal(await B.weeklyScorecard(t, { now: new Date('2026-12-18T18:00:00Z') }), false, 'not before 3pm');
    assert.equal(await B.weeklyScorecard(t, { now: fri, appUrl: 'https://x.test' }), true);
    assert.equal(await B.weeklyScorecard(t, { now: fri }), false, 'once');
    assert.equal((await query(`SELECT count(*)::int n FROM crm_boss_scores WHERE tenant_id = $1`, [t])).rows[0].n, 2, 'kept for next week');
    console.log('BOSS SCENARIO PASSED');
  } catch (e) {
    console.error('BOSS SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
