// How the phases feed each other:
//  - the PM's 3pm daily update shows who tomorrow's who's-working notice lists; the PM's corrections
//    become a changed notice for the PM to approve (the next automatic check doesn't undo it), and a
//    name with no ID card becomes a task for the office;
//  - work on the schedule with no ID card on file: the office gets a task (once per job and trade);
//  - a low client survey: the PM's next daily update asks "did you call them?" (a commitment);
//  - the leadership brief (Mondays 7am to the owner and admins): the jobs board's red and yellow
//    jobs, each PM's week from the ledger, money (draws sent, waiting, expected; change orders
//    waiting), surveys, stuck approvals, ID cards running out; once a Monday; not to the PMs;
//  - the owner's and admins' one 5pm email: "Today on the jobs" (each PM's daily updates in or not,
//    urgent jobs, approvals stuck over a day) with everything else for them that day; urgent things
//    go straight away.
const { R, lastReport } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), W = L('crmWorkers'), CN = L('crmCrewNotices'), G = L('crmJobGuide'), E = L('email'), LB = L('crmLeadership');
const tag = Date.now().toString(36);

const sent = [];
const resend = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  try { sent.push(JSON.parse(b)); } catch (e) { /* not JSON */ }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'em_' + sent.length })); }); });
const to = (addr) => sent.filter(m => [].concat(m.to || []).some(x => String(x).includes(addr)));
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const wd = (day) => new Date(day + 'T12:00:00Z').getUTCDay();

(async () => {
  await new Promise(r => resend.listen(0, r));
  process.env.RESEND_API_KEY = 're_test'; process.env.RESEND_API_BASE = `http://127.0.0.1:${resend.address().port}`;
  const wasPaused = await E.paused();
  await E.setPaused(false);
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Synergy Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `syn${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email) VALUES ($1, $2)`, [t, `office@${D}`]);
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Moran Levi'), alex = await add('alex', 'project_manager', 'Alex Cheng');
    await add('sam', 'admin', 'Samantha Reyes'); const office = await add('office', 'member', 'Maria Vidal');
    const vendor = async (name, trade) => (await query(`INSERT INTO crm_vendors (tenant_id, name, trade) VALUES ($1, $2, $3) RETURNING id`, [t, name, trade])).rows[0].id;
    const ace = await vendor('Ace Plumbing', 'Plumbing');
    const joe = await W.save({ tenantId: t, body: { name: 'Joe Ruiz', kind: 'sub', vendorId: ace, role: 'Plumber', licenses: [{ name: 'Journeyman Plumber', expires: addDays(new Date().toISOString().slice(0, 10), 10) }] } });
    const lee = await W.save({ tenantId: t, body: { name: 'Lee Park', kind: 'crew', trade: 'Carpentry', role: 'Carpenter' } });
    await W.save({ tenantId: t, body: { name: 'Lee Chan', kind: 'crew', trade: 'Carpentry', role: 'Helper' } });

    const client = `ana@${D}`;
    const deal = await crm.createDeal({ tenantId: t, name: 'Ana Ruiz', email: client, title: 'Ruiz home', address: '12 Oak St', userId: levi });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'production', userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: deal.id, patch: { pmUserId: alex }, userId: levi });
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    let day = addDays(today, 1); while (wd(day) !== 1) day = addDays(day, 1); // a Monday
    const tomorrow = addDays(day, 1);
    await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, position, vendor_id) VALUES ($1, $2, 'Rough plumbing', $3, $4, 'todo', 1, $5)`, [t, deal.id, day, addDays(day, 3), ace]);
    await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, position, trade) VALUES ($1, $2, 'Electrical rough-in', $3, $4, 'todo', 2, 'Electrical')`, [t, deal.id, day, addDays(day, 3)]).catch(async () =>
      query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, position) VALUES ($1, $2, 'Electrical rough-in', $3, $4, 'todo', 2)`, [t, deal.id, day, addDays(day, 3)]));

    // 1. The daily update shows tomorrow's notice; the PM's correction makes a changed notice for the PM.
    const upd = (await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, sent_at) VALUES ($1, $2, $3, $4, 'started', now()) RETURNING *`, [t, deal.id, alex, day])).rows[0];
    const plan = await G.buildPlan(upd);
    assert.equal(plan.crewTomorrow.day, tomorrow);
    assert.deepEqual(plan.crewTomorrow.people.map(p => p.name), ['Joe Ruiz']);
    assert.match(G.instructions({ name: 'Alex Cheng' }, { title: 'Ruiz home', client: 'Ana Ruiz', pm: 'Alex Cheng' }, plan, upd), /Eagle I will tell the client who's coming .*: Joe Ruiz \(Plumbing, Ace Plumbing\)/);
    assert.match(G.instructions({ name: 'Alex Cheng' }, { title: 'Ruiz home', client: 'Ana Ruiz', pm: 'Alex Cheng' }, plan, upd), /crew_add:\[/);
    sent.length = 0;
    await query(`UPDATE crm_job_updates SET answers = $2 WHERE id = $1`, [upd.id, JSON.stringify({ tomorrow: { crew_confirmed: 'yes', crew_add: ['Lee Park', 'Bob Stone'], crew_remove: ['Joe'] } })]);
    const acts = await G.submit({ ...upd, answers: { tomorrow: { crew_confirmed: 'yes', crew_add: ['Lee Park', 'Bob Stone'], crew_remove: ['Joe'] } } }, { title: 'Ruiz home', client: 'Ana Ruiz', pm: 'Alex Cheng' }, { next: [] });
    assert.match(acts.crew, /notice for tomorrow was changed \(Lee Park\)/);
    let n = (await query(`SELECT * FROM crm_crew_notices WHERE deal_id = $1 AND day = $2 AND status = 'pending'`, [deal.id, tomorrow])).rows;
    assert.equal(n.length, 1); assert.deepEqual(n[0].worker_ids, [lee.id]); assert.equal(n[0].changes.pmEdited, true);
    assert.equal(to(`alex@${D}`).length, 1, 'the PM gets the notice to approve'); assert.equal(to(client).length, 0, 'nothing to the client yet');
    assert.ok(acts.office.some(x => /add an ID card for Bob Stone/.test(x)), 'unknown name: the office');
    // The noon check doesn't undo the PM's list.
    const dealRow = (await query(`SELECT d.id, d.tenant_id, d.title, d.pm_user_id, c.name AS contact_name, c.email AS contact_email FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id WHERE d.id = $1`, [deal.id])).rows[0];
    assert.equal((await CN.consider({ deal: dealRow, day: tomorrow })).action, 'same');
    assert.deepEqual((await query(`SELECT worker_ids FROM crm_crew_notices WHERE id = $1`, [n[0].id])).rows[0].worker_ids, [lee.id]);
    // "Lee" alone matches two cards: not guessed.
    const r2 = await CN.fromDailyUpdate({ update: upd, day: tomorrow, add: ['Lee'] });
    assert.deepEqual(r2.notFound, ['Lee']);

    // 2. Electrical work has no ID card: the office gets one task for it.
    const gapTask = async () => (await query(`SELECT title, assignee_user_id FROM crm_tasks WHERE tenant_id = $1 AND auto_key LIKE 'crewgap:%'`, [t])).rows;
    const d2 = addDays(tomorrow, 1);
    await query(`UPDATE crm_crew_notices SET status = 'skipped' WHERE deal_id = $1`, [deal.id]);
    await CN.consider({ deal: dealRow, day: d2 });
    let gt = await gapTask();
    assert.equal(gt.length, 1, 'one task for the office'); assert.match(gt[0].title, /^Ruiz home: add ID cards for Electrical rough-in/); assert.equal(gt[0].assignee_user_id, office);
    await query(`UPDATE crm_crew_notices SET status = 'skipped' WHERE deal_id = $1`, [deal.id]);
    await CN.consider({ deal: dealRow, day: addDays(d2, 1) });
    assert.equal((await gapTask()).length, 1, 'not again the next day');

    // 3. A low survey: the PM's next daily update asks about calling the client.
    const SV = L('crmSurveys');
    let tok; await SV.send({ deal: { ...(await crm.getDeal(t, deal.id)), tenant_id: t }, mail: async (m) => { tok = m.text.match(/survey\/([0-9a-f]{48})/)[1]; } });
    await SV.answer(tok, { punctuality: 2, communication: 4, quality: 4 });
    const f = (await query(`SELECT kind, text, due_day FROM crm_job_followups WHERE deal_id = $1 AND text LIKE 'Call Ana Ruiz about their survey%'`, [deal.id])).rows;
    assert.equal(f.length, 1); assert.equal(f[0].kind, 'commitment'); assert.match(f[0].text, /Punctuality 2\/5/);
    const next = new Date(f[0].due_day).toISOString().slice(0, 10);
    const upd2 = (await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, sent_at) VALUES ($1, $2, $3, $4, 'started', now()) RETURNING *`, [t, deal.id, alex, next])).rows[0];
    assert.ok((await G.buildPlan(upd2)).commitments.some(c => /Call Ana Ruiz about their survey/.test(c.task)), 'asked in the daily update');

    // 4. The leadership brief.
    await query(`INSERT INTO crm_draw_requests (tenant_id, deal_id, number, title, amount, status, pm_user_id) VALUES ($1, $2, 2, 'Draw 2: Framing', 60000, 'pending', $3)`, [t, deal.id, alex]);
    const b = await LB.gather(t);
    const { html, text } = LB.render(b, { appUrl: 'https://x.test' });
    assert.ok(b.board.jobs.find(j => j.title === 'Ruiz home').light !== 'green');
    assert.match(text, /JOBS THAT NEED ATTENTION\n- (RED|YELLOW) Ruiz home \(Alex Cheng\): .*survey/);
    assert.match(text, /Waiting for the PM’s approval: Ruiz home #2 \$60,000\.00 \(Alex Cheng\)/);
    assert.match(text, /ID card: Joe Ruiz’s Journeyman Plumber runs out/);
    assert.match(html, /Open the jobs board/);
    const mon = new Date(); mon.setUTCHours(18, 0, 0, 0); while (new Date(mon).toLocaleDateString('en-US', { timeZone: 'America/Chicago', weekday: 'short' }) !== 'Mon') mon.setUTCDate(mon.getUTCDate() + 1);
    mon.setUTCHours(13, 30, 0, 0); // 7:30 or 8:30am Central
    sent.length = 0;
    assert.equal((await LB.processBriefs({ onlyTenantId: t, now: new Date(mon.getTime() + 86400000) })).sent, 0, 'not on a Tuesday');
    assert.equal((await LB.processBriefs({ onlyTenantId: t, now: mon })).sent, 2, 'the owner and the admin');
    assert.deepEqual([to(`levi@${D}`).length, to(`sam@${D}`).length, to(`alex@${D}`).length, to(`office@${D}`).length], [1, 1, 0, 0]);
    assert.match(to(`levi@${D}`)[0].subject, /^This week: \d+ red, \d+ yellow jobs?; how each PM did last week/);
    assert.equal((await LB.processBriefs({ onlyTenantId: t, now: mon })).sent, 0, 'once a Monday');

    // 5. The 5pm email to Moran and Samantha: "Today on the jobs" first (daily updates in or not, urgent
    //    jobs, approvals stuck), with the day's other things for them; nothing on its own unless urgent.
    await query(`UPDATE crm_job_updates SET status = 'done', completed_at = now(), summary = '{"headline":"Framing going well"}' WHERE id = $1`, [upd2.id]);
    await query(`INSERT INTO crm_approvals (tenant_id, deal_id, kind, title, to_label, payload, approver_user_id, created_at) VALUES ($1, $2, 'email', 'Email to Ana about tile', 'Ana', '{}', $3, now() - interval '2 days')`, [t, deal.id, alex]);
    sent.length = 0;
    const TM = L('crmTeamMail');
    assert.equal((await TM.processEndOfDay({ now: new Date(next + 'T20:00:00Z'), tenantId: t })).sent, 0, 'before 5pm: nothing that isn’t urgent');
    const fivePm = new Date(next + 'T23:05:00Z'); // 5:05pm (CST) or 6:05pm (CDT)
    await TM.processEndOfDay({ now: fivePm, tenantId: t, appUrl: 'https://x.test' });
    const lm = to(`levi@${D}`), sm = to(`sam@${D}`);
    assert.equal(lm.length, 1, 'one email for Moran'); assert.equal(sm.length, 1, 'one for Samantha'); assert.equal(to(`alex@${D}`).length, 0);
    assert.ok(!lm[0].essential, 'waits for the email pause');
    assert.match(lm[0].html, /Today on the jobs/);
    const todayRep = (await lastReport(`levi@${D}`)).items.find(i => i.kind === 'today');
    assert.match(todayRep.body, /DAILY UPDATES: 1 OF 1 IN\nAlex Cheng:\n  ✓ Ruiz home: Framing going well/);
    assert.match(todayRep.body, /WAITING FOR APPROVAL OVER A DAY\n- Email to Ana about tile \(Alex Cheng\)/);
    assert.ok((await lastReport(`sam@${D}`)).items.some(i => /call them back|raised something/i.test((i.subject || '') + (i.body || ''))), 'Samantha’s survey note is in hers');
    sent.length = 0;
    await TM.processEndOfDay({ now: new Date(fivePm.getTime() + 600000), tenantId: t, appUrl: 'https://x.test' });
    assert.equal(sent.length, 0, 'once a day');
    // Something urgent goes straight away, any time.
    await TM.later({ tenantId: t, to: `levi@${D}`, subject: 'Urgent on Ruiz home: water leak', kind: 'job', urgent: true });
    await TM.processEndOfDay({ now: new Date(next + 'T16:00:00Z'), tenantId: t });
    assert.equal(to(`levi@${D}`).length, 1); assert.equal(to(`levi@${D}`)[0].subject, 'Urgent on Ruiz home: water leak');

    console.log('SYNERGY SCENARIO PASSED');
  } catch (e) {
    console.error('SYNERGY SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    resend.close();
    await E.setPaused(wasPaused).catch(() => {});
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
