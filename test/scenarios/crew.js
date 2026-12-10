// Phase 11, worker ID cards and the who's-working notice:
//  - the office makes ID cards (our crew, a sub's people), with a photo, licenses and
//    certifications; bad input is refused; an expired license isn't shown to the client and
//    the office is told;
//  - who's working is worked out from the schedule (the sub on an item), the Gantt chart (the sub
//    it names, or the job's sub for that trade), and our crew picked for every working day;
//    work with no one on file is a gap; a phase over a weekend isn't weekend work;
//  - the first notice waits for the PM; the PM's page shows what changed and the gaps; approved,
//    the client gets the ID cards (photos, what each one is doing); the client's link shows the
//    cards, not the PM's tools;
//  - the next day, the same crew: sent on its own; while emails are paused it's held;
//  - the crew changes after a notice went out: an update for the PM to approve; the PM takes
//    someone off and adds someone; the next check doesn't undo the PM's change;
//  - "Don't send it" isn't redrafted; a draft for a day that passed is expired.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), W = L('crmWorkers'), CN = L('crmCrewNotices'), E = L('email');
const tag = Date.now().toString(36);

const sent = [];
const resend = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  try { sent.push(JSON.parse(b)); } catch (e) { /* not JSON */ }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'em_' + sent.length })); }); });
const to = (addr) => sent.filter(m => [].concat(m.to || []).some(x => String(x).includes(addr)));
const tokIn = (s) => (String(s).match(/\/crew\/([0-9a-f]{48})/) || [])[1];
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const wd = (day) => new Date(day + 'T12:00:00Z').getUTCDay();
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

(async () => {
  await new Promise(r => resend.listen(0, r));
  process.env.RESEND_API_KEY = 're_test'; process.env.RESEND_API_BASE = `http://127.0.0.1:${resend.address().port}`;
  const wasPaused = await E.paused();
  await E.setPaused(false);
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Crew Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `crw${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email, phone) VALUES ($1, $2, '713-555-0100')`, [t, `office@${D}`]);
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Moran Levi'), alex = await add('alex', 'project_manager', 'Alex Cheng');
    await query(`UPDATE users SET phone = '713-555-0142' WHERE id = $1`, [alex]);
    const vendor = async (name, trade) => (await query(`INSERT INTO crm_vendors (tenant_id, name, trade) VALUES ($1, $2, $3) RETURNING id`, [t, name, trade])).rows[0].id;
    const ace = await vendor('Ace Plumbing', 'Plumbing'), volt = await vendor('Volt Electric LLC', 'Electrical'), dry = await vendor('Smooth Drywall', 'Drywall');

    // 1. The ID cards.
    await assert.rejects(W.save({ tenantId: t, body: { name: ' ' } }), /Add the person’s name/);
    await assert.rejects(W.save({ tenantId: t, body: { name: 'X', kind: 'sub' } }), /Pick the sub’s company/);
    await assert.rejects(W.save({ tenantId: t, body: { name: 'X', years: 'lots' } }), /Years of experience/);
    const thisYear = Number(new Date().toISOString().slice(0, 4));
    const sam = await W.save({ tenantId: t, userId: levi, body: { name: 'Sam Ortiz', kind: 'crew', trade: 'Carpentry', role: 'Lead carpenter', years: 14, photo: { data: PNG, type: 'image/png' },
      certifications: [{ name: 'OSHA 30', issuer: 'OSHA' }, { name: 'EPA Lead-Safe', expires: '2020-01-01' }] } });
    assert.deepEqual([sam.company, sam.years, sam.hasPhoto, sam.certifications.map(c => c.standing)], ['Crew Homes', 14, true, ['current', 'expired']]);
    const joe = await W.save({ tenantId: t, body: { name: 'Joe Ruiz', kind: 'sub', vendorId: ace, role: 'Plumber', skills: 'PEX, water heaters; PEX', licenses: [{ name: 'Journeyman Plumber', number: 'J-4471', state: 'TX', expires: addDays(new Date().toISOString().slice(0, 10), 400) }] } });
    assert.deepEqual([joe.company, joe.trade, joe.skills], ['Ace Plumbing', 'Plumbing', ['PEX', 'water heaters']], 'the sub’s company and trade; skills');
    const kim = await W.save({ tenantId: t, body: { name: 'Kim Vo', kind: 'sub', vendorId: volt, trade: 'Electrical', role: 'Master electrician', licenses: [{ name: 'Master Electrician', number: 'ME-88', state: 'TX' }] } });
    const ray = await W.save({ tenantId: t, body: { name: 'Ray Diaz', kind: 'sub', vendorId: volt, role: 'Apprentice' } });
    const lee = await W.save({ tenantId: t, body: { name: 'Lee Park', kind: 'crew', trade: 'Carpentry', role: 'Carpenter' } });
    await assert.rejects(W.setPhoto({ tenantId: t, id: joe.id, dataBase64: PNG, contentType: 'text/html' }), /JPEG or PNG/);
    assert.equal((await query(`SELECT experience_since FROM crm_workers WHERE id = $1`, [sam.id])).rows[0].experience_since, thisYear - 14);
    assert.equal((await W.scanCards()).flagged >= 1, true);
    assert.ok((await query(`SELECT 1 FROM crm_inbox WHERE tenant_id = $1 AND title = 'Sam Ortiz’s EPA Lead-Safe has expired'`, [t])).rows.length, 'the office is told');

    // 2. Who's working: the schedule, the Gantt chart, our crew.
    const client = `ana@${D}`;
    const deal = await crm.createDeal({ tenantId: t, name: 'Ana Ruiz', email: client, title: 'Ruiz home', address: '12 Oak St', userId: levi });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'production', userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: deal.id, patch: { pmUserId: alex }, userId: levi });
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    let D1 = addDays(today, 1); while (wd(D1) !== 2) D1 = addDays(D1, 1); // a Tuesday
    const D2 = addDays(D1, 1), D3 = addDays(D1, 2), SAT = addDays(D1, 4);
    await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, position, vendor_id) VALUES ($1, $2, 'Rough plumbing', $3, $4, 'todo', 1, $5)`, [t, deal.id, D1, addDays(D1, 5), ace]);
    await query(`INSERT INTO crm_gantts (tenant_id, deal_id, phases) VALUES ($1, $2, $3)`, [t, deal.id, JSON.stringify([
      { name: 'Electrical rough-in', start: D1, end: D3, status: 'underway', who: 'Volt Electric' },
      { name: 'Plumbing rough', start: D1, end: D3, status: 'underway' },
      { name: 'Drywall hang', start: D3, end: addDays(D3, 6), status: 'upcoming' },
      { name: 'Tile', start: D1, end: D1, status: 'upcoming' }])]);
    await CN.assign({ tenantId: t, dealId: deal.id, key: 'crew', workerIds: [sam.id] });
    let w = await CN.whoOn(t, deal.id, D1);
    assert.deepEqual(w.work.map(x => [x.what, x.source, x.how]), [['Rough plumbing', 'schedule', 'sub'], ['Electrical rough-in', 'gantt', 'chart'], ['Tile', 'gantt', null]], 'the Gantt plumbing is the schedule’s');
    assert.deepEqual(w.gaps.map(g => g.what), ['Tile']);
    const people = new Map(w.people.map(p => [p.id, p.doing]));
    assert.deepEqual([people.get(joe.id), people.get(kim.id), people.get(ray.id), people.get(sam.id)], [['Rough plumbing'], ['Electrical rough-in'], ['Electrical rough-in'], ['On site all day']]);
    assert.equal(people.has(lee.id), false);
    // Drywall: no sub named; the job's drywall sub (on a purchase order) has no ID cards yet: a gap.
    await query(`INSERT INTO crm_purchase_orders (tenant_id, deal_id, vendor_id, number, title) VALUES ($1, $2, $3, 9001, 'Drywall')`, [t, deal.id, dry]);
    w = await CN.whoOn(t, deal.id, D3);
    assert.deepEqual(w.gaps.map(g => [g.what, g.sub]), [['Drywall hang', 'Smooth Drywall']]);
    assert.equal((await CN.whoOn(t, deal.id, SAT)).working, false, 'no weekend work for a phase running through it');
    const lu = await CN.lineup(t, [{ id: sam.id, doing: ['x'] }]);
    assert.deepEqual(lu[0].certifications.map(c => c.name), ['OSHA 30'], 'the expired one isn’t shown');

    // 3. The first notice: drafted for the PM.
    sent.length = 0;
    await CN.assign({ tenantId: t, dealId: deal.id, key: 'phase:tile', workerIds: [lee.id] });
    const dealRow = { ...(await crm.getDeal(t, deal.id)), tenant_id: t };
    let r = await CN.consider({ deal: dealRow, day: D1 });
    assert.equal(r.action, 'drafted');
    assert.equal(to(client).length, 0, 'nothing to the client before the PM approves');
    const pmMail = to(`alex@${D}`);
    assert.equal(pmMail.length, 1); assert.match(pmMail[0].subject, /Check the notice: who’s working at Ruiz home/); assert.match(pmMail[0].text, /first who’s-working notice/);
    const pmTok = tokIn(pmMail[0].text);
    let v = await CN.view(pmTok);
    assert.equal(v.mode, 'pm'); assert.equal(v.changes.first, true);
    assert.deepEqual(v.workers.map(x => x.name), ['Lee Park', 'Sam Ortiz', 'Joe Ruiz', 'Kim Vo', 'Ray Diaz'], 'our crew first, then the subs');
    assert.equal(v.gaps.length, 0, 'Tile has Lee now');
    assert.ok(Array.isArray(v.others));
    assert.equal((await CN.consider({ deal: dealRow, day: D1 })).action, 'same', 'not drafted twice');

    // Approved: the client gets the ID cards.
    sent.length = 0;
    v = await CN.decideOnPage(pmTok, { decision: 'approve', note: 'The water will be off for an hour around 10am.' });
    assert.equal(v.status, 'sent');
    const cm = to(client);
    assert.equal(cm.length, 1); assert.match(cm[0].subject, /^Who’s working at your home/);
    assert.match(cm[0].html, /Sam Ortiz/); assert.match(cm[0].html, /Working on:<\/b> Rough plumbing/); assert.match(cm[0].html, /Journeyman Plumber #J-4471 \(TX\)/);
    assert.match(cm[0].html, /14 years of experience/); assert.match(cm[0].text, /water will be off/); assert.match(cm[0].html, /Skills: PEX, water heaters/);
    assert.match(cm[0].text, /Questions\? Contact:\n- Your project manager, Alex Cheng: 713-555-0142, alex@/); assert.match(cm[0].text, /- The office: 713-555-0100, office@/);
    assert.ok(!/EPA Lead-Safe/.test(cm[0].html), 'an expired certification isn’t shown');
    const cTok = tokIn(cm[0].text);
    assert.match(cm[0].html, new RegExp(`/api/crm-public/crew/${cTok}/photo/${sam.id}`));
    const cv = await CN.view(cTok);
    assert.equal(cv.mode, 'client'); assert.equal(cv.others, undefined); assert.equal(cv.gaps, undefined);
    assert.deepEqual([cv.contacts.pmName, cv.contacts.pmPhone, cv.contacts.officePhone], ['Alex Cheng', '713-555-0142', '713-555-0100']);
    assert.ok(await CN.photoFor(cTok, sam.id)); assert.equal(await CN.photoFor(cTok, '00000000-0000-0000-0000-000000000000'), null);
    await assert.rejects(CN.decideOnPage(cTok, { decision: 'approve' }), /Only the PM/);

    // 4. The next day, the same crew: on its own (Tile was only on D1, so Lee isn't coming; take the Tile phase off D1's pick).
    sent.length = 0;
    await query(`UPDATE crm_gantts SET phases = (SELECT jsonb_agg(p) FROM jsonb_array_elements(phases) p WHERE p->>'name' <> 'Tile') WHERE deal_id = $1`, [deal.id]);
    r = await CN.consider({ deal: dealRow, day: D2 });
    assert.equal(r.action, 'drafted', 'Lee isn’t coming: a change, for the PM');
    await CN.decideOnPage(tokIn(to(`alex@${D}`)[0].text), { decision: 'approve' });
    sent.length = 0;
    const D2b = addDays(D2, 0);
    r = await CN.consider({ deal: dealRow, day: D3 });
    assert.equal(r.action, 'drafted', 'D3 has the drywall gap: the PM checks it');
    await CN.decideOnPage(tokIn(to(`alex@${D}`)[0].text), { decision: 'reject' });
    assert.equal((await CN.consider({ deal: dealRow, day: D3 })).action, 'same', '“Don’t send it” isn’t redrafted');
    // A fifth day: same people as D2, all on file: sent on its own.
    await query(`DELETE FROM crm_purchase_orders WHERE deal_id = $1`, [deal.id]);
    await query(`UPDATE crm_gantts SET phases = (SELECT jsonb_agg(CASE WHEN p->>'name' = 'Electrical rough-in' THEN jsonb_set(p, '{end}', to_jsonb($2::text)) ELSE p END) FROM jsonb_array_elements(phases) p WHERE p->>'name' <> 'Drywall hang') WHERE deal_id = $1`, [deal.id, addDays(D1, 3)]);
    sent.length = 0;
    const FRI = addDays(D1, 3);
    r = await CN.consider({ deal: dealRow, day: FRI });
    assert.equal(r.action, 'sent', 'the same crew as last time goes out on its own');
    assert.equal(to(`alex@${D}`).length, 0); assert.equal(to(client).length, 1);
    void D2b;

    // Emails paused: held.
    await E.setPaused(true);
    await query(`DELETE FROM crm_crew_notices WHERE deal_id = $1 AND day = $2`, [deal.id, FRI]);
    r = await CN.consider({ deal: dealRow, day: FRI });
    assert.equal(r.action, 'held');
    await E.setPaused(false);

    // 5. The crew changes after the notice went out: an update for the PM.
    sent.length = 0;
    await CN.assign({ tenantId: t, dealId: deal.id, key: 'crew', workerIds: [sam.id, lee.id] });
    r = await CN.consider({ deal: dealRow, day: D2 });
    assert.equal(r.action, 'drafted'); assert.equal(r.notice.kind, 'update');
    assert.deepEqual(r.notice.changes.added, ['Lee Park']);
    const upTok = tokIn(to(`alex@${D}`)[0].text);
    assert.match(to(`alex@${D}`)[0].text, /changed after the notice went out/);
    sent.length = 0;
    v = await CN.decideOnPage(upTok, { decision: 'approve', remove: [ray.id] });
    assert.deepEqual(v.workers.map(x => x.name).sort(), ['Joe Ruiz', 'Kim Vo', 'Lee Park', 'Sam Ortiz']);
    assert.match(to(client)[0].subject, /^Update: Who’s working at your home/);
    assert.equal((await CN.consider({ deal: dealRow, day: D2 })).action, 'same', 'the PM taking Ray off isn’t undone');

    // 6. The job page; a draft for a day that passed.
    const j = await CN.forJob(t, deal.id);
    assert.ok(j.next && j.notices.length >= 3); assert.deepEqual(j.crew.sort(), [sam.id, lee.id].sort());
    await query(`INSERT INTO crm_crew_notices (tenant_id, deal_id, day, status) VALUES ($1, $2, $3, 'pending')`, [t, deal.id, addDays(today, -2)]);
    await CN.processNotices({ onlyTenantId: t, now: new Date(today + 'T23:00:00Z') });
    assert.equal((await query(`SELECT status FROM crm_crew_notices WHERE deal_id = $1 AND day = $2`, [deal.id, addDays(today, -2)])).rows[0].status, 'expired');
    await assert.rejects(CN.assign({ tenantId: t, dealId: deal.id, key: 'nope', workerIds: [] }), /isn’t part of this job/);

    // 7. Someone leaves: off every notice.
    await W.setActive({ tenantId: t, id: kim.id, active: false });
    assert.equal((await CN.whoOn(t, deal.id, D2)).people.some(p => p.id === kim.id), false);

    console.log('CREW SCENARIO PASSED');
  } catch (e) {
    console.error('CREW SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    resend.close();
    await E.setPaused(wasPaused).catch(() => {});
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
