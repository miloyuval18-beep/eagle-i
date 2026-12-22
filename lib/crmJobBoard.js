// Phase 9: the jobs board, for the owner and the admins (Moran and Samantha). Every active job (signed
// or under construction) with the big things at a glance: ahead, on time or behind; change orders
// waiting; missed reports; open issues; the last contact with the client. Each job gets a light:
//   green: all good. yellow: needs attention. red: urgent.
// Each light comes with its reasons, worst first. Tapping a job opens the details (detail()).
// Everything is read live from the daily updates, the schedule, change orders, follow-ups, emails,
// safety reports, permits and the weekly client reports.
const { query } = require('../db');

const TZ = 'America/Chicago';
const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (day) => new Date(day + 'T12:00:00Z').getUTCDay();
const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000);
const clock = (now) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, mins: +p.hour * 60 + +p.minute }; };
const lastWorkdays = (day, n, includeToday) => { const out = []; let d = includeToday ? day : addDays(day, -1); while (out.length < n) { if (weekday(d) % 6) out.push(d); d = addDays(d, -1); } return out; };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// The thresholds (days), in one place so they're easy to change.
const RULES = {
  contactYellow: 7, contactRed: 14, // days since the last contact with the client
  coWaitYellow: 3, coWaitRed: 10, // days a change order has waited for the client's signature
  missedYellow: 1, missedRed: 2, // daily updates missed in the last 5 working days
  issueOldDays: 7, // an open issue this old is urgent
  safetyDays: 7 // safety reports this recent show
};

async function rows(sql, args) { return (await query(sql, args)).rows; }

// Everything about the active jobs, in a few queries (not one per job).
async function gather(tenantId, now) {
  const { day, mins } = clock(now);
  const jobs = await rows(`SELECT d.id, d.title, d.stage, d.value, c.name AS client, d.pm_user_id, COALESCE(pm.name, pm.email) AS pm, p.address
    FROM crm_deals d LEFT JOIN crm_contacts c ON c.id = d.contact_id LEFT JOIN users pm ON pm.id = d.pm_user_id LEFT JOIN crm_properties p ON p.id = d.property_id
    WHERE d.tenant_id = $1 AND d.stage IN ('signed', 'production') ORDER BY d.title`, [tenantId]);
  const ids = jobs.map(j => j.id);
  if (!ids.length) return { day, mins, jobs: [] };
  const by = (list) => { const m = new Map(); for (const r of list) { if (!m.has(r.deal_id)) m.set(r.deal_id, []); m.get(r.deal_id).push(r); } return m; };
  const recentDays = lastWorkdays(day, 5, mins >= 17 * 60);
  const [updates, latest, sched, cos, coSessions, issues, emails, talked, safety, permits, reports, approvals] = await Promise.all([
    rows(`SELECT deal_id, day, status FROM crm_job_updates WHERE deal_id = ANY($1) AND day = ANY($2::date[])`, [ids, recentDays.concat(day)]),
    rows(`SELECT DISTINCT ON (deal_id) deal_id, day, completed_at, answers->'ahead_behind' AS ab, summary->>'headline' AS headline, COALESCE(array_length(photo_file_ids, 1), 0) AS photos
      FROM crm_job_updates WHERE deal_id = ANY($1) AND status = 'done' ORDER BY deal_id, day DESC, completed_at DESC`, [ids]),
    rows(`SELECT deal_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'done')::int AS done, MIN(start_date) AS starts, MAX(COALESCE(end_date, start_date)) AS finish,
        COUNT(*) FILTER (WHERE status <> 'done' AND COALESCE(end_date, start_date) < $2::date)::int AS overdue,
        (ARRAY_AGG(title ORDER BY COALESCE(end_date, start_date)) FILTER (WHERE status <> 'done' AND COALESCE(end_date, start_date) < $2::date))[1:3] AS overdue_titles,
        (ARRAY_AGG(title ORDER BY start_date) FILTER (WHERE status = 'doing' OR (status <> 'done' AND start_date <= $2::date AND COALESCE(end_date, start_date) >= $2::date)))[1:2] AS now
      FROM crm_job_items WHERE deal_id = ANY($1) GROUP BY deal_id`, [ids, day]),
    rows(`SELECT deal_id, id, number, title, status, amount, sent_at, work_started_at, created_at FROM crm_change_orders WHERE deal_id = ANY($1) AND status IN ('draft', 'sent') ORDER BY number`, [ids]).catch(() => []),
    rows(`SELECT deal_id, id, title, status, created_at FROM crm_co_sessions WHERE deal_id = ANY($1) AND status IN ('talking', 'priced')`, [ids]).catch(() => []),
    rows(`SELECT deal_id, id, kind, text, plan, due_day, created_at FROM crm_job_followups WHERE deal_id = ANY($1) AND status = 'open' AND kind = 'issue' ORDER BY created_at`, [ids]),
    rows(`SELECT DISTINCT ON (deal_id, direction) deal_id, direction, sent_at, subject FROM crm_emails WHERE deal_id = ANY($1) AND party = 'client' AND NOT COALESCE(history, false) ORDER BY deal_id, direction, sent_at DESC`, [ids]).catch(() => []),
    rows(`SELECT DISTINCT ON (deal_id) deal_id, day, answers->'client'->>'about' AS about FROM crm_job_updates WHERE deal_id = ANY($1) AND status = 'done' AND answers->'client'->>'talked' = 'true' ORDER BY deal_id, day DESC`, [ids]),
    rows(`SELECT deal_id, id, kind, what, day FROM crm_safety_incidents WHERE deal_id = ANY($1) AND day >= $2::date - ${RULES.safetyDays} ORDER BY day DESC`, [ids, day]).catch(() => []),
    rows(`SELECT deal_id, title, x->>'name' AS name, x->>'date' AS date, x->>'note' AS note FROM crm_permits, jsonb_array_elements(CASE WHEN jsonb_typeof(inspections) = 'array' THEN inspections ELSE '[]' END) x
      WHERE deal_id = ANY($1) AND x->>'status' = 'failed'`, [ids]).catch(() => []),
    rows(`SELECT r.deal_id, r.week_end, r.status, r.created_at, r.pm_user_id, a.decided_by FROM crm_client_reports r LEFT JOIN crm_approvals a ON a.id = r.approval_id WHERE r.deal_id = ANY($1) AND r.week_end >= $2::date - 14`, [ids, day]).catch(() => []),
    rows(`SELECT deal_id, title, created_at FROM crm_approvals WHERE deal_id = ANY($1) AND status = 'pending' AND kind = 'email' AND title LIKE 'Delay notice:%'`, [ids]).catch(() => [])
  ]);
  // Unanswered client emails: the last one in a thread is from the client, over a day old.
  const unanswered = await rows(`SELECT e.deal_id, e.subject, e.sent_at FROM crm_emails e WHERE e.deal_id = ANY($1) AND e.direction = 'in' AND e.party = 'client' AND NOT COALESCE(e.history, false)
      AND e.sent_at < $2::timestamptz - interval '24 hours' AND e.sent_at > $2::timestamptz - interval '21 days'
      AND NOT EXISTS (SELECT 1 FROM crm_emails o WHERE o.tenant_id = e.tenant_id AND o.thread_id = e.thread_id AND o.direction = 'out' AND o.sent_at > e.sent_at) ORDER BY e.sent_at`, [ids, now]).catch(() => []);
  const draws = await rows(`SELECT deal_id, number, title, amount, created_at FROM crm_draw_requests WHERE deal_id = ANY($1) AND status = 'pending'`, [ids]).catch(() => []);
  const surveys = await rows(`SELECT DISTINCT ON (deal_id) deal_id, punctuality, communication, quality, issues, answered_at FROM crm_client_surveys WHERE deal_id = ANY($1) AND answered_at > now() - interval '45 days' ORDER BY deal_id, answered_at DESC`, [ids]).catch(() => []);
  return { day, mins, recentDays, jobs, draws: by(draws), surveys: by(surveys), updates: by(updates), latest: new Map(latest.map(r => [r.deal_id, r])), sched: new Map(sched.map(r => [r.deal_id, r])), cos: by(cos), coSessions: by(coSessions),
    issues: by(issues), emails: by(emails), talked: new Map(talked.map(r => [r.deal_id, r])), safety: by(safety), permits: by(permits), reports: by(reports), approvals: by(approvals), unanswered: by(unanswered) };
}

// One job: its numbers, its reasons and its light.
function judge(j, g, now) {
  const { day, mins } = g;
  const reasons = [];
  const add = (level, text, key) => reasons.push({ level, text, key });
  const L = g.latest.get(j.id), S = g.sched.get(j.id) || {};
  // Schedule: what the PM said last (within 7 days), else the schedule itself.
  const ab = (L && L.ab) || {};
  const fresh = L && daysBetween(ymd(L.day), day) <= 7;
  let schedule = { status: 'unknown', text: 'No word yet' };
  if (fresh && ab.status === 'behind') {
    const lost = parseInt(ab.days_lost, 10);
    const cant = ab.can_make_up === false || /^(no|false)$/i.test(String(ab.can_make_up));
    schedule = { status: 'behind', days: Number.isFinite(lost) ? lost : null, canMakeUp: !cant, newFinish: ab.new_finish || null, why: ab.why || null,
      text: `Behind${Number.isFinite(lost) ? ` ${plural(lost, 'day')}` : ''}${cant ? ', can’t make it up' : ', making it up'}` };
    add(cant ? 'red' : 'yellow', `${schedule.text}${ab.why ? ` (${String(ab.why).slice(0, 80)})` : ''}`, 'schedule');
  } else if (fresh && ab.status === 'ahead') schedule = { status: 'ahead', text: 'Ahead of schedule' };
  else if (fresh && ab.status) schedule = { status: 'on_time', text: 'On schedule' };
  if (S.overdue && schedule.status !== 'behind') {
    schedule = { status: 'behind', text: `${plural(S.overdue, 'item')} past due on the schedule` };
    add('yellow', `${schedule.text}: ${(S.overdue_titles || []).join(', ')}`, 'schedule');
  } else if (schedule.status === 'unknown' && S.total) schedule = { status: 'on_time', text: 'On schedule (no update yet)' };
  for (const a of g.approvals.get(j.id) || []) add('yellow', `A delay notice to the client is waiting for the PM’s approval`, 'schedule');

  // Daily updates: missed in the last 5 working days; today's not in yet after 5pm.
  const ups = g.updates.get(j.id) || [];
  const missedDays = ups.filter(u => g.recentDays.includes(ymd(u.day)) && u.status !== 'done' && (ymd(u.day) !== day || mins >= 17 * 60)).map(u => ymd(u.day));
  const todayUp = ups.find(u => ymd(u.day) === day);
  const reportsW = g.reports.get(j.id) || [];
  const weeklyMissed = reportsW.filter(r => (r.status === 'sent' || r.status === 'skipped') && r.decided_by && r.pm_user_id && r.decided_by !== r.pm_user_id).length
    + reportsW.filter(r => r.status === 'pending' && (ymd(r.week_end) < day || (ymd(r.week_end) === day && mins >= 17 * 60))).length;
  const weeklyWaiting = reportsW.find(r => r.status === 'pending');
  // Missed reports are a yellow, never a red: red is kept for money, safety, the client and failed inspections.
  if (missedDays.length >= RULES.missedRed) add('yellow', `${plural(missedDays.length, 'daily update')} missed this week`, 'reports');
  else if (missedDays.length >= RULES.missedYellow) add('yellow', `Daily update missed (${missedDays.map(d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })).join(', ')})`, 'reports');
  if (weeklyMissed) add('yellow', `Weekly client report not approved by the PM in time`, 'reports');
  else if (weeklyWaiting && weekday(day) === 5 && mins >= 16 * 60 + 30) add('yellow', `This week’s client report is waiting for the PM’s approval`, 'reports');
  if (!j.pm_user_id) add('yellow', 'No PM assigned: no daily updates are asked for', 'reports');

  // Change orders: waiting for the client; work started before the client signed.
  const cos = g.cos.get(j.id) || [];
  const waiting = cos.filter(c => c.status === 'sent');
  const drafts = cos.filter(c => c.status === 'draft').length + (g.coSessions.get(j.id) || []).length;
  for (const c of waiting) {
    const d = c.sent_at ? daysBetween(clock(new Date(c.sent_at)).day, day) : 0;
    if (c.work_started_at) add('red', `Work started on change order #${c.number} before the client signed`, 'cos');
    else if (d >= RULES.coWaitRed) add('red', `Change order #${c.number} unsigned for ${d} days`, 'cos');
    else if (d >= RULES.coWaitYellow) add('yellow', `Change order #${c.number} waiting ${d} days for the client`, 'cos');
  }

  // The client's last survey (45 days): low scores or an issue.
  for (const s of g.surveys.get(j.id) || []) {
    const sc = [s.punctuality, s.communication, s.quality].map(Number), a = Math.round(10 * sc.reduce((x, y) => x + y, 0) / 3) / 10;
    const low = ['punctuality', 'communication', 'quality'].filter((k, i) => sc[i] <= 2);
    if (a < 2.5 || sc.includes(1)) add('red', `The client’s survey: ${a} out of 5${low.length ? ` (low on ${low.join(', ')})` : ''}`, 'client');
    else if (low.length || (s.issues && String(s.issues).trim())) add('yellow', `The client’s survey: ${low.length ? `low on ${low.join(', ')}` : `${a} out of 5`}${s.issues ? `; they wrote: “${String(s.issues).slice(0, 80)}”` : ''}`, 'client');
  }
  // Draw requests waiting for the PM's OK over a day.
  for (const d of g.draws.get(j.id) || []) if (now - new Date(d.created_at) > 86400000) add('yellow', `Draw request #${d.number} (${d.title}) waiting ${Math.floor((now - new Date(d.created_at)) / 86400000)} day${now - new Date(d.created_at) >= 2 * 86400000 ? 's' : ''} for the PM’s OK`, 'cos');
  // Issues: open ones; old ones; safety; failed inspections.
  const issues = g.issues.get(j.id) || [];
  const old = issues.filter(i => daysBetween(clock(new Date(i.created_at)).day, day) >= RULES.issueOldDays);
  const noPlan = issues.filter(i => !i.plan).length;
  const planNote = !noPlan ? '' : noPlan === issues.length ? ' (no plan yet)' : ` (${noPlan} with no plan yet)`;
  if (old.length) add('red', `${plural(old.length, 'issue')} open over a week: ${String(old[0].text).slice(0, 70)}${planNote}`, 'issues');
  else if (issues.length) add('yellow', `${plural(issues.length, 'open issue')}: ${String(issues[0].text).slice(0, 70)}${planNote}`, 'issues');
  for (const s of g.safety.get(j.id) || []) add(s.kind === 'near_miss' ? 'yellow' : 'red', `${s.kind === 'injury' ? 'Injury' : s.kind === 'property_damage' ? 'Property damage' : 'Near miss'} ${daysBetween(ymd(s.day), day) === 0 ? 'today' : `on ${new Date(ymd(s.day) + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}`}: ${String(s.what).slice(0, 60)}`, 'issues');
  for (const p of g.permits.get(j.id) || []) add('red', `Failed inspection: ${p.name}${p.date ? ` (re-inspection ${p.date})` : ''}`, 'issues');

  // The client: last contact (email either way, or the PM talked with them); unanswered emails.
  const em = g.emails.get(j.id) || [];
  const t = g.talked.get(j.id);
  const contacts = [...em.map(e => ({ at: clock(new Date(e.sent_at)).day, how: e.direction === 'out' ? 'Email to the client' : 'Email from the client', what: e.subject })), ...(t ? [{ at: ymd(t.day), how: 'PM talked with the client', what: t.about }] : [])]
    .sort((a, b) => (a.at < b.at ? 1 : -1));
  const last = contacts[0] || null;
  const since = last ? daysBetween(last.at, day) : null;
  if (j.stage === 'production') {
    if (since == null) add('yellow', 'No contact with the client on record', 'client');
    else if (since >= RULES.contactRed) add('red', `No contact with the client in ${since} days`, 'client');
    else if (since >= RULES.contactYellow) add('yellow', `No contact with the client in ${since} days`, 'client');
  }
  const un = g.unanswered.get(j.id) || [];
  if (un.length) add('red', `Client email unanswered for ${Math.floor((now - new Date(un[0].sent_at)) / 86400000)} days: “${String(un[0].subject || '').slice(0, 60)}”`, 'client');

  const order = { red: 0, yellow: 1 };
  reasons.sort((a, b) => order[a.level] - order[b.level]);
  const light = reasons.some(r => r.level === 'red') ? 'red' : reasons.length ? 'yellow' : 'green';
  return {
    id: j.id, title: j.title, clientName: j.client, stage: j.stage, pm: j.pm || null, pmUserId: j.pm_user_id || null, address: j.address || null,
    light, reasons,
    schedule: { ...schedule, percent: S.total ? Math.round(100 * S.done / S.total) : null, finish: S.finish ? ymd(S.finish) : null, now: S.now || [] },
    changeOrders: { waiting: waiting.length, drafts, oldestDays: waiting.length ? Math.max(...waiting.map(c => (c.sent_at ? daysBetween(clock(new Date(c.sent_at)).day, day) : 0))) : null },
    reports: { missedDaily: missedDays.length, missedWeekly: weeklyMissed, today: todayUp ? todayUp.status : null, lastUpdate: L ? ymd(L.day) : null, headline: L ? L.headline : null },
    issues: { open: issues.length, safety: (g.safety.get(j.id) || []).length, failedInspections: (g.permits.get(j.id) || []).length },
    client: { last, daysSince: since, unanswered: un.length }
  };
}

async function board(tenantId, { now = new Date() } = {}) {
  const g = await gather(tenantId, now);
  const jobs = g.jobs.map(j => judge(j, g, now));
  const rank = { red: 0, yellow: 1, green: 2 };
  jobs.sort((a, b) => rank[a.light] - rank[b.light] || (a.stage === b.stage ? 0 : a.stage === 'production' ? -1 : 1) || String(a.title).localeCompare(String(b.title)));
  const count = (l) => jobs.filter(j => j.light === l).length;
  return { day: g.day, counts: { red: count('red'), yellow: count('yellow'), green: count('green'), total: jobs.length }, jobs };
}

// Tapping a job: the specifics behind each number.
async function detail(tenantId, dealId, { now = new Date() } = {}) {
  const b = await board(tenantId, { now });
  const job = b.jobs.find(j => j.id === dealId);
  if (!job) { const e = new Error('That job isn’t active.'); e.status = 404; throw e; }
  const [updates, cos, issues, commitments, emails, safety, inspections, schedule] = await Promise.all([
    rows(`SELECT day, status, summary->>'headline' AS headline, answers->'ahead_behind'->>'status' AS ab, COALESCE(array_length(photo_file_ids, 1), 0) AS photos, completed_at FROM crm_job_updates WHERE deal_id = $1 ORDER BY day DESC LIMIT 7`, [dealId]),
    rows(`SELECT number, title, status, amount, sent_at, work_started_at FROM crm_change_orders WHERE deal_id = $1 AND status IN ('draft', 'sent', 'approved', 'declined') ORDER BY number DESC LIMIT 10`, [dealId]),
    rows(`SELECT text, plan, created_at FROM crm_job_followups WHERE deal_id = $1 AND status = 'open' AND kind = 'issue' ORDER BY created_at`, [dealId]),
    rows(`SELECT kind, text, due_day FROM crm_job_followups WHERE deal_id = $1 AND status = 'open' AND kind IN ('commitment', 'promise') ORDER BY due_day NULLS LAST LIMIT 10`, [dealId]),
    rows(`SELECT direction, subject, sent_at FROM crm_emails WHERE deal_id = $1 AND party = 'client' AND NOT COALESCE(history, false) ORDER BY sent_at DESC LIMIT 5`, [dealId]).catch(() => []),
    rows(`SELECT kind, what, day FROM crm_safety_incidents WHERE deal_id = $1 ORDER BY day DESC LIMIT 5`, [dealId]).catch(() => []),
    rows(`SELECT p.title AS permit, x->>'name' AS name, x->>'status' AS status, x->>'date' AS date FROM crm_permits p, jsonb_array_elements(CASE WHEN jsonb_typeof(p.inspections) = 'array' THEN p.inspections ELSE '[]' END) x
      WHERE p.deal_id = $1 AND x->>'status' IN ('due', 'scheduled', 'failed') ORDER BY x->>'date' NULLS LAST`, [dealId]).catch(() => []),
    rows(`SELECT title, start_date, end_date, status FROM crm_job_items WHERE deal_id = $1 AND status <> 'done' AND start_date <= $2::date + 14 ORDER BY start_date LIMIT 8`, [dealId, b.day])
  ]);
  const d = (x) => (x ? ymd(x instanceof Date ? clock(x).day : x) : null);
  return { job, updates: updates.map(u => ({ ...u, day: ymd(u.day) })), changeOrders: cos.map(c => ({ ...c, sent_at: d(c.sent_at), amount: c.amount != null ? Number(c.amount) : null, workStarted: !!c.work_started_at })),
    issues: issues.map(i => ({ text: i.text, plan: i.plan, since: d(i.created_at) })), commitments: commitments.map(c => ({ ...c, due_day: c.due_day ? ymd(c.due_day) : null })),
    emails: emails.map(e => ({ ...e, sent_at: d(e.sent_at) })), safety: safety.map(s => ({ ...s, day: ymd(s.day) })), inspections,
    schedule: schedule.map(s => ({ title: s.title, start: ymd(s.start_date), end: ymd(s.end_date || s.start_date), status: s.status })) };
}

module.exports = { RULES, board, detail, judge };
