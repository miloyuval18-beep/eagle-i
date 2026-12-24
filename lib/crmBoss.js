// Eagle I as the boss's right hand: it keeps everyone else on track so nothing is forgotten,
// and helps the boss (the owner, Moran at Levi) see who's behind without chasing anyone himself.
//
//  - Do these now: each person's short list (7 at most), most important first, from their late
//    and due tasks, emails waiting on them, approvals and the rest of Needs you. The rest waits.
//  - Every task has a person and a date: one missing either gets them (the job's PM, else whoever
//    owns the project, else whoever made it, else the boss; due in 2 workdays).
//  - Follow-up chain for late tasks: 1 workday late, the person is reminded ("If it isn't done in 2
//    more workdays, Moran will be told"); 3 workdays late, the boss is told (Needs you and his 5pm
//    report) and the person is told he was. It stops the moment the task is done. The boss's own
//    late tasks aren't reported to anyone: he gets Catch up instead.
//  - Promises checked: a task made from an email promise ("I'll send it Friday") or a deadline closes
//    itself when someone on the team writes back in that conversation.
//  - Keeping in touch: each project stage has how often the client should hear from the team
//    (STAGE_DAYS). Past it, the person gets a task "Get in touch with…", which closes itself once
//    they email the client or note the contact on the project. The clock started when this did.
//  - Photo checks: three or more on one job become one item ("5 photos on … may need a closer look").
//  - Scorecard: every Friday, the boss's 5pm report has each person's week (late tasks, done on time,
//    emails waiting, times he was told, clients not contacted on time), with last week's to compare.
//  - Catch up: one late thing at a time, for anyone with a backlog: done, a new date, someone else, or drop it.
const { query } = require('../db');
const crm = require('./crm');

const TZ = 'America/Chicago';
const LIMIT = 7;
const REMIND_AFTER = 1, TELL_BOSS_AFTER = 3; // workdays late
const STAGE_DAYS = { qualified: 7, site_visit: 7, design_agreement: 3, in_design: 14, proposal: 3, signed: 7, production: 7 };
const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const localDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ });
const niceDay = (d) => new Date(d).toLocaleDateString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' });
const first = (u) => String((u && (u.name || u.email)) || '').split(/[\s@]+/)[0];
const workdaysLate = (due, now) => require('./crmEmailWatch').businessDaysSince(due, now);
function err(message, status = 400) { const e = new Error(message); e.status = status; return e; }

// 5pm Central, `n` workdays after `from`'s day (0: that day, or the next workday if it's a weekend).
function workdaysAhead(from, n) {
  const d = new Date(localDay(from) + 'T12:00:00Z');
  let left = n;
  const weekend = () => [0, 6].includes(d.getUTCDay());
  while (weekend()) d.setUTCDate(d.getUTCDate() + 1);
  while (left > 0) { d.setUTCDate(d.getUTCDate() + 1); if (!weekend()) left--; }
  return require('./outreachQueue').zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 17, 0);
}

// The boss: the company's owner (not a login kept out of team features), the first one if several.
async function bossOf(tenantId) {
  return (await query(`SELECT id, email, name, role FROM users WHERE tenant_id = $1 AND role = 'owner' AND disabled_at IS NULL AND NOT checkin_excluded ORDER BY created_at LIMIT 1`, [tenantId])).rows[0] || null;
}
async function tenants(tenantId = null) {
  return (await query(`SELECT id FROM tenants WHERE 'crm' = ANY(products) AND ($1::uuid IS NULL OR id = $1)`, [tenantId])).rows.map(r => r.id);
}
// Once per key: true the first time.
async function once(tenantId, key, step, userId = null) {
  return (await query(`INSERT INTO crm_boss_steps (tenant_id, item_key, step, user_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING step`, [tenantId, key, step, userId])).rowCount > 0;
}

// ---------- every task has a person and a date ----------
async function fillTasks(tenantId, now = new Date()) {
  const boss = await bossOf(tenantId);
  const rows = (await query(`SELECT t.id, t.due_at, t.assignee_user_id, t.created_by, d.pm_user_id, d.owner_user_id,
      (SELECT id FROM users c WHERE c.id = t.created_by AND c.disabled_at IS NULL AND NOT c.checkin_excluded) AS maker
    FROM crm_tasks t LEFT JOIN crm_deals d ON d.id = t.deal_id
    WHERE t.tenant_id = $1 AND t.done_at IS NULL AND (t.due_at IS NULL OR t.assignee_user_id IS NULL) LIMIT 500`, [tenantId])).rows;
  let n = 0;
  for (const t of rows) {
    const who = t.assignee_user_id || t.pm_user_id || t.owner_user_id || t.maker || (boss && boss.id) || null;
    const due = t.due_at || workdaysAhead(now, 2);
    await query(`UPDATE crm_tasks SET assignee_user_id = $2, due_at = $3 WHERE id = $1`, [t.id, who, due]);
    n++;
  }
  return n;
}

// ---------- promises kept, and clients kept in touch with: closed by what happened ----------
async function closeKept(tenantId) {
  const tasks = require('./crmTasks');
  let n = 0;
  // From an email ("I'll send it Friday", or a deadline they gave): someone wrote back in that conversation.
  const promised = (await query(`SELECT t.id, t.title, t.deal_id, e.sent_at, th.counterpart_name, th.counterpart_email FROM crm_tasks t
      JOIN crm_mail_threads th ON th.id = CASE WHEN t.auto_key ~ '^mw:[0-9]{1,18}:' THEN split_part(t.auto_key, ':', 2)::bigint END
      JOIN LATERAL (SELECT sent_at FROM crm_emails e WHERE e.tenant_id = t.tenant_id AND e.thread_id = th.thread_id AND e.direction = 'out' AND e.sent_at > t.created_at ORDER BY e.sent_at LIMIT 1) e ON true
    WHERE t.tenant_id = $1 AND t.done_at IS NULL LIMIT 200`, [tenantId])).rows;
  for (const t of promised) {
    await tasks.updateTask({ tenantId, id: t.id, patch: { done: true } });
    if (t.deal_id) await crm.logActivity({ tenantId, dealId: t.deal_id, kind: 'system', actor: 'eagle_i', body: `Eagle I marked “${t.title}” done: the team wrote back to ${t.counterpart_name || t.counterpart_email} on ${niceDay(t.sent_at)}.` });
    n++;
  }
  // "Get in touch with…": they did (an email to the client, or a note on the project) after the task was made.
  const touched = (await query(`SELECT t.id, t.title, t.deal_id FROM crm_tasks t WHERE t.tenant_id = $1 AND t.done_at IS NULL AND t.auto_key LIKE 'touch:%'
      AND (EXISTS (SELECT 1 FROM crm_emails e WHERE e.tenant_id = t.tenant_id AND e.deal_id = t.deal_id AND e.direction = 'out' AND e.party = 'client' AND e.sent_at > t.created_at)
        OR EXISTS (SELECT 1 FROM crm_activities a WHERE a.tenant_id = t.tenant_id AND a.deal_id = t.deal_id AND a.actor = 'owner' AND a.kind IN ('note', 'email', 'call') AND a.created_at > t.created_at)) LIMIT 200`, [tenantId])).rows;
  for (const t of touched) { await tasks.updateTask({ tenantId, id: t.id, patch: { done: true } }); n++; }
  return n;
}
// When the client last heard from the team: an email to them, or a note, call or email logged by a person.
async function lastContacts(tenantId, dealIds) {
  if (!dealIds.length) return {};
  const rows = (await query(`SELECT d.id, GREATEST(
      (SELECT max(sent_at) FROM crm_emails e WHERE e.tenant_id = d.tenant_id AND e.deal_id = d.id AND e.direction = 'out' AND e.party = 'client'),
      (SELECT max(created_at) FROM crm_activities a WHERE a.tenant_id = d.tenant_id AND a.deal_id = d.id AND a.actor = 'owner' AND a.kind IN ('note', 'email', 'call')),
      d.stage_entered_at) AS at FROM crm_deals d WHERE d.tenant_id = $1 AND d.id = ANY($2::uuid[])`, [tenantId, dealIds])).rows;
  return Object.fromEntries(rows.map(r => [r.id, r.at]));
}
async function keepInTouch(tenantId, now = new Date()) {
  // The clock starts when this was switched on, so it doesn't open with a pile of old ones.
  await query(`INSERT INTO app_flags (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [`boss_touch_start:${tenantId}`, JSON.stringify({ at: now.toISOString() })]);
  const start = new Date((await query(`SELECT value->>'at' AS at FROM app_flags WHERE key = $1`, [`boss_touch_start:${tenantId}`])).rows[0].at || now);
  const deals = (await query(`SELECT d.id, d.title, d.stage, d.pm_user_id, d.owner_user_id, c.name AS contact FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id
    WHERE d.tenant_id = $1 AND d.stage = ANY($2)`, [tenantId, Object.keys(STAGE_DAYS)])).rows;
  const last = await lastContacts(tenantId, deals.map(d => d.id));
  const boss = await bossOf(tenantId);
  let made = 0;
  for (const d of deals) {
    const at = new Date(Math.max(new Date(last[d.id] || 0).getTime(), start.getTime()));
    const days = Math.floor((now - at) / 86400000);
    if (days < STAGE_DAYS[d.stage]) continue;
    const job = ['signed', 'production'].includes(d.stage);
    const who = (job ? d.pm_user_id || d.owner_user_id : d.owner_user_id || d.pm_user_id) || (boss && boss.id);
    const name = clip(d.contact || d.title, 80);
    const t = await require('./crmTasks').createTask({ tenantId, dealId: d.id, assigneeUserId: who, source: 'auto', autoKey: `touch:${d.id}:${localDay(at)}`,
      title: `Get in touch with ${name} (${crm.stageLabel(d.stage).toLowerCase()}): ${days} days since they last heard from us`, dueAt: workdaysAhead(now, 0) }).catch(() => null);
    if (t) made++;
  }
  return made;
}

// ---------- the follow-up chain for late tasks ----------
async function chase(tenantId, { now = new Date(), appUrl = require('./appUrl').appUrl() } = {}) {
  const TM = require('./crmTeamMail');
  const boss = await bossOf(tenantId);
  const out = { reminded: 0, told: 0 };
  // Done or gone: off the boss's list.
  await query(`UPDATE crm_inbox i SET status = 'done', resolved_at = now() WHERE i.tenant_id = $1 AND i.kind = 'boss_late' AND i.status = 'open'
    AND NOT EXISTS (SELECT 1 FROM crm_tasks t WHERE t.id::text = split_part(i.dedupe_key, ':', 3) AND t.done_at IS NULL)`, [tenantId]);
  if (!boss) return out;
  // Late from when this was switched on: what was already late isn't all reported to the boss on day one.
  await query(`INSERT INTO app_flags (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [`boss_chase_start:${tenantId}`, JSON.stringify({ at: now.toISOString() })]);
  const start = new Date((await query(`SELECT value->>'at' AS at FROM app_flags WHERE key = $1`, [`boss_chase_start:${tenantId}`])).rows[0].at || now);
  const late = (await query(`SELECT t.id, t.title, t.due_at, t.deal_id, d.title AS deal, u.id AS uid, u.email, u.name FROM crm_tasks t
      JOIN users u ON u.id = t.assignee_user_id LEFT JOIN crm_deals d ON d.id = t.deal_id
    WHERE t.tenant_id = $1 AND t.done_at IS NULL AND t.due_at < $2 AND u.disabled_at IS NULL AND NOT u.checkin_excluded AND u.id <> $3
      AND (d.id IS NULL OR d.stage <> 'lost') ORDER BY t.due_at LIMIT 300`, [tenantId, now, boss.id])).rows;
  const bossName = first(boss) || 'the owner';
  for (const t of late) {
    const n = workdaysLate(new Date(Math.max(new Date(t.due_at).getTime(), start.getTime())), now);
    const what = `${t.title}${t.deal ? ` (${t.deal})` : ''}`;
    if (n >= REMIND_AFTER && await once(tenantId, `task:${t.id}`, 1, t.uid)) {
      await TM.later({ tenantId, to: t.email, kind: 'other', dealId: t.deal_id, ref: `boss:task:${t.id}:1`, link: `${appUrl}/crm/app#needs`,
        subject: `Still not done: ${clip(what, 150)}`,
        text: `This was due ${niceDay(t.due_at)}. Tap Done in Eagle I once it's done, or give it a new date if it has to wait.\nIf it's still open in ${TELL_BOSS_AFTER - REMIND_AFTER} more workdays, ${bossName} will be told.` });
      out.reminded++;
    }
    if (n >= TELL_BOSS_AFTER && await once(tenantId, `task:${t.id}`, 2, t.uid)) {
      await crm.addInboxItem({ tenantId, dealId: t.deal_id, kind: 'boss_late', dedupeKey: `boss:task:${t.id}`,
        title: `${first(t)} is ${n} workdays late: ${clip(t.title, 120)}`, detail: `${t.deal ? t.deal + '. ' : ''}It was due ${niceDay(t.due_at)} and ${first(t)} was reminded. Tap “Nudge them” to ask again, or leave it: it goes away when it's done.` });
      await TM.later({ tenantId, to: boss.email, kind: 'other', dealId: t.deal_id, ref: `boss:told:${t.id}`, link: `${appUrl}/crm/app#home`,
        subject: `${t.name || t.email} is ${n} workdays late: ${clip(what, 120)}`, text: `Due ${niceDay(t.due_at)}. They were reminded a workday after it was due. It's on your list in Eagle I until it's done.` });
      await TM.later({ tenantId, to: t.email, kind: 'other', dealId: t.deal_id, ref: `boss:task:${t.id}:2`, link: `${appUrl}/crm/app#needs`,
        subject: `${bossName} was told: ${clip(what, 140)}`, text: `It was due ${niceDay(t.due_at)}. Mark it done in Eagle I when it is, or give it a new date.` });
      out.told++;
    }
  }
  return out;
}
// The boss asks again, now (an email straight away).
async function nudge({ tenantId, taskId, by }) {
  const t = (await query(`SELECT t.id, t.title, t.due_at, t.deal_id, d.title AS deal, u.email, u.name FROM crm_tasks t JOIN users u ON u.id = t.assignee_user_id LEFT JOIN crm_deals d ON d.id = t.deal_id
    WHERE t.id::text = $1 AND t.tenant_id = $2 AND t.done_at IS NULL`, [String(taskId), tenantId])).rows[0];
  if (!t) throw err('That one is already done or gone.', 404);
  const who = (await query(`SELECT name, email FROM users WHERE id = $1`, [by])).rows[0];
  await require('./crmTeamMail').later({ tenantId, to: t.email, urgent: true, kind: 'other', dealId: t.deal_id, ref: `boss:nudge:${t.id}:${Date.now()}`, link: `${require('./appUrl').appUrl()}/crm/app#needs`,
    subject: `${first(who) || 'The owner'} asks: please finish “${clip(t.title, 120)}”`, text: `${t.deal ? t.deal + '. ' : ''}It was due ${niceDay(t.due_at)}. Tap Done in Eagle I once it's done, or give it a new date.` });
  await require('./crmTeamMail').processEndOfDay({ tenantId }).catch(() => {});
  return { ok: true, to: t.name || t.email };
}

// ---------- photo checks: many on one job become one ----------
async function groupPhotoChecks(tenantId) {
  const groups = (await query(`SELECT i.deal_id, d.title AS job, count(*)::int AS n, array_agg(i.id ORDER BY i.created_at) AS ids, min(i.created_at) AS since
    FROM crm_inbox i JOIN crm_deals d ON d.id = i.deal_id WHERE i.tenant_id = $1 AND i.kind = 'photo_check' AND i.status = 'open' AND i.dedupe_key NOT LIKE 'photocheck:job:%'
    GROUP BY 1, 2`, [tenantId])).rows;
  let merged = 0;
  for (const g of groups) {
    const cur = (await query(`SELECT id, title FROM crm_inbox WHERE tenant_id = $1 AND deal_id = $2 AND kind = 'photo_check' AND status = 'open' AND dedupe_key LIKE 'photocheck:job:%' LIMIT 1`, [tenantId, g.deal_id])).rows[0];
    if (!cur && g.n < 3) continue;
    const before = cur ? Number((/^(\d+) photos/.exec(cur.title) || [])[1] || 1) : 0;
    const total = before + g.n;
    const title = `${total} photos on ${clip(g.job, 80)} may need a closer look`;
    const detail = `Eagle I looked at the job's photos and flagged ${total}. Open the job's files to go through them; tap Done once someone has looked.`;
    if (cur) await query(`UPDATE crm_inbox SET title = $2, detail = $3 WHERE id = $1`, [cur.id, title, detail]);
    else await crm.addInboxItem({ tenantId, dealId: g.deal_id, kind: 'photo_check', dedupeKey: `photocheck:job:${g.deal_id}:${Date.now()}`, title, detail });
    await query(`UPDATE crm_inbox SET status = 'done', resolved_at = now() WHERE id = ANY($1::bigint[])`, [g.ids]);
    merged += g.n;
  }
  return merged;
}

// ---------- Do these now ----------
const KIND_SCORE = { negative_reply: 100, unhappy: 100, waiting_lead: 95, weather: 85, boss_late: 80, approval: 78, email_reply: 75, reply: 75, schedule_risk: 70, change_catch: 65, collect: 65, over_budget: 60, email_followup: 55, stalled: 35, photo_check: 15 };
async function nowList({ tenantId, user, now = new Date(), limit = LIMIT }) {
  const team = require('./crmTeam');
  const scope = await team.projectScope(tenantId, user).catch(() => null);
  const inbox = (await crm.listInbox(tenantId, { now, user })).filter(i => !scope || !i.deal_id || scope.has(i.deal_id));
  const endOfDay = workdaysAhead(now, 0) > now ? workdaysAhead(now, 0) : new Date(now.getTime() + 3600000);
  const tasks = (await query(`SELECT t.id, t.title, t.due_at, t.deal_id, t.auto_key, d.title AS deal FROM crm_tasks t LEFT JOIN crm_deals d ON d.id = t.deal_id
    WHERE t.tenant_id = $1 AND t.done_at IS NULL AND t.assignee_user_id = $2 AND t.due_at <= $3 AND (d.id IS NULL OR d.stage <> 'lost') ORDER BY t.due_at LIMIT 300`, [tenantId, user.id, endOfDay])).rows;
  const items = [];
  for (const t of tasks) {
    const late = t.due_at < now ? workdaysLate(t.due_at, now) : 0;
    items.push({ type: 'task', id: t.id, title: t.title, deal: t.deal, dealId: t.deal_id, why: late ? `${late} workday${late === 1 ? '' : 's'} late` : 'Due today',
      score: (late ? 60 + Math.min(late, 10) * 3 : 50) + (/^touch:/.test(t.auto_key || '') ? 5 : 0), late });
  }
  for (const i of inbox) {
    const days = Math.floor((now - new Date(i.created_at)) / 86400000);
    const taskId = /^boss:task:(.+)$/.exec(i.dedupe_key || '');
    items.push({ type: 'inbox', id: String(i.id), kind: i.kind, title: i.title, deal: i.deal_title, dealId: i.deal_id, detail: clip(i.detail, 300), taskId: taskId ? taskId[1] : null,
      why: days >= 1 ? `Waiting ${days} day${days === 1 ? '' : 's'}` : 'New today', score: (KIND_SCORE[i.kind] || 40) + Math.min(days, 10) });
  }
  items.sort((a, b) => b.score - a.score);
  const lateTasks = tasks.filter(t => t.due_at < now).length;
  return { items: items.slice(0, limit), total: items.length, more: Math.max(0, items.length - limit), lateTasks, catchUp: lateTasks + inbox.filter(i => now - new Date(i.created_at) > 7 * 86400000).length };
}

// ---------- Catch up: one late thing at a time ----------
async function catchUp({ tenantId, user, now = new Date() }) {
  const team = require('./crmTeam');
  const scope = await team.projectScope(tenantId, user).catch(() => null);
  const tasks = (await query(`SELECT t.id, t.title, t.due_at, t.deal_id, d.title AS deal FROM crm_tasks t LEFT JOIN crm_deals d ON d.id = t.deal_id
    WHERE t.tenant_id = $1 AND t.done_at IS NULL AND t.assignee_user_id = $2 AND t.due_at < $3 AND (d.id IS NULL OR d.stage <> 'lost') ORDER BY t.due_at LIMIT 200`, [tenantId, user.id, now])).rows
    .map(t => ({ type: 'task', id: t.id, title: t.title, deal: t.deal, dealId: t.deal_id, why: `Due ${niceDay(t.due_at)}` }));
  const old = (await crm.listInbox(tenantId, { now, user })).filter(i => (!scope || !i.deal_id || scope.has(i.deal_id)) && now - new Date(i.created_at) > 7 * 86400000)
    .map(i => ({ type: 'inbox', id: String(i.id), kind: i.kind, title: i.title, deal: i.deal_title, dealId: i.deal_id, detail: clip(i.detail, 400), why: `Waiting since ${niceDay(i.created_at)}` }));
  return { items: [...tasks, ...old] };
}

// ---------- the scorecard ----------
async function scorecard({ tenantId, now = new Date() }) {
  const boss = await bossOf(tenantId);
  const weekAgo = new Date(now.getTime() - 7 * 86400000);
  const people = (await query(`SELECT id, name, email, role FROM users WHERE tenant_id = $1 AND disabled_at IS NULL AND NOT checkin_excluded AND app IN ('crm', 'both') AND id <> $2 ORDER BY name NULLS LAST, email`,
    [tenantId, boss ? boss.id : '00000000-0000-0000-0000-000000000000'])).rows;
  const rows = [];
  for (const p of people) {
    const [t, m, e, touch] = await Promise.all([
      query(`SELECT count(*) FILTER (WHERE done_at IS NULL AND due_at < $3)::int AS late_now,
          count(*) FILTER (WHERE done_at >= $4 AND (due_at IS NULL OR done_at <= due_at + interval '1 day'))::int AS on_time,
          count(*) FILTER (WHERE done_at >= $4 AND due_at IS NOT NULL AND done_at > due_at + interval '1 day')::int AS done_late
        FROM crm_tasks WHERE tenant_id = $1 AND assignee_user_id = $2`, [tenantId, p.id, now, weekAgo]),
      query(`SELECT count(*)::int AS n FROM crm_mail_threads WHERE tenant_id = $1 AND user_id = $2 AND status = 'open' AND state = 'to_reply' AND last_at < $3::timestamptz - interval '1 day' AND (snooze_until IS NULL OR snooze_until <= $3)`, [tenantId, p.id, now]),
      query(`SELECT (SELECT count(*) FROM crm_boss_steps WHERE tenant_id = $1 AND user_id = $2 AND step = 2 AND at >= $3)::int + (SELECT count(*) FROM crm_mail_threads WHERE tenant_id = $1 AND user_id = $2 AND escalated_at >= $3)::int AS n`, [tenantId, p.id, weekAgo]),
      query(`SELECT count(*)::int AS n FROM crm_tasks WHERE tenant_id = $1 AND assignee_user_id = $2 AND auto_key LIKE 'touch:%' AND done_at IS NULL AND due_at < $3`, [tenantId, p.id, now])
    ]);
    rows.push({ userId: p.id, name: p.name || p.email, lateNow: t.rows[0].late_now, onTime: t.rows[0].on_time, doneLate: t.rows[0].done_late, emailsWaiting: m.rows[0].n, bossTold: e.rows[0].n, notContacted: touch.rows[0].n });
  }
  const prev = (await query(`SELECT DISTINCT ON (user_id) user_id, data FROM crm_boss_scores WHERE tenant_id = $1 AND week < $2 ORDER BY user_id, week DESC`, [tenantId, localDay(now)])).rows;
  const before = Object.fromEntries(prev.map(r => [r.user_id, r.data]));
  return { week: localDay(now), people: rows.map(r => ({ ...r, last: before[r.userId] || null })) };
}
const COLS = [['lateNow', 'Late tasks now', -1], ['onTime', 'Done on time this week', 1], ['doneLate', 'Done late', -1], ['emailsWaiting', 'Emails waiting on them over a day', -1], ['bossTold', 'Times you were told', -1], ['notContacted', 'Clients not contacted on time', -1]];
function scorecardHtml(sc, appUrl) {
  const cell = (r, [k, , good]) => {
    const v = r[k], l = r.last ? r.last[k] : null;
    const arrow = l == null || l === v ? '' : (v - l) * good > 0 ? ' <span style="color:#1a7f37">▲</span>' : ' <span style="color:#c01b1b">▼</span>';
    const bad = good < 0 && v > 0;
    return `<td style="padding:6px 8px;text-align:center;border-bottom:1px solid #e4e7ec;${bad ? 'color:#b42318;font-weight:bold' : ''}">${v}${arrow}${l != null && l !== v ? `<div style="font-size:12px;color:#55636f;font-weight:normal">last week ${l}</div>` : ''}</td>`;
  };
  return `<p style="margin:4px 0 8px">Each person's week. ▲ better than last week, ▼ worse.</p><div style="overflow-x:auto"><table style="border-collapse:collapse;font-size:15px;min-width:520px">
<tr><th style="text-align:left;padding:6px 8px;border-bottom:2px solid #c9a24a">Person</th>${COLS.map(c => `<th style="padding:6px 8px;border-bottom:2px solid #c9a24a;font-size:13px">${c[1]}</th>`).join('')}</tr>
${sc.people.map(r => `<tr><td style="padding:6px 8px;border-bottom:1px solid #e4e7ec;font-weight:bold">${String(r.name).replace(/[&<>"]/g, '')}</td>${COLS.map(c => cell(r, c)).join('')}</tr>`).join('')}</table></div>
<p style="margin:10px 0 0"><a href="${appUrl}/crm/app#home" style="color:#163a6b">See it in Eagle I</a></p>`;
}
const scorecardText = (sc) => sc.people.map(r => `${r.name}: ${COLS.map(([k, l]) => `${l.toLowerCase()} ${r[k]}${r.last && r.last[k] !== r[k] ? ` (last week ${r.last[k]})` : ''}`).join(', ')}`).join('\n');
// Friday afternoon: into the boss's 5pm report, and kept to compare with next week.
async function weeklyScorecard(tenantId, { now = new Date(), appUrl = require('./appUrl').appUrl() } = {}) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(now).map(x => [x.type, x.value]));
  if (p.weekday !== 'Fri' || +p.hour % 24 < 15 || +p.hour % 24 >= 17) return false;
  const boss = await bossOf(tenantId);
  if (!boss) return false;
  const day = localDay(now);
  if (!(await once(tenantId, `scorecard:${day}`, 1))) return false;
  const sc = await scorecard({ tenantId, now });
  if (!sc.people.length) return false;
  for (const r of sc.people) {
    const { last, ...data } = r;
    await query(`INSERT INTO crm_boss_scores (tenant_id, user_id, week, data) VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, user_id, week) DO UPDATE SET data = EXCLUDED.data`, [tenantId, r.userId, day, JSON.stringify(data)]);
  }
  await require('./crmTeamMail').later({ tenantId, to: boss.email, kind: 'today', subject: 'This week’s team scorecard', text: scorecardText(sc), sectionHtml: scorecardHtml(sc, appUrl), ref: `scorecard:${day}` });
  return true;
}

// ---------- every tick ----------
async function processBoss({ now = new Date(), tenantId = null } = {}) {
  const out = { filled: 0, closed: 0, touch: 0, reminded: 0, told: 0, photos: 0, scorecards: 0 };
  for (const t of await tenants(tenantId)) {
    try {
      out.filled += await fillTasks(t, now);
      out.closed += await closeKept(t);
      out.touch += await keepInTouch(t, now);
      const c = await chase(t, { now });
      out.reminded += c.reminded; out.told += c.told;
      out.photos += await groupPhotoChecks(t);
      if (await weeklyScorecard(t, { now })) out.scorecards++;
    } catch (e) { console.error('[crmBoss] failed:', t, e.message); }
  }
  return out;
}

module.exports = { STAGE_DAYS, LIMIT, workdaysAhead, bossOf, fillTasks, closeKept, keepInTouch, chase, nudge, groupPhotoChecks, nowList, catchUp, scorecard, scorecardHtml, weeklyScorecard, processBoss };
