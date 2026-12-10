// Phase 11: before each working day, the client gets a notice of who is working at their home,
// with each person's ID card (lib/crmWorkers.js) and what they're working on.
//
// Who is working comes from the job's schedule (lib/crmJobs.js items: the sub on an item, or the
// people picked for it) and its latest Gantt chart (lib/crmGantt.js phases: who the chart names,
// else the job's sub for that trade, or the people picked for the phase), plus the crew picked to
// be on the job every working day. Calendar visits that name a sub count too.
//
// The same crew as the last notice: it goes out on its own. A changed crew (or the first notice,
// or work with no one on file): an updated notice is drafted for the PM's approval first. The
// crew changing after a notice went out: an update is drafted for the PM's approval.
const crypto = require('crypto');
const { query } = require('../db');
const crm = require('./crm');
const Workers = require('./crmWorkers');

const TZ = 'America/Chicago';
const AHEAD_FROM = 12, AHEAD_UNTIL = 21; // the day before: noon to 9pm
const MORNING_FROM = 5, MORNING_UNTIL = 10; // the day itself: a last check for changes
const LINK_DAYS = 14;
const TEST = /@(eagle-i-test\.com|example\.(com|org|net)|[^@]*\.(test|example|invalid|localhost))$/i;
const testAddr = (e) => process.env.CRM_EMAIL_TEST_ADDRESSES !== '1' && TEST.test(String(e || ''));
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const clip = (x, n) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, n);
const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));
const localDay = (d = new Date()) => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ });
const localHour = (d = new Date()) => Number(new Date(d).toLocaleString('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }));
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (day) => new Date(day + 'T12:00:00Z').getUTCDay();
const longDay = (day) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const first = (n) => String(n || '').split(/\s+/)[0] || 'there';
const appUrl = () => require('./appUrl').appUrl();
function err(message, status = 400) { const e = new Error(message); e.status = status; return e; }
const sameSet = (a, b) => { const x = [...new Set(a || [])].sort(), y = [...new Set(b || [])].sort(); return x.length === y.length && x.every((v, i) => v === y[i]); };
const dayLabel = (day, now = new Date()) => (day === localDay(now) ? `today, ${longDay(day)}` : day === addDays(localDay(now), 1) ? `tomorrow, ${longDay(day)}` : longDay(day));

// Words compared by their root: "Plumbing" matches "Rough plumbing", "Electrician" matches "Electrical".
const STOP = new Set(['the', 'and', 'for', 'with', 'rough', 'install', 'installation', 'finish', 'final', 'phase', 'work', 'start', 'set', 'new', 'job', 'house', 'home', 'inc', 'llc', 'co', 'company', 'services', 'service', 'construction', 'contractor', 'contractors', 'group']);
const root = (w) => w.replace(/(icians?|ical|ians?|ers?|ing|ors?|es|s)$/, '');
const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w)).map(root).filter(w => w.length > 2);
const overlap = (a, b) => { const A = words(a), B = new Set(words(b)); return A.some(w => B.has(w) || [...B].some(x => (x.startsWith(w) || w.startsWith(x)) && Math.min(x.length, w.length) >= 4)); };

async function settingOn(tenantId) {
  const raw = await crm.rawCrmSettings(tenantId).catch(() => ({}));
  return !(raw && raw.crewNotices && raw.crewNotices.on === false);
}

// ---------- who is working on a day ----------
// A piece of work is on a day when the day is within its dates; a weekend day only when the
// work starts or ends that day (a phase running Friday to Tuesday isn't Saturday work).
const onDay = (start, end, day) => {
  const s = ymd(start), e = ymd(end || start);
  if (!s || s > day || e < day) return false;
  return weekday(day) % 6 !== 0 || s === day || e === day;
};

async function whoOn(tenantId, dealId, day) {
  const [items, gantt, assigns, workers, vendors, events] = await Promise.all([
    query(`SELECT id, title, trade, start_date, end_date, status, vendor_id FROM crm_job_items WHERE deal_id = $1 AND tenant_id = $2 AND status <> 'done' AND start_date IS NOT NULL ORDER BY position`, [dealId, tenantId]).then(r => r.rows),
    require('./crmGantt').latestFor(dealId).catch(() => null),
    query(`SELECT key, worker_ids FROM crm_crew_assignments WHERE deal_id = $1`, [dealId]).then(r => new Map(r.rows.map(x => [x.key, x.worker_ids]))),
    query(`SELECT w.id, w.name, w.kind, w.vendor_id, w.trade, w.role FROM crm_workers w WHERE w.tenant_id = $1 AND w.active`, [tenantId]).then(r => r.rows),
    query(`SELECT id, name, trade FROM crm_vendors WHERE tenant_id = $1 AND NOT archived`, [tenantId]).then(r => r.rows),
    query(`SELECT title FROM crm_events WHERE deal_id = $1 AND (starts_at AT TIME ZONE '${TZ}')::date = $2`, [dealId, day]).then(r => r.rows).catch(() => [])
  ]);
  const active = new Set(workers.map(w => w.id));
  const ofVendor = (vid) => workers.filter(w => w.vendor_id === vid).map(w => w.id);
  // The subs already on this job (schedule items and purchase orders), for matching a phase by trade.
  const jobVendors = new Set([...items.map(i => i.vendor_id).filter(Boolean),
    ...(await query(`SELECT DISTINCT vendor_id FROM crm_purchase_orders WHERE deal_id = $1 AND vendor_id IS NOT NULL AND status <> 'void'`, [dealId]).then(r => r.rows.map(x => x.vendor_id)).catch(() => []))]);
  const work = [];
  for (const i of items) {
    if (!onDay(i.start_date, i.end_date, day)) continue;
    let ids = assigns.get(`item:${i.id}`), how = 'picked';
    if (!ids || !ids.length) { ids = i.vendor_id ? ofVendor(i.vendor_id) : []; how = i.vendor_id ? 'sub' : null; }
    const v = i.vendor_id && vendors.find(x => x.id === i.vendor_id);
    work.push({ key: `item:${i.id}`, what: i.title, source: 'schedule', ids: ids.filter(x => active.has(x)), how, sub: v ? v.name : null });
  }
  const phases = ((gantt && gantt.phases) || []).filter(p => p && p.name && p.status !== 'done' && onDay(p.start, p.end, day));
  for (const p of phases) {
    if (work.some(w => w.source === 'schedule' && overlap(p.name, w.what))) continue; // the schedule has it already
    const key = `phase:${String(p.name).toLowerCase().slice(0, 80)}`;
    let ids = assigns.get(key) || [], how = ids.length ? 'picked' : null, sub = null;
    if (!ids.length && p.who) {
      const v = vendors.find(x => overlap(p.who, x.name) || overlap(x.name, p.who));
      const named = workers.filter(w => String(w.name).toLowerCase() === String(p.who).toLowerCase());
      if (v) { ids = ofVendor(v.id); how = 'chart'; sub = v.name; } else if (named.length) { ids = named.map(w => w.id); how = 'chart'; }
    }
    if (!ids.length) {
      const v = vendors.filter(x => jobVendors.has(x.id) && x.trade && overlap(x.trade, p.name));
      if (v.length === 1) { ids = ofVendor(v[0].id); how = 'sub'; sub = v[0].name; }
    }
    work.push({ key, what: p.name, source: 'gantt', ids: ids.filter(x => active.has(x)), how, sub: sub || p.who || null });
  }
  // Calendar visits that name a sub on this job: "Ace Plumbing walkthrough".
  for (const e of events) {
    const v = vendors.find(x => overlap(x.name, e.title) && words(x.name).length);
    if (v && ofVendor(v.id).length && !work.some(w => w.ids.some(id => ofVendor(v.id).includes(id)))) work.push({ key: null, what: e.title, source: 'calendar', ids: ofVendor(v.id), how: 'sub', sub: v.name });
  }
  const out = new Map();
  const put = (id, what) => { if (!out.has(id)) out.set(id, []); if (!out.get(id).includes(what)) out.get(id).push(what); };
  for (const w of work) for (const id of w.ids) put(id, w.what);
  // The crew picked to be on the job every working day.
  if (work.length) for (const id of (assigns.get('crew') || []).filter(x => active.has(x))) if (!out.has(id)) put(id, 'On site all day');
  const gaps = work.filter(w => !w.ids.length).map(w => ({ what: w.what, source: w.source, key: w.key, sub: w.sub }));
  return { day, working: work.length > 0, work, people: [...out].map(([id, doing]) => ({ id, doing })), gaps };
}

// What the client is shown: each person's card (qualifications that have run out left off) and what they're doing.
async function lineup(tenantId, people) {
  const cards = await Workers.cards(tenantId, people.map(p => p.id));
  return people.map(p => {
    const c = cards.find(x => x.id === p.id);
    if (!c) return null;
    return { id: c.id, name: c.name, kind: c.kind, company: c.company, trade: c.trade, role: c.role, years: c.years, skills: c.skills || [], hasPhoto: c.hasPhoto,
      licenses: c.licenses.filter(x => x.standing !== 'expired'), certifications: c.certifications.filter(x => x.standing !== 'expired'), doing: p.doing };
  }).filter(Boolean).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'crew' ? -1 : 1) || a.company.localeCompare(b.company) || a.name.localeCompare(b.name));
}

// ---------- notices ----------
async function load(id) { return (await query(`SELECT * FROM crm_crew_notices WHERE id = $1`, [id])).rows[0] || null; }
async function newLink(id, userId = null) {
  const token = crypto.randomBytes(24).toString('hex');
  await query(`UPDATE crm_crew_notices SET tokens = array_append(tokens, $2), token_users = CASE WHEN $3::text IS NULL THEN token_users ELSE token_users || jsonb_build_object($2, $3::text) END WHERE id = $1`, [id, hash(token), userId]);
  return { token, url: `${appUrl()}/crew/${token}` };
}
async function byToken(token) {
  if (!/^[0-9a-f]{48}$/.test(String(token || ''))) return null;
  return (await query(`SELECT * FROM crm_crew_notices WHERE $1 = ANY(tokens) AND day >= (now() AT TIME ZONE '${TZ}')::date - ${LINK_DAYS}`, [hash(token)])).rows[0] || null;
}
const names = (list) => list.map(w => w.name);
function changesFrom(prev, workers) {
  if (!prev) return { first: true, added: names(workers), removed: [] };
  const was = prev.workers || [];
  return { first: false, added: names(workers.filter(w => !was.some(x => x.id === w.id))), removed: names(was.filter(x => !workers.some(w => w.id === x.id))) };
}
const describe = (c) => (c.first ? 'the first notice on this job' : [c.added.length ? `coming: ${c.added.join(', ')}` : '', c.removed.length ? `not coming: ${c.removed.join(', ')}` : ''].filter(Boolean).join('; ') || 'what each one is doing changed');

// Looks at one job for one day and sends, drafts, updates or leaves its notice.
async function consider({ deal, day, send = null, now = new Date() }) {
  const tenantId = deal.tenant_id;
  const w = await whoOn(tenantId, deal.id, day);
  if (!w.working) return null;
  const workers = await lineup(tenantId, w.people);
  const ids = workers.map(x => x.id);
  const forDay = (await query(`SELECT * FROM crm_crew_notices WHERE deal_id = $1 AND day = $2 AND status NOT IN ('replaced', 'expired') ORDER BY created_at DESC LIMIT 1`, [deal.id, day])).rows[0];
  const prevSent = (await query(`SELECT * FROM crm_crew_notices WHERE deal_id = $1 AND status IN ('sent', 'held') AND (day < $2 OR (day = $2 AND id IS DISTINCT FROM $3)) ORDER BY day DESC, created_at DESC LIMIT 1`, [deal.id, day, forDay ? forDay.id : null])).rows[0];
  if (forDay) {
    // Compared with who Eagle I worked out last time, so a PM's own change isn't undone.
    const base = (forDay.changes && forDay.changes.computed) || forDay.worker_ids;
    if (sameSet(base, ids) && JSON.stringify((forDay.gaps || []).map(g => g.what)) === JSON.stringify(w.gaps.map(g => g.what))) return { notice: forDay, action: 'same' };
    if (forDay.status === 'pending' && (forDay.changes || {}).pmEdited) return { notice: forDay, action: 'same' }; // the PM's own list stands
    if (forDay.status === 'pending') {
      // Still waiting for the PM: it shows the crew as it stands now.
      const was = forDay.kind === 'update' ? (await query(`SELECT * FROM crm_crew_notices WHERE deal_id = $1 AND day = $2 AND status IN ('sent', 'held') ORDER BY created_at DESC LIMIT 1`, [deal.id, day])).rows[0] : prevSent;
      const n = (await query(`UPDATE crm_crew_notices SET workers = $2, worker_ids = $3, gaps = $4, changes = $5, updated_at = now() WHERE id = $1 RETURNING *`,
        [forDay.id, JSON.stringify(workers), ids, JSON.stringify(w.gaps), JSON.stringify({ ...changesFrom(was, workers), computed: ids })])).rows[0];
      return { notice: n, action: 'refreshed' };
    }
    if (forDay.status === 'skipped' && sameSet(base, ids)) return { notice: forDay, action: 'same' };
    if (['sent', 'held'].includes(forDay.status) && !workers.length) return { notice: forDay, action: 'same' }; // no one left on file: nothing to tell
    if (['sent', 'held'].includes(forDay.status) && sameSet(base, ids)) return { notice: forDay, action: 'same' }; // only a gap changed
    // Sent (or set aside) and the crew changed since: an update for the PM to approve.
    const kind = ['sent', 'held'].includes(forDay.status) ? 'update' : 'daily';
    return draft({ deal, day, workers, ids, gaps: w.gaps, kind, changes: changesFrom(['sent', 'held'].includes(forDay.status) ? forDay : prevSent, workers), send });
  }
  if (!workers.length && !w.gaps.length) return null;
  // The same crew as the last notice, everyone on file: it goes out on its own.
  if (prevSent && workers.length && sameSet(prevSent.worker_ids, ids) && !w.gaps.length) {
    const n = (await query(`INSERT INTO crm_crew_notices (tenant_id, deal_id, day, workers, worker_ids, gaps, changes, note, status, pm_user_id) VALUES ($1, $2, $3, $4, $5, '[]', $6, $7, 'pending', $8) RETURNING *`,
      [tenantId, deal.id, day, JSON.stringify(workers), ids, JSON.stringify({ first: false, added: [], removed: [], computed: ids }), null, deal.pm_user_id || null])).rows[0];
    const r = await deliver(n, { send, auto: true, now });
    return { notice: r, action: r.status };
  }
  return draft({ deal, day, workers, ids, gaps: w.gaps, kind: 'daily', changes: changesFrom(prevSent, workers), send });
}

async function draft({ deal, day, workers, ids, gaps, kind, changes, send, computed = null, note = null }) {
  const tenantId = deal.tenant_id;
  if (kind === 'update' || kind === 'daily') {
    // An older draft for the same day is replaced by this one.
    const old = (await query(`UPDATE crm_crew_notices SET status = 'replaced', updated_at = now() WHERE deal_id = $1 AND day = $2 AND status = 'pending' RETURNING approval_id`, [deal.id, day])).rows;
    for (const o of old) await closeApproval(o.approval_id, 'Replaced by a newer notice');
  }
  let n = (await query(`INSERT INTO crm_crew_notices (tenant_id, deal_id, day, kind, workers, worker_ids, gaps, changes, status, pm_user_id, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10) RETURNING *`,
    [tenantId, deal.id, day, kind, JSON.stringify(workers), ids, JSON.stringify(gaps), JSON.stringify({ ...changes, computed: computed || ids }), deal.pm_user_id || null, note])).rows[0];
  const A = require('./crmApprovals');
  const a = await A.create({ tenantId, dealId: deal.id, kind: 'crew', title: `${kind === 'update' ? 'Updated notice' : 'Notice'}: who’s working at ${deal.title} ${longDay(day)}`, toLabel: deal.contact_name || 'the client',
    payload: { crewNoticeId: n.id, summary: `${workers.length ? names(workers).join(', ') : 'No one on file yet'} (${describe(changes)})` } });
  n = (await query(`UPDATE crm_crew_notices SET approval_id = $2, pm_user_id = COALESCE(pm_user_id, $3) WHERE id = $1 RETURNING *`, [n.id, a.id, a.approver_user_id])).rows[0];
  await crm.logActivity({ tenantId, dealId: deal.id, kind: 'system', actor: 'eagle_i', body: `${kind === 'update' ? 'Updated w' : 'W'}ho’s-working notice for ${longDay(day)} drafted (${describe(changes)}). Waiting for the PM’s approval.` }).catch(() => {});
  await tellPm(n, deal, { send });
  await gapTasks(deal, day, gaps);
  return { notice: n, action: 'drafted' };
}

// Work on the schedule with no ID card on file: the office (who keeps the ID cards) gets a task, once per job and trade.
async function gapTasks(deal, day, gaps) {
  if (!(gaps || []).length) return;
  const office = await require('./crmJobGuide').officeOf(deal.tenant_id).catch(() => null);
  for (const g of gaps.slice(0, 6)) {
    await require('./crmTasks').createTask({ tenantId: deal.tenant_id, dealId: deal.id, title: `${deal.title}: add ID cards for ${g.sub || g.what} (working ${longDay(day)}; the client’s notice can’t show them yet)`.slice(0, 300),
      dueAt: new Date(), assigneeUserId: office ? office.id : null, source: 'auto', autoKey: `crewgap:${deal.id}:${String(g.sub || g.what).toLowerCase().slice(0, 80)}` }).catch(e => console.error('[crmCrewNotices] gap task failed:', e.message));
  }
}

async function closeApproval(approvalId, reason) {
  if (!approvalId) return;
  await query(`UPDATE crm_approvals SET status = 'rejected', decided_at = now(), reason = $2 WHERE id = $1 AND status = 'pending'`, [approvalId, reason]);
  await query(`UPDATE crm_inbox SET status = 'done', resolved_at = now() WHERE dedupe_key LIKE $1 AND status = 'open'`, [`approval:${approvalId}:%`]);
}

async function tellPm(n, deal, { send = null } = {}) {
  const c = n.changes || {};
  const gaps = n.gaps || [];
  const what = `${n.kind === 'update' ? 'The crew changed after the notice went out' : c.first ? 'This is the first who’s-working notice on this job' : 'The crew changed'}${!c.first && (c.added || []).length ? `. Coming: ${c.added.join(', ')}` : ''}${(c.removed || []).length ? `. Not coming: ${c.removed.join(', ')}` : ''}.`;
  const gapLine = gaps.length ? ` No one is on file for: ${gaps.map(g => g.what).join(', ')}.` : '';
  await crm.addInboxItem({ tenantId: n.tenant_id, dealId: n.deal_id, kind: 'approval', dedupeKey: `approval:${n.approval_id}:crew`,
    title: `Who’s working at ${deal.title} ${longDay(ymd(n.day))}: check the notice`, detail: `${what}${gapLine} It goes to ${deal.contact_name || 'the client'} once you approve it.` }).catch(() => {});
  const pm = n.pm_user_id ? (await query(`SELECT id, email, name FROM users WHERE id = $1 AND disabled_at IS NULL`, [n.pm_user_id])).rows[0] : null;
  if (!pm || testAddr(pm.email)) return false;
  const { url } = await newLink(n.id, pm.id);
  const mail = send || require('./email').sendEmail;
  const people = (n.workers || []).map(w => `${w.name} (${w.company}${w.trade ? `, ${w.trade}` : ''}): ${w.doing.join(', ')}`);
  await mail({ essential: true, to: pm.email, subject: `Check the notice: who’s working at ${deal.title} ${longDay(ymd(n.day))}`.slice(0, 150),
    text: `Hi ${first(pm.name)},\n\n${what}${gapLine}\n\nWho the notice to ${deal.contact_name || 'the client'} lists:\n${people.map(p => `- ${p}`).join('\n') || '- no one yet'}\n\nCheck it, take anyone off or add someone, and approve it:\n${url}`,
    html: `<div style="font-family:Arial,sans-serif;font-size:18px;color:#14202b;line-height:1.55;max-width:560px"><p>Hi ${esc(first(pm.name))},</p><p>${esc(what)}${gapLine ? `<br><b>${esc(gapLine.trim())}</b>` : ''}</p>
      <p>Who the notice to ${esc(deal.contact_name || 'the client')} lists:</p><ul>${people.map(p => `<li>${esc(p)}</li>`).join('') || '<li>No one yet</li>'}</ul>
      <p><a href="${url}" style="display:inline-block;background:#b8893a;color:#fff;text-decoration:none;padding:14px 22px;border-radius:10px;font-weight:bold">Check it and approve</a></p></div>` })
    .catch(e => console.error('[crmCrewNotices] PM email failed:', e.message));
  return true;
}

// Who the client calls with questions: the PM (name, phone, email) and the office.
async function contactsFor(tenantId, deal) {
  const pm = deal.pm_user_id ? (await query(`SELECT name, email, phone FROM users WHERE id = $1 AND disabled_at IS NULL`, [deal.pm_user_id])).rows[0] : null;
  const bp = (await query(`SELECT phone, email FROM business_profile WHERE tenant_id = $1`, [tenantId])).rows[0] || {};
  return { pmName: (pm && pm.name) || deal.pm_name || null, pmPhone: (pm && pm.phone) || null, pmEmail: (pm && pm.email) || null, officePhone: bp.phone || null, officeEmail: bp.email || null };
}
function contactLines(c) {
  const out = [];
  if (c.pmName) out.push(`Your project manager, ${c.pmName}${c.pmPhone ? `: ${c.pmPhone}` : ''}${c.pmEmail ? `${c.pmPhone ? ', ' : ': '}${c.pmEmail}` : ''}`);
  if (c.officePhone || c.officeEmail) out.push(`The office: ${[c.officePhone, c.officeEmail].filter(Boolean).join(', ')}`);
  return out;
}

// The email to the client.
function emailFor({ n, deal, brand, url, photoBase, now, contacts = {} }) {
  const day = ymd(n.day);
  const when = dayLabel(day, now);
  const list = n.workers || [];
  const intro = n.kind === 'update'
    ? `A change to who’s working at your home ${when}. Here is who is coming now, with their ID cards.`
    : `Here is who will be working at your home ${when}, with their ID cards, so you know who to expect.`;
  const qual = (w) => [...w.licenses.map(l => `${l.name}${l.number ? ` #${l.number}` : ''}${l.state ? ` (${l.state})` : ''}`), ...w.certifications.map(c => c.name)];
  const text = `Hi ${first(deal.contact_name)},\n\n${intro}\n\n${list.map(w => `${w.name}, ${w.company}${w.trade || w.role ? ` (${[w.trade, w.role].filter(Boolean).join(', ')})` : ''}\nWorking on: ${w.doing.join(', ')}${qual(w).length ? `\n${qual(w).join(' · ')}` : ''}${(w.skills || []).length ? `\nSkills: ${w.skills.join(', ')}` : ''}${w.years ? `\n${w.years} years of experience` : ''}`).join('\n\n')}${n.note ? `\n\n${n.note}` : ''}\n\nSee their ID cards: ${url}${contactLines(contacts).length ? `\n\nQuestions? Contact:\n${contactLines(contacts).map(l => `- ${l}`).join('\n')}` : ''}\n\n${deal.pm_name ? `${deal.pm_name}, ` : ''}${brand}`;
  const cardHtml = (w) => `<tr><td style="padding:12px 0;border-top:1px solid #e3ddd0;vertical-align:top;width:92px">${w.hasPhoto ? `<img src="${photoBase}/${w.id}" width="80" height="80" alt="${esc(w.name)}" style="border-radius:10px;object-fit:cover;display:block">` : `<div style="width:80px;height:80px;border-radius:10px;background:#e9e2d3;color:#8a6a2c;font:bold 30px Georgia,serif;text-align:center;line-height:80px">${esc(w.name.split(/\s+/).map(x => x[0]).join('').slice(0, 2).toUpperCase())}</div>`}</td>
    <td style="padding:12px 0 12px 12px;border-top:1px solid #e3ddd0;vertical-align:top"><div style="font:bold 20px Georgia,serif;color:#14202b">${esc(w.name)}</div><div style="color:#55636f">${esc(w.company)}${w.trade || w.role ? ` · ${esc([w.trade, w.role].filter(Boolean).join(', '))}` : ''}</div>
    <div style="margin-top:4px"><b>Working on:</b> ${esc(w.doing.join(', '))}</div>${qual(w).length ? `<div style="color:#55636f;font-size:15px;margin-top:2px">${esc(qual(w).join(' · '))}</div>` : ''}${(w.skills || []).length ? `<div style="color:#55636f;font-size:15px">Skills: ${esc(w.skills.join(', '))}</div>` : ''}${w.years ? `<div style="color:#55636f;font-size:15px">${w.years} years of experience</div>` : ''}</td></tr>`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;line-height:1.5;max-width:600px"><p>Hi ${esc(first(deal.contact_name))},</p><p>${esc(intro)}</p>
    <table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse">${list.map(cardHtml).join('')}</table>
    ${n.note ? `<p>${esc(n.note).replace(/\n/g, '<br>')}</p>` : ''}
    <p><a href="${url}" style="display:inline-block;background:#b8893a;color:#fff;text-decoration:none;padding:14px 22px;border-radius:10px;font-weight:bold">See their ID cards</a></p>
    ${contactLines(contacts).length ? `<p style="background:#f6f1e6;border-radius:10px;padding:12px 14px"><b>Questions? Contact:</b><br>${contactLines(contacts).map(esc).join('<br>')}</p>` : ''}
    <p>${esc(deal.pm_name ? `${deal.pm_name}, ` : '')}${esc(brand)}</p></div>`;
  return { subject: `${n.kind === 'update' ? 'Update: ' : ''}Who’s working at your home ${when.split(',')[0]} (${longDay(day).replace(/^\w+, /, '')})`.slice(0, 150), text, html };
}

// Sends a notice to the client. auto: the same crew as last time, sent without the PM (held while emails are paused).
async function deliver(n, { send = null, auto = false, user = null, now = new Date() } = {}) {
  const deal = await crm.getDeal(n.tenant_id, n.deal_id);
  const to = String(deal.contact_email || '').trim();
  const E = require('./email');
  if (auto && !send && await E.paused()) {
    return (await query(`UPDATE crm_crew_notices SET status = 'held', updated_at = now() WHERE id = $1 RETURNING *`, [n.id])).rows[0];
  }
  const co = (await query(`SELECT t.company_name, bp.email FROM tenants t LEFT JOIN business_profile bp ON bp.tenant_id = t.id WHERE t.id = $1`, [n.tenant_id])).rows[0] || {};
  const brand = await require('./crmSubsidiaries').brandName(n.tenant_id, n.deal_id, co.company_name).catch(() => co.company_name) || co.company_name || '';
  const sentTo = [];
  if (EMAIL_RE.test(to) && !testAddr(to)) {
    const { token, url } = await newLink(n.id);
    const m = emailFor({ n, deal, brand, url, photoBase: `${appUrl()}/api/crm-public/crew/${token}/photo`, now, contacts: await contactsFor(n.tenant_id, deal) });
    await (send || E.sendEmail)({ approved: true, to, ...m, fromName: brand || undefined, replyTo: EMAIL_RE.test(String(co.email || '')) ? co.email : undefined,
      fromAddress: (await require('./sendingDomain').getVerifiedFromAddress(n.tenant_id).catch(() => null)) || undefined });
    sentTo.push(to);
  }
  const r = (await query(`UPDATE crm_crew_notices SET status = 'sent', sent_at = now(), sent_to = $2, decided_by = COALESCE($3, decided_by), updated_at = now() WHERE id = $1 RETURNING *`, [n.id, sentTo, user ? user.id : null])).rows[0];
  await crm.logActivity({ tenantId: n.tenant_id, dealId: n.deal_id, kind: 'system', actor: auto ? 'eagle_i' : undefined, userId: user ? user.id : null,
    body: `${n.kind === 'update' ? 'Updated w' : 'W'}ho’s-working notice for ${longDay(ymd(n.day))} ${sentTo.length ? `sent to ${sentTo.join(', ')}` : 'ready (no client email on file)'}: ${names(n.workers || []).join(', ') || 'no one'}${auto ? ' (same crew as last time)' : ''}.` }).catch(() => {});
  return r;
}

// The approval's executor (lib/crmApprovals.js): edits are the PM's changes from the page.
async function sendApproved({ tenantId, user, payload, edits }) {
  let n = await load(payload.crewNoticeId);
  if (!n || n.tenant_id !== tenantId) throw err('Notice not found.', 404);
  if (n.status === 'sent') return 'Already sent';
  if (n.status !== 'pending') throw err('This notice is out of date.', 409);
  if (ymd(n.day) < localDay()) throw err('This notice was for a day that has passed.', 409);
  if (edits && (edits.text != null || edits.remove || edits.add)) {
    let workers = (n.workers || []).filter(w => !(edits.remove || []).includes(w.id));
    const add = (edits.add || []).filter(id => !workers.some(w => w.id === id));
    if (add.length) workers = workers.concat(await lineup(tenantId, add.map(id => ({ id, doing: ['On site'] }))));
    n = (await query(`UPDATE crm_crew_notices SET workers = $2, worker_ids = $3, note = COALESCE($4, note), updated_at = now() WHERE id = $1 RETURNING *`,
      [n.id, JSON.stringify(workers), workers.map(w => w.id), edits.text != null ? clip(edits.text, 1500) || null : null])).rows[0];
    // People the PM took off this day aren't put back by the next check, nor added ones dropped.
    if ((edits.remove || []).length || add.length) await query(`UPDATE crm_crew_notices SET changes = changes || jsonb_build_object('pmEdited', true) WHERE id = $1`, [n.id]);
  }
  if (!(n.workers || []).length) throw err('No one is on this notice. Add someone, or choose “Don’t send”.');
  const r = await deliver(n, { user });
  await query(`UPDATE crm_inbox SET status = 'done', resolved_at = now() WHERE tenant_id = $1 AND dedupe_key LIKE $2 AND status = 'open'`, [tenantId, `approval:${n.approval_id}:%`]);
  return r.sent_to && r.sent_to.length ? `Sent to ${r.sent_to.join(', ')}` : 'Approved (no client email on file)';
}
async function skip(id, userId) {
  await query(`UPDATE crm_crew_notices SET status = 'skipped', decided_by = $2, updated_at = now() WHERE id = $1 AND status = 'pending'`, [id, userId]);
}

// ---------- the page: the client's ID cards, or the PM checking a draft ----------
async function view(token, { now = new Date() } = {}) {
  const n = await byToken(token);
  if (!n) throw err('This link has expired.', 404);
  const deal = await crm.getDeal(n.tenant_id, n.deal_id);
  const pm = !!(n.token_users || {})[hash(token)];
  const co = (await query(`SELECT company_name FROM tenants WHERE id = $1`, [n.tenant_id])).rows[0] || {};
  const brand = await require('./crmSubsidiaries').brandName(n.tenant_id, n.deal_id, co.company_name).catch(() => co.company_name);
  const out = { mode: pm ? 'pm' : 'client', brand, job: deal.title, client: deal.contact_name, pmName: deal.pm_name, day: ymd(n.day), dayLabel: dayLabel(ymd(n.day), now),
    kind: n.kind, status: n.status, note: n.note || '', workers: n.workers || [], contacts: await contactsFor(n.tenant_id, deal) };
  if (pm) {
    out.changes = n.changes || {};
    out.gaps = n.gaps || [];
    out.others = (await Workers.list(n.tenant_id)).filter(w => !out.workers.some(x => x.id === w.id)).map(w => ({ id: w.id, name: w.name, company: w.company, trade: w.trade }));
    out.canEmail = EMAIL_RE.test(String(deal.contact_email || ''));
  }
  return out;
}
async function photoFor(token, workerId) {
  const n = await byToken(token);
  if (!n || !(n.worker_ids || []).includes(workerId)) return null;
  return Workers.photo(n.tenant_id, workerId);
}
async function decideOnPage(token, { decision, note = null, remove = [], add = [] }) {
  const n = await byToken(token);
  if (!n) throw err('This link has expired.', 404);
  const who = (n.token_users || {})[hash(token)];
  if (!who) throw err('Only the PM can approve this notice.', 403);
  if (n.status !== 'pending') throw err(n.status === 'sent' ? 'This notice was already sent.' : 'This notice is out of date. Open the newest one from Approvals in Eagle I.', 409);
  const user = (await query(`SELECT id, tenant_id, name, email, role, permissions FROM users WHERE id = $1 AND disabled_at IS NULL`, [who])).rows[0];
  if (!user) throw err('Open it from Approvals in Eagle I.', 409);
  const isId = (x) => /^[0-9a-f-]{36}$/i.test(String(x));
  const edits = {};
  if (note != null && clip(note, 1500) !== clip(n.note, 1500)) edits.text = String(note);
  if (Array.isArray(remove) && remove.filter(isId).length) edits.remove = remove.filter(isId);
  if (Array.isArray(add) && add.filter(isId).length) {
    const ok = (await query(`SELECT id FROM crm_workers WHERE tenant_id = $1 AND active AND id = ANY($2)`, [n.tenant_id, add.filter(isId)])).rows.map(r => r.id);
    if (ok.length) edits.add = ok;
  }
  await require('./crmApprovals').decide({ tenantId: n.tenant_id, user, id: n.approval_id, decision: decision === 'reject' ? 'reject' : 'approve', edits: Object.keys(edits).length ? edits : null });
  return view(token);
}

// ---------- the job page ----------
async function forJob(tenantId, dealId, { now = new Date() } = {}) {
  const today = localDay(now);
  let next = null;
  for (let i = 0; i < 10 && !next; i++) { const d = addDays(today, i); const w = await whoOn(tenantId, dealId, d); if (w.working) next = { ...w, workers: await lineup(tenantId, w.people) }; }
  const crew = (await query(`SELECT worker_ids FROM crm_crew_assignments WHERE deal_id = $1 AND key = 'crew'`, [dealId])).rows[0];
  const notices = (await query(`SELECT id, day, kind, status, worker_ids, sent_at, sent_to, approval_id, created_at FROM crm_crew_notices WHERE deal_id = $1 AND tenant_id = $2 AND status NOT IN ('replaced') ORDER BY day DESC, created_at DESC LIMIT 8`, [dealId, tenantId])).rows;
  return { next, crew: crew ? crew.worker_ids : [], notices: notices.map(n => ({ ...n, day: ymd(n.day), people: n.worker_ids.length })), on: await settingOn(tenantId) };
}
async function assign({ tenantId, dealId, key, workerIds, userId = null }) {
  if (!/^(crew|item:[0-9a-f-]{36}|phase:.{1,80})$/.test(String(key || ''))) throw err('That isn’t part of this job.');
  if (!(await query(`SELECT 1 FROM crm_deals WHERE id = $1 AND tenant_id = $2`, [dealId, tenantId])).rows.length) throw err('Job not found.', 404);
  const ids = [...new Set((Array.isArray(workerIds) ? workerIds : []).filter(x => /^[0-9a-f-]{36}$/i.test(String(x))))];
  const ok = ids.length ? (await query(`SELECT id FROM crm_workers WHERE tenant_id = $1 AND id = ANY($2)`, [tenantId, ids])).rows.map(r => r.id) : [];
  await query(`INSERT INTO crm_crew_assignments (deal_id, key, tenant_id, worker_ids, updated_by) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (deal_id, key) DO UPDATE SET worker_ids = EXCLUDED.worker_ids, updated_by = EXCLUDED.updated_by, updated_at = now()`, [dealId, key, tenantId, ok, userId]);
  return { workerIds: ok };
}

// ---------- the background tick ----------
// ---------- the PM's 3pm daily update: "is this tomorrow's crew?" ----------
const dealFor = async (dealId) => (await query(`SELECT d.id, d.tenant_id, d.title, d.pm_user_id, c.name AS contact_name, c.email AS contact_email FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id WHERE d.id = $1`, [dealId])).rows[0] || null;
// Who the notice for that day lists (or will list): asked about in the daily update.
async function planFor(update, day) {
  if (!(await settingOn(update.tenant_id))) return null;
  if (!(await query(`SELECT 1 FROM crm_workers WHERE tenant_id = $1 AND active LIMIT 1`, [update.tenant_id])).rows.length) return null;
  const cur = (await query(`SELECT workers, gaps, status FROM crm_crew_notices WHERE deal_id = $1 AND day = $2 AND status NOT IN ('replaced', 'expired') ORDER BY created_at DESC LIMIT 1`, [update.deal_id, day])).rows[0];
  let people, gaps;
  if (cur && cur.status !== 'skipped') { people = cur.workers || []; gaps = cur.gaps || []; }
  else { const w = await whoOn(update.tenant_id, update.deal_id, day); if (!w.working) return null; people = await lineup(update.tenant_id, w.people); gaps = w.gaps; }
  return { day, sent: !!cur && ['sent', 'held'].includes(cur.status), people: people.map(p => ({ name: p.name, trade: p.trade, company: p.company })), gaps: gaps.map(g => g.what) };
}
// The PM's answer: anyone added or taken off becomes a notice for the PM to approve (the PM sees exactly what goes).
async function fromDailyUpdate({ update, day, add = [], remove = [], send = null }) {
  const clean = (l) => (Array.isArray(l) ? l : String(l || '').split(/[,;]| and /)).map(x => String(typeof x === 'string' ? x : (x && x.name) || '').trim()).filter(x => x.length > 1).slice(0, 15);
  add = clean(add); remove = clean(remove);
  if (!add.length && !remove.length) return null;
  const deal = await dealFor(update.deal_id);
  if (!deal) return null;
  const tenantId = deal.tenant_id;
  const all = (await query(`SELECT id, name FROM crm_workers WHERE tenant_id = $1 AND active`, [tenantId])).rows;
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
  // A full name, or a first name only one card has.
  const find = (nm) => { const k = norm(nm); const exact = all.find(w => norm(w.name) === k); if (exact) return exact; const some = all.filter(w => norm(w.name).split(' ')[0] === k); return some.length === 1 ? some[0] : null; };
  const cur = (await query(`SELECT * FROM crm_crew_notices WHERE deal_id = $1 AND day = $2 AND status NOT IN ('replaced', 'expired') ORDER BY created_at DESC LIMIT 1`, [deal.id, day])).rows[0];
  const w = await whoOn(tenantId, deal.id, day);
  const computedPeople = await lineup(tenantId, w.people);
  let workers = cur && cur.status !== 'skipped' ? (cur.workers || []) : computedPeople;
  const notFound = [];
  const off = remove.map(nm => { const x = find(nm); if (!x) notFound.push(nm); return x && x.id; }).filter(Boolean);
  const on = add.map(nm => { const x = find(nm); if (!x) notFound.push(nm); return x && x.id; }).filter(id => id && !workers.some(p => p.id === id));
  const before = workers.map(p => p.id);
  workers = workers.filter(p => !off.includes(p.id));
  if (on.length) workers = workers.concat(await lineup(tenantId, on.map(id => ({ id, doing: ['On site'] }))));
  const ids = workers.map(p => p.id);
  const out = { day, notFound };
  if (sameSet(before, ids)) return { ...out, changed: false };
  const sentAlready = !!cur && ['sent', 'held'].includes(cur.status);
  const prevSent = sentAlready ? cur : (await query(`SELECT * FROM crm_crew_notices WHERE deal_id = $1 AND status IN ('sent', 'held') AND day < $2 ORDER BY day DESC, created_at DESC LIMIT 1`, [deal.id, day])).rows[0];
  const r = await draft({ deal, day, workers, ids, gaps: w.gaps, kind: sentAlready ? 'update' : 'daily', changes: changesFrom(prevSent, workers), send, computed: computedPeople.map(p => p.id) });
  await query(`UPDATE crm_crew_notices SET changes = changes || jsonb_build_object('pmEdited', true, 'fromUpdate', $2::text) WHERE id = $1`, [r.notice.id, update.id]);
  return { ...out, changed: true, noticeId: r.notice.id, names: names(workers) };
}

async function processNotices({ now = new Date(), send = null, onlyTenantId = null } = {}) {
  const today = localDay(now), hour = localHour(now);
  // Drafts for a day that has passed are out of date.
  const old = (await query(`UPDATE crm_crew_notices SET status = 'expired', updated_at = now() WHERE status = 'pending' AND day < $1 RETURNING approval_id`, [today])).rows;
  for (const o of old) await closeApproval(o.approval_id, 'The day passed');
  const days = [];
  if (hour >= AHEAD_FROM && hour < AHEAD_UNTIL) days.push(addDays(today, 1));
  if (hour >= MORNING_FROM && hour < MORNING_UNTIL) days.push(today);
  if (!days.length) return { checked: 0 };
  const deals = (await query(`SELECT d.id, d.tenant_id, d.title, d.pm_user_id, c.name AS contact_name, c.email AS contact_email FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id JOIN tenants t ON t.id = d.tenant_id
    WHERE d.stage IN ('signed', 'production') AND 'crm' = ANY(t.products) AND ($1::uuid IS NULL OR d.tenant_id = $1)
      AND EXISTS (SELECT 1 FROM crm_workers w WHERE w.tenant_id = d.tenant_id AND w.active)`, [onlyTenantId])).rows;
  const out = { checked: 0, sent: 0, held: 0, drafted: 0 };
  const on = new Map();
  for (const deal of deals) {
    if (!on.has(deal.tenant_id)) on.set(deal.tenant_id, await settingOn(deal.tenant_id));
    if (!on.get(deal.tenant_id)) continue;
    for (const day of days) {
      try {
        const r = await consider({ deal, day, send, now });
        out.checked++;
        if (r && out[r.action] !== undefined) out[r.action]++;
      } catch (e) { console.error('[crmCrewNotices]', deal.id, day, e.message); }
    }
  }
  return out;
}

require('./crmApprovals').register('crew', sendApproved);
module.exports = { planFor, fromDailyUpdate, whoOn, lineup, consider, deliver, sendApproved, skip, view, photoFor, decideOnPage, forJob, assign, processNotices, newLink, byToken, settingOn, overlap, emailFor };
