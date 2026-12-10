// Phase 6: the weekly client report.
//  - Fridays at 4pm Central, every job with daily updates this week gets one progress report for
//    the client: a short note from the PM, what got done (from the week's daily reports, Friday's
//    3pm one included), photos by area, next week's plan (asked in Friday's daily update), the
//    change orders and where each stands, the draws (paid, invoiced, coming up), and the schedule
//    with any delay notices the client was sent.
//  - It waits for the PM's OK (the approval rule). The PM gets an email with a no-sign-in page
//    (/wr/<key>) to read it, change the note, and send it, or skip this week. It's also in Approvals.
//  - 4:30 not approved: the PM is reminded. 5pm still not approved: Samantha is told.
//  - Approved: emailed to the client with the PDF, posted on their project page, and the PDF saved in
//    the client's folder (Reports).
//  - 5pm Fridays: next week's plans for every job go to Samantha and Moran (the owner and admins).
const crypto = require('crypto');
const { query } = require('../db');
const crm = require('./crm');

const TZ = 'America/Chicago';
const LINK_DAYS = 7;
const MAX_PHOTOS = 12;
const TEST = /@(eagle-i-test\.com|example\.(com|org|net)|[^@]*\.(test|example|invalid|localhost))$/i;
const testAddr = (e) => process.env.CRM_EMAIL_TEST_ADDRESSES !== '1' && TEST.test(String(e || ''));
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clip = (x, n) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, n);
const ymd = (d) => (d instanceof Date ? d.toISOString() : String(d || '')).slice(0, 10);
const addDays = (day, n) => { const d = new Date(ymd(day) + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const nice = (day) => new Date(ymd(day) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' });
const money = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const first = (name, dflt = 'there') => String(name || '').trim().split(/\s+/)[0] || dflt;
function err(message, status = 400) { const e = new Error(message); e.status = status; return e; }
const appUrl = () => require('./appUrl').appUrl();
function clock(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now).map(x => [x.type, x.value]));
  return { weekday: p.weekday, minutes: (+p.hour % 24) * 60 + (+p.minute) };
}
const localDay = (now) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
// The Monday and Friday of the week a day is in.
function weekOf(day) { const wd = new Date(ymd(day) + 'T12:00:00Z').getUTCDay(); const mon = addDays(day, wd === 0 ? -6 : 1 - wd); return { start: mon, end: addDays(mon, 4) }; }

// ---------- what happened this week ----------
async function gather(tenantId, dealId, week) {
  const deal = await crm.getDeal(tenantId, dealId);
  if (!deal) throw err('Job not found.', 404);
  const updates = (await query(`SELECT id, day, summary, answers, photo_file_ids, photo_areas FROM crm_job_updates WHERE deal_id = $1 AND status = 'done' AND day BETWEEN $2 AND $3 ORDER BY day`, [dealId, week.start, week.end])).rows;
  const friday = updates.find(u => ymd(u.day) === week.end) || null;
  const nw = (friday && friday.answers && friday.answers.next_week) || null;
  // The schedule: what's next, and the expected finish.
  const items = (await query(`SELECT title, status, start_date, end_date FROM crm_job_items WHERE deal_id = $1 ORDER BY position`, [dealId])).rows;
  const nextMon = addDays(week.start, 7), nextFri = addDays(week.end, 7);
  const scheduledNext = items.filter(i => i.status !== 'done' && i.start_date && ymd(i.start_date) <= nextFri && (ymd(i.end_date || i.start_date) >= nextMon)).map(i => i.title);
  const finish = items.map(i => i.end_date && ymd(i.end_date)).filter(Boolean).sort().pop() || null;
  // Change orders the client has seen (drafts the PM hasn't approved aren't theirs yet).
  const cos = (await query(`SELECT number, title, amount, days_added, status, approved_at, sent_at, invoiced_at, needs_invoice FROM crm_change_orders WHERE deal_id = $1 AND status IN ('sent', 'approved', 'declined') ORDER BY number`, [dealId])).rows
    .map(c => ({ number: c.number, title: c.title, amount: Number(c.amount), days: c.days_added, status: c.status === 'approved' ? 'Signed' : c.status === 'sent' ? 'Waiting for your signature' : 'Declined' }));
  // Draws: paid, invoiced, or coming up when a phase is done.
  let draws = null;
  try {
    // Phase 10: the draw schedule with what's been requested (lib/crmDrawRequests.js).
    const d = await require('./crmDrawRequests').schedule(tenantId, dealId);
    const inv = (await query(`SELECT COALESCE(SUM(amount), 0)::float AS billed, COALESCE(SUM(amount) FILTER (WHERE status = 'paid'), 0)::float AS paid FROM crm_invoices WHERE deal_id = $1 AND status NOT IN ('void', 'draft')`, [dealId])).rows[0];
    if (d.items.length) {
      draws = {
        contract: d.contract, billed: Math.max(inv.billed, d.requested), paid: inv.paid, requested: d.requested,
        items: d.items.map(x => ({ title: x.title, amount: x.amount == null ? 0 : x.amount,
          status: x.status === 'paid' ? 'Paid' : x.status === 'requested' ? `Requested${x.requestedAt ? ` ${nice(x.requestedAt)}` : ''}` : x.status === 'invoiced' ? 'Invoiced, due' : x.status === 'waiting' ? 'Coming up' : x.expected ? `Expected about ${nice(x.expected.on)}` : x.onComplete ? 'When the job is complete' : x.milestone ? `When ${x.milestone.replace(/\.$/, '').replace(/^./, c => c.toLowerCase())}` : 'Coming up' }))
      };
    }
  } catch (e) { console.error('[crmWeeklyReports] draws:', e.message); }
  // Delay notices: sent to the client this week (approved), or still waiting for the PM's OK.
  const delays = (await query(`SELECT title, status, decided_at, created_at FROM crm_approvals WHERE deal_id = $1 AND kind = 'email' AND title LIKE 'Delay notice:%'
    AND ((status = 'approved' AND decided_at::date BETWEEN $2 AND $3) OR status = 'pending') ORDER BY created_at`, [dealId, week.start, addDays(week.end, 1)])).rows
    .map(a => ({ subject: a.title.replace(/^Delay notice:\s*/, ''), sent: a.status === 'approved' ? ymd(new Date(a.decided_at).toLocaleDateString('en-CA', { timeZone: TZ })) : null, waiting: a.status === 'pending' }));
  const behind = updates.map(u => (u.answers || {}).ahead_behind).filter(x => x && x.status === 'behind').pop() || null;
  // Photos: spread across the areas, newest first, up to MAX_PHOTOS.
  const tagged = [];
  for (const u of [...updates].reverse()) for (const id of u.photo_file_ids || []) tagged.push({ id, area: (u.photo_areas || {})[id] || 'General', day: ymd(u.day) });
  const byArea = new Map();
  for (const p of tagged) { if (!byArea.has(p.area)) byArea.set(p.area, []); byArea.get(p.area).push(p); }
  const photos = [];
  for (let k = 0; photos.length < MAX_PHOTOS && [...byArea.values()].some(l => l.length > k); k++) for (const l of byArea.values()) if (l[k] && photos.length < MAX_PHOTOS) photos.push(l[k]);
  return {
    deal, updates, week,
    days: updates.map(u => ({ day: ymd(u.day), headline: (u.summary || {}).headline || '', done: (u.summary || {}).done || [], next: (u.summary || {}).next || [], client: (u.summary || {}).client || [], areas: ((u.answers || {}).areas || {}).list || [] })),
    fridayIn: !!friday, nextWeek: nw, scheduledNext, finish, cos, draws, delays, behind,
    photos, photoTotal: tagged.length
  };
}

// ---------- the note and the summary (AI, from the facts only; plain rules without AI) ----------
function byRules(g) {
  const name = first(g.deal.contact_name, '');
  const done = [...new Set(g.days.flatMap(d => d.done))].slice(0, 10);
  const next = g.nextWeek && Array.isArray(g.nextWeek.items) && g.nextWeek.items.length ? g.nextWeek.items.map(x => x.what || String(x)).filter(Boolean) : g.scheduledNext;
  return {
    letter: `Hi${name ? ' ' + name : ''},\n\nHere’s this week’s progress on ${g.deal.title}${done.length ? `. This week we ${done.length === 1 ? 'finished' : 'worked on'}: ${done.slice(0, 4).join('; ')}.` : '.'}${next.length ? ` Next week: ${next.slice(0, 3).join('; ')}.` : ''}\n\nThe full report with photos is attached. Any questions, just reply.`,
    highlights: done.slice(0, 6),
    progress: g.days.filter(d => d.headline).map(d => ({ day: d.day, text: d.headline })),
    next_week: next.slice(0, 8),
    decisions: (g.nextWeek && g.nextWeek.client_decisions) || []
  };
}

async function write(g) {
  const plain = byRules(g);
  if (!process.env.ANTHROPIC_API_KEY) return plain;
  const lang = g.deal.contact_language === 'es' ? 'warm, plain US Spanish (formal "usted")' : 'warm, plain English';
  const facts = {
    project: g.deal.title, client: g.deal.contact_name, pm: g.deal.pm_name, week: `${nice(g.week.start)} to ${nice(g.week.end)}`,
    dailyReports: g.days, nextWeekPlanFromPM: g.nextWeek, scheduledNextWeek: g.scheduledNext,
    scheduleStatus: g.behind ? { behind: true, why: g.behind.why, newFinish: g.behind.new_finish } : { behind: false },
    delayNoticesSentToClient: g.delays.filter(d => d.sent).map(d => d.subject)
  };
  try {
    const r = await require('./anthropic').generateJSON(`Write this week's progress report to a homeowner from their builder's project manager, in ${lang}. Use ONLY the facts below.
It goes to the client, so leave out anything internal: crews not showing up, site-check or safety findings, tools, office requests, costs, margins, blame on subs, and urgent problems already handled. Mention a delay only if a delay notice was sent to the client or the schedule shows they're behind, calmly, with the plan. Plain words, no jargon, no markdown, no exclamation marks.
<facts>${JSON.stringify(facts).slice(0, 14000)}</facts>
Return ONLY JSON: {"letter": "the note from the PM: greeting by first name, 3 to 5 sentences on the week and what's next, ends inviting questions; no sign-off (it's added)", "highlights": ["up to 6 short lines: what got done this week"], "progress": [{"day": "YYYY-MM-DD", "text": "one plain sentence for that day"}], "next_week": ["up to 8 short lines: next week's plan"], "decisions": ["anything the client needs to decide or do next week, if any"]}`, 2500);
    if (!r || !r.letter) return plain;
    const list = (v, n) => (Array.isArray(v) ? v : []).map(x => (typeof x === 'string' ? clip(x, 300) : x)).filter(Boolean).slice(0, n);
    return { letter: String(r.letter).trim().slice(0, 3000), highlights: list(r.highlights, 6), progress: list(r.progress, 7).filter(p => p && p.text).map(p => ({ day: ymd(p.day), text: clip(p.text, 300) })), next_week: list(r.next_week, 8), decisions: list(r.decisions, 5) };
  } catch (e) { console.error('[crmWeeklyReports] AI note failed, using the plain one:', e.message); return plain; }
}

// ---------- the PDF ----------
async function pdfFor(reportId) {
  const r = await load(reportId);
  if (!r) throw err('Report not found.', 404);
  const deal = await crm.getDeal(r.tenant_id, r.deal_id);
  const t = (await query(`SELECT t.company_name, bp.phone, bp.address FROM tenants t LEFT JOIN business_profile bp ON bp.tenant_id = t.id WHERE t.id = $1`, [r.tenant_id])).rows[0] || {};
  const company = await require('./crmSubsidiaries').brandName(r.tenant_id, r.deal_id, t.company_name).catch(() => t.company_name);
  const s = r.summary || {}, f = r.facts || {};
  const L = (h, items) => (items && items.length ? [{ t: 'h', text: h }, ...items.map(x => ({ t: 'p', text: '-  ' + x, indent: 6 }))] : []);
  const B = [
    { t: 'title', text: 'Weekly Progress Report', sub: [company, t.address, t.phone].filter(Boolean).join(' · ') },
    { t: 'kv', label: 'Project', value: deal.title }, { t: 'kv', label: 'Client', value: deal.contact_name || '' },
    ...(deal.property_address ? [{ t: 'kv', label: 'Address', value: deal.property_address }] : []),
    { t: 'kv', label: 'Week', value: `${nice(r.week_start)} to ${nice(r.week_end)}, ${ymd(r.week_end).slice(0, 4)}` },
    { t: 'kv', label: 'Project manager', value: deal.pm_name || '' },
    { t: 'gap', h: 6 }, ...String(r.letter || '').split(/\n\s*\n/).filter(Boolean).map(p => ({ t: 'p', text: p.replace(/\s*\n\s*/g, ' ') })),
    { t: 'p', text: `${deal.pm_name || ''}${deal.pm_name ? ', ' : ''}${company || ''}` },
    ...L('Done this week', s.highlights),
    ...(s.progress && s.progress.length ? [{ t: 'h', text: 'Day by day' }, ...s.progress.map(p => ({ t: 'p', text: `${new Date(p.day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' })}: ${p.text}`, indent: 6 }))] : []),
    ...L('Next week', s.next_week), ...L('For you to decide', s.decisions)
  ];
  // Schedule and delays.
  const sched = [];
  if (f.finish) sched.push(`Expected finish: ${nice(f.finish)}, ${f.finish.slice(0, 4)}`);
  for (const d of f.delays || []) if (d.sent) sched.push(`Delay notice sent ${nice(d.sent)}: ${d.subject}`);
  if (sched.length) B.push(...L('Schedule', sched));
  if ((f.cos || []).length) {
    B.push({ t: 'h', text: 'Change orders' });
    for (const c of f.cos) B.push({ t: 'kv', label: `#${c.number} ${c.title}${c.days ? ` (+${c.days} day${c.days === 1 ? '' : 's'})` : ''}`, value: `${c.amount < 0 ? '-' : '+'}${money(Math.abs(c.amount))} · ${c.status}` });
  }
  if (f.draws && f.draws.items.length) {
    B.push({ t: 'h', text: 'Payments' });
    for (const d of f.draws.items) B.push({ t: 'kv', label: d.title, value: `${money(d.amount)} · ${d.status}` });
    B.push({ t: 'kv', label: 'Contract (with signed change orders)', value: money(f.draws.contract), bold: true }, f.draws.requested && !f.draws.paid ? { t: 'kv', label: 'Requested so far', value: money(f.draws.requested) } : { t: 'kv', label: 'Paid so far', value: money(f.draws.paid) });
  }
  const photos = f.photos || [];
  if (photos.length) {
    const files = (await query(`SELECT id, filename, data, drive_id, created_at FROM crm_files WHERE id = ANY($1::uuid[])`, [photos.map(p => p.id)])).rows;
    const DR = require('./crmDailyReports');
    B.push({ t: 'h', text: `Photos this week${f.photoTotal > photos.length ? ` (${photos.length} of ${f.photoTotal})` : ''}` });
    const groups = new Map();
    for (const p of photos) { const file = files.find(x => x.id === p.id); if (!file) continue; if (!groups.has(p.area)) groups.set(p.area, []); groups.get(p.area).push({ buf: await DR.photoBytes(file, r.tenant_id), name: file.filename, caption: `${p.area} · ${new Date(p.day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })}` }); }
    for (const [area, items] of groups) B.push({ t: 'photos', label: area, items });
  }
  const buf = require('./simplePdf').build(B, { footer: `${company} · Weekly report · ${deal.title} · week of ${nice(r.week_start)}` });
  return { buf, filename: `${ymd(r.week_end)} Weekly report - ${String(deal.title).replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 60)}.pdf` };
}

// ---------- making it, and the PM's links ----------
async function load(id) { return (await query(`SELECT * FROM crm_client_reports WHERE id = $1`, [id])).rows[0] || null; }
async function newLink(reportId) {
  const token = crypto.randomBytes(24).toString('hex');
  await query(`UPDATE crm_client_reports SET tokens = array_append(tokens, $2) WHERE id = $1`, [reportId, hash(token)]);
  return `${appUrl()}/wr/${token}`;
}
async function byToken(token) {
  if (!/^[0-9a-f]{48}$/.test(String(token || ''))) return null;
  return (await query(`SELECT * FROM crm_client_reports WHERE $1 = ANY(tokens) AND created_at > now() - interval '${LINK_DAYS} days'`, [hash(token)])).rows[0] || null;
}

// Builds (or, while it's still waiting and the note wasn't changed, rebuilds) a job's report for a week.
async function build({ tenantId, dealId, day, send = null }) {
  const week = weekOf(day);
  const old = (await query(`SELECT * FROM crm_client_reports WHERE deal_id = $1 AND week_start = $2`, [dealId, week.start])).rows[0];
  if (old && old.status !== 'pending') return { report: old, built: false };
  const g = await gather(tenantId, dealId, week);
  if (!g.updates.length) return { report: old || null, built: false };
  const s = await write(g);
  const facts = { cos: g.cos, draws: g.draws, delays: g.delays, finish: g.finish, photos: g.photos, photoTotal: g.photoTotal, fridayIn: g.fridayIn, days: g.updates.length };
  const keepLetter = old && old.summary && old.summary.edited;
  const letter = keepLetter ? old.letter : s.letter;
  const summary = { ...s, letter: undefined, edited: !!keepLetter };
  let r;
  if (old) {
    r = (await query(`UPDATE crm_client_reports SET letter = $2, summary = $3, facts = $4, next_week = $5, updated_at = now() WHERE id = $1 RETURNING *`, [old.id, letter, JSON.stringify(summary), JSON.stringify(facts), g.nextWeek ? JSON.stringify(g.nextWeek) : null])).rows[0];
    if (r.approval_id) await query(`UPDATE crm_approvals SET payload = payload || $2::jsonb WHERE id = $1 AND status = 'pending'`, [r.approval_id, JSON.stringify({ summary: letter })]);
    return { report: r, built: true, rebuilt: true };
  }
  r = (await query(`INSERT INTO crm_client_reports (tenant_id, deal_id, pm_user_id, week_start, week_end, letter, summary, facts, next_week) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT (deal_id, week_start) DO NOTHING RETURNING *`, [tenantId, dealId, g.deal.pm_user_id || null, week.start, week.end, letter, JSON.stringify(summary), JSON.stringify(facts), g.nextWeek ? JSON.stringify(g.nextWeek) : null])).rows[0];
  if (!r) return { report: null, built: false }; // made a moment ago
  const A = require('./crmApprovals');
  const a = await A.create({ tenantId, dealId, kind: 'report', title: `Weekly report: ${g.deal.title}, week of ${nice(week.start)}`, toLabel: g.deal.contact_name || 'the client', payload: { weeklyReportId: r.id, summary: letter } });
  r = (await query(`UPDATE crm_client_reports SET approval_id = $2, pm_user_id = COALESCE(pm_user_id, $3) WHERE id = $1 RETURNING *`, [r.id, a.id, a.approver_user_id])).rows[0];
  await tellPm(r, g, { send });
  return { report: r, built: true };
}

async function pmOf(r) { return r.pm_user_id ? (await query(`SELECT id, email, name FROM users WHERE id = $1 AND disabled_at IS NULL`, [r.pm_user_id])).rows[0] || null : null; }

async function tellPm(r, g, { send = null, reminder = false } = {}) {
  const pm = await pmOf(r);
  const title = g ? g.deal.title : (await crm.getDeal(r.tenant_id, r.deal_id)).title;
  const client = g ? g.deal.contact_name : null;
  await crm.addInboxItem({ tenantId: r.tenant_id, dealId: r.deal_id, kind: 'approval', dedupeKey: `approval:${r.approval_id}:weekly`, title: `This week’s report for ${title} is ready for your OK`, detail: 'Read it, change the note if you like, and send it to the client.' }).catch(() => {});
  if (!pm || testAddr(pm.email)) return false;
  const link = await newLink(r.id);
  const mail = send || require('./email').sendEmail;
  const f = r.facts || {};
  const notIn = f.fridayIn === false ? '\n\nToday’s daily update isn’t in yet. When you send it, the report updates itself.' : '';
  const subject = reminder ? `Reminder: this week’s report for ${title} is waiting for your OK` : `This week’s report for ${title} is ready for your OK`;
  const text = `Hi ${first(pm.name)},\n\n${reminder ? 'This week’s report is still waiting for you.' : 'This week’s report is ready.'} It goes to ${client || 'the client'} once you approve it. Read it, change the note if you like, then tap “Approve and send”.\n\n${link}${notIn}`;
  await mail({ essential: true, to: pm.email, subject: subject.slice(0, 150), text,
    html: `<div style="font-family:Arial,sans-serif;font-size:18px;color:#14202b;line-height:1.55;max-width:560px"><p>Hi ${esc(first(pm.name))},</p><p>${reminder ? 'This week’s report is <b>still waiting for you</b>.' : 'This week’s report is ready.'} It goes to ${esc(client || 'the client')} once you approve it.</p>
      <p><a href="${link}" style="display:inline-block;background:#b8893a;color:#fff;text-decoration:none;padding:14px 22px;border-radius:10px;font-weight:bold">Read it and approve</a></p>${notIn ? `<p style="color:#55636f">${esc(notIn.trim())}</p>` : ''}</div>` })
    .catch(e => console.error('[crmWeeklyReports] PM email failed:', e.message));
  return true;
}

// ---------- the PM's page ----------
async function view(token) {
  const r = await byToken(token);
  if (!r) throw err('This link has expired. Open the report from Approvals in Eagle I.', 404);
  const deal = await crm.getDeal(r.tenant_id, r.deal_id);
  const s = r.summary || {}, f = r.facts || {};
  return {
    job: deal.title, client: deal.contact_name, clientEmail: deal.contact_email || null, pm: deal.pm_name, week: `${nice(r.week_start)} to ${nice(r.week_end)}`,
    status: r.status, sentAt: r.sent_at, sentTo: r.sent_to, letter: r.letter, highlights: s.highlights || [], progress: s.progress || [], nextWeek: s.next_week || [], decisions: s.decisions || [],
    cos: f.cos || [], draws: f.draws || null, delays: f.delays || [], finish: f.finish || null, photos: (f.photos || []).length, photoTotal: f.photoTotal || 0, fridayIn: f.fridayIn !== false,
    canEmail: !!(deal.contact_email && EMAIL_RE.test(deal.contact_email))
  };
}
async function pmUser(r) {
  const u = (await query(`SELECT id, tenant_id, name, email, role, permissions FROM users WHERE id = $1 AND disabled_at IS NULL`, [r.pm_user_id])).rows[0];
  if (!u) throw err('The PM on this job isn’t set. Open it from Approvals in Eagle I.', 409);
  return u;
}
async function decideOnPage(token, { decision, letter = null, reason = null }) {
  const r = await byToken(token);
  if (!r) throw err('This link has expired.', 404);
  if (r.status !== 'pending') throw err(r.status === 'sent' ? 'This report was already sent.' : 'This week’s report was skipped.', 409);
  const user = await pmUser(r);
  const edits = letter != null && String(letter).trim() && String(letter).trim() !== String(r.letter || '').trim() ? { text: String(letter).trim() } : null;
  await require('./crmApprovals').decide({ tenantId: r.tenant_id, user, id: r.approval_id, decision: decision === 'reject' ? 'reject' : 'approve', edits, reason });
  if (decision === 'reject') await query(`UPDATE crm_client_reports SET status = 'skipped', decided_by = $2, updated_at = now() WHERE id = $1 AND status = 'pending'`, [r.id, user.id]);
  return view(token);
}

// The approval's executor: send it.
async function sendApproved({ tenantId, user, payload, edits }) {
  const r = await load(payload.weeklyReportId);
  if (!r) throw err('Report not found.', 404);
  if (r.status === 'sent') return 'Already sent';
  if (edits && edits.text && String(edits.text).trim()) {
    await query(`UPDATE crm_client_reports SET letter = $2, summary = summary || '{"edited": true}'::jsonb WHERE id = $1`, [r.id, String(edits.text).trim().slice(0, 4000)]);
  }
  const deal = await crm.getDeal(tenantId, r.deal_id);
  const { buf, filename } = await pdfFor(r.id);
  const portal = require('./crmPortal');
  // In the client's folder (Reports) and on their project page.
  const file = await portal.addFile({ tenantId, dealId: r.deal_id, filename, buffer: buf, caption: `Weekly report, week of ${nice(r.week_start)}`, shared: true, folder: 'reports', userId: user.id, newVersion: false });
  const letter = (await load(r.id)).letter;
  await query('INSERT INTO crm_portal_updates (tenant_id, deal_id, body, created_by) VALUES ($1, $2, $3, $4)', [tenantId, r.deal_id, letter, user.id]).catch(e => console.error('[crmWeeklyReports] portal update:', e.message));
  const to = String(deal.contact_email || '').trim();
  let sentTo = null;
  if (EMAIL_RE.test(to)) {
    const co = (await query(`SELECT t.company_name, bp.email, bp.address FROM tenants t LEFT JOIN business_profile bp ON bp.tenant_id = t.id WHERE t.id = $1`, [tenantId])).rows[0] || {};
    const brand = await require('./crmSubsidiaries').brandName(tenantId, r.deal_id, co.company_name).catch(() => co.company_name);
    const link = `${appUrl()}/p/${await portal.portalToken(tenantId, r.deal_id)}`;
    const es = deal.contact_language === 'es';
    const sign = `${deal.pm_name || ''}${deal.pm_name && brand ? ', ' : ''}${brand || ''}`;
    await require('./email').sendEmail({ approved: true, to, subject: (es ? `Su informe semanal: ${deal.title}` : `Your weekly report: ${deal.title}`).slice(0, 150),
      text: `${letter}\n\n${sign}\n\n${es ? 'El informe completo con fotos está adjunto. Su página del proyecto' : 'The full report with photos is attached. Your project page'}: ${link}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;line-height:1.55;max-width:580px">${String(letter).split(/\n\s*\n/).map(p => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('')}<p>${esc(sign)}</p>
        <p style="color:#55636f">${es ? 'El informe completo con fotos está adjunto.' : 'The full report with photos is attached.'} <a href="${link}">${es ? 'Su página del proyecto' : 'Your project page'}</a></p></div>`,
      attachments: [{ filename, content: buf.toString('base64') }], fromName: brand || undefined,
      replyTo: EMAIL_RE.test(String(co.email || '')) ? co.email : undefined, fromAddress: (await require('./sendingDomain').getVerifiedFromAddress(tenantId).catch(() => null)) || undefined });
    sentTo = to;
  }
  await query(`UPDATE crm_client_reports SET status = 'sent', sent_at = now(), sent_to = $2, file_id = $3, decided_by = $4, updated_at = now() WHERE id = $1`, [r.id, sentTo, file.id, user.id]);
  await query(`UPDATE crm_inbox SET status = 'done', resolved_at = now() WHERE tenant_id = $1 AND dedupe_key LIKE $2 AND status = 'open'`, [tenantId, `approval:${r.approval_id}:%`]);
  return sentTo ? `Sent to ${deal.contact_name || to} with the PDF; on their project page and in the client’s folder` : 'No client email on file: posted on their project page and saved in the client’s folder';
}

// ---------- Friday: 4pm build, 4:30 remind, 5pm Samantha; 5pm next week's plans ----------
async function processWeekly({ now = new Date(), send = null, onlyTenantId = null } = {}) {
  const c = clock(now);
  const sum = { built: 0, reminded: 0, escalated: 0, plans: 0 };
  if (c.weekday !== 'Fri' || c.minutes < 16 * 60 || c.minutes >= 21 * 60) return sum;
  const mail = send || require('./email').sendEmail;
  const day = localDay(now), week = weekOf(day);
  // 4pm: every job with daily updates this week.
  const deals = (await query(`SELECT DISTINCT j.tenant_id, j.deal_id FROM crm_job_updates j JOIN crm_deals d ON d.id = j.deal_id
    WHERE j.status = 'done' AND j.day BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR j.tenant_id = $3::uuid)
      AND NOT EXISTS (SELECT 1 FROM crm_client_reports w WHERE w.deal_id = j.deal_id AND w.week_start = $1)`, [week.start, week.end, onlyTenantId])).rows;
  for (const d of deals) {
    try { if ((await build({ tenantId: d.tenant_id, dealId: d.deal_id, day, send })).built) sum.built++; } catch (e) { console.error('[crmWeeklyReports] build failed:', d.deal_id, e.message); }
  }
  const waiting = (await query(`SELECT w.*, d.title AS job FROM crm_client_reports w JOIN crm_deals d ON d.id = w.deal_id WHERE w.status = 'pending' AND w.week_start = $1 AND ($2::uuid IS NULL OR w.tenant_id = $2::uuid)`, [week.start, onlyTenantId])).rows;
  for (const r of waiting) {
    try {
      const age = (now - new Date(r.created_at)) / 60000;
      // 4:30: the PM is reminded.
      if (!r.reminded_at && c.minutes >= 16 * 60 + 30 && age >= 20) {
        if (!(await query(`UPDATE crm_client_reports SET reminded_at = now() WHERE id = $1 AND reminded_at IS NULL RETURNING id`, [r.id])).rowCount) continue;
        await query(`UPDATE crm_approvals SET reminded_at = COALESCE(reminded_at, now()) WHERE id = $1`, [r.approval_id]);
        await tellPm(r, null, { send: mail, reminder: true });
        sum.reminded++;
      // 5pm: Samantha is told.
      } else if (r.reminded_at && !r.escalated_at && c.minutes >= 17 * 60) {
        if (!(await query(`UPDATE crm_client_reports SET escalated_at = now() WHERE id = $1 AND escalated_at IS NULL RETURNING id`, [r.id])).rowCount) continue;
        await query(`UPDATE crm_approvals SET escalated_at = COALESCE(escalated_at, now()) WHERE id = $1`, [r.approval_id]);
        const sam = await require('./crmJobGuide').samanthaOf(r.tenant_id);
        const pm = await pmOf(r);
        const who = pm ? pm.name || pm.email : 'The PM';
        await crm.addInboxItem({ tenantId: r.tenant_id, dealId: r.deal_id, kind: 'approval', dedupeKey: `approval:${r.approval_id}:weekly-late`, title: `${who} hasn’t approved this week’s report for ${r.job}`, detail: 'It goes to the client once approved. Call them, or approve it yourself in Approvals.' }).catch(() => {});
        if (sam && !testAddr(sam.email) && (!pm || sam.id !== pm.id)) {
          await mail({ essential: true, to: sam.email, subject: `Not approved yet: this week’s report for ${r.job} (${who})`.slice(0, 150),
            text: `Hi ${first(sam.name)},\n\n${who} hasn’t approved this week’s report for ${r.job}, so it hasn’t gone to the client. It was ready at 4pm and they were reminded at 4:30.\n\nYou can approve it yourself in Eagle I: ${appUrl()}/crm/app#approvals`,
            html: `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;line-height:1.55;max-width:560px"><p>Hi ${esc(first(sam.name))},</p><p><b>${esc(who)}</b> hasn’t approved this week’s report for <b>${esc(r.job)}</b>, so it hasn’t gone to the client. It was ready at 4pm and they were reminded at 4:30.</p><p><a href="${appUrl()}/crm/app#approvals">Open Approvals</a> to approve it yourself.</p></div>` })
            .catch(e => console.error('[crmWeeklyReports] Samantha email failed:', e.message));
        }
        sum.escalated++;
      }
    } catch (e) { console.error('[crmWeeklyReports] reminder failed:', r.id, e.message); }
  }
  // 5pm: next week's plans, for Samantha and Moran.
  if (c.minutes >= 17 * 60) sum.plans = await sendPlans({ week, send: mail, onlyTenantId });
  return sum;
}

async function plansFor(tenantId, week) {
  const rows = (await query(`SELECT j.status, j.answers->'next_week' AS nw, d.id AS deal_id, d.title AS job, COALESCE(u.name, u.email) AS pm FROM crm_job_updates j JOIN crm_deals d ON d.id = j.deal_id JOIN users u ON u.id = j.user_id
    WHERE j.tenant_id = $1 AND j.day = $2 ORDER BY u.name, d.title`, [tenantId, week.end])).rows;
  return rows.map(r => ({ job: r.job, pm: r.pm, in: r.status === 'done', items: r.nw && Array.isArray(r.nw.items) ? r.nw.items.map(x => (typeof x === 'string' ? x : [x.what, x.days || x.when, x.who].filter(Boolean).join(' · '))).filter(Boolean) : [], decisions: (r.nw && r.nw.client_decisions) || [], note: r.nw && r.nw.note }));
}
async function sendPlans({ week, send, onlyTenantId = null }) {
  let n = 0;
  const tenants = (await query(`SELECT DISTINCT tenant_id FROM crm_job_updates WHERE day = $1 AND ($2::uuid IS NULL OR tenant_id = $2::uuid)`, [week.end, onlyTenantId])).rows;
  for (const { tenant_id: tid } of tenants) {
    if (!(await query(`INSERT INTO app_flags (key, value) VALUES ($1, '{}') ON CONFLICT (key) DO NOTHING RETURNING key`, [`next_week:${tid}:${week.end}`])).rowCount) continue;
    const plans = await plansFor(tid, week);
    if (!plans.length) continue;
    const people = await require('./crmDailyReports').watchersOf(tid);
    const nextMon = nice(addDays(week.start, 7));
    const lines = (p) => p.in ? (p.items.length ? p.items : ['No plan given']).concat(p.decisions.map(d => `Client to decide: ${typeof d === 'string' ? d : d.what || ''}`), p.note ? [p.note] : []) : ['Today’s update isn’t in yet, so no plan yet'];
    for (const w of people) {
      await send({ essential: true, to: w.email, subject: `Next week’s plans (week of ${nextMon})`,
        text: `Hi ${first(w.name)},\n\nNext week’s plans, from today’s daily updates:\n\n${plans.map(p => `${p.job} (${p.pm})\n${lines(p).map(l => `  - ${l}`).join('\n')}`).join('\n\n')}`,
        html: `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;line-height:1.55;max-width:600px"><p>Hi ${esc(first(w.name))},</p><p>Next week’s plans (week of ${esc(nextMon)}), from today’s daily updates:</p>
          ${plans.map(p => `<p style="margin:16px 0 4px"><b>${esc(p.job)}</b> <span style="color:#55636f">· ${esc(p.pm)}</span></p><ul style="margin:0">${lines(p).map(l => `<li>${esc(l)}</li>`).join('')}</ul>`).join('')}</div>` })
        .then(() => n++).catch(e => console.error('[crmWeeklyReports] plans email failed:', e.message));
    }
  }
  return n;
}

// A daily update that came in while this week's report is still waiting (Friday's, after 4pm): the report catches up.
async function onDailyUpdate(j) {
  const week = weekOf(ymd(j.day));
  const r = (await query(`SELECT id FROM crm_client_reports WHERE deal_id = $1 AND week_start = $2 AND status = 'pending'`, [j.deal_id, week.start])).rows[0];
  if (!r) return null;
  return build({ tenantId: j.tenant_id, dealId: j.deal_id, day: ymd(j.day) });
}

// The job's reports, for the CRM.
async function forDeal(dealId) {
  return (await query(`SELECT id, week_start, week_end, status, sent_at, file_id FROM crm_client_reports WHERE deal_id = $1 ORDER BY week_start DESC LIMIT 20`, [dealId])).rows
    .map(r => ({ id: r.id, week: `${nice(r.week_start)} to ${nice(r.week_end)}`, status: r.status, sentAt: r.sent_at, fileId: r.file_id }));
}

module.exports = { newLink, weekOf, gather, byRules, write, pdfFor, build, view, decideOnPage, sendApproved, processWeekly, plansFor, sendPlans, onDailyUpdate, forDeal, byToken, load };
require('./crmApprovals').register('report', sendApproved);
