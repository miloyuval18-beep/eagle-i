// The approval rule: an automatic email to a customer or a sub waits for the project's PM;
// emails inside the company and ones a person sends themselves go straight on. The PM
// approves (it goes out), edits (the changed email goes out, the change is kept) or rejects
// (it never goes out). Unanswered: a reminder to the PM, then the backup. Every decision logged.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
const { query, pool } = require(R + '/db');
const tag = Date.now().toString(36);

(async () => {
  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { got.push(JSON.parse(b)); res.setHeader('Content-Type', 'application/json'); res.end('{"id":"e1"}'); }); }).listen(0);
  await new Promise(r => srv.once('listening', r));
  process.env.RESEND_API_BASE = `http://127.0.0.1:${srv.address().port}`; process.env.RESEND_API_KEY = 'test';
  delete process.env.ANTHROPIC_API_KEY;
  const E = require(R + '/lib/email');
  const A = require(R + '/lib/crmApprovals');
  const crm = require(R + '/lib/crm'), team = require(R + '/lib/crmTeam');
  const wasPaused = await E.paused();
  await E.setPaused(false);
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Approve Co', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    await query(`INSERT INTO business_profile (tenant_id, email, address) VALUES ($1, 'o@ap.test', '1 Main St, Houston TX 77002')`, [t]);
    const add = async (n, role) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}${tag}@ap.test`, n, role])).rows[0].id;
    const owner = await add('levi', 'owner'), sam = await add('sam', 'admin'), pm = await add('pat', 'project_manager'), mem = await add('mo', 'member');
    const deal = await crm.createDeal({ tenantId: t, name: 'Ana Ruiz', email: `ana${tag}@home.test`, title: 'Ruiz kitchen', userId: owner });
    await crm.updateDeal({ tenantId: t, dealId: deal.id, patch: { pmUserId: pm }, userId: owner });
    await query(`INSERT INTO crm_vendors (tenant_id, name, email) VALUES ($1, 'Gulf Framing', $2)`, [t, `gulf${tag}@sub.test`]);
    const U = async (id) => team.getUser(id);
    const asPerson = (fn) => new Promise((ok, no) => E.asPerson({ method: 'POST', session: { userId: owner } }, {}, () => fn().then(ok, no)));

    // 1. Automatic email to the customer: held for the PM. To a sub: held too. Inside the company: goes.
    const r1 = await E.sendEmail({ to: `ana${tag}@home.test`, subject: `Your site visit is tomorrow ${tag}`, text: 'Hi Ana,\n\nSee you at 10.', html: '<p>Hi Ana,</p><p>See you at 10.</p>' });
    assert.equal(r1.held, true); assert.ok(r1.approval); assert.equal(got.length, 0, 'nothing sent');
    const a1 = (await query(`SELECT * FROM crm_approvals WHERE id = $1`, [r1.approval])).rows[0];
    assert.equal(a1.approver_user_id, pm, 'the project’s PM approves'); assert.equal(a1.deal_id, deal.id); assert.equal(a1.kind, 'email');
    const r2 = await E.sendEmail({ to: `gulf${tag}@sub.test`, subject: `Can you confirm Monday? ${tag}`, text: 'Framing starts Monday.' });
    assert.equal(r2.held, true);
    assert.equal((await query(`SELECT kind, approver_user_id FROM crm_approvals WHERE id = $1`, [r2.approval])).rows[0].kind, 'sub_contact');
    await E.sendEmail({ to: `sam${tag}@ap.test`, subject: `Team note ${tag}`, text: 'internal' });
    assert.equal(got.length, 1, 'an email to the team goes straight out');
    // A person sending it themselves: goes. An email to someone the CRM doesn't know: not held.
    await asPerson(() => E.sendEmail({ to: `ana${tag}@home.test`, subject: `I wrote this ${tag}`, text: 'Hi' }));
    assert.equal(got.length, 2, 'what a person sends goes');
    await E.sendEmail({ to: `stranger${tag}@else.test`, subject: `Not a CRM email ${tag}`, text: 'Hi' });
    assert.equal(got.length, 3, 'not a CRM customer or sub: sent as before');

    // 2. Who sees it and who can decide: the PM; the owner, admins and the backup can see everyone's.
    assert.equal((await A.pending({ tenantId: t, user: await U(pm) })).items.length, 1, 'the PM’s own');
    assert.equal((await A.pending({ tenantId: t, user: await U(mem) })).items.length, 0);
    assert.equal((await A.pending({ tenantId: t, user: await U(sam), all: true })).items.length, 2, 'an admin sees everyone’s');
    await assert.rejects(A.decide({ tenantId: t, user: await U(mem), id: r1.approval, decision: 'approve' }), /PM/);

    // 3. Edit and approve: the changed email goes out, and the change is kept.
    const before = got.length;
    const d1 = await A.decide({ tenantId: t, user: await U(pm), id: r1.approval, decision: 'approve', edits: { subject: `Your site visit is Thursday ${tag}`, text: 'Hi Ana,\n\nSee you Thursday at 10.' } });
    assert.equal(d1.status, 'approved'); assert.equal(d1.edited, true);
    assert.equal(got.length, before + 1); assert.equal(got[got.length - 1].subject, `Your site visit is Thursday ${tag}`); assert.match(got[got.length - 1].text, /Thursday at 10/);
    await assert.rejects(A.decide({ tenantId: t, user: await U(pm), id: r1.approval, decision: 'approve' }), /already/, 'it goes out once');

    // 4. Reject: never sent. Logged, with why.
    await A.decide({ tenantId: t, user: await U(sam), id: r2.approval, decision: 'reject', reason: 'I’ll call them' });
    assert.equal(got.length, before + 1, 'rejected: not sent');
    const lg = await A.log({ tenantId: t, user: await U(owner) });
    assert.deepEqual(lg.map(x => x.status).sort(), ['approved', 'rejected']);
    assert.equal(lg.find(x => x.status === 'rejected').reason, 'I’ll call them');
    assert.equal((await query(`SELECT COUNT(*)::int n FROM crm_audit WHERE tenant_id = $1 AND action LIKE 'approval_%'`, [t])).rows[0].n, 2, 'in the audit log too');
    assert.ok((await query(`SELECT body FROM crm_activities WHERE deal_id = $1`, [deal.id])).rows.some(r => /Edited and approved by pat/.test(r.body)), 'on the project’s history');

    // 5. Nobody answers: the PM is reminded, then the backup (Samantha) is told. Weekdays, working hours.
    await A.saveSettings(t, { backupUserId: sam, remindHours: 4, escalateHours: 72 }); // wide apart, so the test works at any hour
    const r3 = await E.sendEmail({ to: `ana${tag}@home.test`, subject: `Invoice reminder ${tag}`, text: 'Hi' });
    const sent = [];
    // Only this test's people: other pending approvals in the database (from other tests or local use) get reminders too.
    const mail = async (m) => { if (String(m.to).includes(tag)) sent.push(m); return { id: 'x' }; };
    const created = new Date((await query(`SELECT created_at FROM crm_approvals WHERE id = $1`, [r3.approval])).rows[0].created_at);
    const at = (h) => { const d = new Date(created.getTime() + h * 3600000); return d; };
    // A Wednesday, 10am Central, some hours after it was made.
    const wed = (h) => { const d = at(h); const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(d); return { d, ok: !['Sat', 'Sun'].includes(p.find(x => x.type === 'weekday').value) && +p.find(x => x.type === 'hour').value % 24 >= 7 && +p.find(x => x.type === 'hour').value % 24 < 19 }; };
    let h = 5; while (!wed(h).ok) h++;
    await A.processApprovals({ now: wed(h).d, send: mail });
    assert.equal(sent.length, 1); assert.equal(sent[0].to, `pat${tag}@ap.test`); assert.equal(sent[0].essential, true, 'gets through the email pause');
    const pmInbox = await crm.listInbox(t, { user: await U(pm) }), samInbox = await crm.listInbox(t, { user: await U(sam) });
    assert.ok(pmInbox.some(i => /Waiting for your approval/.test(i.title))); assert.ok(!samInbox.some(i => /Waiting for your approval/.test(i.title)), 'the reminder is the PM’s');
    await A.processApprovals({ now: wed(h).d, send: mail });
    assert.equal(sent.length, 1, 'reminded once');
    assert.ok(h < 72, 'a working hour comes within three days');
    let h2 = 73; while (!wed(h2).ok) h2++;
    await A.processApprovals({ now: wed(h2).d, send: mail });
    assert.equal(sent.length, 1, 'the backup isn’t emailed on her own');
    const bh = (await query(`SELECT subject, body, link FROM crm_team_mail WHERE to_email = $1 AND sent_at IS NULL ORDER BY id`, [`sam${tag}@ap.test`])).rows;
    assert.equal(bh.length, 1, 'then the backup, in her 5pm email'); assert.match(bh[0].subject, /^Not approved yet/);
    assert.ok((await crm.listInbox(t, { user: await U(sam) })).some(i => /hasn’t approved/.test(i.title)));
    assert.ok(!(await crm.listInbox(t, { user: await U(pm) })).some(i => /hasn’t approved/.test(i.title)));
    // Decided: the reminders leave Needs you.
    await A.decide({ tenantId: t, user: await U(sam), id: r3.approval, decision: 'approve' });
    assert.ok(!(await crm.listInbox(t, { user: await U(pm) })).some(i => /Invoice reminder/.test(i.title)));

    // 6. No PM on the project: whoever handles it; no project at all: the owner.
    assert.equal(await A.approverFor(t, null), owner);
    console.log('APPROVALS SCENARIO PASSED');
  } catch (e) {
    console.error('APPROVALS SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    await E.setPaused(wasPaused).catch(() => {});
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    srv.close(); await pool.end();
  }
})();
