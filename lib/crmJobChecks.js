// Phase 8: the additional checks, asked in the PM's daily update (lib/crmJobGuide.js). They're the
// PM's responsibility, so Eagle I asks the PM, only what applies that day, using what's on the
// schedule, the permits, the purchase orders, the punch list and the forecast:
//  - inspections: booked, passed or failed, the re-inspection date; the permit posted on site.
//  - deliveries: arrived complete and undamaged; lead times of what's coming up against the schedule.
//  - quality: today's work checked against the plans and selections; photos before anything gets
//    covered up (each cover-up becomes a photo area the update needs).
//  - subs: on time, clean, quality (1 to 5) for each sub on site, building each sub's rating.
//  - safety: injuries, near misses and property damage. Moran and Samantha (the owner and admins)
//    are told the moment it's reported, not at the end.
//  - weather: the 3-day forecast against outdoor work on the schedule.
//  - closeout (near the end of a job): punch list, final cleaning, client walkthrough, warranties
//    and manuals.
//  - what comes next: when something is almost done, "do we need to schedule what comes next?"
// Inspections, re-inspections, deliveries, next phases, the walkthrough and the final cleaning the
// PM gives a date for go on the job's schedule (and the calendar), and Monday's Gantt email asks the
// PM to add them to their Gantt chart.
const { query } = require('../db');

const TZ = 'America/Chicago';
const clip = (x, n) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, n);
const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (day) => new Date(day + 'T12:00:00Z').getUTCDay();
const workdaysBetween = (a, b) => { let n = 0; for (let d = a; d < b; d = addDays(d, 1)) if (weekday(d) % 6) n++; return n; };
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const say = (d) => (isDay(d) ? new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }) : d);
const yes = (v) => v === true || /^(yes|y|true)$/i.test(String(v || ''));
const no = (v) => v === false || /^(no|n|false)$/i.test(String(v || ''));
const P = (x) => JSON.stringify(x);
const TEST = /@(eagle-i-test\.com|example\.(com|org|net)|[^@]*\.(test|example|invalid|localhost))$/i;
const testAddr = (e) => process.env.CRM_EMAIL_TEST_ADDRESSES !== '1' && TEST.test(String(e || ''));

// Work that hides other work once it's done: photos first.
const COVERS = /drywall|sheetrock|insulat|tile|backer|slab|pour|concrete|backfill|ceiling|close[- ]?in|cover|flooring|subfloor|siding|stucco|roof deck|underlayment|cabinet/i;
const SECTIONS = [['safety', 'Safety'], ['inspections', 'Inspections and permits'], ['deliveries', 'Deliveries and materials'], ['quality', 'Quality'], ['subs', 'Sub performance'],
  ['weather', 'Weather'], ['closeout', 'Closeout'], ['next_up', 'What comes next']];

// ---------- the day's checks (added to the plan) ----------
async function planExtras({ update, day, today = [], crews = [] }) {
  const deal = update.deal_id;
  const q = (sql, args) => query(sql, args).then(r => r.rows).catch(e => { console.error('[crmJobChecks]', e.message); return []; });
  // Inspections: from the permits, the calendar and the schedule, this past day to a week out.
  const permits = await q(`SELECT id, title, permit_no, status, posted_at, inspections FROM crm_permits WHERE deal_id = $1 AND status NOT IN ('not_needed', 'closed')`, [deal]);
  const inspections = [];
  for (const p of permits) for (const [i, x] of (Array.isArray(p.inspections) ? p.inspections : []).entries()) {
    if (!['due', 'scheduled', 'failed'].includes(x.status) && !(x.date && ymd(x.date) >= addDays(day, -1) && ymd(x.date) <= addDays(day, 7))) continue;
    if (x.status === 'passed') continue;
    inspections.push({ ref: `p:${p.id}:${i}`, name: x.name, permit: p.title, status: x.status || 'todo', date: x.date || null });
  }
  for (const e of await q(`SELECT id, title, starts_at FROM crm_events WHERE deal_id = $1 AND kind = 'inspection' AND starts_at::date BETWEEN $2::date - 1 AND $2::date + 7`, [deal, day])) {
    inspections.push({ ref: `e:${e.id}`, name: e.title, status: 'scheduled', date: new Date(e.starts_at).toLocaleDateString('en-CA', { timeZone: TZ }) });
  }
  const permitsToPost = permits.filter(p => p.status === 'approved' && !p.posted_at).map(p => ({ id: p.id, title: p.title, number: p.permit_no }));
  // Deliveries due now (purchase orders and the calendar).
  const deliveries = [
    ...(await q(`SELECT o.id, o.title, o.needed_by, v.name AS vendor FROM crm_purchase_orders o LEFT JOIN crm_vendors v ON v.id = o.vendor_id
      WHERE o.deal_id = $1 AND o.status = 'sent' AND o.needed_by BETWEEN $2::date - 2 AND $2::date + 1 ORDER BY o.needed_by`, [deal, day])).map(o => ({ ref: `po:${o.id}`, what: o.title, from: o.vendor, due: ymd(o.needed_by) })),
    ...(await q(`SELECT id, title, starts_at FROM crm_events WHERE deal_id = $1 AND kind = 'delivery' AND starts_at::date BETWEEN $2::date - 1 AND $2::date`, [deal, day])).map(e => ({ ref: `e:${e.id}`, what: e.title, due: new Date(e.starts_at).toLocaleDateString('en-CA', { timeZone: TZ }) }))
  ];
  // Lead times: phases starting in the next 5 weeks whose materials the PM hasn't confirmed ordered.
  const confirmed = new Set((await q(`SELECT LOWER(x->>'phase') AS phase FROM crm_job_updates j, jsonb_array_elements(CASE WHEN jsonb_typeof(j.answers->'deliveries'->'lead_times') = 'array' THEN j.answers->'deliveries'->'lead_times' ELSE '[]' END) x
    WHERE j.deal_id = $1 AND j.status IN ('started', 'done') AND x->>'ordered' = 'true'`, [deal])).map(r => r.phase));
  const leadTimes = (await q(`SELECT i.id, i.title, i.start_date, v.name AS sub, (SELECT json_build_object('status', o.status, 'order_by', o.order_by, 'lead_days', o.lead_days, 'title', o.title) FROM crm_purchase_orders o WHERE o.job_item_id = i.id AND o.status <> 'void' ORDER BY o.created_at DESC LIMIT 1) AS po
    FROM crm_job_items i LEFT JOIN crm_vendors v ON v.id = i.vendor_id WHERE i.deal_id = $1 AND i.status = 'todo' AND i.start_date BETWEEN $2::date + 1 AND $2::date + 35 AND i.added_kind IS DISTINCT FROM 'inspection' AND i.added_kind IS DISTINCT FROM 'reinspection'
    ORDER BY i.start_date, i.position, i.id LIMIT 8`, [deal, day]))
    .filter(i => !confirmed.has(String(i.title).toLowerCase()) && !(i.po && ['sent', 'received'].includes(i.po.status)))
    .slice(0, 4).map(i => ({ phase: i.title, starts: ymd(i.start_date), sub: i.sub, po: i.po ? { status: i.po.status, orderBy: i.po.order_by ? ymd(i.po.order_by) : null, leadDays: i.po.lead_days } : null }));
  // Subs on site today (one rating each a day).
  const subsToday = [...new Set(crews.map(c => c.who).filter(Boolean))].slice(0, 6);
  // Cover-ups today.
  const coverups = today.filter(t => COVERS.test(t.phase)).map(t => t.phase);
  // Weather: outdoor work on the schedule in the next 3 days, against the forecast.
  const weather = await weatherFor(update, day).catch(e => { console.error('[crmJobChecks] weather:', e.message); return null; });
  // Closeout: the last 10 working days, or a punch-list or final phase underway.
  const end = (await q(`SELECT MAX(COALESCE(end_date, start_date)) AS finish, COUNT(*) FILTER (WHERE status <> 'done')::int AS left FROM crm_job_items WHERE deal_id = $1`, [deal]))[0] || {};
  const finish = end.finish ? ymd(end.finish) : null;
  const punch = (await q(`SELECT COUNT(*)::int AS n FROM crm_punch_items WHERE deal_id = $1 AND status = 'open'`, [deal]))[0] || { n: 0 };
  const nearEnd = (finish && finish >= day && workdaysBetween(day, finish) <= 10) || today.some(t => /punch|final|closeout|close-out|walkthrough|walk-through/i.test(t.phase)) || (end.left != null && end.left <= 2 && end.left > 0);
  const closeout = nearEnd ? { finish, punchOpen: punch.n } : null;
  // Almost done: ends within 2 working days, or 80% or more on the chart. What's next on the schedule.
  const nextAfter = await q(`SELECT title, start_date FROM crm_job_items WHERE deal_id = $1 AND status = 'todo' AND start_date > $2::date ORDER BY start_date, position LIMIT 6`, [deal, day]);
  const endingSoon = today.filter(t => (t.ends && workdaysBetween(day, t.ends) <= 2) || (t.percentOnChart != null && +t.percentOnChart >= 80))
    .map(t => { const n = nextAfter.find(x => ymd(x.start_date) >= (t.ends || day) && x.title.toLowerCase() !== t.phase.toLowerCase()); return { phase: t.phase, ends: t.ends, next: n ? n.title : null, nextStarts: n ? ymd(n.start_date) : null }; });
  return { checks: { inspections, permitsToPost, deliveries, leadTimes, subsToday, coverups, weather, closeout, endingSoon } };
}

async function weatherFor(update, day) {
  const D = require('./crmDaily');
  const p = (await query(`SELECT p.id, p.address, p.lat, p.lon, p.geocoded_at FROM crm_deals d JOIN crm_properties p ON p.id = d.property_id WHERE d.id = $1`, [update.deal_id])).rows[0];
  const outdoor = (await query(`SELECT title, start_date, end_date FROM crm_job_items WHERE deal_id = $1 AND status <> 'done' AND start_date <= $2::date + 3 AND COALESCE(end_date, start_date) >= $2::date + 1 ORDER BY start_date`, [update.deal_id, day])).rows
    .filter(i => D.OUTDOOR.test(i.title)).map(i => ({ phase: i.title, from: ymd(i.start_date), to: ymd(i.end_date || i.start_date) }));
  if (!outdoor.length) return null;
  let days = null;
  if (p && p.address) {
    const at = await Promise.race([D.geocode(p), new Promise(r => setTimeout(() => r(null), 6000))]);
    if (at) {
      const fc = await Promise.race([D.rainByDay(at), new Promise(r => setTimeout(() => r(null), 8000))]).catch(() => null);
      if (fc) days = [1, 2, 3].map(n => addDays(day, n)).filter(d => fc[d]).map(d => ({ day: d, rain: fc[d].chance, words: fc[d].words }));
    }
  }
  return { outdoor, days };
}

// Which of these sections don't apply today (for the progress count).
function skips(k, plan) {
  const c = plan.checks || {};
  if (k === 'inspections') return !(c.inspections || []).length && !(c.permitsToPost || []).length;
  if (k === 'deliveries') return !(c.deliveries || []).length && !(c.leadTimes || []).length;
  if (k === 'subs') return !(c.subsToday || []).length;
  if (k === 'weather') return !c.weather;
  if (k === 'closeout') return !c.closeout;
  if (k === 'next_up') return !(c.endingSoon || []).length;
  return false; // safety and quality: every day
}

const nice = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
function instructions(plan) {
  const c = plan.checks || {};
  const w = c.weather;
  return `
Additional checks (the PM's responsibility; ask them, don't assume):
8b. safety (ask every day, right after the crew): "Any injuries, near misses, or damage to the client's property today?" If anything happened, get what happened, who, and what was done, then call ju_safety AT ONCE (the owner and Samantha are told right away), and tell the PM they've been told. Record {incident: true|false}.
11c. inspections: ${(c.inspections || []).length ? `${P(c.inspections)}. For each: "Is the [inspection] booked? For when?" and, if it was today or past: "Did it pass?" If it failed: what failed and the re-inspection date. Record {items:[{ref, name, booked, date, result:"passed"|"failed"|null, failed_items, reinspect_date}]}.` : 'none due.'}${(c.permitsToPost || []).length ? ` Permits approved: ${P(c.permitsToPost)}. "Is the [permit] posted on site where the inspector can see it?" Record {posted:[{id, posted}]}.` : ''}${!(c.inspections || []).length && !(c.permitsToPost || []).length ? ' Skip unless they mention one; if they book a new inspection, record it in items with its date.' : ''}
11d. deliveries: ${(c.deliveries || []).length ? `due now: ${P(c.deliveries)}. "Did [delivery] arrive? Complete? Anything damaged?" Record {items:[{ref, what, arrived, complete, damaged, note}]}.` : 'none due today.'} Any delivery the PM mentions that came short, damaged, late or not at all is recorded here too, even if it isn\'t listed: {items:[{what (with the supplier\'s name), arrived, complete, damaged, note}]} (Eagle I emails the supplier).${(c.leadTimes || []).length ? ` Lead times, coming up on the schedule: ${P(c.leadTimes)}. For each: "[phase] starts [date]. Are its materials ordered? What's the lead time?" Record {lead_times:[{phase, starts, ordered, lead_days, order_by}]}. If the lead time doesn't fit before the start date, say so and ask what to do.` : ''}${!(c.deliveries || []).length && !(c.leadTimes || []).length ? ' Skip unless they mention a delivery or an order.' : ''} New deliveries they give a date for: record {new_deliveries:[{what, date}]}.
11e. quality (every day work was done): "Did you check today's work against the plans and the client's selections? Anything that doesn't match?"${(c.coverups || []).length ? ` Today's work covers things up: ${c.coverups.join(', ')}. "Before [it] gets covered, take photos of what's behind it (framing, plumbing, wiring, insulation). Will anything be covered up today or tomorrow?"` : ' Ask: "Is anything about to be covered up (walls closed, tile, a slab)?"'} Record {checked, mismatches:[...], cover_ups:["short name of what gets covered", ...]}. Each cover-up needs photos before it's covered: tell them to add them under "Before cover-up: [name]".
11f. subs: ${(c.subsToday || []).length ? `on site today: ${c.subsToday.join(', ')}. For each that showed: "Was [sub] on time? Did they leave it clean? How was the quality, 1 to 5?" Record {items:[{sub, showed, on_time, clean, quality, note}]}.` : 'skip unless they name a sub who was on site; then rate them the same way.'}
11g. weather: ${w ? `outdoor work coming up: ${P(w.outdoor)}. ${w.days && w.days.length ? `Forecast: ${w.days.map(d => `${nice(d.day)} ${d.rain}% rain (${d.words})`).join('; ')}.` : 'The forecast isn\'t available; ask them to check it.'} "Is the outdoor work still on with this weather? What's the plan if it rains (cover it, move it, swap in inside work)?" Record {checked: true, at_risk:[{phase, day}], plan}.` : 'no outdoor work in the next 3 days; skip.'}
15c. closeout: ${c.closeout ? `the job is near its end${c.closeout.finish ? ` (finish ${nice(c.closeout.finish)})` : ''}; ${c.closeout.punchOpen} punch list item(s) open in Eagle I. Ask: "Is the punch list complete? Anything to add?" "Is the final cleaning scheduled? When?" "Is the client walkthrough scheduled? When?" "Have you collected the warranties and manuals for the client?" Record {punch_complete, punch_add:[{location, issue}], final_cleaning_date, walkthrough_date, warranties_manuals:"collected"|"given"|"not yet", missing}.` : 'not near the end; skip.'}
ANY time (like change orders): when the PM says something is almost finished, wraps up soon, or the next phase should start${(c.endingSoon || []).length ? ` (ending soon per the schedule: ${P(c.endingSoon)})` : ''}, ask right away: "Do we need to schedule what comes next${(c.endingSoon || []).some(e => e.next) ? ' ([next])' : ''}? Is the crew booked, are materials on site, does it need an inspection first?" Record next_up {items:[{after, next, scheduled, date, crew_booked, materials_ready, inspection_needed}]} (keep earlier items).`;
}

// ---------- safety: told at once ----------
async function reportSafety({ updateId, kind, what, who = null, care = null }) {
  const u = (await query(`SELECT j.id, j.tenant_id, j.deal_id, j.user_id, j.day, d.title AS job, COALESCE(pm.name, pm.email) AS pm FROM crm_job_updates j JOIN crm_deals d ON d.id = j.deal_id JOIN users pm ON pm.id = j.user_id WHERE j.id = $1`, [updateId])).rows[0];
  if (!u) throw new Error('Update not found.');
  const k = ['injury', 'near_miss', 'property_damage'].includes(kind) ? kind : 'near_miss';
  const label = { injury: 'Injury', near_miss: 'Near miss', property_damage: 'Property damage' }[k];
  const people = await require('./crmDailyReports').watchersOf(u.tenant_id);
  const sam = await require('./crmJobGuide').samanthaOf(u.tenant_id).catch(() => null);
  if (sam && !people.some(p => p.id === sam.id) && !testAddr(sam.email)) people.push(sam);
  const row = (await query(`INSERT INTO crm_safety_incidents (tenant_id, deal_id, job_title, update_id, user_id, kind, what, who, care, day, notified) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [u.tenant_id, u.deal_id, u.job, u.id, u.user_id, k, clip(what, 2000) || label, clip(who, 300) || null, clip(care, 1000) || null, ymd(u.day), people.map(p => p.name || p.email)])).rows[0];
  await require('./crm').addInboxItem({ tenantId: u.tenant_id, dealId: u.deal_id, kind: 'job_issue', dedupeKey: `safety:${row.id}`, title: `⚠ ${label} on ${u.job}: ${clip(what, 120)}`, detail: `Reported by ${u.pm} in today’s daily update.${who ? ` Who: ${clip(who, 200)}.` : ''}${care ? ` What was done: ${clip(care, 300)}.` : ''}` }).catch(() => {});
  const link = `${require('./appUrl').appUrl()}/crm/app#job/${u.deal_id}`;
  for (const p of people) {
    await require('./email').sendEmail({ essential: true, to: p.email, subject: `⚠ ${label} on ${u.job} (${u.pm})`.slice(0, 150),
      text: `Hi ${String(p.name || '').split(' ')[0] || 'there'},\n\n${u.pm} just reported a ${label.toLowerCase()} on ${u.job}:\n\n${clip(what, 2000)}${who ? `\nWho: ${clip(who, 300)}` : ''}${care ? `\nWhat was done: ${clip(care, 1000)}` : ''}\n\nOpen the job: ${link}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;line-height:1.55;max-width:560px"><p>Hi ${esc(String(p.name || '').split(' ')[0] || 'there')},</p><p><b style="color:#c01b1b">${esc(u.pm)} just reported a ${esc(label.toLowerCase())} on ${esc(u.job)}:</b></p><p>${esc(clip(what, 2000))}</p>${who ? `<p>Who: ${esc(clip(who, 300))}</p>` : ''}${care ? `<p>What was done: ${esc(clip(care, 1000))}</p>` : ''}<p><a href="${link}">Open the job</a></p></div>` })
      .catch(e => console.error('[crmJobChecks] safety email failed:', e.message));
  }
  return { id: String(row.id), told: people.map(p => String(p.name || p.email).split(/\s+/)[0]) };
}
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function registerTools() {
  const TOOLS = require('./crmAssistant').TOOLS;
  if (TOOLS.ju_safety) return;
  TOOLS.ju_safety = {
    jobUpdate: true,
    description: 'Report an injury, near miss or damage to the client’s property from today’s daily update. The owner and Samantha are told at once. Call it as soon as the PM describes one, before moving on.',
    input_schema: { type: 'object', properties: { kind: { type: 'string', enum: ['injury', 'near_miss', 'property_damage'] }, what: { type: 'string', description: 'what happened, in the PM’s words' }, who: { type: 'string', description: 'who was hurt, or whose property' }, care: { type: 'string', description: 'treatment given or what was done about it' } }, required: ['kind', 'what'] },
    async run(ctx, x) {
      const r = await reportSafety({ updateId: ctx.jobUpdateId, ...x });
      await query(`UPDATE crm_job_updates SET answers = jsonb_set(COALESCE(answers, '{}'::jsonb), '{safety}', COALESCE(answers->'safety', '{}'::jsonb) || jsonb_build_object('incident', true, 'reported', COALESCE(answers->'safety'->'reported', '[]'::jsonb) || to_jsonb($2::text)), true) WHERE id = $1`, [ctx.jobUpdateId, r.id]);
      return { reported: true, told: r.told };
    }
  };
}

// ---------- the schedule (and the Gantt email) ----------
async function addToSchedule(update, { title, date, kind, show = false }) {
  if (!isDay(date) || !clip(title, 2)) return null;
  const t = clip(title, 200);
  const dup = (await query(`SELECT id FROM crm_job_items WHERE deal_id = $1 AND LOWER(title) = LOWER($2) AND start_date = $3`, [update.deal_id, t, date])).rows[0];
  if (dup) return null;
  const pos = (await query(`SELECT COALESCE(MAX(position), 0) + 1 AS p FROM crm_job_items WHERE deal_id = $1`, [update.deal_id])).rows[0].p;
  const it = (await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, show_homeowner, position, added_by_update, added_kind) VALUES ($1, $2, $3, $4, $4, 'todo', $5, $6, $7, $8) RETURNING id`,
    [update.tenant_id, update.deal_id, t, date, show, pos, update.id, kind])).rows[0];
  const ek = { inspection: 'inspection', reinspection: 'inspection', delivery: 'delivery', walkthrough: 'walkthrough' }[kind] || 'other';
  const start = new Date(date + 'T12:00:00Z');
  await query(`INSERT INTO crm_events (tenant_id, deal_id, user_id, kind, title, starts_at, ends_at, all_day, source, source_key, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, true, 'assistant', $8, $3)`,
    [update.tenant_id, update.deal_id, update.user_id, ek, t, start, new Date(start.getTime() + 86400000), `ju:${it.id}`]).catch(e => console.error('[crmJobChecks] calendar:', e.message));
  return { id: it.id, title: t, date };
}
// For Monday's Gantt email: what the daily updates put on a PM's schedules this past week.
async function addedSince(userId, since) {
  return (await query(`SELECT i.title, i.start_date, i.added_kind, d.title AS job FROM crm_job_items i JOIN crm_deals d ON d.id = i.deal_id JOIN crm_job_updates j ON j.id = i.added_by_update
    WHERE j.user_id = $1 AND i.created_at >= $2 ORDER BY d.title, i.start_date`, [userId, since])).rows.map(r => ({ job: r.job, title: r.title, date: ymd(r.start_date), kind: r.added_kind }));
}

// ---------- after it's submitted ----------
async function submit(update, job, acts, { carry, officeTask, contact = null, ganttNext = null }) {
  // To the sub or supplier it's about, held for the PM's OK (lib/crmJobGuide.js); else the office.
  const reach = (about, ask, subject, task) => (contact ? contact(about, ask, subject, task) : officeTask(task));
  const a = update.answers || {};
  const day = ymd(update.day);
  const items = (o) => (o && Array.isArray(o.items) ? o.items : []);
  const sched = async (title, date, kind, show) => { const r = await addToSchedule(update, { title, date, kind, show }); if (r) (acts.scheduled = acts.scheduled || []).push(`${r.title} (${say(r.date)})`); return r; };
  const flag = (t) => acts.samantha.push(t);

  // Safety: anything said but not reported with the tool is reported now.
  const sf = a.safety || {};
  if (yes(sf.incident) && !(Array.isArray(sf.reported) && sf.reported.length)) {
    const r = await reportSafety({ updateId: update.id, kind: sf.kind || 'near_miss', what: sf.what || 'Reported in the daily update (no details given)', who: sf.who, care: sf.care }).catch(e => { console.error('[crmJobChecks] safety:', e.message); return null; });
    if (r) acts.safety = r.told;
  } else if (yes(sf.incident)) acts.safety = ['reported'];

  // Inspections and permits.
  const ins = a.inspections || {};
  for (const x of items(ins)) {
    const name = clip(x.name, 120) || 'Inspection';
    const m = /^p:([0-9a-f-]{36}):(\d+)$/.exec(String(x.ref || ''));
    const result = x.result === 'passed' || x.result === 'failed' ? x.result : null;
    if (m) {
      const st = result || (yes(x.booked) && isDay(x.date) ? 'scheduled' : null);
      if (st) await query(`UPDATE crm_permits SET inspections = jsonb_set(inspections, $3::text[], (inspections->($2::int)) || $4::jsonb) WHERE id = $1 AND deal_id = $5 AND jsonb_array_length(inspections) > $2::int`,
        [m[1], +m[2], [m[2]], JSON.stringify({ status: st, ...(isDay(x.date) ? { date: x.date } : {}), ...(result === 'failed' ? { note: clip(x.failed_items, 300) } : {}) }), update.deal_id]).catch(e => console.error('[crmJobChecks] permit:', e.message));
    }
    if (yes(x.booked) && isDay(x.date) && !result && !/^e:/.test(String(x.ref || ''))) await sched(`Inspection: ${name}`, x.date, 'inspection', true);
    if (!yes(x.booked) && !result && x.booked != null) { await officeTask(`book the ${name} inspection`); }
    if (result === 'failed') {
      flag(`Failed inspection: ${name}${x.failed_items ? ` (${clip(x.failed_items, 200)})` : ''}${isDay(x.reinspect_date) ? `; re-inspection ${x.reinspect_date}` : '; no re-inspection date yet'}`);
      if (isDay(x.reinspect_date)) await sched(`Re-inspection: ${name}`, x.reinspect_date, 'reinspection', true);
      else await carry('commitment', `Book the re-inspection for ${name}`, require('./crmJobGuide').nextWorkday(day));
    }
  }
  for (const p of (Array.isArray(ins.posted) ? ins.posted : [])) {
    if (!/^[0-9a-f-]{36}$/.test(String(p.id || ''))) continue;
    if (yes(p.posted)) await query(`UPDATE crm_permits SET posted_at = $2 WHERE id = $1 AND deal_id = $3 AND posted_at IS NULL`, [p.id, day, update.deal_id]);
    else if (no(p.posted)) await carry('commitment', `Post the permit on site${p.title ? ` (${clip(p.title, 100)})` : ''}`, require('./crmJobGuide').nextWorkday(day));
  }

  // Deliveries and lead times.
  const dl = a.deliveries || {};
  for (const x of items(dl)) {
    const what = clip(x.what, 160) || 'a delivery';
    const po = /^po:([0-9a-f-]{36})$/.exec(String(x.ref || ''));
    if (yes(x.arrived) && !no(x.complete) && !yes(x.damaged)) { if (po) await query(`UPDATE crm_purchase_orders SET status = 'received' WHERE id = $1 AND deal_id = $2 AND status = 'sent'`, [po[1], update.deal_id]); continue; }
    // Who it's from: the purchase order's supplier, else whoever the PM named.
    const sup = po ? (await query(`SELECT v.name FROM crm_purchase_orders o JOIN crm_vendors v ON v.id = o.vendor_id WHERE o.id = $1`, [po[1]]).catch(() => ({ rows: [] }))).rows[0] : null;
    const about = `${sup ? sup.name + ' ' : ''}${what}`;
    const note = x.note ? ` (${clip(x.note, 160)})` : '';
    if (no(x.arrived)) await reach(about, `We were expecting ${what} at the job and it hasn’t arrived. When will it be delivered?`, 'Delivery not here yet', `call about ${what}: it hasn't arrived`);
    if (no(x.complete)) await reach(about, `${what} came incomplete${note}. When can you deliver the rest?`, 'Delivery came incomplete', `${what} came incomplete${note}: get the rest`);
    if (yes(x.damaged)) { await reach(about, `${what} arrived damaged${note}. Please replace it, and let me know when the replacement will be delivered.`, 'Delivery arrived damaged', `${what} arrived damaged${note}: claim and replace`); flag(`Delivery damaged: ${what}`); }
  }
  for (const x of (Array.isArray(dl.lead_times) ? dl.lead_times : [])) {
    const phase = clip(x.phase, 120);
    if (!phase) continue;
    const lead = parseInt(x.lead_days, 10);
    const starts = isDay(x.starts) ? x.starts : null;
    if (no(x.ordered)) {
      const late = starts && Number.isFinite(lead) && addDays(day, lead) > starts;
      if (late) flag(`Materials for ${phase} won't make it: ${lead}-day lead time, starts ${say(starts)}, not ordered yet`);
      await officeTask(`order the materials for ${phase}${starts ? ` (starts ${say(starts)}` : ''}${Number.isFinite(lead) ? `${starts ? ', ' : ' ('}${lead}-day lead time)` : starts ? ')' : ''}`);
    } else if (yes(x.ordered) && starts && Number.isFinite(lead) && isDay(x.order_by) && addDays(x.order_by, lead) > starts) {
      flag(`Materials for ${phase} may arrive after it starts (ordered ${x.order_by}, ${lead}-day lead time, starts ${starts})`);
    }
  }
  for (const x of (Array.isArray(dl.new_deliveries) ? dl.new_deliveries : [])) if (clip(x.what, 2)) await sched(`Delivery: ${clip(x.what, 120)}`, x.date, 'delivery', false);

  // Quality.
  const ql = a.quality || {};
  if (no(ql.checked)) await carry('commitment', 'Check the work against the plans and the selections', require('./crmJobGuide').nextWorkday(day));
  for (const m of (Array.isArray(ql.mismatches) ? ql.mismatches : [])) { const t = clip(typeof m === 'string' ? m : m.what, 300); if (t) { await carry('issue', `Doesn't match the plans or selections: ${t}`); flag(`Work doesn't match the plans or selections: ${t}`); } }

  // Sub ratings.
  for (const x of items(a.subs)) {
    const name = clip(x.sub, 120);
    if (!name) continue;
    const v = (await query(`SELECT id FROM crm_vendors WHERE tenant_id = $1 AND LOWER(name) = LOWER($2) AND NOT archived LIMIT 1`, [update.tenant_id, name])).rows[0];
    const qn = parseInt(x.quality, 10);
    await query(`INSERT INTO crm_sub_ratings (tenant_id, deal_id, job_title, vendor_id, sub_name, day, user_id, update_id, showed, on_time, clean, quality, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (update_id, sub_name) DO UPDATE SET showed = EXCLUDED.showed, on_time = EXCLUDED.on_time, clean = EXCLUDED.clean, quality = EXCLUDED.quality, note = EXCLUDED.note`,
      [update.tenant_id, update.deal_id, job.title, v ? v.id : null, name, day, update.user_id, update.id, x.showed == null ? null : !no(x.showed), x.on_time == null ? null : yes(x.on_time), x.clean == null ? null : yes(x.clean), qn >= 1 && qn <= 5 ? qn : null, clip(x.note, 500) || null]);
    (acts.subsRated = acts.subsRated || []).push(name);
    if (qn && qn <= 2) flag(`Poor work from ${name} (${qn} of 5)${x.note ? `: ${clip(x.note, 200)}` : ''}`);
  }

  // Weather.
  const wt = a.weather || {};
  if ((Array.isArray(wt.at_risk) ? wt.at_risk : []).length && !clip(wt.plan, 3)) await carry('commitment', `Rain plan for ${wt.at_risk.map(x => clip(x.phase || x, 60)).join(', ')}`, day);

  // Closeout.
  const cl = a.closeout || {};
  if (Object.keys(cl).length) {
    let pos = (await query(`SELECT COALESCE(MAX(position), 0) AS p FROM crm_punch_items WHERE deal_id = $1`, [update.deal_id])).rows[0].p;
    for (const p of (Array.isArray(cl.punch_add) ? cl.punch_add : []).slice(0, 20)) {
      const issue = clip(typeof p === 'string' ? p : p.issue || p.what, 300);
      if (issue) { await query(`INSERT INTO crm_punch_items (tenant_id, deal_id, location, issue, status, shared, position, created_by) VALUES ($1, $2, $3, $4, 'open', true, $5, $6)`, [update.tenant_id, update.deal_id, clip(p.location, 100) || null, issue, ++pos, update.user_id]); (acts.punch = acts.punch || []).push(issue); }
    }
    if (isDay(cl.final_cleaning_date)) await sched('Final cleaning', cl.final_cleaning_date, 'cleaning', true);
    else if (cl.final_cleaning_date !== undefined || no(cl.final_cleaning_scheduled)) await officeTask('schedule the final cleaning');
    if (isDay(cl.walkthrough_date)) await sched('Client walkthrough', cl.walkthrough_date, 'walkthrough', true);
    else if (cl.walkthrough_date !== undefined) await carry('commitment', 'Schedule the client walkthrough', require('./crmJobGuide').nextWorkday(day));
    if (cl.warranties_manuals && !['collected', 'given'].includes(cl.warranties_manuals)) await carry('commitment', `Collect the warranties and manuals for the client${cl.missing ? ` (missing: ${clip(cl.missing, 200)})` : ''}`, addDays(day, 3));
  }

  // What comes next.
  for (let x of items(a.next_up)) {
    const next = clip(x.next, 120);
    if (!next) continue;
    // Today's update moved it on the Gantt chart (a late phase pushes it): the new start, not the old one.
    const lc = (v) => String(v || '').toLowerCase().trim();
    const gp = (Array.isArray(ganttNext) ? ganttNext : []).find(p => p && p.start && (lc(p.name) === lc(next) || (lc(next).length > 3 && lc(p.name).includes(lc(next))) || (lc(p.name).length > 3 && lc(next).includes(lc(p.name)))));
    if (gp && isDay(x.date) && gp.start > x.date) x = { ...x, date: gp.start };
    if (isDay(x.date)) await sched(next, x.date, 'next_phase', true);
    // The sub for what's next is asked to confirm the start (held for the PM's OK).
    const when = isDay(x.date) ? new Date(x.date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }) : null;
    if (!yes(x.scheduled) && !isDay(x.date)) await reach(next, `${x.after ? `${clip(x.after, 80)} is almost finished, so ` : ''}${next} is coming up next. When is the earliest you can start? Do you need anything from us first (plans, materials, access)?`, `Scheduling ${clip(next, 60)}`, `schedule ${next}${x.after ? ` (after ${clip(x.after, 80)})` : ''}`);
    else if (no(x.crew_booked)) await reach(next, `${next} is set to start${when ? ` ${when}` : ' soon'}. Can you confirm your crew is booked for it? Do you need anything from us first (plans, materials, access)?`, `${clip(next, 60)}${when ? ` starting ${when}` : ''}`, `book the crew for ${next}`);
    if (no(x.materials_ready)) await carry('commitment', `Materials on site for ${next}`, require('./crmJobGuide').nextWorkday(day));
    if (yes(x.inspection_needed)) await carry('commitment', `Book the inspection needed before ${next}`, require('./crmJobGuide').nextWorkday(day));
  }
  return acts;
}

// ---------- sub ratings ----------
// Each sub's rating from the PMs' daily ratings: on time and clean (share of days), quality (1 to 5),
// and one overall score out of 5 (quality half, on time a quarter, clean a quarter).
async function subRatings(tenantId, { vendorId = null, since = null } = {}) {
  const rows = (await query(`SELECT COALESCE(r.vendor_id::text, LOWER(r.sub_name)) AS key, r.vendor_id, MAX(COALESCE(v.name, r.sub_name)) AS name, COUNT(*)::int AS days,
      COUNT(*) FILTER (WHERE r.showed IS FALSE)::int AS no_shows,
      AVG(CASE WHEN r.on_time THEN 1 WHEN r.on_time IS FALSE THEN 0 END) AS on_time, AVG(CASE WHEN r.clean THEN 1 WHEN r.clean IS FALSE THEN 0 END) AS clean, AVG(r.quality) AS quality, MAX(r.day) AS last_day
    FROM crm_sub_ratings r LEFT JOIN crm_vendors v ON v.id = r.vendor_id WHERE r.tenant_id = $1 AND ($2::uuid IS NULL OR r.vendor_id = $2::uuid) AND ($3::date IS NULL OR r.day >= $3::date)
    GROUP BY 1, 2 ORDER BY 3`, [tenantId, vendorId, since])).rows;
  return rows.map(r => {
    const parts = [[r.quality != null ? Number(r.quality) : null, 0.5], [r.on_time != null ? 1 + 4 * Number(r.on_time) : null, 0.25], [r.clean != null ? 1 + 4 * Number(r.clean) : null, 0.25]].filter(([v]) => v != null);
    const w = parts.reduce((n, [, x]) => n + x, 0);
    return { vendorId: r.vendor_id, name: r.name, days: r.days, noShows: r.no_shows, onTimePct: r.on_time != null ? Math.round(100 * r.on_time) : null, cleanPct: r.clean != null ? Math.round(100 * r.clean) : null,
      quality: r.quality != null ? Math.round(10 * r.quality) / 10 : null, score: w ? Math.round(10 * parts.reduce((n, [v, x]) => n + v * x, 0) / w) / 10 : null, lastDay: ymd(r.last_day) };
  });
}

module.exports = { SECTIONS, COVERS, planExtras, skips, instructions, registerTools, reportSafety, addToSchedule, addedSince, submit, subRatings };
