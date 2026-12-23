// Phase 9, the jobs board for the owner and admins: every active job (signed or under construction)
// with a light. Green: all good. Yellow: needs attention (behind but making it up, a change order
// waiting 3+ days, missed daily updates, an open issue, no client contact in 7+ days, no PM).
// Red: urgent (behind and can't make it up, work on an unsigned change order,
// an issue open over a week, an injury, a failed inspection, a client email unanswered over a day,
// no client contact in 14+ days). Urgent first. Leads and finished jobs aren't on it. The details
// show the specifics.
const { R } = require('./_local');
const assert = require('assert/strict');
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), B = L('crmJobBoard');
const tag = Date.now().toString(36);
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const prevWork = (day, n) => { let d = day, k = 0; while (k < n) { d = addDays(d, -1); if (new Date(d + 'T12:00:00Z').getUTCDay() % 6) k++; } return d; };

(async () => {
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Board Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `brd${tag}.test`;
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Moran Levi'), alex = await add('alex', 'project_manager', 'Alex Cheng');
    // Noon in Houston on a weekday (so "today's update" isn't due yet).
    const now = new Date(); const day = now.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    const job = async (title, stage = 'production', pm = alex) => {
      const d = await crm.createDeal({ tenantId: t, name: `${title} client`, title, userId: levi });
      if (stage !== 'lead') await crm.changeStage({ tenantId: t, dealId: d.id, stage, userId: levi });
      if (pm) await crm.updateDeal({ tenantId: t, dealId: d.id, patch: { pmUserId: pm }, userId: levi });
      return d.id;
    };
    const upd = async (deal, d, status, answers = {}) => query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, answers, summary, completed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [t, deal, alex, d, status, JSON.stringify(answers), JSON.stringify({ headline: `Work on ${d}` }), status === 'done' ? new Date() : null]);
    const email = async (deal, dir, thread, daysAgo, subject = 'Hello') => query(`INSERT INTO crm_emails (tenant_id, message_key, mailbox_email, direction, from_email, to_emails, subject, sent_at, deal_id, thread_id, party, other_email) VALUES ($1, $2, $3, $4, 'x@home.test', '{}', $5, now() - ($6 || ' days')::interval, $7, $8, 'client', 'c@home.test')`,
      [t, `${tag}-${deal}-${thread}-${dir}-${daysAgo}`, `alex@${D}`, dir, subject, String(daysAgo), deal, thread]);
    const talkedToday = async (deal) => upd(deal, prevWork(day, 1), 'done', { ahead_behind: { status: 'on_track' }, client: { talked: true, about: 'tile' } });

    // Green: on track, talked with the client yesterday, nothing open.
    const good = await job('Good job'); await talkedToday(good);
    // Ahead (still green).
    const ahead = await job('Ahead job'); await upd(ahead, prevWork(day, 1), 'done', { ahead_behind: { status: 'ahead' }, client: { talked: true } });
    // Yellow: behind but making it up; a change order 4 days waiting; one missed update; an open issue.
    const yel = await job('Yellow job');
    await upd(yel, prevWork(day, 1), 'done', { ahead_behind: { status: 'behind', days_lost: 2, why: 'rain', can_make_up: true }, client: { talked: true } });
    await upd(yel, prevWork(day, 2), 'sent');
    await query(`INSERT INTO crm_change_orders (tenant_id, deal_id, number, title, status, amount, sent_at) VALUES ($1, $2, $3, 'Extra outlet', 'sent', 450, now() - interval '4 days')`, [t, yel, 9000 + Math.floor(Math.random() * 1000)]);
    await query(`INSERT INTO crm_job_followups (tenant_id, deal_id, kind, text, plan) VALUES ($1, $2, 'issue', 'Window on back order', 'Temp cover')`, [t, yel]);
    // Red: behind and can't make it up; two missed updates; injury; client email unanswered 2 days; work on an unsigned change order.
    const red = await job('Red job');
    await upd(red, prevWork(day, 1), 'done', { ahead_behind: { status: 'behind', days_lost: 5, can_make_up: false, new_finish: addDays(day, 30) }, client: { talked: true } });
    await upd(red, prevWork(day, 2), 'sent'); await upd(red, prevWork(day, 3), 'started');
    await query(`INSERT INTO crm_safety_incidents (tenant_id, deal_id, kind, what, day) VALUES ($1, $2, 'injury', 'Cut hand', $3)`, [t, red, prevWork(day, 1)]);
    await email(red, 'in', 'r1', 2, 'When is the tile going in?');
    await query(`INSERT INTO crm_change_orders (tenant_id, deal_id, number, title, status, amount, sent_at, work_started_at) VALUES ($1, $2, $3, 'Move wall', 'sent', 2000, now() - interval '1 day', now())`, [t, red, 10000 + Math.floor(Math.random() * 1000)]);
    // Red by itself: no contact in 15 days, and a failed inspection.
    const quiet = await job('Quiet job'); await email(quiet, 'out', 'q1', 15);
    await query(`INSERT INTO crm_permits (tenant_id, deal_id, title, status, inspections) VALUES ($1, $2, 'Building permit', 'approved', $3)`, [t, quiet, JSON.stringify([{ i: 0, name: 'Framing inspection', status: 'failed', date: addDays(day, 3) }])]);
    // Signed, not started, no PM: yellow (no PM), but no client-contact rule yet.
    const signed = await job('Signed job', 'signed', null);
    // Not on the board: a lead.
    await job('Just a lead', 'lead', null);

    const b = await B.board(t);
    const by = Object.fromEntries(b.jobs.map(j => [j.title, j]));
    assert.equal(b.counts.total, 6, 'leads are not on it');
    assert.equal(by['Good job'].light, 'green', JSON.stringify(by['Good job'].reasons));
    assert.equal(by['Good job'].schedule.status, 'on_time'); assert.equal(by['Good job'].client.daysSince <= 4, true);
    assert.equal(by['Ahead job'].light, 'green'); assert.equal(by['Ahead job'].schedule.status, 'ahead');
    const y = by['Yellow job'];
    assert.equal(y.light, 'yellow', JSON.stringify(y.reasons));
    for (const re of [/Behind 2 days, making it up \(rain\)/, /Change order #\d+ waiting 4 days for the client/, /Daily update missed/, /1 open issue: Window on back order$/]) assert.ok(y.reasons.some(r => re.test(r.text)), String(re));
    assert.equal(y.changeOrders.waiting, 1); assert.equal(y.reports.missedDaily, 1); assert.equal(y.issues.open, 1);
    const r = by['Red job'];
    assert.equal(r.light, 'red');
    assert.ok(r.reasons.some(x => x.level === 'yellow' && /2 daily updates missed/.test(x.text)), 'missed updates are yellow, never red');
    for (const re of [/Behind 5 days, can’t make it up/, /Injury/, /Client email unanswered for 2 days: “When is the tile going in\?”/, /Work started on change order #\d+ before the client signed/]) assert.ok(r.reasons.some(x => x.level === 'red' && re.test(x.text)), String(re));
    assert.equal(r.reasons[0].level, 'red', 'worst first');
    const q = by['Quiet job'];
    assert.equal(q.light, 'red'); assert.ok(q.reasons.some(x => /No contact with the client in 15 days/.test(x.text))); assert.ok(q.reasons.some(x => /Failed inspection: Framing inspection/.test(x.text)));
    const s = by['Signed job'];
    assert.equal(s.light, 'yellow'); assert.deepEqual(s.reasons.map(x => x.text), ['No PM assigned: no daily updates are asked for']);
    // Urgent first, then attention, then all good.
    const order = b.jobs.map(j => j.light); assert.deepEqual(order, [...order].sort((a, c) => ({ red: 0, yellow: 1, green: 2 }[a] - { red: 0, yellow: 1, green: 2 }[c])));
    assert.deepEqual(b.counts, { red: 2, yellow: 2, green: 2, total: 6 });

    // The details.
    const dt = await B.detail(t, red);
    assert.equal(dt.job.title, 'Red job'); assert.equal(dt.updates.length, 3); assert.ok(dt.changeOrders.some(c => c.workStarted));
    assert.equal(dt.safety[0].kind, 'injury'); assert.equal(dt.emails[0].subject, 'When is the tile going in?');
    await assert.rejects(B.detail(t, '00000000-0000-0000-0000-000000000000'), /isn’t active/);

    // Answering the email and fixing the issue turns the lights.
    await email(red, 'out', 'r1', 0, 'Re: tile');
    assert.ok(!(await B.board(t)).jobs.find(j => j.title === 'Red job').reasons.some(x => /unanswered/.test(x.text)));
    await query(`UPDATE crm_job_followups SET status = 'done' WHERE deal_id = $1`, [yel]);
    assert.ok(!(await B.board(t)).jobs.find(j => j.title === 'Yellow job').reasons.some(x => /open issue/.test(x.text)));

    console.log('JOB BOARD SCENARIO PASSED');
  } catch (e) {
    console.error('JOB BOARD SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
