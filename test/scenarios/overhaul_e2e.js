// End to end, the way people use it: the real server (its routes, sessions and pages), a made-up AI
// and a made-up email service. A Levi-style job goes through a whole stretch of work:
//  1. The draw schedule is read from the contract (with the contract's days to pay).
//  2. The owner makes the job's Gantt chart in Eagle I, changes it, undoes the change.
//  3. The company's payment terms: the owner sets them, the office can't.
//  4. The PM's daily update over the public link: answers, photos, submit. It sets off:
//     a Gantt chart change waiting for approval, and emails to subs and the supplier (held for the PM).
//  5. The PM tells Eagle I what to change on the Gantt change and on a sub email; the office can't.
//     The PM approves: the chart is the new version, the sub gets the changed email.
//  6. Framing done on the chart drafts the draw request; the PM gets the link, changes it by saying so,
//     approves it on the page; the client gets it with the due date, PDF attached.
//  7. A reminder email carries a no-sign-in link: the PM changes a held email from it, approves it;
//     another is rejected with a reason and never goes out.
//  8. The weekly report and the who's-working notice: changed by saying so on their pages.
//  9. A change order: can't be approved from the reminder link (it needs checking first); changed by
//     saying so, then approved in Eagle I; it goes to the client to sign.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const sign = require(R + '/node_modules/cookie-signature').sign;
const SECRET = 'e2e-' + crypto.randomBytes(8).toString('hex');
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const tag = Date.now().toString(36);
const PORT = 3990 + Math.floor(Math.random() * 8);
const BASE = `http://127.0.0.1:${PORT}`;

// ---------- the made-up email service: everything "sent" lands here ----------
const sent = [], everSent = [];
const resend = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  try { const m = JSON.parse(b); sent.push(m); everSent.push(m); } catch (e) { /* not JSON */ }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'em_' + sent.length })); }); });
const to = (addr) => sent.filter(m => [].concat(m.to || []).some(x => String(x).toLowerCase().includes(addr.toLowerCase())));

// ---------- the made-up AI: answers by what it's asked ----------
const aiLog = [];
let dailyAnswers = null;
const textOf = (c) => typeof c === 'string' ? c : (Array.isArray(c) ? c.map(x => x.text || (x.type === 'tool_result' ? '[tool_result]' : '')).join('\n') : '');
function answer(body) {
  const msgs = body.messages || [];
  const last = msgs[msgs.length - 1] || {};
  const p = textOf(last.content);
  // The assistant (the daily update conversation): it records the answers with its tools.
  if (body.tools && body.tools.length) {
    if (Array.isArray(last.content) && last.content.some(x => x.type === 'tool_result')) return { content: [{ type: 'text', text: 'Got it, thanks. Anything else from today?' }], stop_reason: 'end_turn' };
    if (dailyAnswers) { const a = dailyAnswers; dailyAnswers = null; aiLog.push('daily tools');
      return { content: a.map((x, i) => ({ type: 'tool_use', id: 'tu_' + i + crypto.randomBytes(3).toString('hex'), name: 'ju_answer', input: x })), stop_reason: 'tool_use' }; }
    return { content: [{ type: 'text', text: 'Thanks!' }], stop_reason: 'end_turn' };
  }
  const json = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }], stop_reason: 'end_turn' });
  if (/These are a home builder's files for one job/.test(p)) { aiLog.push('contract'); return json({ found: true, contract_total: 300000, pay_days: 5, file: 1, draws: [
    { title: 'Deposit', pct: 10, milestone: 'At signing', at_signing: true },
    { title: 'Draw 2: Framing', pct: 30, milestone: 'Framing complete', phase: 'Framing' },
    { title: 'Draw 3: Drywall', pct: 30, milestone: 'Drywall complete', phase: 'Drywall' },
    { title: 'Final payment', milestone: 'Completion', final: true }] }); }
  if (/This email is waiting for approval before it's sent/.test(p)) {
    aiLog.push('revise email');
    const said = (p.match(/said what to change: ("(?:[^"\\]|\\.)*")/) || [])[1];
    const subj = JSON.parse((p.match(/Subject: ("(?:[^"\\]|\\.)*")/) || [, '""'])[1]);
    const body0 = p.split('Email:\n')[1].split('\n\nThe person approving it said')[0];
    return json({ subject: subj, text: body0.replace('Please reply to this email', `${JSON.parse(said)}.\n\nPlease reply to this email`), changed: `Added: ${JSON.parse(said)}` });
  }
  if (/A job's Gantt chart change is waiting for approval/.test(p)) {
    aiLog.push('revise gantt');
    const ph = JSON.parse(p.match(/The proposed chart: (\[.*\])\n/)[1]);
    const tile = ph.find(x => x.name === 'Tile'); const was = tile.end;
    const d = new Date(tile.end + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 2); tile.end = d.toISOString().slice(0, 10);
    return json({ phases: ph, differences: ['Framing: 60% → 100% done', 'Rough electrical finishes later', `Tile: ends ${tile.end} instead of ${was}`], changed: 'Tile ends two days later' });
  }
  if (/A draw request \(a payment request/.test(p)) { aiLog.push('revise draw'); return json({ letter: 'Hi Ana, framing is complete and passed inspection. Attached is your draw request. Thank you for a great partnership!', amount: 88000, changed: 'Amount set to $88,000 and a thank-you added' }); }
  if (/A weekly progress report to a home builder's client is waiting/.test(p)) { aiLog.push('revise report'); return json({ letter: 'Hi Ana, framing wrapped up this week and the electrician is roughing in. The tile samples are coming Tuesday. Questions are always welcome.', changed: 'Added that the tile samples come Tuesday' }); }
  if (/A notice telling a homeowner who is working at their house/.test(p)) {
    aiLog.push('revise crew');
    const on = JSON.parse(p.match(/On the notice now: (\[.*\])\n/)[1]);
    const lee = on.find(w => /Lee/.test(w.name));
    return json({ remove: lee ? [lee.id] : [], add: [], note: null, changed: 'Took Lee Park off' });
  }
  if (/A change order \(extra work/.test(p)) { aiLog.push('revise co'); return json({ title: 'Pot filler over the range', description: 'Add a wall-mounted pot filler over the range, with its own water line, in brushed brass.', amount: 1350, days_added: 1, changed: 'Price $1,350 and brushed brass' }); }
  if (/Summarize this project manager's daily update/.test(p)) { aiLog.push('summary'); return json({ headline: 'Framing done; electrical runs 3 days long.', done: ['Framing 100%'], issues: [{ text: 'Windows came short', urgent: false }], next: ['Drywall', 'The Gantt chart will be updated once the PM approves', 'Draw 2: Framing will be drafted and held for PM approval'], client: [], materials: ['2 windows missing'] }); }
  if (/Write this week's progress report to a homeowner/.test(p)) { aiLog.push('weekly'); return json({ letter: 'Hi Ana, framing is finished and electrical rough-in is underway. Next week drywall starts. Questions are always welcome.', highlights: ['Framing finished'], progress: [], next_week: ['Drywall'], decisions: [] }); }
  aiLog.push('other');
  return json({});
}
const ai = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  let out; try { out = answer(JSON.parse(b)); } catch (e) { console.error('fake AI:', e.message); out = { content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn' }; }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'x', usage: { input_tokens: 1, output_tokens: 1 }, ...out })); }); });

// ---------- people, signed in the way the browser is ----------
const cookieFor = async (userId, tenantId) => {
  const sid = crypto.randomBytes(16).toString('hex');
  const exp = new Date(Date.now() + 86400000);
  await query(`INSERT INTO session (sid, sess, expire) VALUES ($1, $2, $3)`, [sid, { cookie: { originalMaxAge: 86400000, expires: exp, httpOnly: true, path: '/' }, userId, tenantId }, exp]);
  return 'connect.sid=' + encodeURIComponent('s:' + sign(sid, SECRET));
};
const call = async (cookie, method, path, body, raw) => {
  const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(raw ? raw.headers : { 'Content-Type': 'application/json' }) };
  const r = await fetch(BASE + path, { method, headers, body: raw ? raw.body : body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : ct.includes('pdf') ? Buffer.from(await r.arrayBuffer()) : await r.text();
  return { status: r.status, data };
};
const ok = (r, what) => { assert.ok(r.status >= 200 && r.status < 300, `${what}: ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`); return r.data; };

const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const nextWork = (day) => { let d = addDays(day, 1); while (!(new Date(d + 'T12:00:00Z').getUTCDay() % 6)) d = addDays(d, 1); return d; };

let server = null, serverErr = '';
(async () => {
  await new Promise(r => ai.listen(0, r)); await new Promise(r => resend.listen(0, r));
  const env = { ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${ai.address().port}`, RESEND_API_KEY: 're_test', RESEND_API_BASE: `http://127.0.0.1:${resend.address().port}` };
  Object.assign(process.env, env);
  server = spawn('node', ['server.js'], { cwd: R, env: { ...process.env, ...env, PORT: String(PORT), SESSION_SECRET: SECRET, CRM_RATE_LIMITS: 'off', APP_URL: BASE, NODE_ENV: 'development',
    GOOGLE_PLACES_API_KEY: '', STRIPE_SECRET_KEY: '', RESEND_FROM_EMAIL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => { serverErr += d; });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch (e) { /* not up yet */ } await new Promise(r => setTimeout(r, 250)); }

  // The email pause is on on the live site; here it's off so "sent" means sent (put back afterwards).
  const pause = (await query(`SELECT value FROM app_flags WHERE key = 'email_pause'`)).rows[0];
  await query(`DELETE FROM app_flags WHERE key = 'email_pause'`);

  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Levi E2E Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `e2e${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email, address, phone) VALUES ($1, $2, '1 Main St, Houston TX 77002', '713-555-0100')`, [t, `office@${D}`]);
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const moran = await add('moran', 'owner', 'Moran Levi'), alex = await add('alex', 'project_manager', 'Alex Cheng'), maria = await add('maria', 'member', 'Maria Vidal'), sam = await add('sam', 'admin', 'Samantha Reyes');
    await L('crmApprovals').saveSettings(t, { backupUserId: sam });
    const [owner, pm, office] = [await cookieFor(moran, t), await cookieFor(alex, t), await cookieFor(maria, t)];
    const client = `ana@${D}`;
    const crm = L('crm');
    const deal = await crm.createDeal({ tenantId: t, name: 'Ana Ruiz', email: client, title: 'Ruiz residence', address: '12 Oak St, Houston TX 77008', value: 300000, userId: moran });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'signed', userId: moran });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'production', userId: moran });
    await crm.updateDeal({ tenantId: t, dealId: deal.id, patch: { pmUserId: alex }, userId: moran });
    await query(`UPDATE crm_deals SET value = 300000 WHERE id = $1`, [deal.id]);
    const vendor = async (name, trade, contact) => (await query(`INSERT INTO crm_vendors (tenant_id, name, trade, email, contact_name) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [t, name, trade, `${name.split(' ')[0].toLowerCase()}@${D}`, contact])).rows[0].id;
    const gulf = await vendor('Gulf Framing', 'Framing', 'Hector Ruiz'), bayou = await vendor('Bayou Drywall', 'Drywall', 'Dee Tran'), lone = await vendor('Lonestar Windows', 'Windows', 'Pat Ng');
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, position, vendor_id) VALUES ($1, $2, 'Framing', $3, $4, 'todo', 1, $5), ($1, $2, 'Drywall', $6, $7, 'todo', 2, $8)`,
      [t, deal.id, addDays(today, -9), addDays(today, 1), gulf, addDays(today, 4), addDays(today, 10), bayou]);
    const J = `/api/crm/deals/${deal.id}`;

    // 1. The draw schedule, read from the signed contract (5 days to pay, per the contract).
    const pdf = L('simplePdf').build([{ t: 'title', text: 'Construction Contract' }, { t: 'p', text: 'Payment: 10% at signing, 30% at framing, 30% at drywall, balance at completion. Each draw is due within 5 days.' }]);
    await L('crmPortal').addFile({ tenantId: t, dealId: deal.id, filename: '(Ruiz)_EXECUTED_Construction Contract.pdf', buffer: pdf, folder: 'contracts', shared: false, userId: moran });
    const rs = ok(await call(owner, 'POST', `${J}/draw-schedule/read`, {}), 'read the contract');
    assert.equal(rs.found, true);
    let ds = ok(await call(owner, 'GET', `${J}/draw-schedule`), 'draw schedule');
    assert.deepEqual(ds.items.map(i => [i.title, i.amount]), [['Deposit', 30000], ['Draw 2: Framing', 90000], ['Draw 3: Drywall', 90000], ['Final payment', 90000]]);

    // 2. The Gantt chart, made in Eagle I by the owner; changed; the change undone.
    assert.equal(ok(await call(owner, 'GET', `${J}/gantt`), 'empty chart').gantt, null);
    const chart = [
      { name: 'Demo', start: addDays(today, -20), end: addDays(today, -10), percent: 100 },
      { name: 'Framing', start: addDays(today, -9), end: addDays(today, 1), percent: 60 },
      { name: 'Rough electrical', start: addDays(today, -2), end: addDays(today, 3), percent: 20 },
      { name: 'Drywall', start: addDays(today, 4), end: addDays(today, 10) },
      { name: 'Tile', start: addDays(today, 11), end: addDays(today, 16) }];
    let g = ok(await call(owner, 'PUT', `${J}/gantt`, { phases: chart }), 'make the chart').gantt;
    assert.deepEqual(g.phases.map(p => p.status), ['done', 'underway', 'underway', 'upcoming', 'upcoming'], 'the status follows the dates');
    assert.equal(g.source, 'edited');
    g = ok(await call(owner, 'PUT', `${J}/gantt`, { phases: chart.map(p => p.name === 'Tile' ? { ...p, name: 'Tile and stone' } : p) }), 'change it').gantt;
    assert.equal(g.phases[4].name, 'Tile and stone');
    g = ok(await call(owner, 'POST', `${J}/gantt/undo`), 'undo').gantt;
    assert.equal(g.phases[4].name, 'Tile', 'undone');
    const gv = ok(await call(pm, 'GET', `${J}/gantt`), 'the PM sees it');
    assert.equal(gv.versions, 3); assert.equal(gv.canEdit, true);
    assert.equal((await call(owner, 'PUT', `${J}/gantt`, { phases: [{ name: '' }] })).status, 400, 'a chart needs a phase');
    const other = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Other Co', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
    try {
      const ou = (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', 'Outsider', 'owner', 'crm') RETURNING id`, [other, `out@${D}`])).rows[0].id;
      const oc = await cookieFor(ou, other);
      assert.equal((await call(oc, 'GET', `${J}/gantt`)).status, 404, 'another company can’t see it');
      assert.equal((await call(oc, 'PUT', `${J}/gantt`, { phases: chart })).status, 404, 'or change it');
    } finally { await query(`DELETE FROM tenants WHERE id = $1`, [other]); }

    // 3. When a draw must be paid: the contract says 5 days; the company default is set by the owner.
    let terms = ok(await call(owner, 'GET', `/api/crm/draw-terms?dealId=${deal.id}`), 'terms').terms;
    assert.deepEqual([terms.days, terms.fromContract], [5, true]);
    assert.equal((await call(office, 'PATCH', '/api/crm/draw-terms', { dueDays: 30 })).status, 403, 'the office can’t change it');
    terms = ok(await call(owner, 'PATCH', '/api/crm/draw-terms', { dueDays: 10, howToPay: 'Pay by check to Levi E2E Homes or by Zelle to pay@levi.test.' }), 'save terms').terms;
    assert.equal(terms.companyDays, 10);

    // 4. The PM's daily update, over the public link.
    const token = crypto.randomBytes(24).toString('hex');
    const upd = (await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, token_hash, status, sent_at) VALUES ($1, $2, $3, $4, $5, 'sent', now()) RETURNING id`,
      [t, deal.id, alex, today, crypto.createHash('sha256').update(token).digest('hex')])).rows[0].id;
    assert.equal((await call(null, 'GET', `/u/${token}`)).status, 200, 'the page opens');
    const o = ok(await call(null, 'GET', `/api/crm-public/update/${token}`), 'open the update');
    assert.equal(o.ai, true);
    dailyAnswers = [
      { section: 'areas', data: { list: ['Kitchen'] } },
      { section: 'todays_work', data: { items: [{ phase: 'Framing', as_planned: true, percent: 100 }, { phase: 'Rough electrical', as_planned: true, percent: 40 }] } },
      { section: 'schedule', data: { items: [{ phase: 'Rough electrical', on_time: false, new_end: addDays(today, 6) }] } },
      { section: 'tomorrow', data: { crew_confirmed: false, materials_on_site: true, plans_on_site: true, office_should_call: ['Gulf Framing to confirm the crew for the punch list'] } },
      { section: 'deliveries', data: { items: [{ what: 'Lonestar Windows order', arrived: true, complete: false, damaged: false, note: '2 of 12 windows missing' }] } },
      { section: 'next_up', data: { items: [{ next: 'Drywall', after: 'Rough electrical', scheduled: true, date: addDays(today, 4), crew_booked: false }] } },
      { section: 'draws', data: { due: 'yes', draw: 'Draw 2: Framing', amount: '$87,000' } },
      { section: 'next_days', data: { items: [{ what: 'Drywall (Bayou Drywall)', date: addDays(today, 4), confirmed: false, office_should_call: true }] } },
      { section: 'site_check', data: { clean_today: true, clean_yesterday: true, tools_locked: true, safe_walkthrough: true, locked_up: true, property_protected: true, utilities_safe: true, street_clear: true } }];
    const m = ok(await call(null, 'POST', `/api/crm-public/update/${token}/message`, { text: 'Framing is done, electrical is at 40% and will run 3 days long. Windows came 2 short. Need Gulf back for punch list. Drywall is next.' }), 'talk to Eagle I');
    assert.ok(m.reply || m.messages, 'Eagle I answers');
    assert.equal(dailyAnswers, null, 'the answers were recorded with the tools');
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)]);
    assert.equal((await call(null, 'POST', `/api/crm-public/update/${token}/finish`)).status >= 400, true, 'no submitting without 5 photos');
    for (let i = 0; i < 5; i++) ok(await call(null, 'POST', `/api/crm-public/update/${token}/photo`, undefined, { headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': `k${i}.jpg`, 'X-Area': 'Kitchen' }, body: jpg }), 'photo');
    sent.length = 0;
    const fin = ok(await call(null, 'POST', `/api/crm-public/update/${token}/finish`), 'submit').summary;
    assert.ok(fin, 'submitted');
    assert.equal((await query(`SELECT status FROM crm_job_updates WHERE id = $1`, [upd])).rows[0].status, 'done');
    assert.equal(to('gulf@').length + to('bayou@').length + to('lonestar@').length, 0, 'nothing to subs before the PM approves');

    // What's waiting for Alex now.
    let list = ok(await call(pm, 'GET', '/api/crm/approvals'), 'approvals').items;
    const find = (re) => list.find(x => re.test(x.title));
    const ganttAp = find(/Gantt chart update/), gulfAp = list.find(x => /gulf@/.test(JSON.stringify(x)) || /Gulf Framing/.test(x.title + x.toLabel));
    const winAp = list.find(x => /Lonestar|lonestar/.test(JSON.stringify(x))), dryAp = list.find(x => /bayou|Bayou/.test(JSON.stringify(x)));
    assert.ok(ganttAp, 'the Gantt change waits: ' + list.map(x => x.title).join(' | '));
    assert.match(ganttAp.summary || ganttAp.what || JSON.stringify(ganttAp), /Framing: 60% → 100% done/);
    assert.match(JSON.stringify(ganttAp), /2 later phases moved 3 days later: Drywall, Tile/);
    assert.ok(gulfAp && winAp && dryAp, 'the emails to Gulf, the window supplier and the drywall sub wait: ' + list.map(x => x.title).join(' | '));
    assert.match(JSON.stringify(winAp), /2 of 12 windows missing/);
    // The PM said Drywall is next on its old date; electrical runs 3 days long, so the sub is asked about the new one.
    const newDry = new Date(addDays(today, 7) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
    assert.match(JSON.stringify(dryAp), new RegExp(`We have you down for Drywall \\(Bayou Drywall\\) on ${newDry}`), 'the new start date: ' + JSON.stringify(dryAp).slice(0, 400));
    assert.equal(list.filter(x => /bayou@/.test(JSON.stringify(x))).length, 1, 'one email to Bayou, not two');
    assert.match(JSON.stringify(ganttAp), /finishes [A-Z][a-z]{2}, [A-Z][a-z]{2} \d+ instead of/, 'dates in words');
    // Eagle I's own steps aren't carried over as the PM's to-dos; the draw isn't “none left”.
    const carriedNow = (await query(`SELECT text FROM crm_job_followups WHERE deal_id = $1`, [deal.id])).rows.map(r => r.text);
    assert.ok(carriedNow.includes('Drywall') && !carriedNow.some(x => /Gantt chart|will be drafted/.test(x)), 'carried: ' + carriedNow.join(' | '));
    assert.ok(!(await query(`SELECT 1 FROM crm_tasks WHERE deal_id = $1 AND title LIKE '%has none left%'`, [deal.id])).rows.length, 'no “none left” task');
    for (const a of [ganttAp, gulfAp, winAp, dryAp]) assert.equal(a.canChange, true, 'each can be changed by saying so');

    // 5. Tell Eagle I what to change. The office can't; the PM can.
    assert.equal((await call(office, 'POST', `/api/crm/approvals/${gulfAp.id}/revise`, { said: 'say 7am Thursday' })).status, 403, 'the office can’t');
    assert.equal((await call(pm, 'POST', `/api/crm/approvals/${gulfAp.id}/revise`, { said: ' ' })).status, 400, 'says something');
    let rv = ok(await call(pm, 'POST', `/api/crm/approvals/${gulfAp.id}/revise`, { said: 'We need the crew there at 7am Thursday' }), 'revise the Gulf email');
    assert.match(rv.changed, /7am Thursday/);
    assert.equal(rv.approval.status, 'pending', 'still waits');
    assert.equal(to('gulf@').length, 0, 'not sent by changing it');
    rv = ok(await call(pm, 'POST', `/api/crm/approvals/${ganttAp.id}/revise`, { said: 'Tile will take two more days' }), 'revise the Gantt change');
    assert.match(rv.approval.summary || JSON.stringify(rv.approval), /Tile: ends/);
    list = ok(await call(pm, 'GET', '/api/crm/approvals'), 'approvals').items;
    assert.equal(list.find(x => x.id === gulfAp.id).revisions[0].said, 'We need the crew there at 7am Thursday', 'what was asked is kept');
    // Approve the Gulf email: it goes out, changed, the replies come to Alex.
    ok(await call(pm, 'POST', `/api/crm/approvals/${gulfAp.id}`, { decision: 'approve' }), 'approve Gulf');
    const gm = to('gulf@');
    assert.equal(gm.length, 1, 'Gulf gets one email'); assert.match(gm[0].text, /7am Thursday/); assert.match(gm[0].text, /Hi Hector/);
    assert.match(JSON.stringify(gm[0].reply_to || ''), /alex@/, 'replies go to the PM');
    // Approve the Gantt change: the chart is the new version; Framing done drafts Draw 2 and Alex is emailed its link.
    // While it waits, someone adds a phase by hand: approving must keep it (only what the update changed goes on).
    const nowChart = ok(await call(owner, 'GET', `${J}/gantt`), 'chart before approving').gantt;
    ok(await call(owner, 'PUT', `${J}/gantt`, { phases: [...nowChart.phases, { name: 'Final clean', start: addDays(today, 30), end: addDays(today, 31) }] }), 'add a phase by hand');
    sent.length = 0;
    ok(await call(pm, 'POST', `/api/crm/approvals/${ganttAp.id}`, { decision: 'approve' }), 'approve the chart');
    g = ok(await call(owner, 'GET', `${J}/gantt`), 'the chart now').gantt;
    assert.equal(g.source, 'daily');
    const ph = Object.fromEntries(g.phases.map(p => [p.name, p]));
    assert.deepEqual([ph.Framing.status, ph['Rough electrical'].percent, ph['Rough electrical'].end, ph.Drywall.start, ph.Tile.end],
      ['done', 40, addDays(today, 6), addDays(today, 7), addDays(today, 21)], 'Framing done, electrical later, Drywall moved 3, Tile 3 + the 2 Alex asked for');
    assert.ok(ph['Final clean'], 'the phase added by hand while it waited is still there');

    // 6. The draw request: drafted from the chart; Alex gets the link.
    const drq = (await query(`SELECT number, reason, created_at, status FROM crm_draw_requests WHERE deal_id = $1`, [deal.id])).rows;
    const pmMail = everSent.filter(x => [].concat(x.to).some(a => /alex@/.test(a))).find(x => /is ready for your OK/.test(x.subject));
    assert.ok(pmMail, 'Alex is emailed the draw request: ' + JSON.stringify(drq) + ' ' + everSent.map(x => x.to + ': ' + x.subject).join(' | '));
    const dtok = (pmMail.text.match(/\/drq\/([0-9a-f]{48})/) || [])[1];
    assert.equal((await call(null, 'GET', `/drq/${dtok}`)).status, 200, 'the page opens');
    const drqHtml = (await call(null, 'GET', `/drq/${dtok}`)).data;
    assert.match(drqHtml, /tell\.js/, 'the page has the “Tell Eagle I” box');
    let dv = ok(await call(null, 'GET', `/api/crm-public/drq/${dtok}`), 'the draw request');
    assert.deepEqual([dv.number, dv.amount, dv.status], [2, 87000, 'pending'], 'the amount the PM said');
    assert.match(dv.letter, /\$87,000\.00/);
    rv = ok(await call(null, 'POST', `/api/crm-public/drq/${dtok}/revise`, { said: 'make it 88,000 and thank them' }), 'change it by saying so');
    assert.match(rv.changed, /88,000/);
    dv = ok(await call(null, 'GET', `/api/crm-public/drq/${dtok}`), 'the draw request again');
    assert.equal(dv.amount, 88000); assert.match(dv.letter, /great partnership/);
    const dpdf = (await call(null, 'GET', `/api/crm-public/drq/${dtok}/pdf`)).data;
    assert.ok(Buffer.isBuffer(dpdf) && dpdf.slice(0, 4).toString() === '%PDF');
    assert.match(dpdf.toString('latin1'), /Payment is due by/); assert.match(dpdf.toString('latin1'), /within 5 days/, 'the contract’s days win over the company’s 10');
    sent.length = 0;
    dv = ok(await call(null, 'POST', `/api/crm-public/drq/${dtok}/decide`, { decision: 'approve' }), 'approve on the page');
    assert.equal(dv.status, 'sent');
    const cm = to(client);
    assert.equal(cm.length, 1, 'the client gets it'); assert.match(cm[0].text, /Payment is due by .*within 5 days/); assert.match(cm[0].text, /Zelle to pay@levi\.test/);
    assert.equal(cm[0].attachments.length, 1);
    assert.match(Buffer.from(cm[0].attachments[0].content, 'base64').toString('latin1'), /Payment is due by/); assert.match(Buffer.from(cm[0].attachments[0].content, 'base64').toString('latin1'), /88,000\.00/, 'the new amount on the PDF');
    ds = ok(await call(owner, 'GET', `${J}/draw-schedule`), 'draw schedule');
    assert.equal(ds.items[1].status, 'requested');

    // 7. The reminder email: a link that works without signing in.
    await query(`UPDATE crm_approvals SET created_at = now() - interval '5 hours' WHERE id = ANY($1::bigint[])`, [[winAp.id, dryAp.id]]);
    sent.length = 0;
    await L('crmApprovals').processApprovals({ appUrl: BASE });
    const rem = to('alex@').filter(x => /Waiting for your approval/.test(x.subject));
    assert.ok(rem.length >= 2, 'Alex is reminded: ' + to('alex@').map(x => x.subject).join(' | '));
    const linkOf = (re) => { const e = rem.find(x => re.test(x.subject + x.text)); return e && (e.text.match(/\/ap\/([0-9a-f]{48})/) || [])[1]; };
    const winTok = linkOf(/Lonestar|window/i), dryTok = linkOf(/Bayou|Drywall/i);
    assert.ok(winTok && dryTok, 'each reminder has its link');
    const page = await call(null, 'GET', `/ap/${winTok}`);
    assert.equal(page.status, 200); assert.match(page.data, /Want something changed/);
    let lv = ok(await call(null, 'GET', `/api/crm-public/approval/${winTok}`), 'what’s waiting');
    assert.equal(lv.checkFirst, false); assert.equal(lv.you, 'Alex Cheng');
    rv = ok(await call(null, 'POST', `/api/crm-public/approval/${winTok}/revise`, { said: 'Ask for them by Friday' }), 'change it from the link');
    assert.match(rv.changed, /Friday/);
    sent.length = 0;
    ok(await call(null, 'POST', `/api/crm-public/approval/${winTok}`, { decision: 'approve' }), 'approve from the link');
    const wm = to('lonestar@');
    assert.equal(wm.length, 1); assert.match(wm[0].text, /2 of 12 windows missing/); assert.match(wm[0].text, /Ask for them by Friday/);
    assert.equal((await call(null, 'POST', `/api/crm-public/approval/${winTok}`, { decision: 'approve' })).status >= 400, true, 'not twice');
    ok(await call(null, 'POST', `/api/crm-public/approval/${dryTok}`, { decision: 'reject', reason: 'I already called Dee' }), 'reject from the link');
    assert.equal(to('bayou@').length, 0, 'rejected: never sent');
    const dr = (await query(`SELECT status, decided_by, reason FROM crm_approvals WHERE id = $1`, [dryAp.id])).rows[0];
    assert.deepEqual([dr.status, dr.decided_by, dr.reason], ['rejected', alex, 'I already called Dee']);
    assert.equal((await call(null, 'GET', `/api/crm-public/approval/${'0'.repeat(48)}`)).status, 404, 'a made-up link');

    // 8. The weekly report and the who's-working notice, changed on their pages.
    const WR = L('crmWeeklyReports');
    const wr = (await WR.build({ tenantId: t, dealId: deal.id, day: today })).report;
    assert.ok(wr && wr.approval_id, 'the weekly report waits for Alex');
    const wtok = (await WR.newLink(wr.id)).split('/wr/')[1];
    assert.match((await call(null, 'GET', `/wr/${wtok}`)).data, /tell\.js/);
    rv = ok(await call(null, 'POST', `/api/crm-public/wr/${wtok}/revise`, { said: 'say the tile samples come Tuesday' }), 'change the report note');
    assert.match((await query(`SELECT letter FROM crm_client_reports WHERE id = $1`, [wr.id])).rows[0].letter, /tile samples are coming Tuesday/);
    const W = L('crmWorkers'), CN = L('crmCrewNotices');
    const hector = await W.save({ tenantId: t, body: { name: 'Hector Ruiz', kind: 'sub', vendorId: gulf, role: 'Lead framer' } });
    const lee = await W.save({ tenantId: t, body: { name: 'Lee Park', kind: 'crew', trade: 'Carpentry', role: 'Carpenter' } });
    await CN.assign({ tenantId: t, dealId: deal.id, key: 'crew', workerIds: [lee.id] });
    const day2 = nextWork(today);
    const cr = await CN.consider({ deal: { ...(await crm.getDeal(t, deal.id)), tenant_id: t }, day: day2 });
    assert.ok(cr && cr.notice, 'a who’s-working notice is drafted: ' + JSON.stringify(cr && cr.action));
    const ctok = (await CN.newLink(cr.notice.id, alex)).token;
    assert.match((await call(null, 'GET', `/crew/${ctok}`)).data, /tell\.js/);
    rv = ok(await call(null, 'POST', `/api/crm-public/crew/${ctok}/revise`, { said: 'Lee isn’t coming' }), 'change the notice');
    assert.ok(!(await query(`SELECT workers FROM crm_crew_notices WHERE id = $1`, [cr.notice.id])).rows[0].workers.some(w => w.name === 'Lee Park'), 'Lee is off');
    void hector;

    // 9. A change order: needs checking first (no approving from the reminder link), changed by saying so, approved in Eagle I.
    const COS = L('crmChangeOrders');
    const st = await COS.startSession({ tenantId: t, dealId: deal.id, userId: alex });
    const s = await COS.byToken(st.link.split('/co/')[1]);
    const TOOLS = L('crmAssistant').TOOLS, ctx = { tenantId: t, userId: alex, coSessionId: s.id };
    COS.registerTools && COS.registerTools();
    await TOOLS.co_save.run(ctx, { title: 'Pot filler over the range', description: 'Add a wall-mounted pot filler over the range, with its own water line.', location: 'Kitchen', reason: 'client_request' });
    await TOOLS.co_totals.run(ctx, { price: 1200, cost: 850, extra_days: 1, items: [{ text: 'Pot filler with water line, installed', amount: 1200 }] });
    const co = (await query(`SELECT * FROM crm_change_orders WHERE deal_id = $1`, [deal.id])).rows[0];
    const coAp = (await query(`SELECT * FROM crm_approvals WHERE id = $1`, [co.approval_id])).rows[0];
    const coTok = (await L('crmApprovals').linkFor(coAp, alex, BASE)).split('/ap/')[1];
    lv = ok(await call(null, 'GET', `/api/crm-public/approval/${coTok}`), 'the change order from a link');
    assert.equal(lv.checkFirst, true);
    assert.equal((await call(null, 'POST', `/api/crm-public/approval/${coTok}`, { decision: 'approve' })).status, 409, 'needs checking first');
    rv = ok(await call(pm, 'POST', `/api/crm/approvals/${coAp.id}/revise`, { said: 'make it $1,350 and brushed brass' }), 'change the change order');
    const co2 = (await query(`SELECT amount, description FROM crm_change_orders WHERE id = $1`, [co.id])).rows[0];
    assert.equal(Number(co2.amount), 1350); assert.match(co2.description, /brushed brass/);
    sent.length = 0;
    ok(await call(pm, 'POST', `/api/crm/approvals/${coAp.id}`, { decision: 'approve' }), 'approve the change order');
    const coMail = to(client);
    assert.ok(coMail.length >= 1, 'the client gets the change order to sign');
    assert.match(coMail[0].text + coMail[0].subject, /1,350\.00/, 'the changed price in the email');
    const coPdf = (await query(`SELECT f.data FROM crm_change_orders c JOIN crm_files f ON f.id = c.doc_file_id WHERE c.id = $1`, [co.id])).rows[0];
    assert.ok(coPdf, 'the change order PDF is in the client’s portal');
    assert.match(coPdf.data.toString('latin1'), /1,350\.00/, 'the changed price is on the form');

    // The activity log has every “change it” request.
    const acts = (await query(`SELECT body FROM crm_activities WHERE deal_id = $1 AND body LIKE '%asked Eagle I to change%'`, [deal.id])).rows;
    assert.ok(acts.length >= 6, 'each change is logged: ' + acts.length);
    console.log('AI calls:', aiLog.join(', '));
    // Every email that went out reads right: no code words, no YYYY-MM-DD dates, no "..".
    for (const m of everSent) {
      const t = `${m.subject || ''}\n${m.text || ''}`;
      for (const [re, what] of [[/\bundefined\b/, 'undefined'], [/\bNaN\b/, 'NaN'], [/\bnull\b/, 'null'], [/\[object Object\]/, '[object Object]'], [/(^|[^\w\/-])20\d\d-\d\d-\d\d(?![\w\/-])/, 'a YYYY-MM-DD date'], [/[^.]\.\.(\s|$)/m, 'a double period']]) {
        const x = t.match(re);
        assert.ok(!x, `the email “${m.subject}” has ${what}: …${x ? t.slice(Math.max(0, x.index - 60), x.index + 40) : ''}…`);
      }
    }
    console.log('OVERHAUL END-TO-END SCENARIO PASSED');
  } catch (e) {
    console.error('OVERHAUL END-TO-END SCENARIO FAILED:', e);
    if (serverErr) console.error('--- server errors ---\n' + serverErr.split('\n').filter(l => /error|Error|fail/i.test(l)).slice(-30).join('\n'));
    process.exitCode = 1;
  } finally {
    if (server) server.kill();
    ai.close(); resend.close();
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    if (pause) await query(`INSERT INTO app_flags (key, value) VALUES ('email_pause', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [pause.value]).catch(() => {});
    await pool.end();
  }
})();
