// The client survey: each client gets a short survey on how the job is going: punctuality,
// communication and quality of work (1 to 5) and any issues. Monthly by default; each job can be
// set to every 2 weeks, monthly, every 2 months, every 3 months, or off (the job page). The answers
// feed the PM's record (lib/crmAccountability.js, kind client_survey); low scores or issues tell
// Samantha (the backup approver) and the PM at once.
//
// It goes out on its own (it's about the PM, so it doesn't wait for the PM's OK), on a weekday
// morning; while emails are paused it waits. Unanswered after 5 days: one reminder.
const crypto = require('crypto');
const { query } = require('../db');
const crm = require('./crm');

const TZ = 'America/Chicago';
const EVERY = { '2weeks': 14, monthly: 30, '2months': 61, '3months': 91, off: null };
const EVERY_LABEL = { '2weeks': 'Every 2 weeks', monthly: 'Every month', '2months': 'Every 2 months', '3months': 'Every 3 months', off: 'Off' };
const REMIND_DAYS = 5, LINK_DAYS = 45;
const SEND_FROM = 9, SEND_UNTIL = 17; // weekdays, Central time
const QUESTIONS = [['punctuality', 'Punctuality', 'Does the crew show up and finish when they said they would?'], ['communication', 'Communication', 'Do we keep you informed and answer your questions?'], ['quality', 'Quality of work', 'Are you happy with the quality of the work?']];
const TEST = /@(eagle-i-test\.com|example\.(com|org|net)|[^@]*\.(test|example|invalid|localhost))$/i;
const testAddr = (e) => process.env.CRM_EMAIL_TEST_ADDRESSES !== '1' && TEST.test(String(e || ''));
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const first = (n) => String(n || '').split(/\s+/)[0] || 'there';
const appUrl = () => require('./appUrl').appUrl();
const localHour = (d = new Date()) => Number(new Date(d).toLocaleString('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }));
const localWeekday = (d = new Date()) => new Date(new Date(d).toLocaleDateString('en-CA', { timeZone: TZ }) + 'T12:00:00Z').getUTCDay();
const days = (a, b) => (new Date(b) - new Date(a)) / 86400000;
const niceDay = (d) => new Date(d).toLocaleDateString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' });
function err(message, status = 400) { const e = new Error(message); e.status = status; return e; }
const avg = (s) => { const v = [s.punctuality, s.communication, s.quality].filter(x => x != null).map(Number); return v.length ? Math.round(10 * v.reduce((a, b) => a + b, 0) / v.length) / 10 : null; };
const unhappy = (s) => [s.punctuality, s.communication, s.quality].some(x => x != null && Number(x) <= 2) || !!(s.issues && String(s.issues).trim());

async function brandOf(tenantId, dealId) {
  const co = (await query(`SELECT t.company_name, bp.email, bp.phone FROM tenants t LEFT JOIN business_profile bp ON bp.tenant_id = t.id WHERE t.id = $1`, [tenantId])).rows[0] || {};
  const brand = await require('./crmSubsidiaries').brandName(tenantId, dealId, co.company_name).catch(() => co.company_name) || co.company_name || '';
  return { brand, email: co.email, phone: co.phone };
}

// ---------- sending ----------
async function send({ deal, userId = null, reminderOf = null, mail = null }) {
  const to = String(deal.contact_email || '').trim();
  if (!EMAIL_RE.test(to)) throw err('There’s no client email on this job. Add one first.');
  if (testAddr(to)) return { skipped: 'test address' };
  const token = crypto.randomBytes(24).toString('hex');
  let row;
  if (reminderOf) {
    row = (await query(`UPDATE crm_client_surveys SET tokens = array_append(tokens, $2), reminded_at = now() WHERE id = $1 RETURNING *`, [reminderOf.id, hash(token)])).rows[0];
  } else {
    row = (await query(`INSERT INTO crm_client_surveys (tenant_id, deal_id, pm_user_id, tokens, sent_to, sent_by) VALUES ($1, $2, $3, ARRAY[$4], $5, $6) RETURNING *`,
      [deal.tenant_id, deal.id, deal.pm_user_id || null, hash(token), to, userId])).rows[0];
  }
  const { brand, email } = await brandOf(deal.tenant_id, deal.id);
  const url = `${appUrl()}/survey/${token}`;
  const intro = reminderOf ? `A quick reminder: we’d still love to hear how your project is going.` : `We’d love to hear how your project, ${deal.title}, is going. It’s 3 quick questions and takes under a minute.`;
  const buttons = [1, 2, 3, 4, 5].map(n => `<a href="${url}?q=1&s=${n}" style="display:inline-block;width:44px;height:44px;line-height:44px;text-align:center;border-radius:10px;background:${n >= 4 ? '#e7f3e4' : n === 3 ? '#f6f1e6' : '#fbe9e4'};color:#14202b;font-weight:bold;text-decoration:none;margin-right:6px">${n}</a>`).join('');
  await (mail || require('./email').sendEmail)({ approved: true, to, subject: `${reminderOf ? 'Reminder: ' : ''}How is your project going? (${deal.title})`.slice(0, 150),
    text: `Hi ${first(deal.contact_name)},\n\n${intro}\n\n${QUESTIONS.map(q => `- ${q[1]}: ${q[2]}`).join('\n')}\n- Anything we should know about?\n\nAnswer here: ${url}\n\nThank you,\n${brand}`,
    html: `<div style="font-family:Arial,sans-serif;font-size:18px;color:#14202b;line-height:1.55;max-width:580px"><p>Hi ${esc(first(deal.contact_name))},</p><p>${esc(intro)}</p>
      <p><b>${QUESTIONS[0][2]}</b><br><span style="color:#55636f;font-size:15px">1 = poor, 5 = excellent. Tap a number to start.</span></p><p>${buttons}</p>
      <p><a href="${url}" style="display:inline-block;background:#b8893a;color:#fff;text-decoration:none;padding:14px 22px;border-radius:10px;font-weight:bold">Answer the 3 questions</a></p><p>Thank you,<br>${esc(brand)}</p></div>`,
    fromName: brand || undefined, replyTo: EMAIL_RE.test(String(email || '')) ? email : undefined,
    fromAddress: (await require('./sendingDomain').getVerifiedFromAddress(deal.tenant_id).catch(() => null)) || undefined });
  await crm.logActivity({ tenantId: deal.tenant_id, dealId: deal.id, kind: 'system', actor: userId ? undefined : 'eagle_i', userId, body: `Client survey ${reminderOf ? 'reminder ' : ''}sent to ${to}.` }).catch(() => {});
  return { survey: row, sent: true };
}

// ---------- the client's page ----------
async function byToken(token) {
  if (!/^[0-9a-f]{48}$/.test(String(token || ''))) return null;
  return (await query(`SELECT * FROM crm_client_surveys WHERE $1 = ANY(tokens) AND sent_at > now() - interval '${LINK_DAYS} days'`, [hash(token)])).rows[0] || null;
}
async function view(token) {
  const s = await byToken(token);
  if (!s) throw err('This survey link has expired. Thank you anyway!', 404);
  const deal = await crm.getDeal(s.tenant_id, s.deal_id);
  const { brand } = await brandOf(s.tenant_id, s.deal_id);
  return { brand, job: deal.title, client: first(deal.contact_name), pmName: deal.pm_name || null, questions: QUESTIONS.map(([key, label, ask]) => ({ key, label, ask })),
    answered: !!s.answered_at, answers: s.answered_at ? { punctuality: s.punctuality, communication: s.communication, quality: s.quality, issues: s.issues } : null };
}
async function answer(token, body, { notify = null } = {}) {
  const s = await byToken(token);
  if (!s) throw err('This survey link has expired. Thank you anyway!', 404);
  if (s.answered_at) throw err('Thank you, we already have your answers.', 409);
  const b = body || {};
  const score = (k) => { const n = Number(b[k]); if (!Number.isInteger(n) || n < 1 || n > 5) throw err('Please pick a number from 1 to 5 for each question.'); return n; };
  const vals = { punctuality: score('punctuality'), communication: score('communication'), quality: score('quality'), issues: String(b.issues || '').trim().slice(0, 3000) || null };
  const r = (await query(`UPDATE crm_client_surveys SET punctuality = $2, communication = $3, quality = $4, issues = $5, answered_at = now() WHERE id = $1 AND answered_at IS NULL RETURNING *`,
    [s.id, vals.punctuality, vals.communication, vals.quality, vals.issues])).rows[0];
  if (!r) throw err('Thank you, we already have your answers.', 409);
  const deal = await crm.getDeal(s.tenant_id, s.deal_id);
  const line = `Punctuality ${r.punctuality}/5, communication ${r.communication}/5, quality ${r.quality}/5${r.issues ? `. Issues: “${r.issues.slice(0, 300)}”` : ''}`;
  await crm.logActivity({ tenantId: s.tenant_id, dealId: s.deal_id, kind: 'system', actor: 'customer', body: `${deal.contact_name || 'The client'} answered the survey: ${line}.` }).catch(() => {});
  if (unhappy(r)) {
    // Low scores or an issue: Samantha (the backup approver) and the PM hear right away.
    await crm.addInboxItem({ tenantId: s.tenant_id, dealId: s.deal_id, kind: 'survey', dedupeKey: `survey:${s.id}`, title: `${deal.contact_name || 'A client'} raised something in the survey (${deal.title})`, detail: `${line}. Call them back.` }).catch(() => {});
    // The PM's next daily update asks "did you call them?" (a commitment on the PM's record).
    if (deal.pm_user_id) {
      const G = require('./crmJobGuide');
      const due = G.nextWorkday(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' }));
      await query(`INSERT INTO crm_job_followups (tenant_id, deal_id, kind, text, due_day) VALUES ($1, $2, 'commitment', $3, $4)`,
        [s.tenant_id, s.deal_id, `Call ${deal.contact_name || 'the client'} about their survey (${line})`.slice(0, 600), due]).catch(e => console.error('[crmSurveys] follow-up failed:', e.message));
    }
    const A = require('./crmApprovals');
    const ids = [...new Set([await A.backupFor(s.tenant_id, deal.pm_user_id).catch(() => null), deal.pm_user_id].filter(Boolean))];
    const people = ids.length ? (await query(`SELECT id, name, email FROM users WHERE id = ANY($1) AND disabled_at IS NULL`, [ids])).rows : [];
    for (const p of people.filter(x => !testAddr(x.email))) {
      // The PM hears now (they call the client); Samantha in her 5pm email (lib/crmTeamMail.js).
      const toPm = p.id === deal.pm_user_id;
      await (toPm ? (notify || require('./email').sendEmail) : require('./crmTeamMail').holder(s.tenant_id, { kind: 'customer', dealId: s.deal_id, ref: `survey:${s.id}` }))({ essential: true, to: p.email, subject: `Client survey: ${deal.contact_name || 'a client'} raised something (${deal.title})`.slice(0, 150),
        text: `Hi ${first(p.name)},\n\n${deal.contact_name || 'The client'} on ${deal.title} answered the survey:\n\n${line}\n\nPlease call them back.\n\n${appUrl()}/crm/app#job/${s.deal_id}` }).catch(e => console.error('[crmSurveys] notify failed:', e.message));
    }
  }
  return view(token);
}

// ---------- the job page ----------
function nextDue(deal, last) {
  const n = EVERY[deal.survey_every];
  if (!n) return null;
  const base = last ? last.sent_at : deal.stage_entered_at;
  return new Date(new Date(base).getTime() + n * 86400000);
}
async function forJob(tenantId, dealId) {
  const deal = (await query(`SELECT d.id, d.stage, d.stage_entered_at, d.survey_every, c.email AS contact_email FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id WHERE d.id = $1 AND d.tenant_id = $2`, [dealId, tenantId])).rows[0];
  if (!deal) throw err('Job not found.', 404);
  const list = (await query(`SELECT s.id, s.sent_at, s.reminded_at, s.answered_at, s.punctuality, s.communication, s.quality, s.issues, s.sent_to, COALESCE(u.name, u.email) AS sent_by
    FROM crm_client_surveys s LEFT JOIN users u ON u.id = s.sent_by WHERE s.deal_id = $1 ORDER BY s.sent_at DESC LIMIT 24`, [dealId])).rows;
  const answered = list.filter(s => s.answered_at);
  const due = ['signed', 'production'].includes(deal.stage) ? nextDue(deal, list[0]) : null;
  return { every: deal.survey_every, options: Object.entries(EVERY_LABEL).map(([value, label]) => ({ value, label })), nextDue: due, canEmail: EMAIL_RE.test(String(deal.contact_email || '')),
    average: answered.length ? Math.round(10 * answered.reduce((n, s) => n + avg(s), 0) / answered.length) / 10 : null,
    surveys: list.map(s => ({ ...s, average: avg(s), unhappy: s.answered_at ? unhappy(s) : false })) };
}
async function setEvery({ tenantId, dealId, every }) {
  if (!Object.prototype.hasOwnProperty.call(EVERY, every)) throw err('Pick how often.');
  const r = await query(`UPDATE crm_deals SET survey_every = $3 WHERE id = $1 AND tenant_id = $2`, [dealId, tenantId, every]);
  if (!r.rowCount) throw err('Job not found.', 404);
  return forJob(tenantId, dealId);
}
async function sendNow({ tenantId, dealId, userId }) {
  const deal = await crm.getDeal(tenantId, dealId);
  if (!deal) throw err('Job not found.', 404);
  const open = (await query(`SELECT 1 FROM crm_client_surveys WHERE deal_id = $1 AND answered_at IS NULL AND sent_at > now() - interval '2 days'`, [dealId])).rows.length;
  if (open) throw err('A survey went to this client in the last 2 days and isn’t answered yet.', 409);
  return send({ deal: { ...deal, tenant_id: tenantId }, userId });
}

// ---------- the background tick ----------
async function processSurveys({ now = new Date(), mail = null, onlyTenantId = null } = {}) {
  const wd = localWeekday(now), h = localHour(now);
  if (!(wd % 6) || h < SEND_FROM || h >= SEND_UNTIL) return { sent: 0, reminded: 0 };
  if (!mail && await require('./email').paused()) return { sent: 0, reminded: 0, paused: true };
  const out = { sent: 0, reminded: 0 };
  // Due: active jobs whose last survey (or the start of the job) is a full period back.
  const deals = (await query(`SELECT d.id, d.tenant_id, d.title, d.pm_user_id, d.stage_entered_at, d.survey_every, c.name AS contact_name, c.email AS contact_email,
      (SELECT MAX(sent_at) FROM crm_client_surveys s WHERE s.deal_id = d.id) AS last_sent
    FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id JOIN tenants t ON t.id = d.tenant_id
    WHERE d.stage = 'production' AND d.survey_every <> 'off' AND 'crm' = ANY(t.products) AND c.email IS NOT NULL AND ($1::uuid IS NULL OR d.tenant_id = $1)`, [onlyTenantId])).rows;
  for (const d of deals) {
    const due = nextDue(d, d.last_sent ? { sent_at: d.last_sent } : null);
    if (!due || due > now || !EMAIL_RE.test(String(d.contact_email || '')) || testAddr(d.contact_email)) continue;
    try { const r = await send({ deal: d, mail }); if (r.sent) out.sent++; } catch (e) { console.error('[crmSurveys]', d.id, e.message); }
  }
  // One reminder for a survey not answered after 5 days.
  const open = (await query(`SELECT s.*, d.title, d.pm_user_id, c.name AS contact_name, c.email AS contact_email FROM crm_client_surveys s JOIN crm_deals d ON d.id = s.deal_id JOIN crm_contacts c ON c.id = d.contact_id
    WHERE s.answered_at IS NULL AND s.reminded_at IS NULL AND s.sent_at < $1::timestamptz - interval '${REMIND_DAYS} days' AND s.sent_at > $1::timestamptz - interval '20 days' AND d.stage IN ('signed', 'production') AND ($2::uuid IS NULL OR s.tenant_id = $2)`, [now, onlyTenantId])).rows;
  for (const s of open) {
    try { const r = await send({ deal: { id: s.deal_id, tenant_id: s.tenant_id, title: s.title, pm_user_id: s.pm_user_id, contact_name: s.contact_name, contact_email: s.contact_email }, reminderOf: s, mail }); if (r.sent) out.reminded++; } catch (e) { console.error('[crmSurveys] reminder', s.id, e.message); }
  }
  return out;
}

module.exports = { EVERY, EVERY_LABEL, QUESTIONS, send, view, answer, forJob, setEvery, sendNow, processSurveys, byToken, avg, unhappy, niceDay };
