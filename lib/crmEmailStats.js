// How often each PM talks to each client (phase 1, email tracking; the PM scoring later builds on it).
// From the emails kept and sorted (lib/crmGoogle.js, lib/crmEmailSort.js): for every job, the
// emails between the team and the client, who on the team wrote them, how fast client emails get
// an answer, and how long it's been since the client last heard from the PM.
const { query } = require('../db');

const ACTIVE = ['signed', 'production'];
const DAY = 86400000;

async function load(tenantId) {
  const deals = (await query(
    `SELECT d.id, d.title, d.stage, d.pm_user_id, d.owner_user_id, c.name AS client, COALESCE(pu.name, pu.email) AS pm_name
     FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id LEFT JOIN users pu ON pu.id = d.pm_user_id WHERE d.tenant_id = $1`, [tenantId])).rows;
  const emails = (await query(
    `SELECT deal_id, direction, user_id, sent_at, thread_id FROM crm_emails WHERE tenant_id = $1 AND party = 'client' AND deal_id IS NOT NULL AND sent_at > now() - interval '400 days' ORDER BY sent_at`, [tenantId])).rows;
  const users = (await query(`SELECT id, COALESCE(name, email) AS name, role FROM users WHERE tenant_id = $1 AND disabled_at IS NULL AND app IN ('crm', 'both') AND NOT checkin_excluded`, [tenantId])).rows;
  return { deals, emails, users };
}

// One job's numbers for a period. `pm`: whose emails count as the PM's (the job's PM by default).
function jobNumbers(deal, list, { days, now, pmId }) {
  const since = now - days * DAY;
  const inPeriod = list.filter(e => new Date(e.sent_at) >= since);
  const fromPm = (e) => e.direction === 'out' && pmId && e.user_id === pmId;
  const lastPm = [...list].reverse().find(fromPm);
  const lastTeam = [...list].reverse().find(e => e.direction === 'out');
  const lastClient = [...list].reverse().find(e => e.direction === 'in');
  // Each client email: how long until the team answered (the next email from the team on the job).
  const replies = [];
  let unanswered = 0;
  list.forEach((e, i) => {
    if (e.direction !== 'in' || new Date(e.sent_at) < since) return;
    const next = list.slice(i + 1).find(x => x.direction === 'out');
    if (next) replies.push({ hours: (new Date(next.sent_at) - new Date(e.sent_at)) / 3600000, byPm: fromPm(next) });
    else unanswered++;
  });
  const avg = (a) => a.length ? Math.round(a.reduce((n, x) => n + x, 0) / a.length * 10) / 10 : null;
  return {
    dealId: deal.id, job: deal.title, client: deal.client, stage: deal.stage, active: ACTIVE.includes(deal.stage), pmId: deal.pm_user_id, pm: deal.pm_name,
    sentByPm: inPeriod.filter(fromPm).length, sentByTeam: inPeriod.filter(e => e.direction === 'out').length, received: inPeriod.filter(e => e.direction === 'in').length,
    perWeekByPm: Math.round(inPeriod.filter(fromPm).length / (days / 7) * 10) / 10,
    lastPmEmail: lastPm ? lastPm.sent_at : null, lastTeamEmail: lastTeam ? lastTeam.sent_at : null, lastClientEmail: lastClient ? lastClient.sent_at : null,
    daysSincePm: lastPm ? Math.floor((now - new Date(lastPm.sent_at)) / DAY) : null,
    daysSinceTeam: lastTeam ? Math.floor((now - new Date(lastTeam.sent_at)) / DAY) : null,
    avgReplyHours: avg(replies.map(r => r.hours)), unanswered
  };
}

// The whole picture: every job with emails or underway, and each PM's totals.
async function overview(tenantId, { days = 30, now = new Date() } = {}) {
  const d = Math.min(Math.max(+days || 30, 7), 365);
  const { deals, emails, users } = await load(tenantId);
  const byDeal = new Map();
  for (const e of emails) { if (!byDeal.has(e.deal_id)) byDeal.set(e.deal_id, []); byDeal.get(e.deal_id).push(e); }
  const jobs = deals.filter(x => byDeal.has(x.id) || ACTIVE.includes(x.stage))
    .map(x => jobNumbers(x, byDeal.get(x.id) || [], { days: d, now, pmId: x.pm_user_id }))
    .sort((a, b) => (b.active - a.active) || ((b.daysSinceTeam ?? 9999) - (a.daysSinceTeam ?? 9999)));
  // PMs: everyone with the role, plus anyone set as PM on a job.
  const pmIds = new Set([...users.filter(u => u.role === 'project_manager').map(u => u.id), ...deals.map(x => x.pm_user_id).filter(Boolean)]);
  const pms = [...pmIds].map(id => {
    const u = users.find(x => x.id === id);
    if (!u) return null;
    const theirs = jobs.filter(j => j.pmId === id);
    // Every client they emailed in the period, on any job (not only the ones they're PM of).
    const since = now - d * DAY;
    const sentAll = emails.filter(e => e.direction === 'out' && e.user_id === id && new Date(e.sent_at) >= since);
    const clients = new Set(sentAll.map(e => e.deal_id));
    const replyTimes = theirs.map(j => j.avgReplyHours).filter(x => x != null);
    return {
      id, name: u.name, jobs: theirs.length, activeJobs: theirs.filter(j => j.active).length,
      emailsToClients: sentAll.length, perWeek: Math.round(sentAll.length / (d / 7) * 10) / 10, clientsEmailed: clients.size,
      avgReplyHours: replyTimes.length ? Math.round(replyTimes.reduce((n, x) => n + x, 0) / replyTimes.length * 10) / 10 : null,
      unanswered: theirs.reduce((n, j) => n + j.unanswered, 0),
      quietJobs: theirs.filter(j => j.active && (j.daysSincePm == null || j.daysSincePm >= 7)).length,
      detail: theirs
    };
  }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  const unsorted = (await query(`SELECT COUNT(DISTINCT COALESCE(thread_id, id::text))::int AS n FROM crm_emails WHERE tenant_id = $1 AND needs_sort AND sort_tried_at IS NOT NULL`, [tenantId])).rows[0].n;
  const total = (await query(`SELECT COUNT(*)::int AS n, COUNT(deal_id)::int AS sorted FROM crm_emails WHERE tenant_id = $1`, [tenantId])).rows[0];
  return { days: d, jobs, pms, unsorted, emails: total.n, sortedEmails: total.sorted, noPm: jobs.filter(j => j.active && !j.pmId).length };
}

// One job's emails, newest first (the project window).
async function forDeal(tenantId, dealId, { limit = 50 } = {}) {
  const rows = (await query(
    `SELECT e.id, e.direction, e.from_email, e.to_emails, e.subject, e.snippet, e.sent_at, e.party, e.mailbox_email, e.thread_id, e.other_name, e.other_email, COALESCE(u.name, u.email) AS who
     FROM crm_emails e LEFT JOIN users u ON u.id = e.user_id WHERE e.tenant_id = $1 AND e.deal_id = $2 ORDER BY e.sent_at DESC LIMIT $3`, [tenantId, dealId, Math.min(+limit || 50, 200)])).rows;
  const deal = (await query(`SELECT d.id, d.title, d.stage, d.pm_user_id, c.name AS client, COALESCE(pu.name, pu.email) AS pm_name FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id LEFT JOIN users pu ON pu.id = d.pm_user_id WHERE d.id = $1 AND d.tenant_id = $2`, [dealId, tenantId])).rows[0];
  const all = (await query(`SELECT deal_id, direction, user_id, sent_at FROM crm_emails WHERE tenant_id = $1 AND deal_id = $2 AND party = 'client' ORDER BY sent_at`, [tenantId, dealId])).rows;
  return {
    numbers: deal ? jobNumbers(deal, all, { days: 30, now: new Date(), pmId: deal.pm_user_id }) : null,
    emails: rows.map(r => ({ id: String(r.id), direction: r.direction, from: r.direction === 'out' ? (r.who || r.from_email) : (r.other_name || r.from_email), subject: r.subject, snippet: r.snippet, at: r.sent_at, party: r.party,
      gmail: r.thread_id ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(r.mailbox_email)}#all/${encodeURIComponent(r.thread_id)}` : null }))
  };
}

// Whose email Eagle I can read: every person on the team, connected or not.
async function coverage(tenantId) {
  const rows = (await query(
    `SELECT u.id, COALESCE(u.name, u.email) AS name, u.email, u.role, m.last_synced_at, m.status, m.history_done, m.refresh_token_enc IS NOT NULL AS connected
     FROM users u LEFT JOIN crm_mailboxes m ON m.tenant_id = u.tenant_id AND LOWER(m.email) = LOWER(u.email) AND m.included = true
     WHERE u.tenant_id = $1 AND u.disabled_at IS NULL AND u.app IN ('crm', 'both') AND NOT u.checkin_excluded ORDER BY (m.id IS NULL), u.name`, [tenantId])).rows;
  return rows.map(r => ({ id: r.id, name: r.name, email: r.email, role: r.role, connected: !!r.connected, lastRead: r.last_synced_at, problem: r.status === 'error', historyDone: !!r.history_done }));
}

module.exports = { overview, forDeal, coverage, jobNumbers };
