// Phase 3, the guided daily update: before asking, Eagle I builds the day's plan (open issues,
// yesterday's commitments, reminders due, today's Gantt phases with "day X of Y", the crews, tomorrow,
// the next days). Answers are recorded section by section. Submitting needs 5 photos of each area.
// Submitting: an open issue with no plan and unresolved client concerns go to Samantha; the office
// (Maria) gets its calls, swaps and requests; behind with no way to make it up drafts a delay notice
// that waits for the PM's approval; what's open carries over and is asked about the next day.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
delete process.env.RESEND_API_KEY;
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), JU = L('crmJobUpdates'), G = L('crmJobGuide');
const crypto = require('crypto');
const tag = Date.now().toString(36);

const answers = [];
const ai = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  const next = answers.shift(); res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ content: [{ type: 'text', text: next === undefined ? '{}' : typeof next === 'string' ? next : JSON.stringify(next) }], stop_reason: 'end_turn' })); }); });

(async () => {
  await new Promise(r => ai.listen(0, r));
  process.env.ANTHROPIC_API_KEY = 'test'; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${ai.address().port}`;
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Guide Co', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `gd${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email, address) VALUES ($1, $2, '1 Main St, Houston TX 77002')`, [t, `office@${D}`]);
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Levi'), sam = await add('admin', 'admin', 'Samantha V.'), alex = await add('alex', 'project_manager', 'Alex Cheng'), maria = await add('office', 'member', 'Maria Vidal');
    await L('crmApprovals').saveSettings(t, { backupUserId: sam });
    const deal = await crm.createDeal({ tenantId: t, name: 'Beverly Shapiro', email: `bev${tag}@home.test`, title: 'Shapiro remodel', address: '5 Oak St', userId: levi });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'production', userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: deal.id, patch: { pmUserId: alex }, userId: levi });
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    const back = (n) => { let d = day; for (let k = 0; k < n;) { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() - 1); d = x.toISOString().slice(0, 10); if (x.getUTCDay() % 6) k++; } return d; };
    const fwd = (n) => G.nextWorkday(day, n);
    // The Gantt chart: framing underway (started 2 workdays ago, ends in 2), drywall in 3 workdays.
    await query(`INSERT INTO crm_gantts (tenant_id, deal_id, filename, phases) VALUES ($1, $2, 'g.pdf', $3)`, [t, deal.id, JSON.stringify([{ name: 'Framing', start: back(2), end: fwd(2), percent: 40, status: 'underway' }, { name: 'Drywall', start: fwd(3), end: fwd(6), status: 'upcoming' }])]);
    const gulf = (await query(`INSERT INTO crm_vendors (tenant_id, name, email) VALUES ($1, 'Gulf Framing', $2) RETURNING id`, [t, `gulf${tag}@sub.test`])).rows[0].id;
    await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, vendor_id, position) VALUES ($1, $2, 'Framing', $3, $4, $5, 0)`, [t, deal.id, back(2), fwd(2), gulf]);
    await query(`INSERT INTO crm_events (tenant_id, deal_id, kind, title, starts_at, ends_at) VALUES ($1, $2, 'inspection', 'Framing inspection', ($3::date + time '10:00') AT TIME ZONE 'America/Chicago', ($3::date + time '11:00') AT TIME ZONE 'America/Chicago')`, [t, deal.id, fwd(1)]);
    // Carried from earlier: an open issue, a commitment due today, a reminder due today.
    const fu = async (kind, text, due) => (await query(`INSERT INTO crm_job_followups (tenant_id, deal_id, kind, text, due_day) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [t, deal.id, kind, text, due])).rows[0].id;
    const leak = await fu('issue', 'Leak under the kitchen sink', null), windows = await fu('commitment', 'Order the windows', day), dumpster = await fu('reminder', 'Did the dumpster get swapped?', day);
    // Today's update.
    const token = crypto.randomBytes(24).toString('hex');
    const upd = (await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, token_hash, status, sent_at) VALUES ($1, $2, $3, $4, $5, 'sent', now()) RETURNING id`,
      [t, deal.id, alex, day, crypto.createHash('sha256').update(token).digest('hex')])).rows[0].id;

    // 1. The plan, read before asking.
    const o = await JU.open(token);
    assert.equal(o.opener, 'Hi Alex! Let’s do today’s update. Yesterday you reported: Leak under the kitchen sink. Is it fixed?');
    const plan = (await query(`SELECT plan FROM crm_job_updates WHERE id = $1`, [upd])).rows[0].plan;
    assert.equal(plan.openIssues[0].issue, 'Leak under the kitchen sink'); assert.equal(plan.commitments[0].task, 'Order the windows'); assert.equal(plan.reminders[0].question, 'Did the dumpster get swapped?');
    const fr = plan.today.find(x => x.phase === 'Framing');
    assert.equal(fr.day, G.workdays(back(2), day)); assert.equal(fr.of, G.workdays(back(2), fwd(2))); assert.equal(fr.sub, 'Gulf Framing');
    assert.deepEqual(plan.crews, [{ who: 'Gulf Framing', phase: 'Framing' }]);
    assert.ok(plan.tomorrowItems.some(x => /Framing inspection/.test(x.what)), 'the inspection tomorrow');
    assert.ok(plan.next.some(x => x.phase === 'Drywall'));
    const text = G.instructions({ name: 'Alex Cheng' }, { title: 'Shapiro remodel' }, plan, { answers: {}, photo_areas: {} });
    assert.match(text, /Yesterday you reported \[issue\]/); assert.match(text, new RegExp(`Framing: day ${fr.day} of ${fr.of}, ends`)); assert.match(text, /Gulf Framing was scheduled today/); assert.match(text, /vague/);
    assert.equal(o.progress.done, 0);

    // 2. Answers, section by section (what Eagle I records as the PM talks).
    G.registerTools();
    const A = L('crmAssistant').TOOLS, c = { jobUpdateId: upd };
    const ans = (section, data) => A.ju_answer.run(c, { section, data });
    await ans('open_issues', { items: [{ id: String(leak), fixed: false, plan: '' }] });
    await ans('commitments', { items: [{ id: String(windows), done: false, why: 'Supplier closed', new_date: fwd(1) }] });
    await ans('reminders', { items: [{ id: String(dumpster), resolved: true, answer: 'Swapped Monday' }] });
    const st = await ans('areas', { list: ['Kitchen', 'Primary bath'] });
    assert.match(st.photos, /Kitchen 0\/5, Primary bath 0\/5/);
    await ans('todays_work', { items: [{ phase: 'Framing', as_planned: false, percent: 30 }] });
    await ans('schedule', { items: [{ phase: 'Framing', on_time: false, new_end: fwd(4) }] });
    await ans('ahead_behind', { status: 'behind', days_lost: 2, why: 'Lumber delivery came short', crews_earlier: 'Electrician can rough in the bath early', can_make_up: false, new_finish: fwd(4), recovery_plan: 'Electrician rough-in moved up; framing crew adds Saturday' });
    await ans('crew', { showed: [{ who: 'Gulf Framing', showed: true }], headcount: 4 });
    await ans('tomorrow', { crew_confirmed: false, materials_on_site: true, plans_on_site: true, inspection_booked: true, office_should_call: ['Gulf Framing to confirm the crew'] });
    await ans('next_days', { items: [{ what: 'Drywall delivery', date: fwd(3), confirmed: false, office_should_call: true }] });
    await ans('surprises', { items: [{ what: 'Rotten subfloor by the tub', fix: 'Replace two sheets', fixed: false, needs_help: false }] });
    await ans('client', { talked: true, about: 'Tile choice', concerns: ['Worried about the finish date'], concerns_resolved: false, asked_questions: true, happy: true, promises: [{ what: 'Send the tile samples', by: fwd(1) }] });
    await ans('office', { needs: ['Order 10 sheets of 3/4 plywood'] });
    await ans('site_check', { clean_today: true, clean_yesterday: true, tools_locked: true, safe_walkthrough: true, locked_up: true, property_protected: true, utilities_safe: true, street_clear: true });
    await ans('site_services', { items: [{ service: 'dumpster', on_site: true, lasts: false, action: 'swap' }, { service: 'portable toilet', on_site: true, lasts: false, action: 'remind', remind_days: 3 }, { service: 'fencing', on_site: false }] });
    const rm = await A.ju_remind.run(c, { question: 'Did the permit revision come back?', days: 2 });
    assert.ok(rm.done);
    // Everything else from earlier still works: the tool isn't anywhere else.
    assert.equal(L('crmAssistant').toolDefs((n, tl) => !tl.jobUpdate).some(x => x.name === 'ju_answer'), false);

    // 3. No submitting without 5 photos of each area.
    await assert.rejects(JU.finishByToken(token), /Kitchen \(0 of 5\), Primary bath \(0 of 5\)/);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 3)]);
    for (const area of ['Kitchen', 'Primary bath']) for (let i = 0; i < 5; i++) await JU.addPhoto(token, { filename: `${area}${i}.jpg`, buf: jpg, area });
    answers.push({ headline: 'Framing is behind two days.', done: ['Framing 30%'], issues: [{ text: 'Lumber short', urgent: false }], next: ['Finish framing the kitchen wall'], client: [], materials: [] });
    answers.push({ subject: 'Schedule update for your remodel', body: 'Hi Beverly, a short lumber delivery set framing back two days...' });
    const s = await JU.finishByToken(token);
    assert.equal(s.photos, 10);

    // 4. What submitting set off.
    const a = s.actions;
    assert.ok(a.samantha.some(x => /Open issue with no plan: Leak under the kitchen sink/.test(x)), 'no plan: Samantha');
    assert.ok(a.samantha.some(x => /Client concern not resolved: Worried about the finish date/.test(x)), 'client concern: Samantha');
    assert.ok((await query(`SELECT title FROM crm_inbox WHERE tenant_id = $1 AND dedupe_key LIKE 'jusam:%'`, [t])).rows.length >= 2);
    const officeTasks = (await query(`SELECT title FROM crm_tasks WHERE tenant_id = $1 AND assignee_user_id = $2`, [t, maria])).rows.map(r => r.title);
    // Gulf Framing has an email on file: Eagle I writes them (held for the PM's OK) instead of handing the office a call.
    for (const re of [/call to confirm Drywall delivery/, /Order 10 sheets/, /schedule a dumpster swap/]) assert.ok(officeTasks.some(x => re.test(x)), 'office task ' + re);
    assert.ok(!officeTasks.some(x => /call about tomorrow: Gulf Framing/.test(x)), 'no office call for a sub with an email');
    const subMail = (await query(`SELECT title, to_label, status FROM crm_approvals WHERE tenant_id = $1 AND kind = 'sub_contact'`, [t])).rows;
    assert.ok(subMail.some(x => /Gulf Framing/.test(x.title) && x.status === 'pending'), 'email to Gulf Framing waiting for approval');
    assert.equal(a.delayNotice.held, true, 'the delay notice waits for approval');
    const ap = (await query(`SELECT * FROM crm_approvals WHERE tenant_id = $1 AND title LIKE 'Delay notice%'`, [t])).rows[0];
    assert.equal(ap.approver_user_id, alex); assert.equal(ap.deal_id, deal.id); assert.equal(ap.payload.email.to, `bev${tag}@home.test`); assert.match(ap.title, /Delay notice/);
    const open = (await query(`SELECT kind, text, due_day::text AS due, status FROM crm_job_followups WHERE deal_id = $1 ORDER BY id`, [deal.id])).rows;
    assert.equal(open.find(x => x.text === 'Leak under the kitchen sink').status, 'open', 'not fixed: still open');
    assert.equal(open.find(x => x.text === 'Order the windows').due, fwd(1), 'new date');
    assert.equal(open.find(x => x.text === 'Did the dumpster get swapped?').status, 'done', 'resolved reminder closed');
    assert.ok(open.some(x => x.kind === 'issue' && /Rotten subfloor/.test(x.text)), 'surprise carried over');
    assert.ok(open.some(x => x.kind === 'promise' && /tile samples/.test(x.text)));
    assert.ok(open.some(x => x.kind === 'reminder' && /portable toilet/.test(x.text)), 'remind me later');
    assert.ok(open.some(x => x.kind === 'reminder' && /permit revision/.test(x.text)), 'remind me in 2 days');
    assert.ok(open.some(x => x.kind === 'commitment' && x.text === 'Finish framing the kitchen wall' && x.due === fwd(1)), 'tomorrow: "you said it would be done today"');
    const rep = (await query(`SELECT data FROM crm_files WHERE deal_id = $1 AND folder = 'reports'`, [deal.id])).rows[0].data.toString('latin1');
    for (const re of [/^%PDF/, /SITE CHECK/, /Utilities safe: yes/, /CREW/, /4 people on site/, /Kitchen0\.jpg/, /Can't make it up/]) assert.match(rep, re);

    // 5. The next day's update asks about what's open.
    const plan2 = await G.buildPlan({ deal_id: deal.id, day: fwd(1) });
    assert.ok(plan2.openIssues.some(x => /Leak/.test(x.issue)) && plan2.openIssues.some(x => /Rotten subfloor/.test(x.issue)));
    assert.ok(plan2.commitments.some(x => x.task === 'Order the windows') && plan2.commitments.some(x => /tile samples/.test(x.task)) && plan2.commitments.some(x => /Finish framing/.test(x.task)));
    assert.ok(!plan2.reminders.some(x => /portable toilet/.test(x.question)), 'the toilet reminder is in 3 days, not tomorrow');
    console.log('GUIDED UPDATE SCENARIO PASSED');
  } catch (e) {
    console.error('GUIDED UPDATE SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    ai.close();
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
