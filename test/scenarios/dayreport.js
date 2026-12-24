// The daily report (lib/crmDayReports.js): the 5pm email is short and its button opens the whole
// report in Eagle I. New details the email AI finds on a job (the client's phone and address, the
// job's value, news) are asked "Is this right?" in the report: nothing changes until someone says
// yes; a save fills it in on the project and can be undone; "No" leaves it out; the same detail is
// asked once; phone and address only from the client themself; what's already there isn't asked.
const { R, endOfDay, lastReport } = require('./_local');
const assert = require('assert/strict');
const sent = [];
const realEmail = require(R + '/lib/email');
require.cache[require.resolve(R + '/lib/email')].exports = { ...realEmail, sendEmail: async (m) => { sent.push(m); return { id: 'e' + sent.length }; } };
process.env.ANTHROPIC_API_KEY = 'test';
let verdicts = {};
const ai = require(R + '/lib/anthropic');
require.cache[require.resolve(R + '/lib/anthropic')].exports = { ...ai, generateJSON: async () => ({ emails: Object.entries(verdicts).map(([id, v]) => ({ id, ...v })) }) };
const { query, pool } = require(R + '/db');
const w = require(R + '/lib/crmEmailWatch');
const DR = require(R + '/lib/crmDayReports');
const crm = require(R + '/lib/crm');
const tag = Date.now().toString(36);

(async () => {
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Report Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const add = async (local, name, role) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING *`, [t, `${local}@dr${tag}.test`, name, role])).rows[0];
    const pm = await add('alex', 'Alex Cheng', 'project_manager'), boss = await add('moran', 'Moran Levi', 'owner');
    const c = (await query(`INSERT INTO crm_contacts (tenant_id, name, email, phone) VALUES ($1, 'Ana Ruiz', 'ana@home.test', '713-555-0100') RETURNING id`, [t])).rows[0];
    const deal = (await query(`INSERT INTO crm_deals (tenant_id, contact_id, title, stage, value, pm_user_id) VALUES ($1, $2, 'Ruiz kitchen', 'production', 90000, $3) RETURNING id`, [t, c.id, pm.id])).rows[0];
    const thread = async (from, name, subject, contactId, dir = 'in') => (await query(`INSERT INTO crm_mail_threads (tenant_id, mailbox_email, user_id, thread_id, counterpart_email, counterpart_name, subject, last_dir, last_at, last_snippet, state, status, contact_id, deal_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), 'x', 'to_reply', 'open', $9, $10) RETURNING *`, [t, pm.email, pm.id, subject + tag, from, name, subject, dir, contactId, deal.id])).rows[0];

    // 1. Ana writes: a new cell number, the job address, an agreed price, and a decision. Her old phone again: not asked.
    const a = await thread('ana@home.test', 'Ana Ruiz', 'Kitchen', c.id);
    // A sub's email on the job: their phone isn't the client's, so it isn't asked; their news is.
    const s = await thread('bo@frame.test', 'Bo Framing', 'Framing', null);
    verdicts = {
      [a.id]: { expects: false, importance: 'high', facts: [
        { field: 'phone', value: '(832) 555-0199', quote: 'my new cell is 832-555-0199' }, { field: 'phone', value: '713 555 0100', quote: 'or my old one' },
        { field: 'address', value: '1210 Oak St, Houston TX 77008', quote: 'the house is at 1210 Oak St' }, { field: 'value', value: '$95,500', quote: 'we agree to $95,500' },
        { field: 'note', value: 'Ana picked the white oak floors.', quote: 'we’ll go with the white oak' }] },
      [s.id]: { expects: false, importance: 'high', facts: [{ field: 'phone', value: '281-555-7777', quote: 'call me' }, { field: 'note', value: 'Framing crew starts Monday at 7am.', quote: 'crew Monday 7am' }] }
    };
    await w.classifyPending({ tenantId: t, mailboxEmail: pm.email });
    let open = await DR.openFor({ tenantId: t, userId: pm.id });
    assert.deepEqual(open.map(f => f.field).sort(), ['address', 'note', 'note', 'phone', 'value'], 'the new ones only');
    assert.equal(open.find(f => f.field === 'phone').value, '(832) 555-0199');
    assert.equal(open.find(f => f.field === 'value').value, '$95,500'); assert.equal(open.find(f => f.field === 'value').current, '$90,000');
    assert.equal((await crm.getDeal(t, deal.id)).contact_phone, '713-555-0100', 'nothing changed on its own');
    assert.equal((await DR.openFor({ tenantId: t, userId: boss.id, role: 'owner' })).length, 0, 'they’re the PM’s to answer');
    // Read again later: the same things aren't asked twice.
    await query('UPDATE crm_mail_threads SET classified_at = NULL WHERE tenant_id = $1', [t]);
    await w.classifyPending({ tenantId: t, mailboxEmail: pm.email });
    assert.equal((await DR.openFor({ tenantId: t, userId: pm.id })).length, 5, 'asked once');

    // 2. The 5pm email: short, says there are things to check, and the button opens the report.
    sent.length = 0;
    await endOfDay(t);
    const m = sent.find(x => x.to === pm.email);
    assert.ok(m, 'the PM gets one even with nothing else');
    assert.match(m.subject, /5 to check/); assert.match(m.html, /Is this right\?/);
    const rep = await lastReport(pm.email);
    assert.ok(m.html.includes(`https://app.test/crm/app#daily/${rep.id}`));
    sent.length = 0; await endOfDay(t);
    assert.equal(sent.filter(x => x.to === pm.email).length, 0, 'told once');
    const got = await DR.get({ tenantId: t, email: pm.email, id: rep.id });
    assert.ok(got.opened_at === null || got.opened_at, 'opens');
    await assert.rejects(DR.get({ tenantId: t, email: boss.email, id: rep.id }), /wasn’t found/, 'each person sees only their own');

    // 3. Yes: saved on the project; undo puts back what was there. Changed: saved as corrected. No: left out.
    const byF = (f) => open.find(x => x.field === f);
    open = await DR.openFor({ tenantId: t, userId: pm.id });
    await DR.decide({ tenantId: t, userId: pm.id, id: byF('phone').id, action: 'save' });
    assert.equal((await crm.getDeal(t, deal.id)).contact_phone, '(832) 555-0199');
    await DR.decide({ tenantId: t, userId: pm.id, id: byF('phone').id, action: 'undo' });
    assert.equal((await crm.getDeal(t, deal.id)).contact_phone, '713-555-0100', 'undo');
    assert.equal((await DR.openFor({ tenantId: t, userId: pm.id })).length, 5, 'asked again after undo');
    await DR.decide({ tenantId: t, userId: pm.id, id: byF('value').id, action: 'save', value: '96000' });
    assert.equal(Number((await crm.getDeal(t, deal.id)).value), 96000, 'corrected, then saved');
    await DR.decide({ tenantId: t, userId: pm.id, id: byF('address').id, action: 'save' });
    assert.equal((await crm.getDeal(t, deal.id)).property_address, '1210 Oak St, Houston TX 77008');
    const note = open.find(x => x.field === 'note' && /white oak/.test(x.value));
    await DR.decide({ tenantId: t, userId: pm.id, id: note.id, action: 'save' });
    assert.ok((await query(`SELECT 1 FROM crm_activities WHERE deal_id = $1 AND kind = 'note' AND body LIKE '%white oak%'`, [deal.id])).rowCount, 'news goes in the history');
    const other = open.find(x => x.field === 'note' && /Framing/.test(x.value));
    await DR.decide({ tenantId: t, userId: pm.id, id: other.id, action: 'dismiss' });
    assert.equal((await DR.openFor({ tenantId: t, userId: pm.id })).length, 1, 'the phone is left');
    await assert.rejects(DR.decide({ tenantId: t, userId: pm.id, id: other.id, action: 'save' }), /already answered/);
    const sam = await add('sam', 'Sam Crew', 'member');
    await assert.rejects(DR.decide({ tenantId: t, userId: sam.id, role: 'member', id: byF('phone').id, action: 'save' }), /someone else/);
    await DR.decide({ tenantId: t, userId: boss.id, role: 'owner', id: byF('phone').id, action: 'dismiss' });

    // 4. Pure: what counts as new.
    const d = { contact_phone: '713-555-0100', property_address: '1210 Oak St', value: 5000 };
    assert.equal(DR.newValue('phone', '+1 713 555 0100', d), null); assert.equal(DR.newValue('phone', '555-01', d), null);
    assert.equal(DR.newValue('address', '1210 oak st.', d), null); assert.equal(DR.newValue('address', 'the back yard', d), null);
    assert.equal(DR.newValue('value', '5k', d), null); assert.equal(DR.newValue('value', '12.5k', d), '12500');
    console.log('DAY REPORT SCENARIO PASSED');
  } catch (e) {
    console.error('DAY REPORT SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
