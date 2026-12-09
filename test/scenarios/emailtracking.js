// Email tracking (phase 1): every email with someone outside the company is kept and sorted to
// a job and client (a customer's address, an address learned, the same conversation; the rest by
// the AI or a person, once); newsletters and team-only email aren't; and how often each PM writes
// to each client is counted.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
delete process.env.RESEND_API_KEY;
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), G = L('crmGoogle'), sorter = L('crmEmailSort'), stats = L('crmEmailStats');
const tag = Date.now().toString(36);

// A stand-in for the AI: answers in order.
const answers = [];
const ai = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(answers.shift() || { emails: [] }) }], stop_reason: 'end_turn' })); }); });

let n = 0;
const msg = ({ from, to, subject, thread = null, at = new Date(), headers = [] }) => ({ id: 'g' + (++n) + tag, threadId: thread || 't' + n + tag, internalDate: String(at.getTime()), snippet: subject,
  payload: { headers: [{ name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: subject }, { name: 'Message-ID', value: `<${n}.${tag}@mail>` }, ...headers] } });

(async () => {
  await new Promise(r => ai.listen(0, r));
  process.env.ANTHROPIC_API_KEY = 'test'; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${ai.address().port}`;
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Track Co', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `track${tag}.test`;
    const add = async (nm, role) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${nm}@${D}`, nm, role])).rows[0].id;
    const levi = await add('levi', 'owner'), alex = await add('alex', 'project_manager'), josh = await add('josh', 'project_manager');
    const shapiro = await crm.createDeal({ tenantId: t, name: 'Beverly Shapiro', email: `bev${tag}@home.test`, address: '5 Oak St, Houston TX', title: 'Shapiro remodel', userId: levi });
    const hoke = await crm.createDeal({ tenantId: t, name: 'Tom Hoke', address: '9 Elm St, Houston TX', title: 'Hoke residence', userId: levi }); // no email on file
    for (const d of [shapiro, hoke]) await crm.changeStage({ tenantId: t, dealId: d.id, stage: 'production', userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: shapiro.id, patch: { pmUserId: alex }, userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: hoke.id, patch: { pmUserId: josh }, userId: levi });
    await query(`INSERT INTO crm_vendors (tenant_id, name, email) VALUES ($1, 'Gulf Framing', $2)`, [t, `gulf${tag}@sub.test`]);
    const box = (email) => ({ id: 0, email });
    const rec = (m, mailbox, history = false) => G.recordEmail({ tenantId: t, domain: D, mailbox: box(mailbox), msg: m, history });
    const row = async (r) => (await query(`SELECT * FROM crm_emails WHERE id = $1`, [r.id])).rows[0];
    const DAY = 86400000, now = Date.now();

    // 1. A customer known by their address: on the job, a client email. Alex (PM) writes to her.
    const a1 = await rec(msg({ from: `alex@${D}`, to: `bev${tag}@home.test`, subject: 'Tile samples', at: new Date(now - 3 * DAY), thread: 'th1' }), `alex@${D}`);
    const r1 = await row(a1);
    assert.equal(r1.deal_id, shapiro.id); assert.equal(r1.party, 'client'); assert.equal(r1.sorted_by, 'contact'); assert.equal(r1.user_id, alex); assert.equal(r1.direction, 'out');
    const a2 = await rec(msg({ from: `bev${tag}@home.test`, to: `alex@${D}`, subject: 'Re: Tile samples', at: new Date(now - 2 * DAY), thread: 'th1' }), `alex@${D}`);
    assert.equal((await row(a2)).direction, 'in');
    // Her husband, same conversation: sorted by the conversation.
    const a3 = await rec(msg({ from: `brad${tag}@home.test`, to: `alex@${D}`, subject: 'Re: Tile samples', at: new Date(now - 2 * DAY + 3600000), thread: 'th1' }), `alex@${D}`);
    assert.equal((await row(a3)).deal_id, shapiro.id); assert.equal((await row(a3)).sorted_by, 'thread');

    // 2. Not kept: team-only email, a newsletter.
    assert.equal(await rec(msg({ from: `levi@${D}`, to: `alex@${D}`, subject: 'Internal' }), `levi@${D}`), null);
    assert.equal(await rec(msg({ from: `news@store${tag}.test`, to: `levi@${D}`, subject: 'Sale', headers: [{ name: 'List-Unsubscribe', value: '<x>' }] }), `levi@${D}`), null);

    // 3. Someone unknown: kept, waiting to be sorted. The AI places it when sure (and learns the address).
    const u1 = await rec(msg({ from: `tom.hoke${tag}@mail.test`, to: `josh@${D}`, subject: 'Question about 9 Elm St windows', at: new Date(now - DAY), thread: 'th2' }), `josh@${D}`);
    const u2 = await rec(msg({ from: `bank${tag}@lender.test`, to: `levi@${D}`, subject: 'Statement', at: new Date(now - DAY) }), `levi@${D}`);
    const u3 = await rec(msg({ from: `who${tag}@else.test`, to: `levi@${D}`, subject: 'Hello', at: new Date(now - DAY) }), `levi@${D}`);
    assert.equal((await row(u1)).needs_sort, true);
    const projectsIndex = async () => 0; // the prompt lists projects newest first; find the Hoke index from the stand-in's view
    answers.push({ emails: [
      { id: String(u1.id), project: null, party: 'client', sure: true }, // filled in below once we know the index
      { id: String(u2.id), project: null, party: 'other', sure: true },
      { id: String(u3.id), project: null, party: 'client', sure: false }
    ] });
    // The project order the AI sees: most recent activity first.
    const order = (await query(`SELECT id FROM crm_deals WHERE tenant_id = $1 ORDER BY last_activity_at DESC`, [t])).rows.map(x => x.id);
    answers[0].emails[0].project = order.indexOf(hoke.id);
    const s1 = await sorter.processSorting({ onlyTenantId: t });
    assert.equal(s1.sorted, 1);
    const ru1 = await row(u1);
    assert.equal(ru1.deal_id, hoke.id); assert.equal(ru1.sorted_by, 'ai'); assert.equal(ru1.party, 'client');
    assert.equal((await query(`SELECT email FROM crm_contacts c JOIN crm_deals d ON d.contact_id = c.id WHERE d.id = $1`, [hoke.id])).rows[0].email, `tom.hoke${tag}@mail.test`, 'the client’s address is learned');
    assert.equal((await row(u2)).needs_sort, false, 'the bank: not a job, settled');
    assert.equal((await row(u3)).needs_sort, true, 'unsure: waits for a person');
    // The next email from Tom sorts itself.
    const u4 = await rec(msg({ from: `tom.hoke${tag}@mail.test`, to: `josh@${D}`, subject: 'Another one', at: new Date(now - 3600000) }), `josh@${D}`);
    assert.equal((await row(u4)).deal_id, hoke.id);

    // 4. A person sorts the unsure one; "not a job" also covers that person's next emails.
    const list = await sorter.unsorted(t);
    assert.deepEqual(list.map(x => x.subject), ['Hello']);
    await sorter.place({ tenantId: t, emailId: u3.id, dealId: null, party: 'personal', by: 'person', userId: levi });
    const u5 = await rec(msg({ from: `who${tag}@else.test`, to: `levi@${D}`, subject: 'Again', at: new Date() }), `levi@${D}`);
    await sorter.processSorting({ onlyTenantId: t });
    assert.equal((await row(u5)).needs_sort, false); assert.equal((await row(u5)).party, 'personal');
    // A sub: kept as a vendor email.
    const v1 = await rec(msg({ from: `gulf${tag}@sub.test`, to: `alex@${D}`, subject: 'Framing Monday', at: new Date() }), `alex@${D}`);
    assert.equal((await row(v1)).party, 'vendor');

    // 5. Older mail read later: kept and sorted, but it never stops follow-ups or drafts replies.
    const h1 = await rec(msg({ from: `bev${tag}@home.test`, to: `alex@${D}`, subject: 'Old note', at: new Date(now - 200 * DAY) }), `alex@${D}`, true);
    assert.equal((await row(h1)).history, true); assert.equal((await row(h1)).deal_id, shapiro.id);
    assert.ok(!(await query(`SELECT body FROM crm_activities WHERE deal_id = $1`, [shapiro.id])).rows.some(x => /Old note/.test(x.body)), 'nothing on the timeline');

    // 6. How often each PM writes to each client.
    // Josh answers Tom two hours later.
    await rec(msg({ from: `josh@${D}`, to: `tom.hoke${tag}@mail.test`, subject: 'Re: Question about 9 Elm St windows', at: new Date(now - DAY + 2 * 3600000), thread: 'th2' }), `josh@${D}`);
    const o = await stats.overview(t, { days: 30 });
    const pa = o.pms.find(p => p.name === 'alex'), pj = o.pms.find(p => p.name === 'josh');
    assert.equal(pa.emailsToClients, 1); assert.equal(pa.jobs, 1);
    const js = o.jobs.find(j => j.dealId === shapiro.id);
    assert.equal(js.sentByPm, 1); assert.equal(js.received, 2); assert.equal(js.daysSincePm, 3); assert.equal(js.unanswered, 2, 'Beverly and Brad haven’t had an answer');
    const jh = o.jobs.find(j => j.dealId === hoke.id);
    assert.equal(jh.avgReplyHours, 2); assert.equal(pj.emailsToClients, 1);
    assert.equal(jh.unanswered, 1, 'his newest email is still waiting');
    assert.equal(o.unsorted, 0);
    const fd = await stats.forDeal(t, shapiro.id);
    assert.ok(fd.emails.length >= 4); assert.equal(fd.numbers.pm, 'alex');
    const cov = await stats.coverage(t);
    assert.equal(cov.length, 3); assert.ok(cov.every(p => !p.connected));
    console.log('EMAIL TRACKING SCENARIO PASSED');
  } catch (e) {
    console.error('EMAIL TRACKING SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    ai.close();
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
