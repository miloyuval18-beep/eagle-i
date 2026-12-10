// Phase 6, the weekly client report: Friday's 3pm daily update asks for next week's plan; at 4pm the
// week's daily reports become one report (note, what got done, photos, next week, change orders,
// draws, schedule and delay notices) waiting for the PM's OK, and the PM gets a no-sign-in link;
// 4:30 unapproved, the PM is reminded; 5pm, Samantha is told, and next week's plans go to Samantha
// and the owner. Approved (with the PM's changes to the note) it's emailed to the client with the
// PDF, posted on their project page and saved in the client's folder. Skipped, nothing goes out.
// A daily update after 4pm refreshes a report that's still waiting. Once each.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
const fs = require('fs');
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
delete process.env.ANTHROPIC_API_KEY;
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), WR = L('crmWeeklyReports'), G = L('crmJobGuide');
const tag = Date.now().toString(36);

const sent = [];
const resend = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  try { sent.push(JSON.parse(b)); } catch (e) { /* not JSON */ }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'em_' + sent.length })); }); });
const to = (addr) => sent.filter(m => [].concat(m.to || []).some(x => String(x).includes(addr)));

function at(weekday, hour, min = 5) {
  const d = new Date(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date()) + 'T00:00:00Z'); d.setUTCHours(hour + 6, min, 0, 0); // CST
  for (let i = 0; i < 14; i++) { const w = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short' }).format(d); if (w === weekday) return d; d.setUTCDate(d.getUTCDate() + 1); }
  return d;
}
const dayOf = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);

(async () => {
  await new Promise(r => resend.listen(0, r));
  process.env.RESEND_API_KEY = 're_test'; process.env.RESEND_API_BASE = `http://127.0.0.1:${resend.address().port}`;
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Week Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `wk${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email, phone, address) VALUES ($1, $2, '713-555-0100', '1 Main St, Houston TX 77002')`, [t, `office@${D}`]);
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Moran Levi'), sam = await add('admin', 'admin', 'Samantha V.'), alex = await add('alex', 'project_manager', 'Alex Cheng');
    await L('crmApprovals').saveSettings(t, { backupUserId: sam });
    const mk = async (title, name, email) => {
      const d = await crm.createDeal({ tenantId: t, name, email, title, address: `${title} St`, userId: levi });
      await crm.changeStage({ tenantId: t, dealId: d.id, stage: 'production', userId: levi });
      await crm.updateDeal({ tenantId: t, dealId: d.id, patch: { pmUserId: alex }, userId: levi });
      await query(`UPDATE crm_deals SET value = 80000 WHERE id = $1`, [d.id]);
      return d;
    };
    const ruiz = await mk('Ruiz kitchen', 'Ana Ruiz', `ana${tag}@home.test`), hoke = await mk('Hoke bath', 'Tom Hoke', `tom${tag}@home.test`);
    const fri = at('Fri', 15), week = WR.weekOf(dayOf(fri));
    assert.equal(new Date(week.start + 'T12:00:00Z').getUTCDay(), 1, 'the week starts Monday'); assert.equal(week.end, dayOf(fri));
    const addDay = (n) => { const d = new Date(week.start + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

    // 1. Friday's daily update asks for next week's plan; Thursday's doesn't.
    const planFri = await G.buildPlan({ tenant_id: t, deal_id: ruiz.id, day: week.end });
    const planThu = await G.buildPlan({ tenant_id: t, deal_id: ruiz.id, day: addDay(3) });
    assert.equal(planFri.isFriday, true); assert.equal(planThu.isFriday, false);
    const ins = (u) => G.instructions({ name: 'Alex Cheng' }, { title: 'Ruiz kitchen', client: 'Ana Ruiz' }, u, { answers: {}, photo_areas: {} });
    assert.match(ins(planFri), /next_week: it's Friday: ask for next week's plan/); assert.match(ins(planThu), /next_week: only on Fridays; skip/);

    // The week: daily updates Monday to Friday (Friday's with the plan and photos), a change order, draws, a delay notice.
    const photo = fs.readFileSync(R + '/test/fixtures/site-photo.jpg');
    const pics = []; for (let k = 0; k < 3; k++) pics.push((await L('crmPortal').addFile({ tenantId: t, dealId: ruiz.id, filename: `k${k}.jpg`, buffer: photo, folder: 'photos', userId: alex })).id);
    for (let n = 0; n < 4; n++) await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, summary) VALUES ($1, $2, $3, $4, 'done', $5)`,
      [t, ruiz.id, alex, addDay(n), JSON.stringify({ headline: `Day ${n + 1}: cabinets going in.`, done: [`Cabinet run ${n + 1} installed`], issues: [{ text: 'Crew short one man', urgent: false }], next: [], client: [] })]);
    await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, summary, answers, photo_file_ids, photo_areas) VALUES ($1, $2, $3, $4, 'done', $5, $6, $7, $8)`,
      [t, ruiz.id, alex, week.end, JSON.stringify({ headline: 'Counters templated.', done: ['Counters templated'], issues: [], next: [], client: [] }),
        JSON.stringify({ next_week: { items: [{ what: 'Counters installed', days: 'Tue', who: 'Stone Co' }, { what: 'Backsplash tile', days: 'Thu-Fri' }], client_decisions: ['Pick the grout color by Wednesday'] } }),
        pics, JSON.stringify({ [pics[0]]: 'Kitchen', [pics[1]]: 'Kitchen', [pics[2]]: 'Pantry' })]);
    await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, summary) VALUES ($1, $2, $3, $4, 'done', $5)`, [t, hoke.id, alex, addDay(1), JSON.stringify({ headline: 'Tile started.', done: ['Shower tile started'], issues: [], next: [], client: [] })]);
    await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status) VALUES ($1, $2, $3, $4, 'sent')`, [t, hoke.id, alex, week.end]); // Friday's not in
    await query(`INSERT INTO crm_change_orders (tenant_id, deal_id, number, title, amount, days_added, status) VALUES ($1, $2, 101, 'Pot filler', 1650, 1, 'approved'), ($1, $2, 102, 'Hall chandelier', 350, 0, 'sent'), ($1, $2, 103, 'Not approved by the PM yet', 999, 0, 'draft')`, [t, ruiz.id]);
    await query(`INSERT INTO crm_draws (tenant_id, deal_id, title, pct, position) VALUES ($1, $2, 'Deposit', 10, 0), ($1, $2, 'Cabinets in', 40, 1)`, [t, ruiz.id]);
    await query(`INSERT INTO crm_draws (tenant_id, deal_id, title, pct, on_complete, position) VALUES ($1, $2, 'Final payment', NULL, true, 2)`, [t, ruiz.id]);
    const delay = await L('crmApprovals').create({ tenantId: t, dealId: ruiz.id, kind: 'email', title: 'Delay notice: Schedule update for your kitchen', payload: {} });
    await query(`UPDATE crm_approvals SET status = 'approved', decided_at = $2 WHERE id = $1`, [delay.id, new Date(week.end + 'T15:00:00Z')]);

    // 2. Before 4pm Friday (and other days): nothing.
    assert.equal((await WR.processWeekly({ now: at('Thu', 16), onlyTenantId: t })).built, 0);
    assert.equal((await WR.processWeekly({ now: at('Fri', 15, 55), onlyTenantId: t })).built, 0);

    // 3. 4pm: one report per job, each waiting for Alex's OK; Alex gets a link for each. Once.
    sent.length = 0;
    assert.equal((await WR.processWeekly({ now: at('Fri', 16), onlyTenantId: t })).built, 2);
    assert.equal((await WR.processWeekly({ now: at('Fri', 16, 10), onlyTenantId: t })).built, 0, 'once');
    const mails = to(`alex@${D}`);
    assert.equal(mails.length, 2); assert.ok(mails.every(m => /ready for your OK/.test(m.subject)));
    assert.equal(to(`ana${tag}`).length + to(`tom${tag}`).length, 0, 'nothing to a client yet');
    const linkOf = (job) => mails.find(m => m.subject.includes(job)).text.match(/\/wr\/([0-9a-f]{48})/)[1];
    const rTok = linkOf('Ruiz kitchen'), hTok = linkOf('Hoke bath');
    assert.match(mails.find(m => m.subject.includes('Hoke')).text, /Today’s daily update isn’t in yet/);
    const ap = (await query(`SELECT kind, status, approver_user_id, payload FROM crm_approvals WHERE deal_id = $1 AND kind = 'report'`, [ruiz.id])).rows[0];
    assert.equal(ap.status, 'pending'); assert.equal(ap.approver_user_id, alex); assert.ok(ap.payload.weeklyReportId);

    // What's in it.
    const v = await WR.view(rTok);
    assert.equal(v.status, 'pending'); assert.match(v.letter, /^Hi Ana/); assert.equal(v.week.includes('to'), true);
    assert.deepEqual(v.nextWeek, ['Counters installed', 'Backsplash tile']); assert.deepEqual(v.decisions, ['Pick the grout color by Wednesday']);
    assert.deepEqual(v.cos.map(c => [c.number, c.status]), [[101, 'Signed'], [102, 'Waiting for your signature']], 'drafts the PM hasn’t approved stay out');
    assert.deepEqual(v.draws.items.map(d => [d.title, Math.round(d.amount)]), [['Deposit', 8000], ['Cabinets in', 32000], ['Final payment', 40000]]);
    assert.equal(v.draws.items[2].status, 'When the job is complete');
    assert.equal(v.delays.filter(d => d.sent).length, 1); assert.equal(v.photos, 3);
    assert.ok(v.highlights.includes('Cabinet run 1 installed')); assert.ok(!JSON.stringify(v).includes('Crew short'), 'internal problems stay out');
    const pdf = (await WR.pdfFor(ap.payload.weeklyReportId)).buf.toString('latin1');
    for (const re of [/^%PDF/, /Weekly Progress Report/, /Pot filler/, /Waiting for your signature/, /Counters installed/, /Delay notice sent/, /Final payment/]) assert.match(pdf, re);
    assert.equal((pdf.match(/\/Subtype \/Image/g) || []).length, 3);
    assert.doesNotMatch(pdf, /Not approved by the PM yet|Crew short/);

    // 4. 4:30: Alex is reminded (once each).
    sent.length = 0;
    assert.equal((await WR.processWeekly({ now: at('Fri', 16, 31), onlyTenantId: t })).reminded, 2);
    assert.equal((await WR.processWeekly({ now: at('Fri', 16, 40), onlyTenantId: t })).reminded, 0);
    assert.ok(to(`alex@${D}`).every(m => /^Reminder:/.test(m.subject))); assert.equal(to(`admin@${D}`).length, 0);

    // Alex sends Hoke's, changing the note. The rest is still waiting at 5pm.
    const edited = 'Hi Tom,\n\nTile is underway in the shower. Next week we finish it.\n\nAny questions, just reply.';
    const hv = await WR.decideOnPage(hTok, { decision: 'approve', letter: edited });
    assert.equal(hv.status, 'sent'); assert.equal(hv.letter, edited);
    const tm = to(`tom${tag}`);
    assert.equal(tm.length, 1); assert.match(tm[0].subject, /Your weekly report: Hoke bath/); assert.match(tm[0].text, /Tile is underway/); assert.match(tm[0].text, /\/p\/[A-Za-z0-9_-]+/);
    assert.equal(tm[0].attachments.length, 1); assert.match(tm[0].attachments[0].filename, /Weekly report - Hoke bath\.pdf$/);
    const hf = (await query(`SELECT folder, shared FROM crm_files WHERE deal_id = $1 AND filename LIKE '%Weekly report%'`, [hoke.id])).rows;
    assert.deepEqual(hf, [{ folder: 'reports', shared: true }], 'in the client’s folder and on their project page');
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM crm_portal_updates WHERE deal_id = $1 AND body LIKE 'Hi Tom%'`, [hoke.id])).rows[0].n, 1);
    await assert.rejects(WR.decideOnPage(hTok, { decision: 'approve' }), /already sent/);

    // 5. 5pm: Samantha hears about Ruiz (not Hoke, sent); next week's plans go to Samantha and Moran. Once.
    sent.length = 0;
    const five = await WR.processWeekly({ now: at('Fri', 17), onlyTenantId: t });
    assert.equal(five.escalated, 1); assert.equal(five.plans, 2);
    const samMails = to(`admin@${D}`);
    assert.ok(samMails.some(m => /Not approved yet: this week’s report for Ruiz kitchen \(Alex Cheng\)/.test(m.subject)));
    assert.ok(!samMails.some(m => /Hoke bath \(Alex/.test(m.subject)));
    for (const who of [`admin@${D}`, `levi@${D}`]) {
      const p = to(who).find(m => /Next week’s plans/.test(m.subject));
      assert.ok(p, who); assert.match(p.text, /Ruiz kitchen \(Alex Cheng\)\n  - Counters installed · Tue · Stone Co\n  - Backsplash tile · Thu-Fri\n  - Client to decide: Pick the grout color by Wednesday/);
      assert.match(p.text, /Hoke bath \(Alex Cheng\)\n  - Today’s update isn’t in yet/);
    }
    sent.length = 0;
    const again = await WR.processWeekly({ now: at('Fri', 17, 20), onlyTenantId: t });
    assert.equal(again.escalated + again.plans, 0, 'once');
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM crm_inbox WHERE deal_id = $1 AND dedupe_key LIKE 'approval:%:weekly-late'`, [ruiz.id])).rows[0].n, 1);

    // 6. A daily update after 4pm refreshes the waiting report; a skipped one sends nothing.
    await query(`UPDATE crm_job_updates SET summary = jsonb_set(summary, '{done}', '["Counters templated", "Sink base set"]') WHERE deal_id = $1 AND day = $2`, [ruiz.id, week.end]);
    const re = await WR.onDailyUpdate({ tenant_id: t, deal_id: ruiz.id, day: week.end });
    assert.equal(re.rebuilt, true); assert.ok((await WR.view(rTok)).highlights.includes('Sink base set'));
    sent.length = 0;
    const rv = await WR.decideOnPage(rTok, { decision: 'reject' });
    assert.equal(rv.status, 'skipped'); assert.equal(to(`ana${tag}`).length, 0);
    assert.equal((await query(`SELECT status FROM crm_approvals WHERE deal_id = $1 AND kind = 'report'`, [ruiz.id])).rows[0].status, 'rejected');
    assert.equal((await WR.onDailyUpdate({ tenant_id: t, deal_id: ruiz.id, day: week.end })), null, 'a decided report stays as it is');

    // 7. The old Friday "homeowner update" draft isn't made for jobs with daily updates.
    await query(`UPDATE crm_deals SET update_draft_at = NULL WHERE tenant_id = $1`, [t]);
    await L('crmAssist').processWeeklyUpdates({ now: at('Fri', 11) });
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM crm_deals WHERE tenant_id = $1 AND update_draft IS NOT NULL`, [t])).rows[0].n, 0);

    console.log('WEEKLY REPORTS SCENARIO PASSED');
  } catch (e) {
    console.error('WEEKLY REPORTS SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    resend.close();
    await query(`DELETE FROM app_flags WHERE key LIKE $1`, [`next_week:${t}:%`]).catch(() => {});
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
