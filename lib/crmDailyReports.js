// Phase 5: daily reports and notifications.
//  - Every submitted daily update becomes a written report (PDF) with its photos in it, by area,
//    saved in the job's files under Daily reports, and so in the client's Google Drive folder
//    (reports subfolder; added only, nothing there is changed).
//  - Every submission: a short notice to the people who watch daily updates (Moran and Samantha
//    at Levi: the owner and admins, unless picked in settings). The notice says it's in and where;
//    the report itself goes in the folder, not to them.
//  - 5pm on weekdays: who hasn't sent today's update yet (or that everyone has).
const { query } = require('../db');

const TZ = 'America/Chicago';
const PHOTO_BYTES_MAX = 30 * 1024 * 1024; // photos go in as taken (no resizing), so a report stays a size phones open easily; the rest are named
const TEST = /@(eagle-i-test\.com|example\.(com|org|net)|[^@]*\.(test|example|invalid|localhost))$/i;
const testAddr = (e) => process.env.CRM_EMAIL_TEST_ADDRESSES !== '1' && TEST.test(String(e || ''));
const ymd = (d) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);
const dayName = (d) => new Date(ymd(d) + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function clock(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(now).map(x => [x.type, x.value]));
  return { weekday: p.weekday, minutes: (+p.hour % 24) * 60 + (+p.minute) };
}
const localDay = (now) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

// Who hears about daily updates: picked in settings, else the owner and admins (not it@, which is excluded from team features).
async function watchersOf(tenantId) {
  const raw = await require('./crm').rawCrmSettings(tenantId).catch(() => ({}));
  const ids = raw && raw.dailyReports && Array.isArray(raw.dailyReports.notifyUserIds) ? raw.dailyReports.notifyUserIds.map(String) : null;
  const rows = ids && ids.length
    ? (await query(`SELECT id, email, name FROM users WHERE tenant_id = $1 AND id::text = ANY($2) AND disabled_at IS NULL`, [tenantId, ids])).rows
    : (await query(`SELECT id, email, name FROM users WHERE tenant_id = $1 AND role IN ('owner', 'admin') AND disabled_at IS NULL AND NOT checkin_excluded AND app IN ('crm', 'both') ORDER BY role DESC, created_at`, [tenantId])).rows;
  return rows.filter(u => !testAddr(u.email));
}

// ---------- the written report ----------
async function photoBytes(f, tenantId) {
  if (f.data) return f.data;
  if (f.drive_id) return require('./crmDrive').download(tenantId, f.drive_id).catch(() => null);
  return null;
}

// The report sections (lib/crmJobUpdates.js reportSections) are "## Heading" and "- item" lines.
function blocksFromLines(lines) {
  const out = [];
  for (const l of lines) {
    if (!l || !String(l).trim()) continue;
    if (/^## /.test(l)) out.push({ t: 'h', text: l.slice(3) });
    else if (/^- /.test(l)) out.push({ t: 'p', text: '-  ' + l.slice(2), indent: 6 });
    else out.push({ t: 'p', text: l });
  }
  return out;
}

async function buildPdf(j, s, sectionLines) {
  const deal = await require('./crm').getDeal(j.tenant_id, j.deal_id);
  const t = (await query(`SELECT t.company_name, bp.phone, bp.address FROM tenants t LEFT JOIN business_profile bp ON bp.tenant_id = t.id WHERE t.id = $1`, [j.tenant_id])).rows[0] || {};
  const company = await require('./crmSubsidiaries').brandName(j.tenant_id, j.deal_id, t.company_name).catch(() => t.company_name);
  const day = ymd(j.day);
  const list = (h, items) => items.length ? [{ t: 'h', text: h }, ...items.map(x => ({ t: 'p', text: '-  ' + x, indent: 6 }))] : [];
  const B = [
    { t: 'title', text: 'Daily Report', sub: [company, t.address, t.phone].filter(Boolean).join(' · ') },
    { t: 'kv', label: 'Project', value: deal ? deal.title : j.job }, { t: 'kv', label: 'Client', value: (deal && deal.contact_name) || j.client || '' },
    ...(deal && deal.property_address ? [{ t: 'kv', label: 'Address', value: deal.property_address }] : []),
    { t: 'kv', label: 'Date', value: dayName(day) }, { t: 'kv', label: 'Project manager', value: j.pm_name || '' },
    { t: 'h', text: 'Summary' }, { t: 'p', text: s.headline || 'Daily update.' },
    ...list('Done today', s.done || []), ...list('Problems and delays', (s.issues || []).map(i => (i.urgent ? 'URGENT: ' : '') + i.text)), ...list('Next', s.next || []),
    ...list('Client', s.client || []), ...list('Materials and deliveries', s.materials || []),
    ...blocksFromLines(sectionLines)
  ];
  // The photos, by area, in the order they were added.
  const ids = j.photo_file_ids || [];
  if (ids.length) {
    const files = (await query(`SELECT id, filename, content_type, data, drive_id, created_at FROM crm_files WHERE id = ANY($1::uuid[]) ORDER BY created_at`, [ids])).rows;
    const tags = j.photo_areas || {};
    const byArea = new Map();
    let total = 0;
    for (const f of files) {
      const area = tags[f.id] || 'General';
      if (!byArea.has(area)) byArea.set(area, []);
      const buf = total < PHOTO_BYTES_MAX ? await photoBytes(f, j.tenant_id) : null;
      if (buf) total += buf.length;
      byArea.get(area).push({ buf, name: f.filename, caption: `${area} · ${new Date(f.created_at).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' })}` });
    }
    B.push({ t: 'h', text: `Photos (${files.length})` });
    for (const [area, items] of byArea) { B.push({ t: 'photos', label: `${area} (${items.length})`, items }); }
  }
  return require('./simplePdf').build(B, { footer: `${company} · Daily report · ${deal ? deal.title : j.job} · ${day}` });
}

// Saved in the job's files (Daily reports) and so in the client's Drive folder. Returns the file.
async function saveReport(j, s, sectionLines) {
  const buf = await buildPdf(j, s, sectionLines);
  const day = ymd(j.day);
  return require('./crmPortal').addFile({ tenantId: j.tenant_id, dealId: j.deal_id, filename: `${day} Daily report - ${String(j.job).replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 60)}.pdf`, buffer: buf,
    caption: s.headline || 'Daily report', shared: false, folder: 'reports', userId: j.user_id, newVersion: false });
}

// ---------- every submission: a notice ----------
async function notifySubmitted(j, s, file, { send = null, appUrl = require('./appUrl').appUrl() } = {}) {
  const mail = send || require('./email').sendEmail;
  const watchers = (await watchersOf(j.tenant_id)).filter(w => w.id !== j.user_id);
  if (!watchers.length) return { sent: 0 };
  const day = ymd(j.day);
  const late = (await query(`SELECT 1 FROM app_flags WHERE key = $1`, [`job_missing:${j.tenant_id}:${day}`])).rowCount > 0;
  // The report goes up to Drive in the background: wait a little for its Drive link (up to 20 seconds).
  const link = async () => (file ? (await query(`SELECT drive_link FROM crm_files WHERE id = $1`, [file.id])).rows[0] : null);
  let f = await link();
  if (file && f && !f.drive_link && (await require('./crmDrive').driveOn(j.tenant_id).catch(() => null))) {
    for (let k = 0; k < 10 && f && !f.drive_link; k++) { await new Promise(r => setTimeout(r, 2000)); f = await link(); }
  }
  const where = f && f.drive_link ? f.drive_link : `${appUrl}/crm/app#job/${j.deal_id}`;
  const urgent = (s.issues || []).filter(i => i.urgent).length;
  const photos = (j.photo_file_ids || []).length;
  // Fridays: next week's plan (phase 6), so it's in front of them too.
  const nw = (j.answers || {}).next_week;
  const plan = nw && Array.isArray(nw.items) ? nw.items.map(x => (typeof x === 'string' ? x : [x.what, x.days || x.when, x.who].filter(Boolean).join(' · '))).filter(Boolean) : [];
  let sent = 0;
  for (const w of watchers) {
    const first = String(w.name || '').split(/\s+/)[0] || 'there';
    const text = `Hi ${first},\n\n${j.pm_name || 'The PM'} sent the daily update for ${j.job}${late ? ' (after the 5pm list)' : ''}.\n\n${s.headline || ''}${urgent ? `\n\n${urgent} urgent problem${urgent > 1 ? 's' : ''} (you were told separately).` : ''}\n\nThe written report, with ${photos} photo${photos === 1 ? '' : 's'}, is in the client’s folder (Daily reports):\n${where}${plan.length ? `\n\nNext week’s plan:\n${plan.map(p => `- ${p}`).join('\n')}` : ''}`;
    await mail({ essential: true, to: w.email, subject: `Daily update in: ${j.job} (${j.pm_name || 'PM'})`, text,
      html: `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;line-height:1.55;max-width:560px"><p>Hi ${esc(first)},</p><p><b>${esc(j.pm_name || 'The PM')}</b> sent the daily update for <b>${esc(j.job)}</b>${late ? ' (after the 5pm list)' : ''}.</p><p>${esc(s.headline || '')}</p>${urgent ? `<p style="color:#c01b1b"><b>${urgent} urgent problem${urgent > 1 ? 's' : ''}</b> (you were told separately).</p>` : ''}<p>The written report, with ${photos} photo${photos === 1 ? '' : 's'}, is in the client’s folder (Daily reports):<br><a href="${esc(where)}">Open the report</a></p>${plan.length ? `<p style="margin-bottom:4px"><b>Next week’s plan</b></p><ul style="margin-top:0">${plan.map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}</div>` })
      .then(() => sent++).catch(e => console.error('[crmDailyReports] notice failed:', e.message));
  }
  return { sent };
}

// ---------- 5pm: who hasn't sent theirs ----------
async function processMissing({ now = new Date(), send = null, appUrl = require('./appUrl').appUrl(), onlyTenantId = null } = {}) {
  const c = clock(now);
  const sum = { sent: 0 };
  if (['Sat', 'Sun'].includes(c.weekday) || c.minutes < 17 * 60 || c.minutes >= 21 * 60) return sum;
  const mail = send || require('./email').sendEmail;
  const day = localDay(now);
  const tenants = (await query(`SELECT DISTINCT tenant_id FROM crm_job_updates WHERE day = $1 AND ($2::uuid IS NULL OR tenant_id = $2::uuid)`, [day, onlyTenantId])).rows;
  for (const { tenant_id: tid } of tenants) {
    const key = `job_missing:${tid}:${day}`;
    if (!(await query(`INSERT INTO app_flags (key, value) VALUES ($1, '{}') ON CONFLICT (key) DO NOTHING RETURNING key`, [key])).rowCount) continue;
    const rows = (await query(`SELECT j.status, j.started_at, d.title AS job, COALESCE(u.name, u.email) AS pm FROM crm_job_updates j JOIN crm_deals d ON d.id = j.deal_id JOIN users u ON u.id = j.user_id
      WHERE j.tenant_id = $1 AND j.day = $2 ORDER BY u.name, d.title`, [tid, day])).rows;
    if (!rows.length) continue;
    const missing = rows.filter(r => r.status !== 'done');
    const byPm = new Map();
    for (const r of missing) { if (!byPm.has(r.pm)) byPm.set(r.pm, []); byPm.get(r.pm).push(`${r.job}${r.status === 'started' ? ' (started, not submitted)' : ''}`); }
    const lines = [...byPm].map(([pm, jobs]) => `${pm}: ${jobs.join(', ')}`);
    const watchers = await watchersOf(tid);
    for (const w of watchers) {
      const first = String(w.name || '').split(/\s+/)[0] || 'there';
      const subject = missing.length ? `Not in yet: ${missing.length} of ${rows.length} daily updates (${[...byPm.keys()].join(', ')})` : `All ${rows.length} daily updates are in`;
      const text = missing.length
        ? `Hi ${first},\n\nAs of 5pm, these daily updates haven’t been sent:\n\n${lines.map(l => `- ${l}`).join('\n')}\n\n${rows.length - missing.length} of ${rows.length} are in. You’ll get a notice if any come in later.\n\nJobs: ${appUrl}/crm/app#jobs`
        : `Hi ${first},\n\nEvery PM sent today’s daily update: ${rows.length} of ${rows.length}. The reports are in each client’s folder.`;
      await mail({ essential: true, to: w.email, subject: subject.slice(0, 150), text,
        html: `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;line-height:1.55;max-width:560px"><p>Hi ${esc(first)},</p>${missing.length ? `<p>As of 5pm, <b>these daily updates haven’t been sent</b>:</p><ul>${[...byPm].map(([pm, jobs]) => `<li><b>${esc(pm)}</b>: ${esc(jobs.join(', '))}</li>`).join('')}</ul><p>${rows.length - missing.length} of ${rows.length} are in. You’ll get a notice if any come in later.</p><p><a href="${appUrl}/crm/app#jobs">Open Jobs</a></p>` : `<p>Every PM sent today’s daily update: <b>${rows.length} of ${rows.length}</b>. The reports are in each client’s folder.</p>`}</div>` })
        .then(() => sum.sent++).catch(e => console.error('[crmDailyReports] 5pm notice failed:', e.message));
    }
  }
  return sum;
}

module.exports = { watchersOf, buildPdf, saveReport, notifySubmitted, processMissing, blocksFromLines, photoBytes };
