// Phase 2, the daily 3pm job update: Monday's email asks each PM for their Gantt charts (the
// office copied); a chart sent in is read and filed on its job (Schedules). At 3pm each PM gets one
// email with a link per job they manage; a link opens that job's update with no sign-in; Eagle I
// opens on what's underway per the Gantt chart; photos go on the job; when it's done a summary is
// filed (Daily reports, the site log), urgent problems go up straight away and the rest in the
// 6pm email. One update per job per day; expired links don't open.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
delete process.env.RESEND_API_KEY;
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), JU = L('crmJobUpdates'), GT = L('crmGantt');
const tag = Date.now().toString(36);

const answers = [];
const ai = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  const next = answers.shift();
  const text = next === undefined ? '{}' : typeof next === 'string' ? next : JSON.stringify(next);
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' })); }); });

// A weekday in Central time at a given hour, for the schedules.
function at(weekday, hour) {
  // From today's Houston date (after 6pm there it's already tomorrow in UTC).
  const d = new Date(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date()) + 'T00:00:00Z'); d.setUTCHours(hour + 6, 5, 0, 0); // CST
  for (let i = 0; i < 14; i++) { const w = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short' }).format(d); if (w === weekday) return d; d.setUTCDate(d.getUTCDate() + 1); }
  return d;
}

(async () => {
  await new Promise(r => ai.listen(0, r));
  process.env.ANTHROPIC_API_KEY = 'test'; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${ai.address().port}`;
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Update Co', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `upd${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email, address) VALUES ($1, $2, '1 Main St, Houston TX 77002')`, [t, `office@${D}`]);
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Levi'), alex = await add('alex', 'project_manager', 'Alex Cheng'), maria = await add('office', 'member', 'Maria Vidal');
    const mk = async (title, name) => { const d = await crm.createDeal({ tenantId: t, name, title, address: `${title} St`, userId: levi }); await crm.changeStage({ tenantId: t, dealId: d.id, stage: 'production', userId: levi }); await crm.updateDeal({ tenantId: t, dealId: d.id, patch: { pmUserId: alex }, userId: levi }); return d; };
    const shapiro = await mk('Shapiro remodel', 'Beverly Shapiro'), hoke = await mk('Hoke residence', 'Tom Hoke');
    const sent = []; const send = async (m) => { sent.push(m); return { id: 'x' }; };

    // 1. Monday 8am: Alex is asked for his Gantt charts, Maria copied. Once a week.
    const mon = at('Mon', 8);
    assert.equal((await GT.processRequests({ now: mon, send, appUrl: 'https://x.test', onlyTenantId: t })).asked, 1);
    assert.equal(sent[0].to, `alex@${D}`); assert.deepEqual(sent[0].cc, [`office@${D}`]); assert.equal(sent[0].essential, true);
    assert.match(sent[0].text, /Shapiro remodel/); assert.match(sent[0].text, /Hoke residence/);
    assert.equal((await GT.processRequests({ now: mon, send, onlyTenantId: t })).asked, 0, 'once a week');
    const gtoken = /\/g\/([0-9a-f]{48})/.exec(sent[0].text)[1];
    // He uploads one chart; Eagle I reads it and files it on the Shapiro job (Schedules).
    const order = (await query(`SELECT d.id FROM crm_deals d WHERE d.tenant_id = $1 AND d.stage IN ('signed', 'production', 'proposal', 'in_design', 'design_agreement') ORDER BY (d.pm_user_id = $2) DESC NULLS LAST, d.updated_at DESC`, [t, alex])).rows.map(r => r.id);
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    answers.push({ jobs: [{ project: order.indexOf(shapiro.id), phases: [{ name: 'Demo', start: '2026-11-01', end: '2026-11-10', percent: 100, status: 'done' }, { name: 'Tile', start: today, end: today, percent: 40, status: 'underway' }], notes: 'Inspection Friday' }] });
    const up = await GT.uploadByToken(gtoken, { filename: 'Shapiro Gantt.pdf', buf: Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(200, 1)]) });
    assert.equal(up.jobs[0].dealId, shapiro.id); assert.equal(up.jobs[0].phases, 2);
    assert.equal((await query(`SELECT folder FROM crm_files WHERE deal_id = $1`, [shapiro.id])).rows[0].folder, 'schedules');
    assert.equal((await GT.latestFor(shapiro.id)).phases[1].name, 'Tile');
    assert.equal((await GT.pageFor(gtoken)).received.length, 1);

    // 2. 3pm: one email to Alex, a link per job. Once a day. The 3:30 check-in skips him.
    sent.length = 0;
    const wed = at('Wed', 15);
    const r = await JU.processUpdates({ now: wed, send, appUrl: 'https://x.test', onlyTenantId: t });
    assert.equal(r.emailed, 1); assert.equal(r.updates, 2);
    const links = [...sent[0].text.matchAll(/https:\/\/x\.test\/u\/([0-9a-f]{48})/g)].map(m => m[1]);
    assert.equal(links.length, 2); assert.equal(sent[0].essential, true);
    assert.equal((await JU.processUpdates({ now: wed, send, onlyTenantId: t })).emailed, 0, 'once a day');
    assert.equal(await JU.getsUpdates(alex), true); assert.equal(await JU.getsUpdates(maria), false);
    // He was sent the job updates, so the general 3:30 check-in skips him today; Maria still gets hers.
    const ckSent = []; const w330 = new Date(wed.getTime() + 30 * 60000);
    await L('crmCheckins').processCheckins({ now: w330, appUrl: 'https://x.test', send: async (m) => { ckSent.push(m); return { id: 'c' }; } });
    assert.ok(!ckSent.some(m => m.to === `alex@${D}`), 'no 3:30 check-in for the PM'); assert.ok(ckSent.some(m => m.to === `office@${D}`), 'Maria still gets hers');
    const shToken = links[sent[0].text.indexOf('Shapiro') < sent[0].text.indexOf('Hoke') ? 1 : 0];
    // Make sure we hold the Shapiro link (titles sort Hoke before Shapiro).
    const pick = async (tok) => (await JU.byToken(tok)).deal_id;
    const tok = (await pick(links[0])) === shapiro.id ? links[0] : links[1];
    void shToken;

    // 3. The link opens without signing in; Eagle I opens on what the Gantt chart says is underway.
    const o = await JU.open(tok);
    assert.equal(o.job, 'Shapiro remodel'); assert.match(o.opener, /Which rooms or areas/, 'the guided update starts with the areas (no open issues yet)');
    assert.equal(o.photoRule.ok, false); assert.equal(o.photoRule.min, 5);
    const ctx = await JU.contextFor(shapiro.id, o.day);
    assert.equal(ctx.gantt.phases.length, 2); assert.ok(ctx.clientFile && Array.isArray(ctx.earlierUpdates));
    // A photo: on the job (Photos), and on the update.
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 2)]);
    const ph = await JU.addPhoto(tok, { filename: 'tile.jpg', buf: jpg, area: 'Primary bath' });
    assert.equal((await query(`SELECT folder FROM crm_files WHERE id = $1`, [ph.id])).rows[0].folder, 'photos');
    // The conversation; the end of it files the summary.
    answers.push('Nice. Anything holding you up?');
    const m1 = await JU.message(tok, 'Tile is about half done in the primary bath.', { photoIds: [ph.id] });
    assert.equal(m1.ready, false); assert.match(m1.reply, /holding/);
    answers.push('Thanks Alex, got it. [[DONE]]');
    answers.push({ headline: 'Tile half done in the primary bath.', done: ['Primary bath tile about 50%'], issues: [{ text: 'Water leak found under the kitchen sink', urgent: true }, { text: 'Grout color not picked', urgent: false }], next: ['Finish tile Thursday'], client: ['Beverly to pick grout'], materials: [] });
    const m2 = await JU.message(tok, 'Found a leak under the kitchen sink, plumber needed today. Grout color still not picked.');
    assert.equal(m2.ready, true, 'Eagle I has what it needs; the PM submits');
    // Submitting needs 5 photos of each area worked on.
    const upd = (await JU.byToken(tok)).id;
    L('crmJobGuide').registerTools();
    await L('crmAssistant').TOOLS.ju_answer.run({ jobUpdateId: upd }, { section: 'areas', data: { list: ['Primary bath'] } });
    await assert.rejects(JU.finishByToken(tok), /5 photos of each area first: Primary bath \(1 of 5\)/);
    for (let i = 0; i < 4; i++) await JU.addPhoto(tok, { filename: `bath${i}.jpg`, buf: jpg, area: 'Primary bath' });
    const m2s = await JU.finishByToken(tok);
    assert.equal(m2s.issues.length, 2); assert.equal(m2s.photos, 5);
    const rep = (await query(`SELECT filename, folder, data FROM crm_files WHERE deal_id = $1 AND folder = 'reports'`, [shapiro.id])).rows[0];
    assert.match(rep.filename, /Daily report - Shapiro remodel\.pdf$/); assert.match(rep.data.toString('latin1'), /URGENT: Water leak/);
    assert.ok((await query(`SELECT body FROM crm_daily_logs WHERE deal_id = $1`, [shapiro.id])).rows.some(x => /Tile half done/.test(x.body)), 'on the site log');
    assert.ok((await query(`SELECT title FROM crm_inbox WHERE tenant_id = $1 AND kind = 'job_issue'`, [t])).rows.some(x => /Urgent on Shapiro remodel: Water leak/.test(x.title)), 'urgent: up straight away');
    await assert.rejects(JU.message(tok, 'one more thing'), /finished/);
    assert.equal((await JU.forDeal(shapiro.id))[0].status, 'done');

    // 4. 5pm (phase 5): the owner hears who hasn't sent theirs (the Hoke one isn't in yet). Once, not before 5.
    const DR = require('../../lib/crmDailyReports');
    sent.length = 0;
    assert.equal((await DR.processMissing({ now: at('Wed', 16), send, onlyTenantId: t })).sent, 0, 'not before 5pm');
    const five = at('Wed', 17);
    assert.equal((await DR.processMissing({ now: five, send, onlyTenantId: t })).sent, 1);
    assert.equal(sent[0].to, `levi@${D}`); assert.match(sent[0].subject, /Not in yet: 1 of 2/); assert.match(sent[0].text, /Alex Cheng: Hoke residence/);
    assert.equal((await DR.processMissing({ now: five, send, onlyTenantId: t })).sent, 0, 'once');
    // 6pm: the owner already had every notice and the 5pm list, so no end-of-day email for him.
    sent.length = 0;
    assert.equal((await JU.processDigest({ now: at('Wed', 18), send, onlyTenantId: t })).sent, 0);

    // 5. A link from four days ago doesn't open.
    await query(`UPDATE crm_job_updates SET day = (now() AT TIME ZONE 'America/Chicago')::date - 4 WHERE token_hash IS NOT NULL AND deal_id = $1`, [hoke.id]);
    const old = links.find(l => l !== tok);
    await assert.rejects(JU.open(old), /expired/);
    await assert.rejects(JU.open('nope'), /expired/);
    console.log('JOB UPDATES SCENARIO PASSED');
  } catch (e) {
    console.error('JOB UPDATES SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    ai.close();
    await query(`DELETE FROM app_flags WHERE key LIKE $1`, [`job_digest:${t}:%`]).catch(() => {});
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
