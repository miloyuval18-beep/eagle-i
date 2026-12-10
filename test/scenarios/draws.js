// Phase 10, draw schedules and draw requests:
//  - the draw schedule is read from the contract in the job's folder (deposit at signing counts as
//    requested; a milestone matching a schedule phase is tied to it);
//  - the daily update asks once a week "Are we due for a draw?"; a timeline ("end of the week") is
//    followed instead, until the draw is requested; then back to weekly;
//  - due now: the request is drafted and the PM is emailed a link; the PM changes the amount and
//    approves; it goes to the client (PDF attached) and the office, and into the Draw requests folder;
//  - a milestone done on the Gantt chart drafts the next one; "not yet" sets it aside (asked again the
//    next working day) and the chart doesn't redraft it; the job marked complete drafts the final
//    payment for the rest;
//  - draws marked on a Gantt chart with no schedule on file: the PM fills in the amount;
//  - the jobs board shows a request waiting over a day.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), DRQ = L('crmDrawRequests'), portal = L('crmPortal');
const tag = Date.now().toString(36);

const answers = [];
const ai = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  const next = answers.shift(); res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ content: [{ type: 'text', text: next === undefined ? '{}' : JSON.stringify(next) }], stop_reason: 'end_turn' })); }); });
const sent = [];
const resend = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  try { sent.push(JSON.parse(b)); } catch (e) { /* not JSON */ }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'em_' + sent.length })); }); });
const to = (addr) => sent.filter(m => [].concat(m.to || []).some(x => String(x).includes(addr)));
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const nextWork = (day) => { let d = addDays(day, 1); while (!(new Date(d + 'T12:00:00Z').getUTCDay() % 6)) d = addDays(d, 1); return d; };
const linkIn = (m) => (String(m.text).match(/\/drq\/([0-9a-f]{48})/) || [])[1];

(async () => {
  await new Promise(r => ai.listen(0, r)); await new Promise(r => resend.listen(0, r));
  process.env.ANTHROPIC_API_KEY = 'test'; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${ai.address().port}`;
  process.env.RESEND_API_KEY = 're_test'; process.env.RESEND_API_BASE = `http://127.0.0.1:${resend.address().port}`;
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Draw Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `drw${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email, address) VALUES ($1, $2, '1 Main St, Houston TX 77002')`, [t, `office@${D}`]);
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Moran Levi'), alex = await add('alex', 'project_manager', 'Alex Cheng'); await add('office', 'member', 'Maria Vidal'); await add('sam', 'admin', 'Samantha Reyes');
    const client = `ana@${D}`;
    const deal = await crm.createDeal({ tenantId: t, name: 'Ana Ruiz', email: client, title: 'Ruiz home', address: '12 Oak St, Houston TX 77008', value: 200000, userId: levi });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'signed', userId: levi });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'production', userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: deal.id, patch: { pmUserId: alex }, userId: levi });
    await query(`UPDATE crm_deals SET value = 200000 WHERE id = $1`, [deal.id]);
    const item = async (title, pos) => (await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, position) VALUES ($1, $2, $3, current_date, current_date, 'todo', $4) RETURNING id`, [t, deal.id, title, pos])).rows[0].id;
    const framing = await item('Framing', 1); await item('Drywall hang and finish', 2);
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });

    // 1. The draw schedule, read from the signed contract in the job's folder.
    const pdf = L('simplePdf').build([{ t: 'title', text: 'Construction Contract' }, { t: 'p', text: 'Payment schedule: 10% deposit at signing; 30% when framing is complete; $40,000 when drywall is complete; the balance at completion.' }]);
    await portal.addFile({ tenantId: t, dealId: deal.id, filename: '(Ruiz)_EXECUTED_Construction Contract.pdf', buffer: pdf, folder: 'contracts', shared: false, userId: levi });
    await portal.addFile({ tenantId: t, dealId: deal.id, filename: '(Ruiz)_Design Agreement.pdf', buffer: pdf, folder: 'contracts', shared: false, userId: levi });
    assert.deepEqual((await DRQ.contractFiles(deal.id)).map(f => f.filename), ['(Ruiz)_EXECUTED_Construction Contract.pdf'], 'not the design agreement');
    answers.push({ found: true, contract_total: 200000, file: 1, draws: [
      { title: 'Deposit', pct: 10, milestone: 'At signing', at_signing: true },
      { title: 'Draw 2: Framing', pct: 30, milestone: 'Framing complete', phase: 'Framing' },
      { title: 'Draw 3: Drywall', amount: 40000, milestone: 'Drywall complete' },
      { title: 'Final payment', milestone: 'Completion', final: true }] });
    const rs = await DRQ.readSchedule({ tenantId: t, dealId: deal.id });
    assert.equal(rs.found, true); assert.equal(rs.draws, 4);
    let s = await DRQ.schedule(t, deal.id);
    assert.deepEqual(s.items.map(i => [i.title, i.amount, i.status]), [['Deposit', 20000, 'requested'], ['Draw 2: Framing', 60000, 'upcoming'], ['Draw 3: Drywall', 40000, 'upcoming'], ['Final payment', 80000, 'upcoming']]);
    assert.equal(s.items[1].phase, 'Framing', 'tied to the schedule phase');
    assert.ok(s.items[2].milestone === 'Drywall complete'); assert.equal(s.items[3].onComplete, true);
    // Expected dates: the end of the matching Gantt phase, else the schedule item; the final one at the last phase.
    const gid = (await query(`INSERT INTO crm_gantts (tenant_id, deal_id, phases) VALUES ($1, $2, $3) RETURNING id`, [t, deal.id, JSON.stringify([{ name: 'Drywall', start: '2027-03-01', end: '2027-03-10', status: 'upcoming' }, { name: 'Final clean', start: '2027-04-01', end: '2027-04-02', status: 'upcoming' }])])).rows[0].id;
    s = await DRQ.schedule(t, deal.id);
    assert.match(s.items[1].expected.on, /^\d{4}-\d{2}-\d{2}$/); assert.equal(s.items[1].expected.gantt, undefined, 'from the schedule');
    assert.deepEqual([s.items[2].expected, s.items[3].expected.on], [{ on: '2027-03-10', from: 'Drywall', gantt: true }, '2027-04-02']);
    assert.equal(s.items[2].statusLabel, 'Expected Wed, Mar 10');
    await query(`DELETE FROM crm_gantts WHERE id = $1`, [gid]);
    assert.equal((await DRQ.processDraws({ onlyTenantId: t })).read, 0, 'not read again');

    // 2. The weekly question; the PM gives a timeline.
    const upd = async (d) => (await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, sent_at) VALUES ($1, $2, $3, $4, 'started', now()) RETURNING *`, [t, deal.id, alex, d])).rows[0];
    // Asked on Mondays: not on another day, even the first time.
    const monday = (() => { let d = day; while (new Date(d + 'T12:00:00Z').getUTCDay() !== 1) d = addDays(d, -1); return d; })();
    assert.equal(await DRQ.planFor({ deal_id: deal.id, tenant_id: t, status: 'new' }, addDays(monday, 2)), null, 'not on a Wednesday');
    let u = await upd(monday);
    let plan = await L('crmJobGuide').buildPlan(u);
    assert.ok(plan.draws, 'asked: never asked before, and it’s Monday');
    assert.match(DRQ.instructions(plan), /asked on Mondays/);
    assert.match(DRQ.instructions(plan), /"Are we due for a draw\?"/); assert.match(DRQ.instructions(plan), /Draw 2: Framing \(\$60,000\.00\), due when: Framing complete/);
    // Any day the PM reports a milestone done, the guide says we qualify (expected dates from the Gantt chart).
    assert.equal(plan.drawMilestones[0].title, 'Draw 2: Framing');
    assert.match(DRQ.instructions({ draws: null, drawMilestones: plan.drawMilestones }), /"Based on the draw schedule, we qualify for a draw request: \[the draw's title\], \[amount\]\. Should I draft it for you to approve\?"/);
    const friday = (() => { let d = addDays(day, 1); while (new Date(d + 'T12:00:00Z').getUTCDay() !== 5) d = addDays(d, 1); return d; })();
    u.answers = { draws: { due: 'no', when: friday, timeline: 'end of the week' } };
    let acts = await DRQ.onSubmit(u, { title: 'Ruiz home', pm: 'Alex Cheng' }, { samantha: [] });
    assert.ok(acts.draws.some(x => /Asked about the draw again/.test(x)));
    let w = (await query(`SELECT * FROM crm_draw_watch WHERE deal_id = $1`, [deal.id])).rows[0];
    assert.equal(w.next_ask.toISOString().slice(0, 10), friday); assert.equal(w.timeline, 'end of the week');
    if (addDays(friday, -1) > day) assert.equal(await DRQ.planFor({ ...u, id: 'x', status: 'new', day: addDays(friday, -1) }, addDays(friday, -1)), null, 'not before Friday');
    const pf = await DRQ.planFor({ ...u, status: 'new', day: friday }, friday);
    assert.equal(pf.timeline.said, 'end of the week');
    assert.match(DRQ.instructions({ draws: pf }), /You said the draw would be due end of the week\. Are we there\?/);

    // 3. Friday: it's due. Drafted; the PM is emailed a link.
    sent.length = 0;
    u.answers = { draws: { due: 'yes', draw: 'Draw 2: Framing' } };
    acts = await DRQ.onSubmit({ ...u, day: friday }, { title: 'Ruiz home', pm: 'Alex Cheng' }, { samantha: [] });
    assert.ok(acts.draws.some(x => /^Based on the draw schedule, we qualify for a draw request: #2 \(Draw 2: Framing\) drafted/.test(x)));
    w = (await query(`SELECT * FROM crm_draw_watch WHERE deal_id = $1`, [deal.id])).rows[0];
    assert.equal(w.next_ask.toISOString().slice(0, 10), addDays(friday, 3), 'back to Mondays'); assert.equal(w.timeline, null);
    const pmMail = to(`alex@${D}`);
    assert.equal(pmMail.length, 1); assert.match(pmMail[0].subject, /Draw request #2 for Ruiz home is ready for your OK/); assert.match(pmMail[0].text, /\$60,000\.00/);
    assert.equal(to(client).length, 0, 'nothing to the client before the PM approves');
    const tok = linkIn(pmMail[0]);
    let v = await DRQ.view(tok);
    assert.deepEqual([v.number, v.title, v.amount, v.contract, v.previous, v.milestone], [2, 'Draw 2: Framing', 60000, 200000, 20000, 'Framing complete']);
    assert.match(v.letter, /we've reached Framing complete on your project\. Attached is draw request #2 for \$60,000\.00/);
    // The same draw isn't drafted twice.
    assert.equal((await DRQ.draft({ tenantId: t, dealId: deal.id, drawId: s.items[1].id, reason: 'pm' })).created, false);

    // 4. The PM changes the amount and approves: the client (PDF), the office, the folder.
    sent.length = 0;
    await assert.rejects(DRQ.decideOnPage(tok, { decision: 'approve', amount: 'abc' }), /Enter the amount/);
    v = await DRQ.decideOnPage(tok, { decision: 'approve', amount: '58,500' });
    assert.equal(v.status, 'sent'); assert.equal(v.amount, 58500);
    const cm = to(client);
    assert.equal(cm.length, 1); assert.match(cm[0].subject, /Draw request #2: Ruiz home/); assert.match(cm[0].text, /draw request #2 for \$58,500\.00/, 'the note follows the new amount');
    assert.equal(cm[0].attachments.length, 1); assert.match(cm[0].attachments[0].filename, /Draw request 2 - Ruiz home\.pdf$/);
    assert.ok(Buffer.from(cm[0].attachments[0].content, 'base64').slice(0, 4).toString() === '%PDF');
    // Samantha, to invoice: in her 5pm email, with a link to the PDF.
    assert.equal(to(`sam@${D}`).length, 0, 'not an email of its own');
    const bm = (await query(`SELECT subject, body, link FROM crm_team_mail WHERE to_email = $1 AND sent_at IS NULL ORDER BY id`, [`sam@${D}`])).rows;
    assert.equal(bm.length, 1, 'Samantha, to invoice'); assert.match(bm[0].subject, /^Please invoice: draw request #2, Ruiz home \(\$58,500\.00\)/); assert.match(bm[0].body, /The draw request PDF/); assert.ok(bm[0].link);
    const om = to(`office@${D}`); assert.equal(om.length, 1); assert.match(om[0].subject, /Draw request #2 sent: Ruiz home \(\$58,500\.00\)/); assert.equal(om[0].attachments.length, 1);
    const f = (await query(`SELECT folder, shared FROM crm_files WHERE deal_id = $1 AND filename LIKE '%Draw request 2%'`, [deal.id])).rows[0];
    assert.deepEqual([f.folder, f.shared], ['draws', true]);
    s = await DRQ.schedule(t, deal.id);
    assert.equal(s.items[1].status, 'requested'); assert.equal(s.requested, 78500);
    const pdfText = (await DRQ.pdfFor((await query(`SELECT id FROM crm_draw_requests WHERE deal_id = $1 AND number = 2`, [deal.id])).rows[0].id)).buf.toString('latin1');
    assert.match(pdfText, /Draw Request #2/); assert.match(pdfText, /58,500\.00/); assert.match(pdfText, /Balance after this draw/);
    await assert.rejects(DRQ.decideOnPage(tok, { decision: 'approve' }), /already sent/);

    // 5. Drywall done on the Gantt chart: the next request is drafted; "not yet" sets it aside.
    sent.length = 0;
    const g = await DRQ.onGantt({ tenantId: t, dealId: deal.id, phases: [{ name: 'Framing', status: 'done' }, { name: 'Drywall', status: 'done', percent: 100 }, { name: 'Trim', status: 'underway' }] });
    assert.equal(g.drafted, 1);
    const tok2 = linkIn(to(`alex@${D}`)[0]);
    v = await DRQ.view(tok2);
    assert.deepEqual([v.number, v.title, v.amount, v.previous], [3, 'Draw 3: Drywall', 40000, 78500]); assert.match(v.why, /Drywall is done on the Gantt chart/);
    await DRQ.decideOnPage(tok2, { decision: 'reject' });
    w = (await query(`SELECT * FROM crm_draw_watch WHERE deal_id = $1`, [deal.id])).rows[0];
    assert.equal(w.next_ask.toISOString().slice(0, 10), nextWork(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }))); assert.match(w.timeline, /set aside/);
    assert.equal((await DRQ.processDraws({ onlyTenantId: t })).drafted, 0, 'the chart doesn’t redraft a set-aside request');
    // The PM says it's due after all: drafted again, as #3.
    const again = await DRQ.draft({ tenantId: t, dealId: deal.id, drawId: s.items[2].id, reason: 'pm' });
    assert.equal(again.created, true); assert.equal(again.request.number, 3);

    // 6. The job is complete: the final payment, for the rest.
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'complete', userId: levi });
    const fin = (await query(`SELECT number, title, amount, reason FROM crm_draw_requests WHERE deal_id = $1 AND title = 'Final payment'`, [deal.id])).rows[0];
    assert.deepEqual([fin.number, Number(fin.amount), fin.reason], [4, 80000, 'complete']);
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM crm_invoices WHERE deal_id = $1`, [deal.id])).rows[0].n, 0, 'no Eagle I invoice');

    // 7. Draws marked on a Gantt chart, no schedule on file: the PM fills in the amount.
    const d2 = await crm.createDeal({ tenantId: t, name: 'Tom Hoke', email: `tom@${D}`, title: 'Hoke addition', userId: levi });
    await crm.changeStage({ tenantId: t, dealId: d2.id, stage: 'production', userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: d2.id, patch: { pmUserId: alex }, userId: levi });
    sent.length = 0;
    await DRQ.onGantt({ tenantId: t, dealId: d2.id, phases: [{ name: 'Foundation', status: 'done', draw: 'Draw 1' }, { name: 'Framing', status: 'upcoming', draw: 'Draw 2' }] });
    s = await DRQ.schedule(t, d2.id);
    assert.deepEqual(s.items.map(i => [i.title, i.amount, i.source]), [['Draw 1', null, 'gantt'], ['Draw 2', null, 'gantt']]);
    const tok3 = linkIn(to(`alex@${D}`)[0]);
    assert.match(to(`alex@${D}`)[0].text, /the amount needs filling in/);
    await assert.rejects(DRQ.decideOnPage(tok3, { decision: 'approve' }), /Fill in the amount/);
    v = await DRQ.decideOnPage(tok3, { decision: 'approve', amount: '25000' });
    assert.equal(v.status, 'sent'); assert.match(to(`tom@${D}`)[0].text, /\$25,000\.00/);

    // 8. No schedule at all: the PM describes the next draw.
    const d3 = await crm.createDeal({ tenantId: t, name: 'Lee Park', email: `lee@${D}`, title: 'Park bath', userId: levi });
    await crm.changeStage({ tenantId: t, dealId: d3.id, stage: 'production', userId: levi });
    const u3 = (await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status) VALUES ($1, $2, $3, $4, 'started') RETURNING *`, [t, d3.id, alex, day])).rows[0];
    const p3 = await DRQ.planFor(u3, monday);
    assert.equal(p3.hasSchedule, false); assert.match(DRQ.instructions({ draws: p3 }), /There is no draw schedule on file/);
    await DRQ.onSubmit({ ...u3, answers: { draws: { due: 'no', new_draw: { title: 'Tile set', milestone: 'Tile is set', pct: 40 } } } }, { title: 'Park bath' }, { samantha: [] });
    assert.deepEqual((await DRQ.schedule(t, d3.id)).items.map(i => [i.title, i.pct, i.source]), [['Tile set', 40, 'pm']]);

    // 9. The jobs board: a request waiting over a day.
    await query(`UPDATE crm_draw_requests SET created_at = now() - interval '2 days' WHERE deal_id = $1 AND status = 'pending'`, [deal.id]);
    await query(`UPDATE crm_deals SET stage = 'production' WHERE id = $1`, [deal.id]);
    const b = await L('crmJobBoard').board(t);
    assert.ok(b.jobs.find(j => j.title === 'Ruiz home').reasons.some(r => /Draw request #3 \(Draw 3: Drywall\) waiting 2 days for the PM’s OK/.test(r.text)));

    console.log('DRAWS SCENARIO PASSED');
  } catch (e) {
    console.error('DRAWS SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    ai.close(); resend.close();
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
