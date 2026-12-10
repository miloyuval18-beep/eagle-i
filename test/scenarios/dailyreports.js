// Phase 5, daily reports and notifications: a submitted daily update becomes a written report
// (PDF) with its photos in it, by area, saved in the job's Daily reports (and so the client's
// Drive folder). The owner and admins (Moran and Samantha at Levi) see each one, and who hasn't
// sent theirs, in their one 5pm email ("Today on the jobs", lib/crmLeadership.js), not an email
// each; one sent after 5pm is in the next day's. The PM isn't told about their own update; test
// addresses, disabled users and it@-style excluded users get nothing.
const { R } = require('./_local');
const assert = require('assert/strict');
const fs = require('fs');
delete process.env.RESEND_API_KEY;
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), DR = L('crmDailyReports'), PDF = L('simplePdf');
const tag = Date.now().toString(36);

function at(weekday, hour) {
  const d = new Date(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date()) + 'T00:00:00Z'); d.setUTCHours(hour + 6, 5, 0, 0); // CST
  for (let i = 0; i < 14; i++) { const w = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short' }).format(d); if (w === weekday) return d; d.setUTCDate(d.getUTCDate() + 1); }
  return d;
}
const dayOf = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);

(async () => {
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Report Co', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `rep-${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email, phone, address) VALUES ($1, $2, '713-555-0100', '1 Main St, Houston TX 77002')`, [t, `office@${D}`]);
    const add = async (n, role, name, extra = '') => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app${extra ? ', checkin_excluded' : ''}) VALUES ($1, $2, 'x', $3, $4, 'crm'${extra ? ', true' : ''}) RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const moran = await add('levi', 'owner', 'Moran Levi'), sam = await add('admin', 'admin', 'Samantha V.'), it = await add('it', 'admin', 'IT', 'x');
    const alex = await add('alex', 'project_manager', 'Alex Cheng'), josh = await add('josh', 'project_manager', 'Josh Pena'); void it;
    const mk = async (title, name, pm) => { const d = await crm.createDeal({ tenantId: t, name, title, address: `${title} St`, userId: moran }); await crm.updateDeal({ tenantId: t, dealId: d.id, patch: { pmUserId: pm }, userId: moran }); return d; };
    const shapiro = await mk('Shapiro remodel', 'Beverly Shapiro', alex), hoke = await mk('Hoke residence', 'Tom Hoke', josh), ruiz = await mk('Ruiz kitchen', 'Ana Ruiz', josh);

    // 1. Who hears: the owner and admins, not the excluded it@ user.
    assert.deepEqual((await DR.watchersOf(t)).map(w => w.email).sort(), [`admin@${D}`, `levi@${D}`]);

    // 2. The written report: a PDF with the photos in it, by area, in the job's Daily reports.
    const photo = fs.readFileSync(R + '/test/fixtures/site-photo.jpg');
    assert.ok(PDF.jpegInfo(photo).w > 0, 'the test photo is a JPEG');
    const portal = L('crmPortal');
    const p1 = await portal.addFile({ tenantId: t, dealId: shapiro.id, filename: 'Kitchen1.jpg', buffer: photo, folder: 'photos', userId: alex });
    const p2 = await portal.addFile({ tenantId: t, dealId: shapiro.id, filename: 'Kitchen2.jpg', buffer: photo, folder: 'photos', userId: alex });
    const p3 = await portal.addFile({ tenantId: t, dealId: shapiro.id, filename: 'Bath.png', buffer: fs.readFileSync(R + '/test/fixtures/site-photo.png'), folder: 'photos', userId: alex });
    const wed = at('Wed', 15);
    const j = { tenant_id: t, deal_id: shapiro.id, user_id: alex, day: dayOf(wed), job: 'Shapiro remodel', client: 'Beverly Shapiro', pm_name: 'Alex Cheng',
      photo_file_ids: [p1.id, p2.id, p3.id], photo_areas: { [p1.id]: 'Kitchen', [p2.id]: 'Kitchen', [p3.id]: 'Bathroom' },
      answers: { crew: { headcount: 4 }, site_check: { utilities_safe: true } } };
    const s = { headline: 'Cabinets hung; counters templated.', done: ['Hung upper cabinets'], issues: [{ text: 'Water leak under the sink', urgent: true }], next: ['Counters Friday'], client: [], materials: [] };
    const file = await DR.saveReport(j, s, ['## Crew', '- 4 people on site']);
    const f = (await query(`SELECT filename, folder, shared, data FROM crm_files WHERE id = $1`, [file.id])).rows[0];
    assert.equal(f.folder, 'reports'); assert.equal(f.shared, false, 'the team’s, not the client’s portal');
    assert.match(f.filename, /Daily report - Shapiro remodel\.pdf$/);
    const pdf = f.data.toString('latin1');
    assert.match(pdf, /^%PDF/); assert.match(pdf, /Daily Report/i); assert.match(pdf, /Cabinets hung/); assert.match(pdf, /URGENT: Water leak/); assert.match(pdf, /4 people on site/);
    assert.equal((pdf.match(/\/Subtype \/Image/g) || []).length, 3, 'all three are in it (the PNG made a JPEG)');
    assert.match(pdf, /PHOTOS \\\(3\\\)/); assert.match(pdf, /Kitchen \\\(2\\\)/); assert.doesNotMatch(pdf, /Bath\.png/, 'none left out');
    // Shrunk for the report: not the photos' full size.
    assert.ok(f.data.length < photo.length * 2 + 200000, 'smaller than the photos as taken');
    assert.match(pdf, /startxref\n\d+\n%%EOF/);
    const xref = +pdf.match(/startxref\n(\d+)/)[1]; assert.equal(pdf.slice(xref, xref + 4), 'xref', 'the PDF’s index points at the right place');

    // 3. Sent during the day: no email of its own (it's in the 5pm email).
    const sent = []; const send = async (m) => { sent.push(m); return { id: 'x' }; };
    assert.deepEqual(await DR.notifySubmitted(j, s, file, { send, appUrl: 'https://x.test', now: wed }), { sent: 0, inFivePm: true });
    assert.equal(sent.length, 0);

    // 4. 5pm: who did and didn't send theirs, in Moran's and Samantha's 5pm email. Alex's is in; Josh's two aren't (one started).
    const LS = L('crmLeadership');
    assert.deepEqual((await LS.leaders(t)).map(w => w.email).sort(), [`admin@${D}`, `levi@${D}`]);
    const ins = (deal, user, status, sum = null) => query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, summary) VALUES ($1, $2, $3, $4, $5, $6)`, [t, deal, user, dayOf(wed), status, sum]);
    await ins(shapiro.id, alex, 'done', JSON.stringify(s)); await ins(hoke.id, josh, 'started'); await ins(ruiz.id, josh, 'sent');
    const five = at('Wed', 17);
    const sec = await LS.daySection(t, { now: five, appUrl: 'https://x.test' });
    assert.match(sec.text, /DAILY UPDATES: 1 OF 3 IN\nAlex Cheng:\n  ✓ Shapiro remodel: Cabinets hung; counters templated\.\nJosh Pena:\n  ✗ Hoke residence: started, not sent\n  ✗ Ruiz kitchen: NOT SENT/);
    assert.match(sec.html, /urgent problem: you were emailed/);
    assert.equal((await DR.processMissing({ now: five, onlyTenantId: t })).sent, 0, 'no email of its own');
    // One that comes in after 5pm: in the next day's 5pm email, marked late.
    sent.length = 0;
    await DR.notifySubmitted({ ...j, deal_id: hoke.id, user_id: josh, job: 'Hoke residence', pm_name: 'Josh Pena' }, s, null, { send, appUrl: 'https://x.test', now: at('Wed', 18) });
    assert.deepEqual(sent.map(m => m.to).sort(), [`admin@${D}`, `levi@${D}`]);
    assert.match(sent[0].subject, /Daily update in: Hoke residence \(Josh Pena\)/); assert.match(sent[0].text, /sent after 5pm/); assert.ok(!sent[0].attachments, 'the report stays in the folder');
    // The real one waits for the 5pm email.
    await DR.notifySubmitted({ ...j, deal_id: hoke.id, user_id: josh, job: 'Hoke residence', pm_name: 'Josh Pena' }, s, null, { appUrl: 'https://x.test', now: at('Wed', 18) });
    const held = (await query(`SELECT to_email, kind FROM crm_team_mail WHERE tenant_id = $1 AND sent_at IS NULL`, [t])).rows;
    assert.deepEqual(held.map(h => h.to_email).sort(), [`admin@${D}`, `levi@${D}`]);

    // 5. Picked in settings: only those people.
    await query(`UPDATE business_profile SET crm_settings = $2 WHERE tenant_id = $1`, [t, JSON.stringify({ dailyReports: { notifyUserIds: [sam] } })]);
    assert.deepEqual((await LS.leaders(t)).map(w => w.email), [`admin@${D}`]);

    console.log('DAILY REPORTS SCENARIO PASSED');
  } catch (e) {
    console.error('DAILY REPORTS SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    await query(`DELETE FROM app_flags WHERE key LIKE $1`, [`job_missing:${t}:%`]).catch(() => {});
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
