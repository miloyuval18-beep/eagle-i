// Phase 4, change orders: the PM talks it through (/co/<key>); Eagle I reads the signed contract in the
// client's folder; asks about quotes and writes the sub (held for the PM's OK, then sent; the reply's price
// is read); the PM's totals fill in the change order form (PDF); the PM approves it; it goes to the client
// to sign and to the office to invoice; unsigned, the client is reminded each working day and it's in the
// weekly report; work before the signature tells Samantha; signed and invoiced, the job's value, budget and
// schedule update and the PM's Gantt email lists it. A daily update can start one too.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
process.env.RESEND_INBOUND_DOMAIN = 'in.test';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), COS = L('crmChangeOrders'), G = L('crmJobGuide'), jobs = L('crmJobs');
const tag = Date.now().toString(36);

// A stand-in for the AI and for Resend (emails are kept, not sent).
const answers = [];
const ai = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  const next = answers.shift(); res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ content: [{ type: 'text', text: next === undefined ? '{}' : typeof next === 'string' ? next : JSON.stringify(next) }], stop_reason: 'end_turn' })); }); });
const sent = [];
const resend = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  try { sent.push(JSON.parse(b)); } catch (e) { /* not JSON */ }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'em_' + sent.length })); }); });
const to = (addr) => sent.filter(m => [].concat(m.to || []).some(x => String(x).includes(addr)));

(async () => {
  await new Promise(r => ai.listen(0, r)); await new Promise(r => resend.listen(0, r));
  process.env.ANTHROPIC_API_KEY = 'test'; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${ai.address().port}`;
  process.env.RESEND_API_KEY = 're_test'; process.env.RESEND_API_BASE = `http://127.0.0.1:${resend.address().port}`;
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('CO Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `co${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email, phone, address) VALUES ($1, $2, '713-555-0100', '1 Main St, Houston TX 77002')`, [t, `office@${D}`]);
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Levi'), sam = await add('admin', 'admin', 'Samantha V.'), alex = await add('alex', 'project_manager', 'Alex Cheng');
    await add('office', 'member', 'Maria Vidal');
    await L('crmApprovals').saveSettings(t, { backupUserId: sam });
    const client = `ana${tag}@home.test`;
    const deal = await crm.createDeal({ tenantId: t, name: 'Ana Ruiz', email: client, title: 'Ruiz kitchen', address: '9 Elm St', userId: levi });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'production', userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: deal.id, patch: { pmUserId: alex }, userId: levi });
    await query(`UPDATE crm_deals SET value = 80000 WHERE id = $1`, [deal.id]);
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    const wd = (d, n) => G.nextWorkday(d, n);
    const plumber = (await query(`INSERT INTO crm_vendors (tenant_id, name, trade, contact_name, email) VALUES ($1, 'Bayou Plumbing', 'Plumbing', 'Ray Ortiz', $2) RETURNING id`, [t, `bayou${tag}@sub.test`])).rows[0].id;
    await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, position) VALUES ($1, $2, 'Demo', $3, $3, 'done', 0)`, [t, deal.id, day]);
    await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, vendor_id, position) VALUES ($1, $2, 'Rough plumbing', $3, $4, 'doing', $5, 1)`, [t, deal.id, day, wd(day, 2), plumber]);
    await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, position) VALUES ($1, $2, 'Paint', $3, $4, 'todo', 2)`, [t, deal.id, wd(day, 3), wd(day, 5)]);
    // The signed contract, in the client's folder.
    const contractPdf = L('simplePdf').build([{ t: 'title', text: 'Construction Contract' }, { t: 'p', text: 'Contract sum $80,000. Kitchen remodel.' }]);
    await query(`INSERT INTO crm_files (tenant_id, deal_id, filename, content_type, size, data, folder, shared) VALUES ($1, $2, 'Ruiz contract signed.pdf', 'application/pdf', $3, $4, 'contracts', false)`, [t, deal.id, contractPdf.length, contractPdf]);

    // 1. Started from the job; the page reads the signed contract first.
    const st = await COS.startSession({ tenantId: t, dealId: deal.id, userId: alex });
    const token = st.link.split('/co/')[1];
    assert.match(token, /^[0-9a-f]{48}$/);
    answers.push({ is_contract: true, signed: true, contract_date: '2026-10-01', contract_sum: 80000, completion_date: '2027-01-15', scope_summary: 'Full kitchen remodel.', change_order_terms: 'Changes in writing, signed by both.' });
    const o = await COS.open(token);
    assert.equal(o.opener, 'Hi Alex! Let’s write up a change order for Ruiz kitchen. Tell me about the change: what’s changing, where, and who asked for it?');
    assert.deepEqual(o.contract, { file: 'Ruiz contract signed.pdf', date: '2026-10-01', sum: 80000 });
    // A turn of the conversation (the AI's reply comes back; its tools exist only here).
    answers.push('Got it. Where exactly over the range, and which model?');
    const m = await COS.message(token, 'Ana wants a pot filler over the range.');
    assert.match(m.reply, /which model/);
    const TOOLS = L('crmAssistant').TOOLS;
    assert.ok(TOOLS.co_totals.coSession, 'change order tools exist only inside one');
    const s = await COS.byToken(token);
    const ctx = { tenantId: t, userId: alex, coSessionId: s.id };

    // 2. The change, and a quote from the plumber (waits for Alex's OK).
    await TOOLS.co_save.run(ctx, { title: 'Pot filler over the range', description: 'Add a wall-mounted pot filler over the range, with its own water line.', location: 'Kitchen', reason: 'client_request', needs_quotes: true, specs: 'Delta 1177LF, brushed brass' });
    const vs = await TOOLS.co_vendors.run(ctx, { trade: 'plumb' });
    assert.equal(vs.vendors[0].name, 'Bayou Plumbing'); assert.equal(vs.vendors[0].onThisJob, true);
    const rq = await TOOLS.co_request_quote.run(ctx, { vendor_id: plumber, scope: 'Run a 1/2" water line to the range wall and install a pot filler.', specs: 'Delta 1177LF, brushed brass, 24" above the cooktop', due_in_days: 2 });
    assert.match(rq.status, /waiting for the PM’s approval/);
    assert.equal(to('bayou').length, 0, 'nothing goes out before the OK');
    const qa = (await query(`SELECT * FROM crm_approvals WHERE tenant_id = $1 AND kind = 'sub_contact'`, [t])).rows[0];
    assert.equal(qa.approver_user_id, alex);
    let state = await COS.decideOnPage(token, { what: 'quote', id: rq.quoteId, decision: 'approve' });
    assert.equal(state.quotes[0].status, 'sent');
    const qmail = to('bayou')[0];
    assert.ok(qmail, 'sent after the OK'); assert.match(qmail.text, /Delta 1177LF/); assert.match(qmail.text, /Hi Ray/);
    assert.equal([].concat(qmail.reply_to || qmail.replyTo)[0], `reply+coquote-${rq.quoteId}@in.test`);
    // Their answer: the price is read and Alex hears.
    answers.push({ amount: 850, note: 'Can do it Thursday.' });
    const rr = await COS.recordQuoteReply({ quoteId: rq.quoteId, text: 'We can do it for $850 installed, Thursday.' });
    assert.equal(rr.amount, 850);
    assert.ok(to(`alex@${D}`).some(e => /Quote in from Bayou Plumbing: \$850\.00/.test(e.subject)), 'the PM is told');

    // 3. The totals fill in the form; Alex's approval is waiting.
    const fill = await TOOLS.co_totals.run(ctx, { price: 1200, cost: 850, extra_days: 1, items: [{ text: 'Pot filler with water line, installed', amount: 1200 }] });
    assert.equal(fill.form.original, 80000); assert.equal(fill.form.prior, 80000); assert.equal(fill.form.newSum, 81200);
    assert.equal(fill.form.contractDate, '2026-10-01'); assert.equal(fill.form.newFinish, wd(wd(day, 5), 1), 'finish moves a working day');
    const co = (await query(`SELECT * FROM crm_change_orders WHERE deal_id = $1`, [deal.id])).rows[0];
    assert.equal(co.status, 'draft'); assert.equal(co.reason, 'Requested by the client'); assert.equal(co.needs_invoice, true);
    const pdf = (await COS.pdfFor(co.id)).buf.toString('latin1');
    assert.match(pdf, /^%PDF-1\.4/); for (const re of [/Change Order No\. \d+/, /\$81,200\.00/, /increased by this change order/, /CLIENT \\\(OWNER\\\)/, /working day/]) assert.match(pdf, re);
    const coAp = (await query(`SELECT * FROM crm_approvals WHERE id = $1`, [co.approval_id])).rows[0];
    assert.equal(coAp.kind, 'change_order'); assert.equal(coAp.status, 'pending'); assert.equal(coAp.approver_user_id, alex);
    assert.equal(to(client).length, 0, 'nothing to the client before the OK');

    // 4. Alex approves: to the client to sign, and to the office (with the PDF).
    state = await COS.decideOnPage(token, { what: 'change_order', decision: 'approve' });
    assert.equal(state.co.stage, 'waiting_signature');
    assert.match(to(client)[0].subject, /change order/i);
    const office = to(`office@${D}`).find(e => /to invoice/.test(e.subject));
    assert.ok(office, 'the office got it'); assert.equal(office.attachments[0].filename.endsWith('.pdf'), true); assert.match(office.text, /\/co-office\/[0-9a-f]{48}/);
    assert.match((await query(`SELECT result FROM crm_approvals WHERE id = $1`, [co.approval_id])).rows[0].result, /Sent to Ana Ruiz to sign/);
    const doc = (await query(`SELECT folder, shared FROM crm_files WHERE id = (SELECT doc_file_id FROM crm_change_orders WHERE id = $1)`, [co.id])).rows[0];
    assert.deepEqual(doc, { folder: 'contracts', shared: true });
    await assert.rejects(TOOLS.co_totals.run(ctx, { price: 1 }), /already sent/);

    // 5. Unsigned: a reminder each working day (once a day), the weekly report, and the daily update asks.
    const next = new Date(wd(day, 1) + 'T17:00:00Z');
    const f1 = await COS.processFollowups({ now: next, onlyTenantId: t });
    assert.equal(f1.reminded, 1);
    assert.equal((await COS.processFollowups({ now: new Date(next.getTime() + 3600000), onlyTenantId: t })).reminded, 0, 'once a day');
    assert.ok(to(client).some(e => /Reminder: change order #\d+ is waiting for your signature/.test(e.subject)));
    // Three reminders, then no more: the PM and Samantha are told it still isn't signed (once, in their 5pm email).
    await query(`UPDATE crm_deals SET pm_user_id = $2 WHERE id = $1`, [deal.id, alex]);
    for (const k of [2, 3]) assert.equal((await COS.processFollowups({ now: new Date(wd(day, k) + 'T17:00:00Z'), onlyTenantId: t })).reminded, 1);
    const before = to(client).length;
    const f4 = await COS.processFollowups({ now: new Date(wd(day, 4) + 'T17:00:00Z'), onlyTenantId: t });
    assert.deepEqual([f4.reminded, f4.stopped], [0, 1]); assert.equal(to(client).length, before, 'no 4th reminder');
    const held = (await query(`SELECT to_email, subject, body FROM crm_team_mail WHERE ref = $1 ORDER BY to_email`, [`counsigned:${co.id}`])).rows;
    assert.deepEqual(held.map(h => h.to_email), [`admin@${D}`, `alex@${D}`]);
    assert.match(held[0].subject, /Ana Ruiz still hasn’t signed change order #\d+/); assert.match(held[0].body, /got 3 reminders and Eagle I won’t send more/);
    assert.equal((await query(`SELECT count(*)::int n FROM crm_inbox WHERE dedupe_key = $1`, [`counsigned:${co.id}`])).rows[0].n, 1);
    assert.equal((await COS.processFollowups({ now: new Date(wd(day, 5) + 'T17:00:00Z'), onlyTenantId: t })).stopped, 0, 'told once');
    await query(`UPDATE crm_change_orders SET followups = 1 WHERE id = $1`, [co.id]);
    const rep = await COS.openForReport(t);
    assert.equal(rep.unsigned[0].title, 'Pot filler over the range'); assert.equal(rep.unsigned[0].reminders, 1);
    const email = L('crmReports').renderEmail({ companyName: 'CO Homes', weekLabel: 'w', report: { facts: { company: { newLeads: 0, medianResponseMinutes: null, signedValue: 0, openValue: 0 }, changeOrders: rep }, narrative: { headline: 'h', successes: [], challenges: [], team: [], focus: [] } } });
    assert.match(email.html, /Change orders not signed yet/); assert.match(email.text, /Pot filler over the range, \$1,200\.00/);
    const plan = await G.buildPlan({ deal_id: deal.id, day });
    assert.equal(plan.unsignedCOs[0].number, co.number);
    // Work started before the signature: Samantha is told (once).
    assert.equal(await COS.workStarted({ tenantId: t, dealId: deal.id, job: 'Ruiz kitchen', pm: 'Alex Cheng', title: co.title, number: co.number, coId: co.id }), true);
    assert.equal(await COS.workStarted({ tenantId: t, dealId: deal.id, job: 'Ruiz kitchen', pm: 'Alex Cheng', title: co.title, number: co.number, coId: co.id }), false);
    assert.ok(to(`admin@${D}`).some(e => /Work started before the client signed/.test(e.subject)));

    // 6. The client signs: not applied until the office invoices it.
    await jobs.answerCO({ token: await L('crmPortal').portalToken(t, deal.id), id: co.id, approve: true, name: 'Ana Ruiz', ip: '127.0.0.1' });
    let c2 = (await query(`SELECT * FROM crm_change_orders WHERE id = $1`, [co.id])).rows[0];
    assert.equal(c2.status, 'approved'); assert.ok(c2.signed_file_id, 'signed PDF saved');
    assert.equal(Number((await query(`SELECT value FROM crm_deals WHERE id = $1`, [deal.id])).rows[0].value), 80000, 'not until invoiced');
    assert.ok(to(`office@${D}`).some(e => /signed change order #\d+: please invoice it/.test(e.subject)));
    assert.match((await COS.pdfFor(co.id)).buf.toString('latin1'), /Signed electronically by Ana Ruiz/);
    // The office's page (its link's key).
    const off = await COS.toOffice(co.id, { why: 'reminder' });
    const ov = await COS.officeView(off.link.split('/co-office/')[1]);
    assert.equal(ov.stage, 'to_invoice'); assert.equal(ov.signedBy, 'Ana Ruiz');

    // 7. Invoiced: value, budget and schedule update.
    const ap = await COS.markInvoiced({ coId: co.id, invoiceNo: 'QB-1042', by: 'Maria' });
    assert.equal(ap.applied, true); assert.equal(ap.value, 81200);
    assert.equal((await L('crmCosts').summary(t, deal.id)).budget, 850, 'budget includes its cost');
    const items = (await query(`SELECT title, start_date::text s, end_date::text e FROM crm_job_items WHERE deal_id = $1 ORDER BY position`, [deal.id])).rows;
    assert.deepEqual(items.map(i => i.title), ['Demo', 'Rough plumbing', `CO #${co.number}: Pot filler over the range`, 'Paint']);
    assert.equal(items[2].s, wd(wd(day, 2), 1)); assert.equal(items[3].s, wd(wd(day, 3), 1), 'Paint moves a working day');
    assert.equal((await COS.markInvoiced({ coId: co.id })).already, true);
    // Monday's Gantt email asks Alex to add it.
    let mon = new Date(day + 'T15:00:00Z'); do mon = new Date(mon.getTime() + 86400000); while (mon.getUTCDay() !== 1);
    const gmails = [];
    await L('crmGantt').processRequests({ now: mon, send: async (msg) => { gmails.push(msg); return { id: 'x' }; }, onlyTenantId: t });
    assert.match(gmails.find(g => g.to === `alex@${D}`).text, new RegExp(`Please add these signed change orders[\\s\\S]*#${co.number}, Pot filler over the range \\(\\+1 working day\\)`));

    // 8. The daily update can start one: "should I start a change order for that?"
    const upd = (await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, token_hash, status, answers) VALUES ($1, $2, $3, $4, 'x${tag}', 'started', $5) RETURNING *`,
      [t, deal.id, alex, day, JSON.stringify({ change_orders: { new_changes: [{ title: 'Move the island outlet', description: 'Ana wants the outlet on the other side.' }] } })])).rows[0];
    const acts = await G.submit(upd, { title: 'Ruiz kitchen', client: 'Ana Ruiz', pm: 'Alex Cheng' }, { next: [] });
    const link = acts.changeOrders[0].link;
    const s2 = await COS.byToken(link.split('/co/')[1]);
    assert.equal(s2.source, 'daily_update'); assert.equal(s2.draft.title, 'Move the island outlet');
    assert.match(COS.byToken ? (await COS.open(link.split('/co/')[1])).opener : '', /Move the island outlet/);
    console.log('CHANGE ORDER SCENARIO PASSED');
  } catch (e) {
    console.error('CHANGE ORDER SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    ai.close(); resend.close();
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
