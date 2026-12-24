// Each person's daily report, as a page in Eagle I.
//
// The 5pm email (lib/crmTeamMail.js) used to carry everything. Now each one is also kept here
// (crm_day_reports) and the email is short: the headlines and a big "Open my daily report"
// button. The page shows the whole thing, for 60 days.
//
// "Is this right?": when the email AI (lib/crmEmailWatch.js classifyPending) reads an email on a
// job and finds something new (the client's phone number or address, the job's value, or news
// about the job like a decision), nothing is changed on its own. It's kept in crm_email_facts and
// asked in that person's daily report: "Yes, save it", "Change it" or "No". Saving fills it in on
// the project (and can be undone); a note goes in the project's history.
const { query } = require('../db');
const crm = require('./crm');

const FIELDS = { phone: 'Phone number', address: 'Address', value: 'Job value', note: 'News about the job' };
const KEEP_DAYS = 60;
const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
function err(message, status = 400) { const e = new Error(message); e.status = status; return e; }
const UUID = /^[0-9a-f-]{36}$/i;

// ---------- the reports ----------
async function save({ tenantId, userId = null, toEmail, day, subject, items = [], fyi = null }) {
  const keep = items.map(i => ({ kind: i.kind, urgent: !!i.urgent, subject: i.subject, body: i.body || null, section_html: i.section_html || null, link: i.link || null, reply_to: i.reply_to || null, deal_id: i.deal_id || null, at: i.created_at || null }));
  const f = fyi && fyi.count ? { count: fyi.count, items: fyi.groups.flatMap(g => g.items.map(i => ({ from: i.from || '', subject: i.subject || '', why: i.why || null, to: i.to || null, deal: g.deal || null, gmail: i.gmail || null }))).slice(0, 60) } : null;
  const r = (await query(`INSERT INTO crm_day_reports (tenant_id, user_id, to_email, day, subject, items, fyi) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [tenantId, userId, String(toEmail).toLowerCase(), day, clip(subject, 200) || 'Your daily report', JSON.stringify(keep), f ? JSON.stringify(f) : null])).rows[0];
  await query(`DELETE FROM crm_day_reports WHERE created_at < now() - interval '${KEEP_DAYS} days'`).catch(() => {});
  return r.id;
}
// A person's reports, newest first (only their own).
async function list({ tenantId, email, limit = 30 }) {
  return (await query(`SELECT id, day, subject, created_at, opened_at, jsonb_array_length(items) AS n, COALESCE((fyi->>'count')::int, 0) AS fyi
    FROM crm_day_reports WHERE tenant_id = $1 AND to_email = $2 ORDER BY day DESC, created_at DESC LIMIT $3`, [tenantId, String(email || '').toLowerCase(), limit])).rows;
}
async function get({ tenantId, email, id }) {
  if (!UUID.test(String(id || ''))) throw err('That report wasn’t found.', 404);
  const r = (await query(`SELECT * FROM crm_day_reports WHERE id = $1 AND tenant_id = $2 AND to_email = $3`, [id, tenantId, String(email || '').toLowerCase()])).rows[0];
  if (!r) throw err('That report wasn’t found. Reports are kept for 60 days, and each person sees only their own.', 404);
  if (!r.opened_at) await query('UPDATE crm_day_reports SET opened_at = now() WHERE id = $1', [id]).catch(() => {});
  const ids = [...new Set((r.items || []).map(i => i.deal_id).filter(Boolean))];
  const deals = ids.length ? (await query('SELECT id, title FROM crm_deals WHERE tenant_id = $1 AND id = ANY($2::uuid[])', [tenantId, ids])).rows : [];
  return { ...r, deals: Object.fromEntries(deals.map(d => [d.id, d.title])) };
}

// ---------- "Is this right?" ----------
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Pure: is what the email says new, compared with what's on the project? Returns the value to ask about, or null.
function newValue(field, value, deal) {
  if (field === 'phone') {
    const d = crm.phoneDigits(value);
    if (!d || d.length < 10) return null;
    const cur = crm.phoneDigits(deal.contact_phone || '');
    if (cur && cur.slice(-10) === d.slice(-10)) return null;
    return clip(value, 40);
  }
  if (field === 'address') {
    const v = clip(value, 200), n = norm(v), cur = norm(deal.property_address);
    if (n.length < 8 || !/\d/.test(v)) return null;
    if (cur && (cur.includes(n) || n.includes(cur))) return null;
    return v;
  }
  if (field === 'value') {
    const v = crm.parseValue(value);
    if (v == null || v < 1000) return null;
    if (deal.value != null && Math.abs(Number(deal.value) - v) < 1) return null;
    return String(v);
  }
  if (field === 'note') { const v = clip(value, 300); return v.length >= 12 ? v : null; }
  return null;
}
const shown = (field, v) => field === 'value' && v != null && v !== '' ? '$' + Number(v).toLocaleString('en-US') : v;
const currentOf = (field, deal) => field === 'phone' ? deal.contact_phone : field === 'address' ? deal.property_address : field === 'value' ? (deal.value == null ? null : String(Number(deal.value))) : null;

// What the AI found in one email (thread), kept to ask. Phone and address only from the client themself.
async function record({ tenantId, thread, facts }) {
  if (!Array.isArray(facts) || !facts.length || !thread) return 0;
  let dealId = thread.deal_id;
  if (!dealId && thread.contact_id) {
    const ds = (await query(`SELECT id FROM crm_deals WHERE tenant_id = $1 AND contact_id = $2 AND stage <> 'lost' ORDER BY updated_at DESC LIMIT 2`, [tenantId, thread.contact_id])).rows;
    if (ds.length === 1) dealId = ds[0].id;
  }
  if (!dealId) return 0;
  const deal = await crm.getDeal(tenantId, dealId);
  if (!deal) return 0;
  const fromClient = !!(thread.contact_id && thread.contact_id === deal.contact_id) || (deal.contact_email && String(thread.counterpart_email || '').toLowerCase() === String(deal.contact_email).toLowerCase());
  const who = thread.user_id || deal.pm_user_id || deal.owner_user_id || null;
  let n = 0, notes = 0;
  for (const f of facts.slice(0, 6)) {
    if (!f || !FIELDS[f.field]) continue;
    if ((f.field === 'phone' || f.field === 'address') && !(fromClient && thread.last_dir === 'in')) continue;
    if (f.field === 'note' && ++notes > 2) continue;
    const v = newValue(f.field, f.value, deal);
    if (!v) continue;
    const r = await query(`INSERT INTO crm_email_facts (tenant_id, deal_id, thread_id, user_id, field, value, current, quote, from_name, email_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
      [tenantId, dealId, thread.id || null, who, f.field, v, currentOf(f.field, deal), clip(f.quote, 300) || null, clip(thread.counterpart_name || thread.counterpart_email, 120) || null, thread.last_at || null]);
    n += r.rowCount;
  }
  return n;
}
// The questions waiting for this person (the owner also sees the ones nobody was picked for).
async function openFor({ tenantId, userId, role = null }) {
  return (await query(`SELECT f.*, d.title AS deal_title FROM crm_email_facts f JOIN crm_deals d ON d.id = f.deal_id
    WHERE f.tenant_id = $1 AND f.status = 'open' AND (f.user_id = $2 OR ($3 AND f.user_id IS NULL)) ORDER BY f.created_at DESC LIMIT 40`,
    [tenantId, userId, role === 'owner'])).rows.map(f => ({ id: String(f.id), dealId: f.deal_id, deal: f.deal_title, field: f.field, label: FIELDS[f.field], value: shown(f.field, f.value), raw: f.value, current: shown(f.field, f.current), quote: f.quote, from: f.from_name, at: f.email_at }));
}
// Saved, changed and saved, or "No". Saving fills it in on the project; undo puts back what was there.
async function decide({ tenantId, userId, id, action, value = null, role = null }) {
  if (!/^\d{1,18}$/.test(String(id || ''))) throw err('Not found.', 404);
  const f = (await query(`SELECT * FROM crm_email_facts WHERE id = $1 AND tenant_id = $2`, [id, tenantId])).rows[0];
  if (!f) throw err('Not found.', 404);
  if (f.user_id && f.user_id !== userId && !['owner', 'admin'].includes(role)) throw err('That one is for someone else on the team.', 403);
  if (action === 'undo') {
    if (f.status === 'saved' && f.field !== 'note') {
      const k = f.field === 'phone' ? 'phone' : f.field === 'address' ? 'address' : 'value';
      await crm.updateDeal({ tenantId, dealId: f.deal_id, patch: { [k]: f.current || '' }, userId });
    }
    await query(`UPDATE crm_email_facts SET status = 'open', saved_value = NULL, decided_by = NULL, decided_at = NULL WHERE id = $1`, [id]);
    return { ok: true, status: 'open' };
  }
  if (f.status !== 'open') throw err('That one was already answered.', 409);
  if (action === 'dismiss') {
    await query(`UPDATE crm_email_facts SET status = 'dismissed', decided_by = $2, decided_at = now() WHERE id = $1`, [id, userId]);
    return { ok: true, status: 'dismissed' };
  }
  if (action !== 'save') throw err('Pick save or no.');
  const v = value != null && String(value).trim() ? clip(value, f.field === 'note' ? 600 : 200) : f.value;
  if (f.field === 'note') await crm.addNote({ tenantId, dealId: f.deal_id, body: `From ${f.from_name || 'an email'}: ${v}`, userId });
  else {
    const k = f.field === 'phone' ? 'phone' : f.field === 'address' ? 'address' : 'value';
    await crm.updateDeal({ tenantId, dealId: f.deal_id, patch: { [k]: v }, userId });
  }
  await query(`UPDATE crm_email_facts SET status = 'saved', saved_value = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [id, v, userId]);
  return { ok: true, status: 'saved' };
}
// For the 5pm email: how many new questions each person has (and they're marked as told).
async function untold(tenantId) {
  const rows = (await query(`UPDATE crm_email_facts f SET told_at = now() FROM users u WHERE f.tenant_id = $1 AND f.status = 'open' AND f.told_at IS NULL
      AND u.id = COALESCE(f.user_id, (SELECT o.id FROM users o WHERE o.tenant_id = f.tenant_id AND o.role = 'owner' AND o.disabled_at IS NULL ORDER BY o.created_at LIMIT 1))
      AND u.disabled_at IS NULL RETURNING LOWER(u.email) AS email`, [tenantId])).rows;
  const out = {};
  for (const r of rows) out[r.email] = (out[r.email] || 0) + 1;
  return out;
}
async function openCount({ tenantId, email }) {
  const u = (await query(`SELECT id, role FROM users WHERE tenant_id = $1 AND LOWER(email) = $2 AND disabled_at IS NULL LIMIT 1`, [tenantId, String(email || '').toLowerCase()])).rows[0];
  if (!u) return 0;
  return Number((await query(`SELECT count(*) FROM crm_email_facts WHERE tenant_id = $1 AND status = 'open' AND (user_id = $2 OR ($3 AND user_id IS NULL))`, [tenantId, u.id, u.role === 'owner'])).rows[0].count);
}

module.exports = { FIELDS, save, list, get, newValue, record, openFor, decide, untold, openCount };
