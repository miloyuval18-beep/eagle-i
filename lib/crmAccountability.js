// Phase 7: accountability. Every hour the PM ledger (crm_pm_ledger) is brought up to date from the
// source records, one row per thing a PM was expected to do and how it went. Rows are only added or
// updated (a missed daily update that comes in later becomes late), never removed, and they keep the
// PM's and job's names, so the history lasts even if a job or person is deleted.
//
// What's kept (the quarterly grade will be worked out from these later; nothing here grades):
//  - daily_update: each job's 3pm update. Due 5pm that day: on_time, late (minutes past 5pm),
//    missed, not_asked (the PM was never sent the link). Detail: ended early, photos, problems,
//    things Samantha was told.
//  - weekly_report: each Friday client report. Due 4:30pm: on_time (the PM approved before the
//    reminder), late (after it; minutes), missed (Samantha or someone else sent it, or nobody did),
//    skipped (the PM chose not to send it).
//  - client_contact: from each daily update: talked with the client that day or not, concerns,
//    whether they asked if the client has questions, promises made, last contact.
//  - client_reply: each email from a client. Answered within a day: on_time; later: late (minutes);
//    no answer after a day: missed.
//  - client_email_out: each email sent to a client (contact made).
//  - commitment: each thing promised by a date (to the client or in a daily update): kept on time,
//    late (days), or missed (still open after its date).
//  - issue: each problem reported in a daily update: resolved (days open) or still open.
//  - approval: each item waiting for the PM's OK: on_time (before the reminder), late (after the
//    reminder), escalated (the backup was told); minutes to decide.
//  - gantt_chart: each Monday request for Gantt charts: on_time (by Tuesday 5pm), late, missed.
//  - co_work_unsigned: work started on a change order before the client signed it.
//  - client_survey: each survey sent to the PM's client (lib/crmSurveys.js): happy (average 4 or more),
//    ok (3 to 4), unhappy (under 3), no_answer (unanswered after 14 days); the scores and any issues.
const { query } = require('../db');

const TZ = 'America/Chicago';
const LOOKBACK_DAYS = 45; // each hourly run re-reads this far back (outcomes can still change)
const REPLY_MINUTES = 24 * 60;

const UPSERT = `ON CONFLICT (tenant_id, kind, ref) DO UPDATE SET user_id = EXCLUDED.user_id, user_name = COALESCE(EXCLUDED.user_name, crm_pm_ledger.user_name),
  deal_id = EXCLUDED.deal_id, job_title = COALESCE(EXCLUDED.job_title, crm_pm_ledger.job_title), day = EXCLUDED.day, due_at = EXCLUDED.due_at, done_at = EXCLUDED.done_at,
  outcome = EXCLUDED.outcome, minutes_late = EXCLUDED.minutes_late, detail = EXCLUDED.detail, updated_at = now()
  WHERE (crm_pm_ledger.outcome, crm_pm_ledger.done_at, crm_pm_ledger.minutes_late, crm_pm_ledger.detail, crm_pm_ledger.user_id) IS DISTINCT FROM (EXCLUDED.outcome, EXCLUDED.done_at, EXCLUDED.minutes_late, EXCLUDED.detail, EXCLUDED.user_id)`;
const COLS = `INSERT INTO crm_pm_ledger (tenant_id, user_id, user_name, deal_id, job_title, kind, ref, day, due_at, done_at, outcome, minutes_late, detail)`;
const mins = (a, b) => `CEIL(EXTRACT(EPOCH FROM (${a} - ${b})) / 60)::int`;
const local = (col) => `(${col} AT TIME ZONE '${TZ}')::date`;

// Each source: one INSERT … SELECT. $1 = from (date), $2 = now, $3 = one company (or null).
const SOURCES = {
  daily_update: `${COLS}
    SELECT j.tenant_id, j.user_id, COALESCE(u.name, u.email), j.deal_id, d.title, 'daily_update', j.id::text, j.day, x.due, j.completed_at,
      CASE WHEN j.status = 'done' AND j.completed_at <= x.due THEN 'on_time' WHEN j.status = 'done' THEN 'late' WHEN j.sent_at IS NULL THEN 'not_asked' WHEN $2::timestamptz > x.due THEN 'missed' ELSE 'pending' END,
      CASE WHEN j.status = 'done' AND j.completed_at > x.due THEN ${mins('j.completed_at', 'x.due')} END,
      jsonb_strip_nulls(jsonb_build_object('status', j.status, 'opened', j.started_at IS NOT NULL OR j.status IN ('started', 'done'), 'ended_early', (j.summary->>'headline') = 'Update ended early.', 'photos', cardinality(j.photo_file_ids),
        'problems', jsonb_array_length(COALESCE(j.summary->'issues', '[]')), 'samantha_told', jsonb_array_length(COALESCE(j.actions->'samantha', '[]')), 'headline', j.summary->>'headline',
        'sections', (SELECT COUNT(*) FROM jsonb_object_keys(COALESCE(j.answers, '{}'::jsonb))), 'next_week_plan', j.answers ? 'next_week'))
    FROM crm_job_updates j JOIN crm_deals d ON d.id = j.deal_id JOIN users u ON u.id = j.user_id
      CROSS JOIN LATERAL (SELECT ((j.day + time '17:00') AT TIME ZONE '${TZ}') AS due) x
    WHERE j.day >= $1 AND ($3::uuid IS NULL OR j.tenant_id = $3::uuid)`,

  client_contact: `${COLS}
    SELECT j.tenant_id, j.user_id, COALESCE(u.name, u.email), j.deal_id, d.title, 'client_contact', j.id::text, j.day, NULL, j.completed_at,
      CASE WHEN (j.answers->'client'->>'talked')::boolean IS TRUE THEN 'talked' WHEN (j.answers->'client'->>'talked')::boolean IS FALSE THEN 'no_talk' ELSE 'not_asked' END, NULL,
      jsonb_strip_nulls(jsonb_build_object('about', j.answers->'client'->>'about', 'concerns', jsonb_array_length(CASE WHEN jsonb_typeof(j.answers->'client'->'concerns') = 'array' THEN j.answers->'client'->'concerns' ELSE '[]' END),
        'happy', j.answers->'client'->'happy', 'asked_questions', j.answers->'client'->'asked_questions', 'promises', jsonb_array_length(CASE WHEN jsonb_typeof(j.answers->'client'->'promises') = 'array' THEN j.answers->'client'->'promises' ELSE '[]' END),
        'last_talk', j.answers->'client'->>'last_talk'))
    FROM crm_job_updates j JOIN crm_deals d ON d.id = j.deal_id JOIN users u ON u.id = j.user_id
    WHERE j.status = 'done' AND j.day >= $1 AND $2::timestamptz IS NOT NULL AND ($3::uuid IS NULL OR j.tenant_id = $3::uuid)`,

  weekly_report: `${COLS}
    SELECT w.tenant_id, w.pm_user_id, COALESCE(u.name, u.email), w.deal_id, d.title, 'weekly_report', w.id::text, w.week_end, x.due, COALESCE(w.sent_at, a.decided_at),
      CASE WHEN w.status = 'skipped' AND a.decided_by = w.pm_user_id THEN 'skipped'
           WHEN w.status IN ('sent', 'skipped') AND a.decided_by IS DISTINCT FROM w.pm_user_id THEN 'missed'
           WHEN w.status = 'sent' AND a.decided_at <= x.due THEN 'on_time' WHEN w.status = 'sent' THEN 'late'
           WHEN $2::timestamptz > ((w.week_end + time '21:00') AT TIME ZONE '${TZ}') THEN 'missed' ELSE 'pending' END,
      CASE WHEN a.decided_at > x.due THEN ${mins('a.decided_at', 'x.due')} END,
      jsonb_strip_nulls(jsonb_build_object('status', w.status, 'reminded', w.reminded_at IS NOT NULL, 'samantha_told', w.escalated_at IS NOT NULL, 'decided_by', COALESCE(du.name, du.email),
        'note_changed', (w.summary->>'edited')::boolean, 'sent_to_client', w.sent_to IS NOT NULL, 'friday_update_in', (w.facts->>'fridayIn')::boolean))
    FROM crm_client_reports w JOIN crm_deals d ON d.id = w.deal_id LEFT JOIN users u ON u.id = w.pm_user_id
      LEFT JOIN crm_approvals a ON a.id = w.approval_id LEFT JOIN users du ON du.id = a.decided_by
      CROSS JOIN LATERAL (SELECT ((w.week_end + time '16:30') AT TIME ZONE '${TZ}') AS due) x
    WHERE w.week_end >= $1 AND ($3::uuid IS NULL OR w.tenant_id = $3::uuid)`,

  client_reply: `${COLS}
    SELECT e.tenant_id, d.pm_user_id, COALESCE(u.name, u.email), e.deal_id, d.title, 'client_reply', e.id::text, ${local('e.sent_at')}, e.sent_at + interval '${REPLY_MINUTES} minutes', r.sent_at,
      CASE WHEN r.sent_at IS NOT NULL AND r.sent_at <= e.sent_at + interval '${REPLY_MINUTES} minutes' THEN 'on_time' WHEN r.sent_at IS NOT NULL THEN 'late'
           WHEN $2::timestamptz > e.sent_at + interval '${REPLY_MINUTES} minutes' THEN 'missed' ELSE 'pending' END,
      CASE WHEN r.sent_at IS NOT NULL THEN ${mins('r.sent_at', 'e.sent_at')} END,
      jsonb_strip_nulls(jsonb_build_object('subject', LEFT(e.subject, 200), 'from', e.other_email, 'replied_by', COALESCE(ru.name, ru.email), 'minutes_is', 'minutes to reply'))
    FROM crm_emails e JOIN crm_deals d ON d.id = e.deal_id LEFT JOIN users u ON u.id = d.pm_user_id
      LEFT JOIN LATERAL (SELECT o.sent_at, o.user_id FROM crm_emails o WHERE o.tenant_id = e.tenant_id AND o.thread_id = e.thread_id AND o.direction = 'out' AND o.sent_at > e.sent_at ORDER BY o.sent_at LIMIT 1) r ON e.thread_id IS NOT NULL
      LEFT JOIN users ru ON ru.id = r.user_id
    WHERE e.direction = 'in' AND e.party = 'client' AND NOT COALESCE(e.history, false) AND e.sent_at >= $1 AND d.pm_user_id IS NOT NULL AND ($3::uuid IS NULL OR e.tenant_id = $3::uuid)`,

  client_email_out: `${COLS}
    SELECT e.tenant_id, COALESCE(e.user_id, d.pm_user_id), COALESCE(u.name, u.email), e.deal_id, d.title, 'client_email_out', e.id::text, ${local('e.sent_at')}, NULL, e.sent_at, 'sent', NULL,
      jsonb_strip_nulls(jsonb_build_object('subject', LEFT(e.subject, 200), 'to', e.other_email))
    FROM crm_emails e JOIN crm_deals d ON d.id = e.deal_id LEFT JOIN users u ON u.id = COALESCE(e.user_id, d.pm_user_id)
    WHERE e.direction = 'out' AND e.party = 'client' AND NOT COALESCE(e.history, false) AND e.sent_at >= $1 AND COALESCE(e.user_id, d.pm_user_id) IS NOT NULL AND $2::timestamptz IS NOT NULL AND ($3::uuid IS NULL OR e.tenant_id = $3::uuid)`,

  commitment: `${COLS}
    SELECT f.tenant_id, COALESCE(fu.user_id, d.pm_user_id), COALESCE(u.name, u.email), f.deal_id, d.title, 'commitment', f.id::text, f.due_day, ((f.due_day + time '23:59') AT TIME ZONE '${TZ}'), f.closed_at,
      CASE WHEN f.status = 'done' AND ${local('f.closed_at')} <= f.due_day THEN 'on_time' WHEN f.status = 'done' THEN 'late'
           WHEN ${local('$2::timestamptz')} > f.due_day THEN 'missed' ELSE 'pending' END,
      CASE WHEN f.status = 'done' AND ${local('f.closed_at')} > f.due_day THEN (${local('f.closed_at')} - f.due_day) * 1440 END,
      jsonb_strip_nulls(jsonb_build_object('type', f.kind, 'what', LEFT(f.text, 300), 'note', LEFT(f.note, 300), 'days_late', CASE WHEN f.status = 'done' AND ${local('f.closed_at')} > f.due_day THEN ${local('f.closed_at')} - f.due_day END))
    FROM crm_job_followups f JOIN crm_deals d ON d.id = f.deal_id LEFT JOIN crm_job_updates fu ON fu.id = f.from_update LEFT JOIN users u ON u.id = COALESCE(fu.user_id, d.pm_user_id)
    WHERE f.kind IN ('commitment', 'promise') AND f.due_day IS NOT NULL AND (f.due_day >= $1 OR f.status = 'open') AND COALESCE(fu.user_id, d.pm_user_id) IS NOT NULL AND ($3::uuid IS NULL OR f.tenant_id = $3::uuid)`,

  issue: `${COLS}
    SELECT f.tenant_id, COALESCE(fu.user_id, d.pm_user_id), COALESCE(u.name, u.email), f.deal_id, d.title, 'issue', f.id::text, ${local('f.created_at')}, NULL, f.closed_at,
      CASE WHEN f.status = 'done' THEN 'resolved' ELSE 'open' END, NULL,
      jsonb_strip_nulls(jsonb_build_object('what', LEFT(f.text, 300), 'plan', LEFT(f.plan, 300), 'had_plan', f.plan IS NOT NULL AND f.plan <> '',
        'days_open', COALESCE(${local('f.closed_at')}, ${local('$2::timestamptz')}) - ${local('f.created_at')}))
    FROM crm_job_followups f JOIN crm_deals d ON d.id = f.deal_id LEFT JOIN crm_job_updates fu ON fu.id = f.from_update LEFT JOIN users u ON u.id = COALESCE(fu.user_id, d.pm_user_id)
    WHERE f.kind = 'issue' AND (f.created_at >= $1 OR f.status = 'open') AND COALESCE(fu.user_id, d.pm_user_id) IS NOT NULL AND ($3::uuid IS NULL OR f.tenant_id = $3::uuid)`,

  approval: `${COLS}
    SELECT a.tenant_id, a.approver_user_id, COALESCE(u.name, u.email), a.deal_id, d.title, 'approval', a.id::text, ${local('a.created_at')}, a.reminded_at, a.decided_at,
      CASE WHEN a.escalated_at IS NOT NULL THEN 'escalated' WHEN a.status = 'pending' THEN 'pending' WHEN a.reminded_at IS NULL OR a.decided_at <= a.reminded_at THEN 'on_time' ELSE 'late' END,
      CASE WHEN a.decided_at IS NOT NULL THEN ${mins('a.decided_at', 'a.created_at')} END,
      jsonb_strip_nulls(jsonb_build_object('type', a.kind, 'what', LEFT(a.title, 200), 'status', a.status, 'decided_by', COALESCE(du.name, du.email), 'by_someone_else', a.decided_by IS NOT NULL AND a.decided_by <> a.approver_user_id, 'minutes_is', 'minutes to decide'))
    FROM crm_approvals a LEFT JOIN crm_deals d ON d.id = a.deal_id JOIN users u ON u.id = a.approver_user_id LEFT JOIN users du ON du.id = a.decided_by
    WHERE a.created_at >= $1 AND a.approver_user_id IS NOT NULL AND $2::timestamptz IS NOT NULL AND ($3::uuid IS NULL OR a.tenant_id = $3::uuid)`,

  gantt_chart: `${COLS}
    SELECT g.tenant_id, g.user_id, COALESCE(u.name, u.email), NULL, NULL, 'gantt_chart', g.id::text, g.week, x.due, g.received_at,
      CASE WHEN g.received_at IS NOT NULL AND g.received_at <= x.due THEN 'on_time' WHEN g.received_at IS NOT NULL THEN 'late' WHEN $2::timestamptz > x.due THEN 'missed' ELSE 'pending' END,
      CASE WHEN g.received_at > x.due THEN ${mins('g.received_at', 'x.due')} END,
      jsonb_build_object('files', g.files)
    FROM crm_gantt_requests g JOIN users u ON u.id = g.user_id
      CROSS JOIN LATERAL (SELECT (((g.week + 1) + time '17:00') AT TIME ZONE '${TZ}') AS due) x
    WHERE g.sent_at IS NOT NULL AND g.week >= $1 AND ($3::uuid IS NULL OR g.tenant_id = $3::uuid)`,

  co_work_unsigned: `${COLS}
    SELECT c.tenant_id, d.pm_user_id, COALESCE(u.name, u.email), c.deal_id, d.title, 'co_work_unsigned', c.id::text, ${local('c.work_started_at')}, NULL, c.work_started_at, 'flagged', NULL,
      jsonb_strip_nulls(jsonb_build_object('change_order', c.number, 'what', LEFT(c.title, 200), 'signed_later', c.status = 'approved'))
    FROM crm_change_orders c JOIN crm_deals d ON d.id = c.deal_id LEFT JOIN users u ON u.id = d.pm_user_id
    WHERE c.work_started_at IS NOT NULL AND c.work_started_at >= $1 AND d.pm_user_id IS NOT NULL AND $2::timestamptz IS NOT NULL AND ($3::uuid IS NULL OR c.tenant_id = $3::uuid)`,

  client_survey: `${COLS}
    SELECT s.tenant_id, COALESCE(s.pm_user_id, d.pm_user_id), COALESCE(u.name, u.email), s.deal_id, d.title, 'client_survey', s.id::text, ${local('s.sent_at')}, NULL, s.answered_at,
      CASE WHEN s.answered_at IS NOT NULL THEN CASE WHEN x.avg >= 4 THEN 'happy' WHEN x.avg >= 3 THEN 'ok' ELSE 'unhappy' END
        WHEN $2::timestamptz > s.sent_at + interval '14 days' THEN 'no_answer' ELSE 'pending' END, NULL,
      jsonb_strip_nulls(jsonb_build_object('punctuality', s.punctuality, 'communication', s.communication, 'quality', s.quality, 'average', x.avg, 'issues', LEFT(s.issues, 300)))
    FROM crm_client_surveys s JOIN crm_deals d ON d.id = s.deal_id LEFT JOIN users u ON u.id = COALESCE(s.pm_user_id, d.pm_user_id)
      CROSS JOIN LATERAL (SELECT ROUND((s.punctuality + s.communication + s.quality) / 3.0, 1) AS avg) x
    WHERE s.sent_at >= $1 AND ($3::uuid IS NULL OR s.tenant_id = $3::uuid)`
};
const KINDS = Object.keys(SOURCES);

// Brings the ledger up to date. The first run for a company reads everything; later runs the last LOOKBACK_DAYS.
async function sync({ now = new Date(), tenantId = null, all = false } = {}) {
  const first = all || !(await query(`SELECT 1 FROM crm_pm_ledger WHERE ($1::uuid IS NULL OR tenant_id = $1::uuid) LIMIT 1`, [tenantId])).rows.length;
  const from = first ? '2000-01-01' : new Date(now.getTime() - LOOKBACK_DAYS * 86400000).toISOString().slice(0, 10);
  const out = {};
  for (const k of KINDS) {
    try { out[k] = (await query(`${SOURCES[k]} ${UPSERT}`, [from, now, tenantId])).rowCount; } catch (e) { console.error('[crmAccountability]', k, e.message); out[k] = 'failed'; }
  }
  return out;
}

// The worker: once an hour.
async function processLedger({ now = new Date() } = {}) {
  const key = `pm_ledger:${now.toISOString().slice(0, 13)}`;
  if (!(await query(`INSERT INTO app_flags (key, value) VALUES ($1, '{}') ON CONFLICT (key) DO NOTHING RETURNING key`, [key])).rowCount) return null;
  return sync({ now });
}

// ---------- reading it back ----------
function quarterOf(q) {
  const m = /^(\d{4})-Q([1-4])$/.exec(String(q || ''));
  if (!m) return null;
  const y = +m[1], n = +m[2];
  return { from: `${y}-${String(3 * n - 2).padStart(2, '0')}-01`, to: n === 4 ? `${y + 1}-01-01` : `${y}-${String(3 * n + 1).padStart(2, '0')}-01`, label: `${y} Q${n}` };
}
function currentQuarter(now = new Date()) {
  const d = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(now);
  return `${d.slice(0, 4)}-Q${Math.floor((+d.slice(5, 7) - 1) / 3) + 1}`;
}

// Raw counts per PM for a period: no grade, just what happened.
async function scorecard({ tenantId, from, to }) {
  const rows = (await query(`SELECT user_id, MAX(user_name) AS name, kind, outcome, COUNT(*)::int AS n, ROUND(AVG(minutes_late))::int AS avg_minutes, MAX(minutes_late) AS max_minutes
    FROM crm_pm_ledger WHERE tenant_id = $1 AND day >= $2 AND day < $3 AND user_id IS NOT NULL GROUP BY user_id, kind, outcome ORDER BY MAX(user_name), kind, outcome`, [tenantId, from, to])).rows;
  const people = new Map();
  for (const r of rows) {
    if (!people.has(r.user_id)) people.set(r.user_id, { userId: r.user_id, name: r.name, kinds: {} });
    const p = people.get(r.user_id);
    const k = p.kinds[r.kind] || (p.kinds[r.kind] = { total: 0 });
    k[r.outcome] = r.n; k.total += r.n;
    if (r.avg_minutes != null) { k.minutes = k.minutes || {}; k.minutes[r.outcome] = { avg: r.avg_minutes, max: r.max_minutes }; }
  }
  // The few rates people ask for first (shares of what counted; pending ones left out).
  for (const p of people.values()) {
    const k = p.kinds, rate = (o, good, bad) => { const g = good.reduce((n, x) => n + ((o || {})[x] || 0), 0), b = bad.reduce((n, x) => n + ((o || {})[x] || 0), 0); return g + b ? Math.round(100 * g / (g + b)) : null; };
    p.rates = {
      dailyUpdatesOnTime: rate(k.daily_update, ['on_time'], ['late', 'missed']),
      dailyUpdatesIn: rate(k.daily_update, ['on_time', 'late'], ['missed']),
      weeklyReportsOnTime: rate(k.weekly_report, ['on_time'], ['late', 'missed']),
      talkedWithClient: rate(k.client_contact, ['talked'], ['no_talk']),
      clientEmailsAnsweredInADay: rate(k.client_reply, ['on_time'], ['late', 'missed']),
      commitmentsKept: rate(k.commitment, ['on_time'], ['late', 'missed']),
      approvalsBeforeReminder: rate(k.approval, ['on_time'], ['late', 'escalated']),
      ganttChartsOnTime: rate(k.gantt_chart, ['on_time'], ['late', 'missed']),
      clientsHappy: rate(k.client_survey, ['happy'], ['ok', 'unhappy'])
    };
  }
  return { from, to, people: [...people.values()] };
}

async function rowsFor({ tenantId, from, to, userId = null, kind = null, limit = 20000 }) {
  return (await query(`SELECT day, user_name, job_title, kind, outcome, due_at, done_at, minutes_late, detail, ref FROM crm_pm_ledger
    WHERE tenant_id = $1 AND day >= $2 AND day < $3 AND ($4::uuid IS NULL OR user_id = $4::uuid) AND ($5::text IS NULL OR kind = $5) ORDER BY day, user_name, kind LIMIT $6`, [tenantId, from, to, userId, kind, limit])).rows;
}
function toCsv(rows) {
  const q = (v) => { const s = v == null ? '' : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ['day', 'pm', 'job', 'kind', 'outcome', 'due_at', 'done_at', 'minutes', 'detail', 'ref'];
  return [head.join(','), ...rows.map(r => [String(r.day instanceof Date ? r.day.toISOString().slice(0, 10) : r.day).slice(0, 10), r.user_name, r.job_title, r.kind, r.outcome, r.due_at, r.done_at, r.minutes_late, r.detail, r.ref].map(q).join(','))].join('\n');
}

module.exports = { KINDS, LOOKBACK_DAYS, sync, processLedger, quarterOf, currentQuarter, scorecard, rowsFor, toCsv };
