// Phase 7, accountability: the PM ledger is filled from the daily updates (on time by 5pm, late,
// missed, never asked), the weekly client reports (approved before the 4:30 reminder, after it, sent
// by someone else, skipped), client contact (talked or not; client emails answered within a day or
// not; emails sent), follow-through (promises kept by their date, late, overdue; problems resolved
// or open), approvals, Gantt charts and work started on unsigned change orders. A missed update that
// comes in later turns late; running it again changes nothing else; the history stays when the job
// is deleted; the quarter's counts and the spreadsheet read it back.
const { R } = require('./_local');
const assert = require('assert/strict');
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), ACC = L('crmAccountability');
const tag = Date.now().toString(36);
const at = (day, hm) => new Date(`${day}T${hm}:00-06:00`); // Central (standard time)

(async () => {
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Ledger Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `acc${tag}.test`;
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Moran Levi'), sam = await add('admin', 'admin', 'Samantha V.'), alex = await add('alex', 'project_manager', 'Alex Cheng'), josh = await add('josh', 'project_manager', 'Josh Pena');
    const mk = async (title, pm) => { const d = await crm.createDeal({ tenantId: t, name: title + ' client', title, address: `${title} St`, userId: levi }); await crm.updateDeal({ tenantId: t, dealId: d.id, patch: { pmUserId: pm }, userId: levi }); return d; };
    const ruiz = await mk('Ruiz kitchen', alex), hoke = await mk('Hoke bath', josh);
    const now = at('2026-11-20', '20:00'); // a Friday evening in Q4

    // Daily updates (Mon 16th to Thu 19th).
    const ju = async (deal, user, day, status, done, extra = {}) => (await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, sent_at, completed_at, summary, answers, actions) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [t, deal, user, day, status, extra.notSent ? null : at(day, '15:00'), done, JSON.stringify(extra.summary || { headline: 'Work went well.', issues: [] }), JSON.stringify(extra.answers || {}), JSON.stringify(extra.actions || {})])).rows[0].id;
    const onTime = await ju(ruiz.id, alex, '2026-11-16', 'done', at('2026-11-16', '16:10'), { answers: { client: { talked: true, about: 'tile', asked_questions: true, promises: [{ what: 'samples' }] } }, actions: { samantha: ['no plan for the leak'] } });
    const late = await ju(ruiz.id, alex, '2026-11-17', 'done', at('2026-11-17', '18:30'), { answers: { client: { talked: false, last_talk: '2026-11-16' } } });
    const missed = await ju(ruiz.id, alex, '2026-11-18', 'started', null);
    const notAsked = await ju(ruiz.id, alex, '2026-11-19', 'new', null, { notSent: true });
    const early = await ju(hoke.id, josh, '2026-11-16', 'done', at('2026-11-16', '15:40'), { summary: { headline: 'Update ended early.', issues: [] } });

    // Weekly client reports (Friday 13th and 20th).
    const A = L('crmApprovals');
    const wr = async (deal, pm, weekEnd, status, decidedBy, decidedAt, extra = {}) => {
      const a = await A.create({ tenantId: t, dealId: deal, kind: 'report', title: 'Weekly report', payload: {} });
      await query(`UPDATE crm_approvals SET status = $2, decided_by = $3, decided_at = $4 WHERE id = $1`, [a.id, status === 'pending' ? 'pending' : status === 'skipped' ? 'rejected' : 'approved', decidedBy, decidedAt]);
      const mon = new Date(weekEnd + 'T12:00:00Z'); mon.setUTCDate(mon.getUTCDate() - 4);
      return (await query(`INSERT INTO crm_client_reports (tenant_id, deal_id, pm_user_id, week_start, week_end, status, approval_id, reminded_at, escalated_at, sent_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [t, deal, pm, mon.toISOString().slice(0, 10), weekEnd, status, a.id, extra.reminded || null, extra.escalated || null, status === 'sent' ? decidedAt : null])).rows[0].id;
    };
    const wOn = await wr(ruiz.id, alex, '2026-11-13', 'sent', alex, at('2026-11-13', '16:20'));
    const wLate = await wr(ruiz.id, alex, '2026-11-20', 'sent', alex, at('2026-11-20', '16:50'), { reminded: at('2026-11-20', '16:30') });
    const wSam = await wr(hoke.id, josh, '2026-11-13', 'sent', sam, at('2026-11-13', '17:20'), { reminded: at('2026-11-13', '16:30'), escalated: at('2026-11-13', '17:00') });
    const wSkip = await wr(hoke.id, josh, '2026-11-20', 'skipped', josh, at('2026-11-20', '16:10'));

    // Follow-through.
    const fu = async (deal, kind, due, status, closedAt, from) => (await query(`INSERT INTO crm_job_followups (tenant_id, deal_id, kind, text, due_day, status, closed_at, from_update, plan, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [t, deal, kind, `${kind} ${due || ''}`, due, status, closedAt, from, kind === 'issue' && status === 'done' ? 'Plumber Tuesday' : null, at('2026-11-16', '16:00')])).rows[0].id;
    const kept = await fu(ruiz.id, 'promise', '2026-11-18', 'done', at('2026-11-18', '11:00'), onTime);
    const keptLate = await fu(ruiz.id, 'commitment', '2026-11-17', 'done', at('2026-11-19', '11:00'), onTime);
    const broken = await fu(ruiz.id, 'commitment', '2026-11-18', 'open', null, onTime);
    const issueFixed = await fu(ruiz.id, 'issue', null, 'done', at('2026-11-18', '09:00'), onTime);
    const issueOpen = await fu(hoke.id, 'issue', null, 'open', null, early);

    // Client emails: one answered in 2 hours, one never; one sent.
    const em = async (deal, dir, thread, sentAt, user = null) => (await query(`INSERT INTO crm_emails (tenant_id, message_key, mailbox_email, direction, from_email, to_emails, subject, sent_at, deal_id, user_id, thread_id, party, other_email) VALUES ($1, $2, $3, $4, 'x@home.test', '{}', 'Tile?', $5, $6, $7, $8, 'client', 'client@home.test') RETURNING id`,
      [t, `${tag}-${dir}-${sentAt.getTime()}-${thread}`, `alex@${D}`, dir, sentAt, deal, user, thread])).rows[0].id;
    const asked = await em(ruiz.id, 'in', 'th1', at('2026-11-16', '09:00')); await em(ruiz.id, 'out', 'th1', at('2026-11-16', '11:00'), alex);
    const ignored = await em(ruiz.id, 'in', 'th2', at('2026-11-17', '09:00'));

    // An approval answered after the reminder; a Gantt request answered Tuesday 9am; work before a signature.
    const ap = await A.create({ tenantId: t, dealId: ruiz.id, kind: 'email', title: 'Email to client', payload: {} });
    await query(`UPDATE crm_approvals SET created_at = $2, reminded_at = $3, decided_at = $4, decided_by = $5, status = 'approved' WHERE id = $1`, [ap.id, at('2026-11-16', '08:00'), at('2026-11-16', '12:00'), at('2026-11-16', '13:00'), alex]);
    const g = (await query(`INSERT INTO crm_gantt_requests (tenant_id, user_id, week, sent_at, received_at, files) VALUES ($1, $2, '2026-11-16', $3, $4, 2) RETURNING id`, [t, alex, at('2026-11-16', '08:00'), at('2026-11-17', '09:00')])).rows[0].id;
    const co = (await query(`INSERT INTO crm_change_orders (tenant_id, deal_id, number, title, amount, status, work_started_at) VALUES ($1, $2, 101, 'Pot filler', 900, 'sent', $3) RETURNING id`, [t, ruiz.id, at('2026-11-18', '10:00')])).rows[0].id;

    // 1. The first run reads everything.
    const first = await ACC.sync({ now, tenantId: t });
    assert.ok(Object.values(first).every(n => typeof n === 'number'), JSON.stringify(first));
    const row = async (kind, ref) => (await query(`SELECT * FROM crm_pm_ledger WHERE tenant_id = $1 AND kind = $2 AND ref = $3`, [t, kind, String(ref)])).rows[0];
    const out = async (kind, ref) => (await row(kind, ref)).outcome;
    assert.equal(await out('daily_update', onTime), 'on_time');
    const l = await row('daily_update', late); assert.equal(l.outcome, 'late'); assert.equal(l.minutes_late, 90); assert.equal(l.user_name, 'Alex Cheng'); assert.equal(l.job_title, 'Ruiz kitchen');
    assert.equal(await out('daily_update', missed), 'missed'); assert.equal((await row('daily_update', missed)).detail.opened, true);
    assert.equal(await out('daily_update', notAsked), 'not_asked');
    assert.equal((await row('daily_update', early)).detail.ended_early, true);
    assert.equal((await row('daily_update', onTime)).detail.samantha_told, 1);
    assert.equal(await out('client_contact', onTime), 'talked'); assert.equal((await row('client_contact', onTime)).detail.promises, 1);
    assert.equal(await out('client_contact', late), 'no_talk'); assert.equal((await row('client_contact', late)).detail.last_talk, '2026-11-16');
    assert.equal(await out('weekly_report', wOn), 'on_time');
    const wl = await row('weekly_report', wLate); assert.equal(wl.outcome, 'late'); assert.equal(wl.minutes_late, 20); assert.equal(wl.detail.reminded, true);
    const ws = await row('weekly_report', wSam); assert.equal(ws.outcome, 'missed'); assert.equal(ws.detail.decided_by, 'Samantha V.'); assert.equal(ws.detail.samantha_told, true); assert.equal(ws.user_name, 'Josh Pena');
    assert.equal(await out('weekly_report', wSkip), 'skipped');
    assert.equal(await out('commitment', kept), 'on_time'); assert.equal((await row('commitment', keptLate)).detail.days_late, 2); assert.equal(await out('commitment', keptLate), 'late'); assert.equal(await out('commitment', broken), 'missed');
    assert.equal(await out('issue', issueFixed), 'resolved'); assert.equal((await row('issue', issueFixed)).detail.days_open, 2);
    assert.equal(await out('issue', issueOpen), 'open'); assert.equal((await row('issue', issueOpen)).user_name, 'Josh Pena');
    const rp = await row('client_reply', asked); assert.equal(rp.outcome, 'on_time'); assert.equal(rp.minutes_late, 120); assert.equal(rp.detail.replied_by, 'Alex Cheng');
    assert.equal(await out('client_reply', ignored), 'missed');
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM crm_pm_ledger WHERE tenant_id = $1 AND kind = 'client_email_out'`, [t])).rows[0].n, 1);
    const apr = await row('approval', ap.id); assert.equal(apr.outcome, 'late'); assert.equal(apr.minutes_late, 300);
    assert.equal(await out('gantt_chart', g), 'on_time');
    assert.equal(await out('co_work_unsigned', co), 'flagged');

    // 2. Again: nothing changes. The missed update comes in Friday: now it's late.
    const again = await ACC.sync({ now, tenantId: t });
    assert.ok(Object.values(again).every(n => n === 0), JSON.stringify(again));
    await query(`UPDATE crm_job_updates SET status = 'done', completed_at = $2 WHERE id = $1`, [missed, at('2026-11-20', '08:00')]);
    await ACC.sync({ now, tenantId: t });
    const m = await row('daily_update', missed); assert.equal(m.outcome, 'late'); assert.equal(m.minutes_late, 39 * 60, 'Wednesday 5pm to Friday 8am');

    // 3. The job is deleted: its history stays, with the names.
    const before = (await query(`SELECT COUNT(*)::int AS n FROM crm_pm_ledger WHERE tenant_id = $1 AND job_title = 'Hoke bath'`, [t])).rows[0].n;
    await query(`DELETE FROM crm_deals WHERE id = $1`, [hoke.id]);
    await ACC.sync({ now, tenantId: t });
    const kept2 = (await query(`SELECT COUNT(*)::int AS n FROM crm_pm_ledger WHERE tenant_id = $1 AND job_title = 'Hoke bath' AND deal_id IS NULL`, [t])).rows[0].n;
    assert.ok(before > 0); assert.equal(kept2, before);

    // 4. The quarter, read back: counts per PM and the first rates. And the spreadsheet.
    assert.deepEqual(ACC.quarterOf('2026-Q4'), { from: '2026-10-01', to: '2027-01-01', label: '2026 Q4' });
    assert.equal(ACC.currentQuarter(now), '2026-Q4');
    const sc = await ACC.scorecard({ tenantId: t, from: '2026-10-01', to: '2027-01-01' });
    const a = sc.people.find(p => p.name === 'Alex Cheng'), j = sc.people.find(p => p.name === 'Josh Pena');
    assert.deepEqual([a.kinds.daily_update.on_time, a.kinds.daily_update.late, a.kinds.daily_update.not_asked], [1, 2, 1]);
    assert.equal(a.rates.dailyUpdatesOnTime, 33); assert.equal(a.rates.dailyUpdatesIn, 100);
    assert.equal(a.rates.weeklyReportsOnTime, 50); assert.equal(a.rates.commitmentsKept, 33); assert.equal(a.rates.clientEmailsAnsweredInADay, 50); assert.equal(a.rates.talkedWithClient, 50);
    assert.equal(j.kinds.weekly_report.missed, 1); assert.equal(j.kinds.weekly_report.skipped, 1); assert.equal(j.rates.weeklyReportsOnTime, 0);
    assert.ok(!sc.people.some(p => p.name === 'Moran Levi' && p.kinds.daily_update));
    const csv = ACC.toCsv(await ACC.rowsFor({ tenantId: t, from: '2026-10-01', to: '2027-01-01' }));
    assert.match(csv, /^day,pm,job,kind,outcome,due_at,done_at,minutes,detail,ref\n/);
    assert.match(csv, /2026-11-17,Alex Cheng,Ruiz kitchen,daily_update,late,/);
    assert.match(csv, /Hoke bath,weekly_report,missed,/);

    // 5. The hourly run: once an hour.
    const hour = new Date('2031-01-01T10:15:00Z');
    assert.ok(await ACC.processLedger({ now: hour })); assert.equal(await ACC.processLedger({ now: hour }), null);

    console.log('ACCOUNTABILITY SCENARIO PASSED');
  } catch (e) {
    console.error('ACCOUNTABILITY SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    await query(`DELETE FROM app_flags WHERE key = 'pm_ledger:2031-01-01T10'`).catch(() => {});
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
