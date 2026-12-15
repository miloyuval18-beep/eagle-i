// The leadership brief: everything the phases record, put together for Moran and Samantha.
//
// Mondays at 7am Central the owner and the admins get one email about the week before and the week ahead:
//  - the jobs board (phase 9): every red and yellow job and why, worst first;
//  - each PM's week from the ledger (phase 7): daily updates in on time, weekly reports, approvals
//    answered before a reminder, client emails answered, commitments kept, client surveys;
//  - money (phases 4 and 10): draw requests sent last week and waiting for the PM, draws expected in
//    the next two weeks (from the Gantt charts), change orders waiting for the client's signature;
//  - the clients (survey): every answer last week, low ones marked;
//  - what's stuck: approvals waiting over a day; ID cards with a license running out.
// The same brief opens on the jobs board ("This week's summary"). Nothing here goes outside the company.
//
// And every weekday, leaders() (the owner, the admins and whoever watches the daily reports) get daySection()
// at the top of their one 5pm email (lib/crmTeamMail.js): each PM's daily updates in or not, the jobs board's
// urgent jobs, approvals waiting over a day, today's check-ins, and on Fridays the weekly client reports not
// approved yet and next week's plans. Only what's urgent is emailed on its own, straight away.
const { query } = require('../db');

const TZ = 'America/Chicago';
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const localDay = (d) => d.toLocaleDateString('en-CA', { timeZone: TZ });
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (day) => new Date(day + 'T12:00:00Z').getUTCDay();
const nice = (day) => new Date(String(day).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const TEST = /@(eagle-i-test\.com|example\.(com|org|net)|[^@]*\.(test|example|invalid|localhost))$/i;
const testAddr = (e) => process.env.CRM_EMAIL_TEST_ADDRESSES !== '1' && TEST.test(String(e || ''));
function clock(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now).map(x => [x.type, x.value]));
  return { weekday: p.weekday, minutes: (+p.hour % 24) * 60 + (+p.minute) };
}
// The Monday that starts the week a day is in.
const mondayOf = (day) => addDays(day, -((weekday(day) + 6) % 7));

// The rates shown for each PM, in plain words (from crmAccountability.scorecard).
const RATES = [
  ['dailyUpdatesOnTime', 'Daily updates in on time'],
  ['weeklyReportsOnTime', 'Weekly client reports approved on time'],
  ['approvalsBeforeReminder', 'Approvals answered before a reminder'],
  ['clientEmailsAnsweredInADay', 'Client emails answered within a day'],
  ['commitmentsKept', 'Commitments kept'],
  ['talkedWithClient', 'Days they talked with the client'],
  ['ganttChartsOnTime', 'Gantt charts sent on time'],
  ['clientsHappy', 'Client surveys rated 4 or more']
];

async function gather(tenantId, { now = new Date() } = {}) {
  const today = localDay(now);
  const thisMonday = mondayOf(today);
  const from = addDays(thisMonday, -7), to = thisMonday; // last week, Monday to Sunday
  await require('./crmAccountability').sync({ tenantId, now }).catch(e => console.error('[crmLeadership] ledger:', e.message));
  const board = await require('./crmJobBoard').board(tenantId, { now });
  const pms = new Set((await query(`SELECT DISTINCT pm_user_id FROM crm_deals WHERE tenant_id = $1 AND pm_user_id IS NOT NULL AND stage IN ('signed', 'production', 'complete')`, [tenantId])).rows.map(r => r.pm_user_id));
  const card = await require('./crmAccountability').scorecard({ tenantId, from, to });
  const people = card.people.filter(p => pms.has(p.userId)).map(p => ({ name: p.name, rates: RATES.map(([k, label]) => ({ label, value: p.rates[k] })).filter(r => r.value != null) }));

  // Money.
  const sentDraws = (await query(`SELECT r.number, r.title, r.amount, r.sent_at, d.title AS job FROM crm_draw_requests r JOIN crm_deals d ON d.id = r.deal_id
    WHERE r.tenant_id = $1 AND r.status = 'sent' AND r.sent_at >= $2::date AND r.sent_at < $3::date ORDER BY r.sent_at`, [tenantId, from, to])).rows;
  const waitingDraws = (await query(`SELECT r.number, r.title, r.amount, r.created_at, d.title AS job, COALESCE(u.name, u.email) AS pm FROM crm_draw_requests r JOIN crm_deals d ON d.id = r.deal_id LEFT JOIN users u ON u.id = r.pm_user_id
    WHERE r.tenant_id = $1 AND r.status = 'pending' ORDER BY r.created_at`, [tenantId])).rows;
  const expected = [];
  const DRQ = require('./crmDrawRequests');
  for (const j of board.jobs.filter(x => x.stage === 'production')) {
    const s = await DRQ.schedule(tenantId, j.id).catch(() => null);
    for (const i of (s && s.items) || []) {
      if (i.status === 'upcoming' && i.expected && i.expected.on && i.expected.on <= addDays(today, 14)) expected.push({ job: j.title, title: i.title, amount: i.amount, on: i.expected.on, gantt: !!i.expected.gantt });
    }
  }
  expected.sort((a, b) => a.on.localeCompare(b.on));
  const cos = (await query(`SELECT c.number, c.title, c.amount, c.sent_at, d.title AS job FROM crm_change_orders c JOIN crm_deals d ON d.id = c.deal_id
    WHERE c.tenant_id = $1 AND c.status = 'sent' ORDER BY c.sent_at`, [tenantId]).catch(() => ({ rows: [] }))).rows;

  // The clients.
  const SV = require('./crmSurveys');
  const surveys = (await query(`SELECT s.*, d.title AS job, c.name AS client FROM crm_client_surveys s JOIN crm_deals d ON d.id = s.deal_id JOIN crm_contacts c ON c.id = d.contact_id
    WHERE s.tenant_id = $1 AND s.answered_at >= $2::date AND s.answered_at < $3::date ORDER BY s.answered_at`, [tenantId, from, to])).rows
    .map(s => ({ job: s.job, client: s.client, average: SV.avg(s), unhappy: SV.unhappy(s), issues: s.issues || null, scores: `punctuality ${s.punctuality}, communication ${s.communication}, quality ${s.quality}` }));

  // Stuck.
  const approvals = (await query(`SELECT a.title, a.created_at, COALESCE(u.name, u.email) AS who FROM crm_approvals a LEFT JOIN users u ON u.id = a.approver_user_id
    WHERE a.tenant_id = $1 AND a.status = 'pending' AND a.created_at < $2::timestamptz - interval '1 day' ORDER BY a.created_at`, [tenantId, now])).rows;
  const W = require('./crmWorkers');
  const cards = (await W.list(tenantId).catch(() => [])).filter(w => w.active !== false)
    .flatMap(w => [...(w.licenses || []), ...(w.certifications || [])].filter(x => ['soon', 'expired'].includes(x.standing)).map(x => ({ name: w.name, what: x.name || 'license', expires: x.expires, standing: x.standing })));

  return { from, to, today, board, people, money: { sentDraws, waitingDraws, expected, cos }, surveys, approvals, cards };
}

function render(b, { appUrl = '' } = {}) {
  const H = (t) => `<h3 style="margin:22px 0 6px;font-size:19px">${t}</h3>`;
  const li = (l) => `<ul style="margin:4px 0;padding-left:22px">${l.map(x => `<li style="margin:3px 0">${x}</li>`).join('')}</ul>`;
  const dot = { red: '🔴', yellow: '🟡', green: '🟢' };
  const c = b.board.counts;
  const bad = b.board.jobs.filter(j => j.light !== 'green');
  const html = [];
  const text = [];
  html.push(`<p><b>${c.total} job${c.total === 1 ? '' : 's'} underway:</b> ${c.red} red, ${c.yellow} yellow, ${c.green} green.</p>`);
  text.push(`${c.total} jobs underway: ${c.red} red, ${c.yellow} yellow, ${c.green} green.`);
  if (bad.length) {
    html.push(H('Jobs that need attention') + li(bad.map(j => `${dot[j.light]} <b>${esc(j.title)}</b>${j.pm ? ` · ${esc(j.pm)}` : ''}<br>${j.reasons.slice(0, 3).map(r => esc(r.text)).join('<br>')}`)));
    text.push('\nJOBS THAT NEED ATTENTION\n' + bad.map(j => `- ${j.light.toUpperCase()} ${j.title}${j.pm ? ` (${j.pm})` : ''}: ${j.reasons.slice(0, 3).map(r => r.text).join('; ')}`).join('\n'));
  }
  if (b.people.length) {
    html.push(H(`Each PM, last week (${nice(b.from)} to ${nice(addDays(b.to, -1))})`) + b.people.map(p => `<p style="margin:8px 0 2px"><b>${esc(p.name)}</b></p>${p.rates.length ? li(p.rates.map(r => `${esc(r.label)}: <b style="color:${r.value >= 90 ? '#1d7a3a' : r.value >= 70 ? '#8a6a00' : '#c01b1b'}">${r.value}%</b>`)) : '<p style="margin:0;color:#55636f">Nothing to count yet.</p>'}`).join(''));
    text.push('\nEACH PM, LAST WEEK\n' + b.people.map(p => `${p.name}\n${p.rates.map(r => `  - ${r.label}: ${r.value}%`).join('\n') || '  - nothing to count yet'}`).join('\n'));
  }
  const m = b.money, moneyLines = [], today = b.today;
  if (m.sentDraws.length) moneyLines.push(`Draw requests sent last week: ${m.sentDraws.map(d => `${esc(d.job)} #${d.number} ${money(d.amount)}`).join('; ')} (total ${money(m.sentDraws.reduce((n, d) => n + Number(d.amount || 0), 0))})`);
  if (m.waitingDraws.length) moneyLines.push(`<b>Waiting for the PM’s approval:</b> ${m.waitingDraws.map(d => `${esc(d.job)} #${d.number} ${money(d.amount)}${d.pm ? ` (${esc(d.pm)})` : ''}`).join('; ')}`);
  // A draw whose day has already passed isn't "expected": it's late. And no "$0.00" for a draw with no amount yet.
  const drawLine = (d) => `${esc(d.job)}: ${esc(d.title)}${Number(d.amount) > 0 ? ` ${money(d.amount)}` : ''}, ${d.on < today ? 'due' : 'about'} ${nice(d.on)}`;
  const lateDraws = m.expected.filter(d => d.on < today), soonDraws = m.expected.filter(d => d.on >= today);
  if (lateDraws.length) moneyLines.push(`Draws past their day and not asked for yet: ${lateDraws.map(drawLine).join('; ')}`);
  if (soonDraws.length) moneyLines.push(`Draws expected in the next two weeks: ${soonDraws.map(drawLine).join('; ')}`);
  if (m.cos.length) moneyLines.push(`Change orders waiting for the client’s signature: ${m.cos.map(x => `${esc(x.job)} #${x.number} ${money(x.amount)}`).join('; ')}`);
  if (moneyLines.length) { html.push(H('Money') + li(moneyLines)); text.push('\nMONEY\n' + moneyLines.map(l => '- ' + l.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'")).join('\n')); }
  if (b.surveys.length) {
    html.push(H('Client surveys last week') + li(b.surveys.map(s => `${s.unhappy ? '⚠ ' : ''}<b>${esc(s.job)}</b> (${esc(s.client)}): ${s.average} out of 5 (${esc(s.scores)})${s.issues ? `<br>“${esc(String(s.issues).slice(0, 200))}”` : ''}`)));
    text.push('\nCLIENT SURVEYS LAST WEEK\n' + b.surveys.map(s => `- ${s.unhappy ? '(!) ' : ''}${s.job} (${s.client}): ${s.average}/5, ${s.scores}${s.issues ? `. “${String(s.issues).slice(0, 200)}”` : ''}`).join('\n'));
  }
  const stuck = [
    ...b.approvals.map(a => `Waiting for approval since ${nice(new Date(a.created_at).toLocaleDateString('en-CA', { timeZone: TZ }))}${a.who ? ` (${esc(a.who)})` : ''}: ${esc(a.title)}`),
    ...b.cards.map(x => `ID card: ${esc(x.name)}’s ${esc(x.what)} ${x.standing === 'expired' ? 'has run out' : `runs out${x.expires ? ` ${nice(x.expires)}` : ' soon'}`}`)
  ];
  if (stuck.length) { html.push(H('Waiting on someone') + li(stuck)); text.push('\nWAITING ON SOMEONE\n' + stuck.map(l => '- ' + l.replace(/&amp;/g, '&').replace(/&#39;/g, "'")).join('\n')); }
  if (appUrl) { html.push(`<p style="margin-top:22px"><a href="${appUrl}/crm/app#jobs" style="background:#b8893a;color:#fff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:bold">Open the jobs board</a></p>`); text.push(`\nThe jobs board: ${appUrl}/crm/app#jobs`); }
  return { html: `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;max-width:620px;line-height:1.5">${html.join('\n')}</div>`, text: text.join('\n') };
}

// Who gets the leadership part of the 5pm email: those who watch the daily reports (the owner and the
// admins unless the company picked people in settings).
async function leaders(tenantId) {
  return (await require('./crmDailyReports').watchersOf(tenantId).catch(() => [])).filter(u => u.email && !testAddr(u.email));
}

// The leadership part of the 5pm email: { html, text } (null when there's nothing to say).
async function daySection(tenantId, { now = new Date(), appUrl = require('./appUrl').appUrl() } = {}) {
  const day = localDay(now);
  const H = (t, color = '#14202b') => `<h4 style="margin:16px 0 4px;font-size:18px;color:${color}">${t}</h4>`;
  const ul = (l) => `<ul style="margin:2px 0;padding-left:22px">${l.map(x => `<li style="margin:3px 0">${x}</li>`).join('')}</ul>`;
  const html = [], text = [];
  // Daily updates: each PM, each job, in or not.
  const ups = (await query(`SELECT j.status, j.summary->>'headline' AS headline, d.id AS deal_id, d.title AS job, COALESCE(u.name, u.email) AS pm, f.drive_link,
      (SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(j.summary->'issues', '[]'::jsonb)) i WHERE (i->>'urgent')::boolean) AS urgent
    FROM crm_job_updates j JOIN crm_deals d ON d.id = j.deal_id JOIN users u ON u.id = j.user_id LEFT JOIN crm_files f ON f.id = j.summary_file_id
    WHERE j.tenant_id = $1 AND j.day = $2 ORDER BY COALESCE(u.name, u.email), d.title`, [tenantId, day])).rows;
  if (ups.length) {
    const byPm = new Map();
    for (const u of ups) { if (!byPm.has(u.pm)) byPm.set(u.pm, []); byPm.get(u.pm).push(u); }
    const inN = ups.filter(u => u.status === 'done').length;
    html.push(H(`Daily updates: ${inN} of ${ups.length} in`) + [...byPm].map(([pm, l]) => {
      const n = l.filter(u => u.status === 'done').length;
      return `<p style="margin:8px 0 2px"><b>${esc(pm)}</b>: ${n === l.length ? `all ${l.length} in ✓` : `<b style="color:#c01b1b">${l.length - n} of ${l.length} not in</b>`}</p>` + ul(l.map(u => u.status === 'done'
        ? `✓ ${esc(u.job)}: ${esc(u.headline || 'sent')}${+u.urgent ? ' <b style="color:#c01b1b">(urgent problem: you were emailed)</b>' : ''} <a href="${esc(u.drive_link || `${appUrl}/crm/app#job/${u.deal_id}`)}" style="color:#163a6b">Report</a>`
        : `<b style="color:#c01b1b">✗ ${esc(u.job)}: ${u.status === 'started' ? 'started, not sent' : 'not sent'}</b>`));
    }).join(''));
    text.push(`DAILY UPDATES: ${inN} OF ${ups.length} IN\n` + [...byPm].map(([pm, l]) => `${pm}:\n${l.map(u => u.status === 'done' ? `  ✓ ${u.job}: ${u.headline || 'sent'}` : `  ✗ ${u.job}: ${u.status === 'started' ? 'started, not sent' : 'NOT SENT'}`).join('\n')}`).join('\n'));
  }
  // The jobs board's urgent jobs, and approvals stuck over a day.
  const red = ((await require('./crmJobBoard').board(tenantId, { now }).catch(() => null)) || { jobs: [] }).jobs.filter(j => j.light === 'red');
  if (red.length) {
    html.push(H(`Urgent on the jobs board (${red.length})`, '#c01b1b') + ul(red.map(j => `<b>${esc(j.title)}</b>${j.pm ? ` · ${esc(j.pm)}` : ''}: ${esc(j.reasons.filter(r => r.level === 'red').map(r => r.text).join('; '))}`)));
    text.push(`URGENT ON THE JOBS BOARD\n${red.map(j => `- ${j.title}${j.pm ? ` (${j.pm})` : ''}: ${j.reasons.filter(r => r.level === 'red').map(r => r.text).join('; ')}`).join('\n')}`);
  }
  const stuck = (await query(`SELECT a.title, COALESCE(u.name, u.email) AS who FROM crm_approvals a LEFT JOIN users u ON u.id = a.approver_user_id
    WHERE a.tenant_id = $1 AND a.status = 'pending' AND a.created_at < $2::timestamptz - interval '1 day' ORDER BY a.created_at LIMIT 15`, [tenantId, now])).rows;
  if (stuck.length) {
    html.push(H(`Waiting for approval over a day (${stuck.length})`) + ul(stuck.map(a => `${esc(a.title)}${a.who ? ` <span style="color:#55636f">(${esc(a.who)})</span>` : ''}`)));
    text.push(`WAITING FOR APPROVAL OVER A DAY\n${stuck.map(a => `- ${a.title}${a.who ? ` (${a.who})` : ''}`).join('\n')}`);
  }
  // Fridays: the weekly client reports not approved yet, and next week's plans.
  if (weekday(day) === 5) {
    const W = require('./crmWeeklyReports');
    const week = W.weekOf(day);
    const wait = (await query(`SELECT d.title AS job, COALESCE(u.name, u.email) AS pm FROM crm_client_reports w JOIN crm_deals d ON d.id = w.deal_id LEFT JOIN users u ON u.id = d.pm_user_id
      WHERE w.tenant_id = $1 AND w.week_start = $2 AND w.status = 'pending' ORDER BY d.title`, [tenantId, week.start])).rows;
    if (wait.length) {
      html.push(H(`This week’s client reports not approved yet (${wait.length})`, '#c01b1b') + ul(wait.map(w => `${esc(w.job)}${w.pm ? ` · ${esc(w.pm)}` : ''}: not sent to the client. You can approve it yourself in Eagle I.`)));
      text.push(`THIS WEEK'S CLIENT REPORTS NOT APPROVED YET\n${wait.map(w => `- ${w.job}${w.pm ? ` (${w.pm})` : ''}`).join('\n')}`);
    }
    const plans = await W.plansFor(tenantId, week).catch(() => []);
    if (plans.length) {
      const lines = (p) => p.in ? (p.items.length ? p.items : ['No plan given']).concat((p.decisions || []).map(d => `Client to decide: ${typeof d === 'string' ? d : d.what || ''}`)) : ['Today’s update isn’t in yet'];
      html.push(H('Next week’s plans') + plans.map(p => `<p style="margin:8px 0 2px"><b>${esc(p.job)}</b> · ${esc(p.pm)}</p>${ul(lines(p).map(esc))}`).join(''));
      text.push(`NEXT WEEK'S PLANS\n${plans.map(p => `${p.job} (${p.pm})\n${lines(p).map(l => `  - ${l}`).join('\n')}`).join('\n')}`);
    }
  }
  // Today's check-ins (the office and anyone else who does them).
  const viewer = (await query(`SELECT id, tenant_id, role, permissions FROM users WHERE tenant_id = $1 AND role = 'owner' AND disabled_at IS NULL ORDER BY created_at LIMIT 1`, [tenantId])).rows[0];
  const td = viewer ? await require('./crmCheckins').teamDay(viewer, day).catch(() => null) : null;
  const pmIds = new Set(ups.length ? (await query(`SELECT DISTINCT user_id FROM crm_job_updates WHERE tenant_id = $1 AND day = $2`, [tenantId, day])).rows.map(r => r.user_id) : []);
  const ci = td ? td.people.filter(p => !pmIds.has(p.userId) && (p.status === 'done' || p.sentAt)) : [];
  if (ci.length) {
    const done = ci.filter(p => p.status === 'done'), notYet = ci.filter(p => p.status !== 'done');
    const probs = done.flatMap(p => ((p.summary || {}).problems || []).map(x => `${esc(p.name)}: ${esc(typeof x === 'string' ? x : x.text || '')}`));
    html.push(H(`Check-ins: ${done.length} of ${ci.length} done`) + ul([...done.map(p => `<b>${esc(p.name)}</b>: ${esc(((p.summary || {}).headline) || 'checked in')}`), ...(notYet.length ? [`Not yet: ${esc(notYet.map(p => p.name).join(', '))}`] : []), ...probs.map(x => `<b>Problem</b> · ${x}`)]));
    text.push(`CHECK-INS: ${done.length} OF ${ci.length} DONE\n${done.map(p => `- ${p.name}: ${((p.summary || {}).headline) || 'checked in'}`).join('\n')}${notYet.length ? `\n- Not yet: ${notYet.map(p => p.name).join(', ')}` : ''}`);
  }
  if (!html.length) return null;
  return { html: html.join('\n'), text: text.join('\n\n') };
}

async function bosses(tenantId) {
  return (await query(`SELECT id, email, name FROM users WHERE tenant_id = $1 AND role IN ('owner', 'admin') AND disabled_at IS NULL AND NOT checkin_excluded`, [tenantId])).rows.filter(u => u.email && !testAddr(u.email));
}

// Mondays 7 to 11am Central, once a week per company.
async function processBriefs({ now = new Date(), send = null, onlyTenantId = null, appUrl = require('./appUrl').appUrl() } = {}) {
  const c = clock(now);
  if (c.weekday !== 'Mon' || c.minutes < 7 * 60 || c.minutes >= 11 * 60) return { sent: 0 };
  const mail = send || require('./email').sendEmail;
  const today = localDay(now);
  const tenants = (await query(`SELECT DISTINCT d.tenant_id FROM crm_deals d JOIN tenants t ON t.id = d.tenant_id WHERE 'crm' = ANY(t.products) AND d.stage IN ('signed', 'production') AND d.pm_user_id IS NOT NULL AND ($1::uuid IS NULL OR d.tenant_id = $1::uuid)`, [onlyTenantId])).rows;
  let sent = 0;
  for (const t of tenants) {
    const key = `leader_brief:${t.tenant_id}:${today}`;
    if (!(await query(`INSERT INTO app_flags (key, value) VALUES ($1, '{}') ON CONFLICT (key) DO NOTHING RETURNING key`, [key])).rowCount) continue;
    try {
      const to = await bosses(t.tenant_id);
      if (!to.length) continue;
      const b = await gather(t.tenant_id, { now });
      const { html, text } = render(b, { appUrl });
      const c2 = b.board.counts;
      for (const u of to) {
        await mail({ essential: true, to: u.email, subject: `This week: ${c2.red} red, ${c2.yellow} yellow job${c2.yellow === 1 ? '' : 's'}; how each PM did last week`, html, text })
          .then(() => sent++).catch(e => console.error('[crmLeadership] send failed:', e.message));
      }
    } catch (e) { console.error('[crmLeadership]', t.tenant_id, e.message); }
  }
  return { sent };
}

module.exports = { RATES, gather, render, processBriefs, mondayOf, leaders, daySection };
