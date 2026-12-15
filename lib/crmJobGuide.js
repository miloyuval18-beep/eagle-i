// Phase 3: the guided daily update (the questions the PM is walked through, lib/crmJobUpdates.js).
// Before the first question Eagle I builds the day's plan from the Gantt chart, the schedule, the
// open follow-ups and the client file: which sections apply, filled in with the specifics ("The
// schedule shows Tile, day 3 of 5"). As the PM answers, Eagle I records each section (ju_answer);
// "remind me in X days" works for any question (ju_remind). Vague answers get a follow-up.
// Submitting it (submit) closes or carries over the follow-ups, tells Samantha what needs her, gives
// the office (Maria) its calls and requests, and drafts a delay notice to the client that waits for
// the PM's approval. It can't be submitted without 5 photos of every area worked on, tagged by area.
const { query } = require('../db');

const TZ = 'America/Chicago';
const MIN_PHOTOS = 5;
const clip = (x, n) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, n);
const ymd = (d) => d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10);
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (day) => new Date(day + 'T12:00:00Z').getUTCDay();
function nextWorkday(day, n = 1) { let d = day; let k = 0; while (k < n) { d = addDays(d, 1); if (weekday(d) % 6) k++; } return d; }
// Working days from a to b, both counted (a Monday to a Wednesday is 3).
function workdays(a, b) { if (!a || !b || b < a) return null; let n = 0; for (let d = a; d <= b; d = addDays(d, 1)) if (weekday(d) % 6) n++; return n; }
const nice = (day) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });

const SECTIONS = [
  ['open_issues', 'Open issues'], ['commitments', 'Yesterday’s commitments'], ['reminders', 'Reminders due'], ['areas', 'Areas worked'], ['todays_work', 'Today’s work against the Gantt chart'],
  ['schedule', 'Schedule'], ['ahead_behind', 'Ahead or behind'], ['crew', 'Crew'], ['tomorrow', 'Tomorrow'], ['next_days', 'Next 3 to 5 days'], ['surprises', 'Surprises'], ['change_orders', 'Change orders'],
  ['client', 'Client'], ['office', 'Office support'], ['site_check', 'Site check'], ['site_services', 'Site services'], ['next_week', 'Next week’s plan'], ['draws', 'Draws'],
  // Phase 8: the additional checks (lib/crmJobChecks.js).
  ...require('./crmJobChecks').SECTIONS, ['photos', 'Photos']
];

// ---------- the day's plan ----------
async function buildPlan(update) {
  const day = ymd(update.day);
  const tomorrow = nextWorkday(day);
  const dealId = update.deal_id;
  const q = (sql, args) => query(sql, args).then(r => r.rows).catch(() => []);
  const gantt = await require('./crmGantt').latestFor(dealId).catch(() => null);
  const phases = (gantt && gantt.phases) || [];
  const sched = await q(`SELECT i.title, i.status, i.start_date, i.end_date, v.name AS sub, v.phone AS sub_phone, i.confirm_status FROM crm_job_items i LEFT JOIN crm_vendors v ON v.id = i.vendor_id
    WHERE i.deal_id = $1 AND COALESCE(i.end_date, i.start_date) >= $2::date - 3 AND i.start_date <= $2::date + 7 ORDER BY i.start_date, i.position`, [dealId, day]);
  const items = [
    ...phases.map(p => ({ name: p.name, start: p.start, end: p.end, percent: p.percent, status: p.status, sub: null, from: 'gantt' })),
    ...sched.map(i => ({ name: i.title, start: ymd(i.start_date), end: i.end_date ? ymd(i.end_date) : ymd(i.start_date), percent: null, status: i.status, sub: i.sub, confirmed: i.confirm_status, from: 'schedule' }))
  ].filter(x => x.name && x.start);
  const subFor = (name) => (items.find(x => x.sub && x.name.toLowerCase() === String(name).toLowerCase()) || {}).sub || null;
  const active = items.filter(x => x.start <= day && (x.end || x.start) >= day && x.status !== 'done');
  // One entry per phase name (the Gantt chart and the schedule can both have it).
  const uniq = (l) => { const seen = new Set(); return l.filter(x => { const k = x.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }); };
  const today = uniq(active).map(x => ({ phase: x.name, day: workdays(x.start, day), of: workdays(x.start, x.end || x.start), ends: x.end || x.start, percentOnChart: x.percent, sub: x.sub || subFor(x.name) }));
  const upcoming = uniq(items.filter(x => x.start > day)).sort((a, b) => a.start.localeCompare(b.start));
  const events = await q(`SELECT kind, title, starts_at FROM crm_events WHERE deal_id = $1 AND starts_at::date BETWEEN $2::date AND $2::date + 6 ORDER BY starts_at`, [dealId, day]);
  const evOn = (from, to) => events.filter(e => { const d = new Date(e.starts_at).toLocaleDateString('en-CA', { timeZone: TZ }); return d >= from && d <= to; }).map(e => ({ what: e.title, kind: e.kind, date: new Date(e.starts_at).toLocaleDateString('en-CA', { timeZone: TZ }) }));
  const followups = await q(`SELECT id, kind, text, due_day, plan, note, created_at FROM crm_job_followups WHERE deal_id = $1 AND status = 'open' ORDER BY created_at`, [dealId]);
  const lastClientEmail = (await q(`SELECT sent_at FROM crm_emails WHERE deal_id = $1 AND party = 'client' AND direction = 'out' ORDER BY sent_at DESC LIMIT 1`, [dealId]))[0];
  const lastTalk = (await q(`SELECT day FROM crm_job_updates WHERE deal_id = $1 AND status = 'done' AND (answers->'client'->>'talked')::boolean IS TRUE AND day < $2 ORDER BY day DESC LIMIT 1`, [dealId, day]))[0];
  // Phase 4: change orders sent to the client and not signed yet (no work on them until they are).
  const unsignedCOs = await q(`SELECT id, number, title, sent_at FROM crm_change_orders WHERE deal_id = $1 AND status = 'sent' ORDER BY number`, [dealId]);
  const usedAreas = (await q(`SELECT DISTINCT jsonb_array_elements_text(answers->'areas'->'list') AS a FROM crm_job_updates WHERE deal_id = $1 AND day > $2::date - 60`, [dealId, day])).map(r => r.a).filter(Boolean).slice(0, 20);
  const out = {
    day, tomorrow, ganttOnFile: !!gantt, ganttDays: gantt ? Math.floor((Date.now() - new Date(gantt.received_at)) / 86400000) : null,
    openIssues: followups.filter(f => f.kind === 'issue').map(f => ({ id: String(f.id), issue: f.text, since: new Date(f.created_at).toLocaleDateString('en-CA', { timeZone: TZ }), plan: f.plan })),
    commitments: followups.filter(f => ['commitment', 'promise'].includes(f.kind) && f.due_day && ymd(f.due_day) <= day).map(f => ({ id: String(f.id), task: f.text, due: ymd(f.due_day), kind: f.kind })),
    reminders: followups.filter(f => f.kind === 'reminder' && f.due_day && ymd(f.due_day) <= day).map(f => ({ id: String(f.id), question: f.text })),
    today, crews: today.filter(t => t.sub).map(t => ({ who: t.sub, phase: t.phase })),
    next: upcoming.slice(0, 3).map(x => ({ phase: x.name, starts: x.start, sub: x.sub || subFor(x.name) })),
    tomorrowItems: [...uniq(items.filter(x => x.start === tomorrow || (x.start <= tomorrow && (x.end || x.start) >= tomorrow))).map(x => ({ what: x.name, sub: x.sub || subFor(x.name) })), ...evOn(tomorrow, tomorrow)],
    nextDays: [...upcoming.filter(x => x.start > tomorrow && x.start <= addDays(day, 5)).map(x => ({ what: x.name + (x.sub ? ` (${x.sub})` : ''), date: x.start, confirmed: x.confirmed || null })), ...evOn(addDays(tomorrow, 1), addDays(day, 5)).map(e => ({ what: e.what, date: e.date, kind: e.kind }))],
    lastClientContact: [lastClientEmail && new Date(lastClientEmail.sent_at).toLocaleDateString('en-CA', { timeZone: TZ }), lastTalk && ymd(lastTalk.day)].filter(Boolean).sort().pop() || null,
    knownAreas: usedAreas,
    // The planned finish: where the Gantt chart's last phase ends.
    finish: phases.map(p => p.end || p.start).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''))).sort().pop() || null,
    // Fridays: next week's plan, for the client's weekly report and Samantha and Moran (phase 6).
    isFriday: weekday(day) === 5,
    nextWeekItems: weekday(day) === 5 ? uniq(items.filter(x => x.status !== 'done' && x.start <= addDays(day, 7) && (x.end || x.start) >= addDays(day, 3))).map(x => ({ phase: x.name, starts: x.start, ends: x.end || x.start, sub: x.sub || subFor(x.name) })) : [],
    unsignedCOs: unsignedCOs.map(c => ({ id: c.id, number: c.number, title: c.title, sent: c.sent_at ? new Date(c.sent_at).toLocaleDateString('en-CA', { timeZone: TZ }) : null }))
  };
  // Phase 8: the additional checks' plan (inspections, deliveries, lead times, subs, cover-ups, weather, closeout, what's next).
  // Phase 10: is a draw due? (once a week, or when the PM said)
  out.draws = await require('./crmDrawRequests').planFor(update, day).catch(e => { console.error('[crmJobGuide] draws plan failed:', e.message); return null; });
  out.drawMilestones = await require('./crmDrawRequests').milestones(update).catch(() => []);
  // Phase 11: who tomorrow's who's-working notice lists, for the PM to confirm.
  out.crewTomorrow = await require('./crmCrewNotices').planFor(update, tomorrow).catch(e => { console.error('[crmJobGuide] crew plan failed:', e.message); return null; });
  Object.assign(out, await require('./crmJobChecks').planExtras({ update, day, today, crews: out.crews }).catch(e => { console.error('[crmJobGuide] checks plan failed:', e.message); return { checks: {} }; }));
  return out;
}

// ---------- photos ----------
function photoState(update) {
  const al = ((update.answers || {}).areas || {}).list;
  // Phase 8: anything about to be covered up needs photos first, as its own area.
  const cov = ((update.answers || {}).quality || {}).cover_ups;
  const covers = (Array.isArray(cov) ? cov : []).map(c => clip(typeof c === 'string' ? c : c.what || c.name, 60)).filter(Boolean).map(c => `Before cover-up: ${c}`);
  const areas = Array.isArray(al) ? [...al, ...covers.filter(c => !al.includes(c))] : covers.length ? covers : al;
  const tags = update.photo_areas || {};
  const counts = {};
  for (const a of Object.values(tags)) counts[a] = (counts[a] || 0) + 1;
  const needed = Array.isArray(areas) ? areas : null; // null: not asked yet
  const missing = (needed || []).map(a => ({ area: a, have: counts[a] || 0 })).filter(x => x.have < MIN_PHOTOS);
  return { areas: needed, counts, missing, ok: Array.isArray(needed) && !missing.length, min: MIN_PHOTOS };
}

// ---------- the instructions, with the plan and what's answered so far ----------
function instructions(u, job, plan, update) {
  const a = update.answers || {};
  const covered = Object.keys(a).filter(k => SECTIONS.some(s => s[0] === k));
  const ps = photoState(update);
  const first = String(u.name || '').split(/\s+/)[0];
  const P = (x) => JSON.stringify(x);
  return `This is ${first || 'the PM'}'s guided daily update for ${job.title}${job.client ? ` (client: ${job.client})` : ''}, ${nice(plan.day)}. It's spoken or typed. Go section by section, in this order, skipping a section only where it says so. One short question at a time (a quick yes/no checklist may be asked together). Use the exact specifics given; never ask for something the file already says.
Write plain text only: no asterisks, no markdown (it may be read aloud).
Dates: today is ${nice(plan.day)} (${plan.day}). The next four weeks: ${Array.from({ length: 28 }, (_, i) => addDays(plan.day, i)).map(d => `${nice(d)} = ${d}`).join('; ')}. Take every weekday from this list; never work one out yourself.${plan.finish ? ` The planned finish (the end of the Gantt chart's last phase) is ${nice(plan.finish)}; never guess a finish date: use this, or the date the PM gives.` : ''}
Where answers go: a delivery that came short, damaged, late or not at all goes in deliveries {items:[{what (with the supplier's name), arrived, complete, damaged, note}]}, even if it wasn't on today's list (not in surprises): Eagle I emails the supplier. A sub the PM needs back, or coming, tomorrow goes in tomorrow's office_should_call, starting with the sub's name (e.g. "Gulf Framing back for the punch list"): Eagle I emails them.
If an answer is vague ("fine", "good", "ok", "the usual", "not sure"), ask a specific follow-up before moving on (how far along, which room, what exactly, by when).
"Remind me in X days" works for any question: call ju_remind with the question and the days, say you'll ask again that day, and move on.
When a sub, vendor or supplier needs to be called or booked, tell them Eagle I will email them and the email waits for their OK (if there's no email on file, the office calls). When they say how far along a phase is or that it will finish on a different day, tell them the Gantt chart will be updated once they approve it.
After each section is answered, call ju_answer with that section and what they said (fill the fields you can). Don't read the fields back.

1. open_issues: ${plan.openIssues.length ? `ask about each: ${P(plan.openIssues)}. "Yesterday you reported [issue]. Is it fixed?" If not: "What's the plan?" Record {items:[{id, fixed, plan}]}. If there's no plan, tell them Samantha will be told.` : 'none open; skip.'}
2. commitments: ${plan.commitments.length ? `${P(plan.commitments)}. "You said [task] would be done today. Is it done?" If not: why, and the new date (YYYY-MM-DD). Record {items:[{id, done, why, new_date}]}.` : 'none due; skip.'}
3. reminders: ${plan.reminders.length ? `they asked to be reminded about: ${P(plan.reminders)}. Ask each again. Record {items:[{id, resolved, answer}]}; unresolved ones are asked again tomorrow.` : 'none due; skip.'}
4. areas: ask which rooms or areas the crew worked in today${plan.knownAreas.length ? ` (areas used before: ${plan.knownAreas.join(', ')})` : ''}. Record {list:["Kitchen", ...]} using short names (none if nobody worked on site). This sets the photos needed.
5. todays_work: ${plan.today.length ? `for each: ${plan.today.map(x => `${x.phase}: day ${x.day} of ${x.of}, ends ${nice(x.ends)}${x.percentOnChart != null ? `, ${x.percentOnChart}% on the chart` : ''}${x.sub ? ` (${x.sub})` : ''}`).join('; ')}. "The schedule shows [phase], day X of Y. Is that what happened? How far along is it?" Record {items:[{phase, as_planned, percent, note}]}.` : `${plan.ganttOnFile ? 'nothing on the Gantt chart or schedule for today' : 'no Gantt chart on file'}: ask what was worked on and how far along. Record {items:[...]}.`}
6. schedule: ${plan.today.length ? `for each phase, "Will [phase] finish on [ends]?" Record {items:[{phase, on_time, new_end}]}.` : 'skip unless they named work in 5.'}
7. ahead_behind: from 5 and 6, are they ahead, on track or behind? Record {status:"ahead"|"on_track"|"behind", ...}.
   - Ahead: "Can [next task] start early? Should we call [sub]? Are their materials and plans on site?" Next tasks: ${P(plan.next)}. Record {status:"ahead", early:[{phase, can_start_early, call_sub, materials_on_site, plans_on_site}]}.
   - Behind: "How much time will we lose, and why? Can other crews come in earlier to make it up?" Suggest specific upcoming tasks that could move up (from the next tasks above and the Gantt chart, ones that don't depend on the late work). Then ask if the time can be made up. If not: the new finish date and the recovery plan; tell them a delay notice to the client will be drafted for their approval. Record {status:"behind", days_lost, why, crews_earlier, moved_up:[...], can_make_up, new_finish, recovery_plan}.
8. crew: ${plan.crews.length ? `"${plan.crews.map(c => c.who).join(', ')} ${plan.crews.length > 1 ? 'were' : 'was'} scheduled today. Did they all show up? How many people were on site?"` : '"Which crews or subs were on site today, and how many people?"'} Record {showed:[{who, showed}], headcount}.
9. tomorrow: ${plan.tomorrowItems.length ? `tomorrow (${nice(plan.tomorrow)}): ${P(plan.tomorrowItems)}.` : `tomorrow (${nice(plan.tomorrow)}).`} "Is the crew confirmed? Are materials and plans on site? Is the inspection booked?" (inspection only if one is coming). Record {crew_confirmed, materials_on_site, plans_on_site, inspection_booked, office_should_call:[...]}.${plan.crewTomorrow ? `
   Then the client's notice: "Eagle I will tell the client who's coming ${nice(plan.crewTomorrow.day)}: ${plan.crewTomorrow.people.length ? plan.crewTomorrow.people.map(p => `${p.name} (${[p.trade, p.company].filter(Boolean).join(', ')})`).join('; ') : 'no one on file yet'}${plan.crewTomorrow.gaps.length ? `. No ID card on file for: ${plan.crewTomorrow.gaps.join(', ')}` : ''}. Is that right? Anyone else coming, or anyone not coming?" Also record crew_add:[full names of people coming who aren't listed], crew_remove:[names of listed people not coming] (empty lists if it's right). The PM approves the changed notice before it goes.` : ''}
10. next_days: ${plan.nextDays.length ? `${P(plan.nextDays)}: "[sub/delivery/inspection] is set for [date]. Is it confirmed, or should the office call?" Record {items:[{what, date, confirmed, office_should_call}]}.` : 'nothing set for the next 3 to 5 days; skip.'}
11. surprises: "Did anything unexpected come up? Do you have a fix? Do you need help?" Record {items:[{what, fix, fixed, needs_help}]} (empty if nothing). Anything not fixed carries over to tomorrow.
11b. change_orders: ${(plan.unsignedCOs || []).length ? `these change orders are NOT signed by the client yet: ${(plan.unsignedCOs || []).map(c => `#${c.number} ${c.title}`).join('; ')}. "Change order #N isn't signed yet. Has any work on it started?" Record {unsigned:[{number, work_started, note}]}. If work started, tell them Samantha will be told (no work before the client signs).` : 'none waiting for a signature; skip, unless a change comes up.'}
   At ANY point, if they mention extra work, something the client asked to add or change, or work outside the contract: ask "Should I start a change order for that?" If yes, record it in change_orders as {new_changes:[{title, description}]} (keep anything already recorded there); they get a link to talk it through after submitting.
12. client: "Did you talk with the client today? About what? Any concerns? Did you ask if they have questions? Did you check they're happy? Did you promise anything?" If they didn't talk: "When did you last talk with them?"${plan.lastClientContact ? ` (Eagle I's last record: ${plan.lastClientContact})` : ''}. Record {talked, about, concerns:[...], concerns_resolved, asked_questions, happy, promises:[{what, by}], last_talk}. Tell them unresolved concerns go to Samantha.
13. office: "Do you need anything from the office?" Record {needs:[...]}.
14. site_check: yes or no each: is the site clean today, and was it yesterday? Tools locked away? Safe for the client to walk through? Doors and gates locked? Client property protected? Utilities safe? Street and neighbors clear? Record {clean_today, clean_yesterday, tools_locked, safe_walkthrough, locked_up, property_protected, utilities_safe, street_clear, notes}.
15. site_services: "Will the dumpster last the next few weeks?" If not: "Schedule a swap, or remind you later?" Same for portable toilets, rentals and fencing (only those on site; ask once which are). Record {items:[{service, on_site, lasts, action:"swap"|"remind"|null, remind_days}]}.
15b. next_week: ${plan.isFriday ? `it's Friday: ask for next week's plan. It goes in the client's weekly report and to Samantha and the owner. ${plan.nextWeekItems.length ? `The schedule shows for next week: ${P(plan.nextWeekItems)}. "Next week the schedule shows [phases]. Is that the plan?" Then: ` : ''}"What's the plan for next week? Which work, which crews, any deliveries or inspections? Does the client need to decide or do anything?" Follow up if vague (which days, who). Record {items:[{what, days, who}], client_decisions:[...], note}.` : 'only on Fridays; skip.'}
16. photos: at least ${MIN_PHOTOS} photos of each area worked today, tagged by area (they add them with "📷 Add photos" and pick the area). The update can't be submitted without them. A message like "(5 photos of Kitchen)" means they just added those photos with 📷 Add photos: they're already in and counted below. Never tell them to add photos again that are counted. ${ps.areas ? (ps.missing.length ? `Still needed: ${ps.missing.map(m => `${m.area} ${m.have}/${MIN_PHOTOS}`).join(', ')}.` : 'All photos are in.') : 'Areas not set yet.'}

${require('./crmJobChecks').instructions(plan)}
${require('./crmDrawRequests').instructions(plan)}

Answered so far: ${covered.length ? covered.join(', ') : 'nothing yet'}.
When every section that applies is answered and the photos are in, thank them in one short line, tell them to tap "Submit update", and end that message with [[DONE]] on its own. Never send or prepare anything that goes outside the company.`;
}

// ---------- the tools Eagle I records with (only inside an update) ----------
const SECTION_KEYS = SECTIONS.map(s => s[0]).filter(k => k !== 'photos');
function registerTools() {
  const TOOLS = require('./crmAssistant').TOOLS;
  require('./crmJobChecks').registerTools();
  if (TOOLS.ju_answer) return;
  TOOLS.ju_answer = {
    jobUpdate: true,
    description: 'Record the PM’s answer to one section of today’s guided update. Call it right after each section is answered.',
    input_schema: { type: 'object', properties: { section: { type: 'string', enum: SECTION_KEYS }, data: { type: 'object', description: 'the fields listed for that section' } }, required: ['section', 'data'] },
    async run(ctx, { section, data }) {
      if (!SECTION_KEYS.includes(section)) throw new Error('Unknown section.');
      const r = (await query(`UPDATE crm_job_updates SET answers = jsonb_set(COALESCE(answers, '{}'::jsonb), $2::text[], $3::jsonb, true) WHERE id = $1 RETURNING answers, photo_areas`,
        [ctx.jobUpdateId, [section], JSON.stringify(data && typeof data === 'object' ? data : {})])).rows[0];
      const ps = photoState(r);
      return { saved: section, answered: Object.keys(r.answers || {}), photos: ps.areas ? (ps.missing.length ? `still needed: ${ps.missing.map(m => `${m.area} ${m.have}/${MIN_PHOTOS}`).join(', ')}` : 'all in') : 'areas not set' };
    }
  };
  TOOLS.ju_remind = {
    jobUpdate: true,
    description: 'The PM said "remind me in X days" about a question: Eagle I asks it again in that day’s update, until it’s resolved.',
    input_schema: { type: 'object', properties: { question: { type: 'string' }, days: { type: 'integer', minimum: 1, maximum: 60 } }, required: ['question', 'days'] },
    async run(ctx, { question, days }) {
      const u = (await query(`SELECT tenant_id, deal_id, day FROM crm_job_updates WHERE id = $1`, [ctx.jobUpdateId])).rows[0];
      let due = addDays(ymd(u.day), Math.max(1, Math.min(60, +days || 1)));
      while (!(weekday(due) % 6)) due = addDays(due, 1);
      await query(`INSERT INTO crm_job_followups (tenant_id, deal_id, kind, text, due_day, from_update) VALUES ($1, $2, 'reminder', $3, $4, $5)`, [u.tenant_id, u.deal_id, clip(question, 400), due, ctx.jobUpdateId]);
      return { done: true, will_ask: nice(due) };
    }
  };
}

// ---------- submitting: the follow-ups, Samantha, the office, the delay notice ----------
async function samanthaOf(tenantId) {
  const s = await require('./crmApprovals').settingsOf(tenantId).catch(() => ({}));
  const id = s.backupUserId || ((await query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'admin' AND disabled_at IS NULL AND NOT checkin_excluded ORDER BY (LOWER(email) LIKE 'admin@%') DESC, created_at LIMIT 1`, [tenantId])).rows[0] || {}).id;
  return id ? (await query(`SELECT id, email, name FROM users WHERE id = $1`, [id])).rows[0] : null;
}
async function officeOf(tenantId) {
  const email = await require('./crmGantt').officeOf(tenantId).catch(() => null);
  return email ? (await query(`SELECT id, email, name FROM users WHERE tenant_id = $1 AND LOWER(email) = LOWER($2)`, [tenantId, email])).rows[0] : null;
}
const TEST = /@(eagle-i-test\.com|example\.(com|org|net)|[^@]*\.(test|example|invalid|localhost))$/i;

async function submit(update, job, summary) {
  const t = update.tenant_id, deal = update.deal_id, day = ymd(update.day), a = update.answers || {};
  const crm = require('./crm');
  const tasks = require('./crmTasks');
  const acts = { samantha: [], office: [], carried: [], closed: [], reminders: [], delayNotice: null };
  const items = (k) => (a[k] && Array.isArray(a[k].items) ? a[k].items : []);
  const yes = (v) => v === true || /^(yes|y|true)$/i.test(String(v || ''));
  const no = (v) => v === false || /^(no|n|false)$/i.test(String(v || ''));
  const close = async (id, note = null) => { await query(`UPDATE crm_job_followups SET status = 'done', closed_at = now(), closed_update = $2, note = COALESCE($3, note) WHERE id = $1 AND deal_id = $4`, [id, update.id, note, deal]); acts.closed.push(id); };
  const carry = async (kind, text, due = null, extra = {}) => { await query(`INSERT INTO crm_job_followups (tenant_id, deal_id, kind, text, due_day, plan, note, from_update) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [t, deal, kind, clip(text, 600), due, extra.plan || null, extra.note || null, update.id]); acts.carried.push(`${kind}: ${clip(text, 80)}`); };
  const officeTask = async (title) => {
    const o = await officeOf(t);
    await tasks.createTask({ tenantId: t, dealId: deal, title: clip(`${job.title}: ${title}`, 300), dueAt: new Date(), assigneeUserId: o ? o.id : null, source: 'auto', autoKey: `ju:${update.id}:${acts.office.length}` }).catch(() => {});
    acts.office.push(title);
  };
  // To the sub or vendor it's about (held for the PM's OK); the office only when there's no email for them.
  // The job's Gantt chart: what today's answers change on it, for the PM to approve (worked out first,
  // so the next sub is asked about the new start date, not the old one).
  const gc = await require('./crmGantt').fromDailyUpdate(update, job).catch(e => { console.error('[crmJobGuide] gantt:', e.message); return null; });
  if (gc) acts.gantt = gc.changes;
  // A phase today's update moved on the chart: its new start (a late phase pushes the ones after it).
  const lc = (v) => String(v || '').toLowerCase().trim();
  const movedStart = (what, date) => {
    const p = ((gc && gc.phases) || []).find(q => q && q.start && (lc(what) === lc(q.name) || (lc(q.name).length > 3 && lc(what).includes(lc(q.name)))));
    return p && /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) && p.start > date ? p.start : date;
  };
  // One email per sub or vendor per update (the first one asked; the rest are in it or wait for their reply).
  const wrote = new Set();
  const contact = async (about, ask, subject, task) => {
    const v = await findSub(update.tenant_id, update.deal_id, about).catch(() => null);
    if (v && v.email && wrote.has(v.id)) return true;
    const r = await subContact(update, job, { about, ask, subject }).catch(e => { console.error('[crmJobGuide] sub email:', e.message); return { sent: false }; });
    if (r.sent) { if (v) wrote.add(v.id); (acts.subEmails = acts.subEmails || []).push(`${subject} to ${r.vendor}`); return true; }
    await officeTask(r.vendor ? `${task} (${r.vendor} has no email on file)` : task);
    return false;
  };

  // Open issues: fixed ones close; a plan keeps it open with the plan; no plan → Samantha.
  for (const x of items('open_issues')) {
    if (!/^\d+$/.test(String(x.id))) continue;
    if (yes(x.fixed)) await close(x.id, 'Fixed');
    else {
      const f = (await query(`SELECT text FROM crm_job_followups WHERE id = $1 AND deal_id = $2`, [x.id, deal])).rows[0];
      if (!f) continue;
      if (clip(x.plan, 10)) await query(`UPDATE crm_job_followups SET plan = $2 WHERE id = $1`, [x.id, clip(x.plan, 600)]);
      else acts.samantha.push(`Open issue with no plan: ${f.text}`);
    }
  }
  // Yesterday's commitments: done, or a new date (asked again then).
  for (const x of items('commitments')) {
    if (!/^\d+$/.test(String(x.id))) continue;
    if (yes(x.done)) await close(x.id, 'Done');
    else await query(`UPDATE crm_job_followups SET due_day = $2, note = $3 WHERE id = $1 AND deal_id = $4`, [x.id, /^\d{4}-\d{2}-\d{2}$/.test(String(x.new_date || '')) ? x.new_date : nextWorkday(day), clip(x.why, 400) || null, deal]);
  }
  // Reminders: resolved, or asked again tomorrow.
  for (const x of items('reminders')) {
    if (!/^\d+$/.test(String(x.id))) continue;
    if (yes(x.resolved)) await close(x.id, clip(x.answer, 400) || 'Resolved');
    else await query(`UPDATE crm_job_followups SET due_day = $2 WHERE id = $1 AND deal_id = $3`, [x.id, nextWorkday(day), deal]);
  }
  // Surprises: anything not fixed carries over; needing help goes to Samantha.
  for (const x of items('surprises')) {
    if (!clip(x.what, 5)) continue;
    if (!yes(x.fixed)) await carry('issue', x.what, null, { plan: clip(x.fix, 400) || null });
    if (yes(x.needs_help)) acts.samantha.push(`Needs help: ${clip(x.what, 200)}`);
  }
  // Phase 4: change orders. Work started before the client signed → Samantha; new changes → a change order to talk through.
  const co = a.change_orders || {};
  const COS = require('./crmChangeOrders');
  for (const x of (Array.isArray(co.unsigned) ? co.unsigned : [])) {
    if (!yes(x.work_started)) continue;
    const c = (await query(`SELECT id, number, title FROM crm_change_orders WHERE deal_id = $1 AND number = $2 AND status = 'sent'`, [deal, parseInt(x.number, 10) || 0])).rows[0];
    if (!c) continue;
    // Samantha is told straight away (once per change order).
    await COS.workStarted({ tenantId: t, dealId: deal, job: job.title, pm: job.pm, title: c.title, number: c.number, coId: c.id, note: clip(x.note, 400), from: `the daily update (${nice(day)})` }).catch(e => console.error('[crmJobGuide] work-started alert failed:', e.message));
    (acts.coWork = acts.coWork || []).push(`#${c.number} ${c.title}`);
  }
  for (const n of (Array.isArray(co.new_changes) ? co.new_changes : []).slice(0, 3)) {
    const title = clip(typeof n === 'string' ? n : n.title, 160);
    if (!title) continue;
    const st = await COS.startSession({ tenantId: t, dealId: deal, userId: update.user_id, source: 'daily_update', seed: { title, description: typeof n === 'string' ? null : n.description } }).catch(e => { console.error('[crmJobGuide] change order not started:', e.message); return null; });
    if (st) {
      (acts.changeOrders = acts.changeOrders || []).push({ title, link: st.link });
      await crm.addInboxItem({ tenantId: t, dealId: deal, kind: 'reply', dedupeKey: `juco:${update.id}:${acts.changeOrders.length}`, title: `Change order to write up: ${title} (${job.title})`, detail: `From ${job.pm || 'the PM'}’s daily update. Talk it through: ${st.link}` }).catch(() => {});
    }
  }
  // Behind and can't make it up: a delay notice to the client, waiting for the PM's approval.
  const ab = a.ahead_behind || {};
  if (ab.status === 'behind' && no(ab.can_make_up)) acts.delayNotice = await delayNotice(update, job, ab).catch(e => ({ error: e.message }));
  // Tomorrow and the next days: what the office should call about.
  const tm = a.tomorrow || {};
  for (const c of (Array.isArray(tm.office_should_call) ? tm.office_should_call : [])) if (clip(c, 3)) await contact(c, `About tomorrow, ${nice(nextWorkday(day))}: ${clip(c, 300)}. Can you confirm you’re all set?`, 'Confirming tomorrow', `call about tomorrow: ${clip(c, 160)}`);
  if (no(tm.crew_confirmed)) await carry('commitment', `Confirm tomorrow's crew`, day);
  // Phase 11: the PM's corrections to tomorrow's who's-working notice: a changed notice for the PM to approve.
  if ([].concat(tm.crew_add || []).length || [].concat(tm.crew_remove || []).length) {
    const cr = await require('./crmCrewNotices').fromDailyUpdate({ update, day: nextWorkday(day), add: tm.crew_add, remove: tm.crew_remove }).catch(e => { console.error('[crmJobGuide] crew notice failed:', e.message); return null; });
    if (cr && cr.changed) acts.crew = `The client’s who’s-working notice for tomorrow was changed (${cr.names.join(', ') || 'no one'}). Approve it in Eagle I before it goes.`;
    if (cr && cr.notFound.length) await officeTask(`add an ID card for ${cr.notFound.join(', ')} (on the job tomorrow)`);
  }
  for (let x of items('next_days')) if (yes(x.office_should_call)) {
    x = { ...x, date: movedStart(x.what, x.date) };
    const when = /^\d{4}-\d{2}-\d{2}$/.test(String(x.date || '')) ? nice(x.date) : clip(x.date, 40);
    await contact(x.what, `We have you down for ${clip(x.what, 200)}${when ? ` on ${when}` : ''}. Can you confirm you’re still on for that day?`, 'Please confirm', `call to confirm ${clip(x.what, 120)}${x.date ? ` for ${x.date}` : ''}`);
  }
  // Ahead of schedule: "should we call [sub]?" Yes → they're asked if they can start early.
  for (const x of (ab.status === 'ahead' && Array.isArray(ab.early) ? ab.early : [])) if (yes(x.call_sub) && clip(x.phase, 3))
    await contact(x.phase, `We’re ahead of schedule. Could you start ${clip(x.phase, 120)} early? Please reply with the earliest day you could start, and whether your materials are ready.`, `Can you start ${clip(x.phase, 60)} early?`, `call about starting ${clip(x.phase, 120)} early`);
  // The client: unresolved concerns → Samantha; promises are asked about when they're due.
  const cl = a.client || {};
  const concerns = (Array.isArray(cl.concerns) ? cl.concerns : []).map(c => clip(typeof c === 'string' ? c : c.text || c.what, 300)).filter(Boolean);
  if (concerns.length && !yes(cl.concerns_resolved)) acts.samantha.push(`Client concern${concerns.length > 1 ? 's' : ''} not resolved: ${concerns.join('; ')}`);
  for (const p of (Array.isArray(cl.promises) ? cl.promises : [])) { const what = clip(typeof p === 'string' ? p : p.what, 300); if (what) await carry('promise', `Promised the client: ${what}`, /^\d{4}-\d{2}-\d{2}$/.test(String(p.by || '')) ? p.by : nextWorkday(day)); }
  // The office's requests.
  for (const n of (Array.isArray((a.office || {}).needs) ? a.office.needs : [])) if (clip(n, 3)) await officeTask(clip(typeof n === 'string' ? n : n.what, 200));
  // Site services: a swap is the office's; "remind me" comes back that day.
  for (const x of items('site_services')) {
    if (yes(x.lasts) || no(x.on_site)) continue;
    if (x.action === 'swap') await contact(x.service, `Could you schedule a ${clip(x.service, 40)} swap at the job? Please reply with the day you can do it.`, `${clip(x.service, 40)} swap`.replace(/^./, c => c.toUpperCase()), `schedule a ${clip(x.service, 40)} swap`);
    else if (x.action === 'remind') { let due = addDays(day, Math.max(1, Math.min(30, +x.remind_days || 3))); while (!(weekday(due) % 6)) due = addDays(due, 1); await carry('reminder', `Will the ${clip(x.service, 40)} last? Schedule a swap?`, due); acts.reminders.push(x.service); }
  }
  // Phase 8: the additional checks (schedule, office, Samantha, sub ratings, punch list).
  await require('./crmJobChecks').submit(update, job, acts, { carry, officeTask, contact, ganttNext: gc && gc.phases }).catch(e => console.error('[crmJobGuide] checks failed:', e.message));
  // Phase 10: draws (due now: drafted for the PM's OK; a timeline: asked again then).
  await require('./crmDrawRequests').onSubmit(update, job, acts).catch(e => console.error('[crmJobGuide] draws failed:', e.message));
  // What they'll do next: "You said [task] would be done today" tomorrow.
  // (Not Eagle I's own steps, like "the Gantt chart will be updated once the PM approves": those aren't the PM's to do.)
  const SYSTEM = /\b(gantt chart|draw request|will be drafted|once (the )?pm approves|after (the )?pm approves|eagle i will|waiting for (your |the )?(pm[’']?s? )?(ok|approval)|held for (the )?pm|delay notice)\b/i;
  for (const n of (summary.next || []).filter(x => !SYSTEM.test(String(x))).slice(0, 6)) await carry('commitment', n, nextWorkday(day));
  // Samantha hears now.
  if (acts.samantha.length) await tellSamantha(update, job, acts.samantha);
  await query(`UPDATE crm_job_updates SET actions = $2 WHERE id = $1`, [update.id, JSON.stringify(acts)]);
  return acts;
}

// ---------- emails to subs and vendors (held for the PM's approval) ----------
// "Call to confirm the plumber", "schedule a dumpster swap", "can the electrician start early?":
// Eagle I finds who it's about on the sub list and writes them, and the email waits for the PM's
// OK like every other automatic email. Only when there's nobody with an email does the office get it.
const TRADES = ['dumpster|roll.?off|haul|waste|disposal', 'toilet|porta|restroom|sanitation', 'fenc', 'rental|equipment|lift|scaffold', 'plumb', 'electric', 'hvac|a/?c\\b|air condition|mechanical',
  'drywall|sheetrock', 'paint', 'tile', 'fram|carpent|trim', 'roof', 'concrete|foundation|slab|flatwork', 'insulat|spray foam', 'cabinet|millwork', 'counter|granite|quartz|marble',
  'floor|hardwood|carpet', 'window', 'door', 'stucco', 'siding', 'landscap|sod|irrigat', 'pool', 'mason|brick|stone', 'glass|mirror|shower door', 'appliance', 'lumber', 'gutter', 'garage', 'pest|termite', 'clean', 'survey', 'septic', 'steel|iron|weld'].map(t => new RegExp(t, 'i'));
async function findSub(tenantId, dealId, text) {
  const words = String(text || '').toLowerCase();
  if (!words.trim()) return null;
  const vendors = (await query(`SELECT v.id, v.name, v.trade, v.email, v.contact_name, EXISTS (SELECT 1 FROM crm_job_items i WHERE i.deal_id = $2 AND i.vendor_id = v.id) AS on_job,
      (SELECT MAX(i.start_date) FROM crm_job_items i WHERE i.vendor_id = v.id) AS last_used
    FROM crm_vendors v WHERE v.tenant_id = $1 AND NOT v.archived ORDER BY on_job DESC, last_used DESC NULLS LAST, v.name`, [tenantId, dealId])).rows;
  // Named in what was said.
  let v = vendors.filter(x => x.name && x.name.length >= 4 && words.includes(x.name.toLowerCase())).sort((a, b) => b.name.length - a.name.length)[0];
  // On this job's schedule for that work.
  if (!v) {
    const item = (await query(`SELECT i.title, i.vendor_id FROM crm_job_items i WHERE i.deal_id = $1 AND i.vendor_id IS NOT NULL`, [dealId])).rows
      .find(i => { const t = String(i.title || '').toLowerCase(); return t.length > 3 && (words.includes(t) || t.includes(words)); });
    if (item) v = vendors.find(x => x.id === item.vendor_id);
  }
  // The trade: the one on this job first, then the one used most recently.
  if (!v) { const t = TRADES.find(re => re.test(words)); if (t) v = vendors.find(x => t.test(`${x.trade || ''} ${x.name}`)); }
  return v || null;
}
async function subContact(update, job, { about, ask, subject }) {
  const v = await findSub(update.tenant_id, update.deal_id, about).catch(() => null);
  if (!v || !v.email || !/@/.test(v.email)) return { sent: false, vendor: v ? v.name : null };
  const deal = await require('./crm').getDeal(update.tenant_id, update.deal_id).catch(() => null);
  const pm = (await query(`SELECT name, email, phone FROM users WHERE id = $1`, [update.user_id])).rows[0] || {};
  const co = (await query(`SELECT company_name FROM tenants WHERE id = $1`, [update.tenant_id])).rows[0] || {};
  const brand = await require('./crmSubsidiaries').brandName(update.tenant_id, update.deal_id, co.company_name).catch(() => co.company_name);
  const first = String(v.contact_name || '').split(/\s+/)[0];
  const where = deal && deal.property_address ? ` at ${deal.property_address}` : '';
  const body = `Hi${first ? ' ' + first : ''},\n\nThis is ${pm.name || 'the project manager'} with ${brand || 'us'} about ${job.title}${where}.\n\n${ask}\n\nPlease reply to this email to let me know.\n\nThanks,\n${pm.name || ''}${pm.phone ? `\n${pm.phone}` : ''}`.trim();
  const esc = (x) => String(x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const r = await require('./email').sendEmail({
    to: v.email, cc: pm.email && !TEST.test(pm.email) ? [pm.email] : undefined, subject: clip(`${subject} (${job.title})`, 200), text: body,
    html: `<div style="font-family:Arial,sans-serif;font-size:16px;color:#14202b;line-height:1.55;max-width:600px">${body.split(/\n{2,}/).map(p => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('')}</div>`,
    replyTo: pm.email || undefined, fromName: brand || undefined,
    fromAddress: (await require('./sendingDomain').getVerifiedFromAddress(update.tenant_id).catch(() => null)) || undefined,
    automatic: true, approval: { tenantId: update.tenant_id, dealId: update.deal_id, kind: 'sub_contact', title: clip(`${subject} to ${v.name}`, 200) }
  }).catch(e => ({ error: e.message }));
  if (!r || r.error) return { sent: false, vendor: v.name };
  return { sent: true, vendor: v.name, held: !!r.held };
}

async function tellSamantha(update, job, lines) {
  const s = await samanthaOf(update.tenant_id);
  const crm = require('./crm');
  for (const [i, l] of lines.entries()) await crm.addInboxItem({ tenantId: update.tenant_id, dealId: update.deal_id, kind: 'job_issue', dedupeKey: `jusam:${update.id}:${i}`, title: `${job.title}: ${clip(l, 150)}`, detail: `From ${job.pm || 'the PM'}’s daily update, ${nice(ymd(update.day))}.` });
  if (s && !(process.env.CRM_EMAIL_TEST_ADDRESSES !== '1' && TEST.test(s.email))) {
    // Not urgent (urgent problems are emailed on their own): in her 5pm email (lib/crmTeamMail.js).
    await require('./crmTeamMail').holder(update.tenant_id, { kind: 'job', dealId: update.deal_id, link: `${require('./appUrl').appUrl()}/crm/app#job/${update.deal_id}`, ref: `jusam:${update.id}` })({ to: s.email, subject: `${job.title}: ${lines.length > 1 ? `${lines.length} things need you` : clip(lines[0], 80)}`,
      text: `Hi ${String(s.name || '').split(' ')[0] || 'there'},\n\nFrom ${job.pm || 'the PM'}’s daily update on ${job.title} (${nice(ymd(update.day))}):\n\n${lines.map(l => `- ${l}`).join('\n')}\n\nOpen the job: ${require('./appUrl').appUrl()}/crm/app#job/${update.deal_id}` }).catch(e => console.error('[crmJobGuide] Samantha email failed:', e.message));
  }
}

// The delay notice: drafted for the client, held for the PM's approval (lib/crmApprovals.js).
async function delayNotice(update, job, ab) {
  const c = (await query(`SELECT c.name, c.email FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id WHERE d.id = $1`, [update.deal_id])).rows[0] || {};
  const co = (await query(`SELECT company_name FROM tenants WHERE id = $1`, [update.tenant_id])).rows[0] || {};
  const brand = await require('./crmSubsidiaries').brandName(update.tenant_id, update.deal_id, co.company_name).catch(() => co.company_name);
  const first = String(c.name || '').split(/\s+/)[0] || 'there';
  let subject = `Schedule update for your project`, body = `Hi ${first},\n\nI want to give you an update on the schedule. ${clip(ab.why, 400) || 'We have run into a delay.'}${ab.days_lost ? ` We expect to lose about ${clip(ab.days_lost, 40)} day${String(ab.days_lost) === '1' ? '' : 's'}.` : ''}\n\n${ab.new_finish ? `The new expected date is ${clip(ab.new_finish, 40)}. ` : ''}${clip(ab.recovery_plan, 600) ? `Here is how we're making up time: ${clip(ab.recovery_plan, 600)}` : ''}\n\nPlease reach out with any questions.\n\n${job.pm || ''}\n${brand || ''}`.replace(/\n{3,}/g, '\n\n');
  if (process.env.ANTHROPIC_API_KEY) {
    const r = await require('./anthropic').generateJSON(`Write a short, honest, warm email from a home builder's project manager to their client about a schedule delay. Plain text, 4 to 7 sentences, no jargon. Include the reason, the new date and the recovery plan; don't invent facts beyond these.
Client: ${c.name || 'the client'}. Project: ${job.title}. PM: ${job.pm || ''}. Company: ${brand || ''}.
Reason: ${clip(ab.why, 400)}. Days lost: ${clip(ab.days_lost, 40)}. New date: ${clip(ab.new_finish, 40)}. Recovery plan: ${clip(ab.recovery_plan, 600)}. Crews coming in earlier / tasks moved up: ${clip(ab.crews_earlier, 300)} ${JSON.stringify(ab.moved_up || []).slice(0, 300)}
Return ONLY JSON: {"subject": "...", "body": "..."}`, 1200).catch(() => null);
    if (r && r.body) { subject = clip(r.subject, 150) || subject; body = String(r.body).slice(0, 4000); }
  }
  if (!c.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) {
    await require('./crm').addInboxItem({ tenantId: update.tenant_id, dealId: update.deal_id, kind: 'job_issue', dedupeKey: `judelay:${update.id}`, title: `Delay notice for ${job.title}: no client email on file`, detail: body.slice(0, 1800) });
    return { drafted: true, held: false, why: 'no client email' };
  }
  const r = await require('./email').sendEmail({ to: c.email, subject, text: body, fromName: brand || undefined, approval: { tenantId: update.tenant_id, dealId: update.deal_id, kind: 'email', title: `Delay notice: ${subject}` } });
  return { drafted: true, held: !!(r && r.held), approval: r && r.approval };
}

module.exports = { MIN_PHOTOS, SECTIONS, workdays, nextWorkday, buildPlan, photoState, instructions, registerTools, submit, samanthaOf, officeOf, findSub, subContact };
