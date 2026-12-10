// The client survey:
//  - monthly by default: due a month after the job started, then a month after the last one;
//    each job can change how often (every 2 weeks … every 3 months, or off);
//  - weekday working hours only; while emails are paused, nothing goes;
//  - the client answers 1 to 5 for punctuality, communication and quality, and any issues; every
//    answer is needed; answering twice is refused; the reminder's link and the first one both work;
//  - one reminder after 5 days unanswered;
//  - low scores or an issue: Samantha and the PM are emailed, an inbox item, the jobs board;
//  - it goes on the PM's record (the ledger: happy / ok / unhappy) and the scorecard.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), SV = L('crmSurveys'), E = L('email');
const tag = Date.now().toString(36);

const sent = [];
const resend = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  try { sent.push(JSON.parse(b)); } catch (e) { /* not JSON */ }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'em_' + sent.length })); }); });
const to = (addr) => sent.filter(m => [].concat(m.to || []).some(x => String(x).includes(addr)));
const tokIn = (s) => (String(s).match(/\/survey\/([0-9a-f]{48})/) || [])[1];
// A weekday at 10am Central, n days from a start.
const at10 = (d) => { const x = new Date(d); while (!(x.getUTCDay() % 6)) x.setUTCDate(x.getUTCDate() + 1); x.setUTCHours(16, 0, 0, 0); return x; };
const plus = (d, n) => new Date(new Date(d).getTime() + n * 86400000);

(async () => {
  await new Promise(r => resend.listen(0, r));
  process.env.RESEND_API_KEY = 're_test'; process.env.RESEND_API_BASE = `http://127.0.0.1:${resend.address().port}`;
  const wasPaused = await E.paused();
  await E.setPaused(false);
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Survey Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `srv${tag}.test`;
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Moran Levi'), alex = await add('alex', 'project_manager', 'Alex Cheng'); await add('sam', 'admin', 'Samantha Reyes');
    const client = `ana@${D}`;
    const deal = await crm.createDeal({ tenantId: t, name: 'Ana Ruiz', email: client, title: 'Ruiz home', userId: levi });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'production', userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: deal.id, patch: { pmUserId: alex }, userId: levi });
    const start = new Date('2026-06-01T15:00:00Z');
    await query(`UPDATE crm_deals SET stage_entered_at = $2 WHERE id = $1`, [deal.id, start]);

    // 1. Monthly: not before a month; a weekend or the evening: no; then sent.
    let j = await SV.forJob(t, deal.id);
    assert.equal(j.every, 'monthly'); assert.equal(new Date(j.nextDue).toISOString().slice(0, 10), '2026-07-01');
    assert.equal((await SV.processSurveys({ onlyTenantId: t, now: at10(plus(start, 20)) })).sent, 0, 'not yet');
    assert.equal((await SV.processSurveys({ onlyTenantId: t, now: new Date('2026-07-04T16:00:00Z') })).sent, 0, 'a Saturday');
    assert.equal((await SV.processSurveys({ onlyTenantId: t, now: new Date('2026-07-01T23:30:00Z') })).sent, 0, '6:30pm');
    await E.setPaused(true);
    assert.equal((await SV.processSurveys({ onlyTenantId: t, now: at10(plus(start, 31)) })).paused, true, 'paused: it waits');
    await E.setPaused(false);
    let r = await SV.processSurveys({ onlyTenantId: t, now: at10(plus(start, 31)) });
    assert.equal(r.sent, 1);
    assert.equal((await SV.processSurveys({ onlyTenantId: t, now: at10(plus(start, 32)) })).sent, 0, 'not twice');
    const m1 = to(client)[0];
    assert.match(m1.subject, /How is your project going\? \(Ruiz home\)/); assert.match(m1.text, /Punctuality: Does the crew show up/);
    const tok1 = tokIn(m1.text);
    // 2. A reminder after 5 days; both links work.
    const sv = (await query(`SELECT id FROM crm_client_surveys WHERE deal_id = $1`, [deal.id])).rows[0];
    await query(`UPDATE crm_client_surveys SET sent_at = now() - interval '6 days' WHERE id = $1`, [sv.id]);
    sent.length = 0;
    r = await SV.processSurveys({ onlyTenantId: t, now: at10(new Date()) });
    assert.equal(r.reminded, 1); assert.match(to(client)[0].subject, /^Reminder: How is your project going/);
    const tok2 = tokIn(to(client)[0].text);
    assert.equal((await SV.view(tok1)).answered, false); assert.equal((await SV.view(tok2)).job, 'Ruiz home');
    assert.equal((await SV.processSurveys({ onlyTenantId: t, now: at10(new Date()) })).reminded, 0, 'one reminder');

    // 3. Answers: all three needed; low scores and an issue tell Samantha and the PM.
    await assert.rejects(SV.answer(tok1, { punctuality: 4, communication: 6, quality: 3 }), /pick a number from 1 to 5/);
    await assert.rejects(SV.answer(tok1, { punctuality: 4, quality: 3 }), /pick a number/);
    sent.length = 0;
    const v = await SV.answer(tok1, { punctuality: 2, communication: 4, quality: 5, issues: 'The crew left the side gate open twice.' });
    assert.equal(v.answered, true);
    await assert.rejects(SV.answer(tok2, { punctuality: 5, communication: 5, quality: 5 }), /already have your answers/);
    // The PM hears now; Samantha in her 5pm email.
    assert.equal(to(`sam@${D}`).length, 0); assert.equal(to(`alex@${D}`).length, 1);
    const sh = (await query(`SELECT subject, body, link FROM crm_team_mail WHERE to_email = $1 AND sent_at IS NULL ORDER BY id`, [`sam@${D}`])).rows;
    assert.equal(sh.length, 1); assert.match(sh[0].body, /Punctuality 2\/5, communication 4\/5, quality 5\/5\. Issues: “The crew left the side gate open twice\.”/);
    assert.ok((await query(`SELECT 1 FROM crm_inbox WHERE tenant_id = $1 AND kind = 'survey'`, [t])).rows.length);
    // The jobs board: yellow, low on punctuality.
    const b = await L('crmJobBoard').board(t);
    assert.ok(b.jobs.find(x => x.title === 'Ruiz home').reasons.some(x => /The client’s survey: low on punctuality; they wrote: “The crew left the side gate open twice\.”/.test(x.text)));

    // 4. The PM's record: 3.7 average is "ok"; the scorecard's happy-clients rate.
    await L('crmAccountability').sync({ tenantId: t, all: true });
    const led = (await query(`SELECT user_id, outcome, detail FROM crm_pm_ledger WHERE tenant_id = $1 AND kind = 'client_survey'`, [t])).rows;
    assert.equal(led.length, 1); assert.equal(led[0].user_id, alex); assert.equal(led[0].outcome, 'ok'); assert.equal(led[0].detail.average, 3.7);
    const card = await L('crmAccountability').scorecard({ tenantId: t, from: '2020-01-01', to: '2030-01-01' });
    assert.equal(card.people.find(x => x.userId === alex).rates.clientsHappy, 0);

    // 5. How often, per job: every 2 weeks moves the next one up; off stops it; bad values refused.
    j = await SV.setEvery({ tenantId: t, dealId: deal.id, every: '2weeks' });
    const last = (await query(`SELECT sent_at FROM crm_client_surveys WHERE deal_id = $1`, [deal.id])).rows[0].sent_at;
    assert.equal(+new Date(j.nextDue), +plus(last, 14));
    await assert.rejects(SV.setEvery({ tenantId: t, dealId: deal.id, every: 'daily' }), /Pick how often/);
    j = await SV.setEvery({ tenantId: t, dealId: deal.id, every: 'off' });
    assert.equal(j.nextDue, null);
    assert.equal((await SV.processSurveys({ onlyTenantId: t, now: at10(plus(new Date(), 400)) })).sent, 0, 'off');
    // "Send one now" works even when off; not twice in 2 days.
    sent.length = 0;
    await SV.sendNow({ tenantId: t, dealId: deal.id, userId: levi });
    assert.equal(to(client).length, 1);
    await assert.rejects(SV.sendNow({ tenantId: t, dealId: deal.id, userId: levi }), /in the last 2 days/);
    j = await SV.forJob(t, deal.id);
    assert.deepEqual([j.surveys.length, j.surveys[0].sent_by, j.average], [2, 'Moran Levi', 3.7]);

    console.log('SURVEYS SCENARIO PASSED');
  } catch (e) {
    console.error('SURVEYS SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    resend.close();
    await E.setPaused(wasPaused).catch(() => {});
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
