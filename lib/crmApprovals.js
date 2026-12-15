// The approval rule: Eagle I does the work on its own (drafts, emails to customers, subs and
// vendors, schedule changes, change orders, draw requests, reports), but nothing goes out until
// the project's PM approves it: approve, edit or reject. Unanswered, the PM is reminded, then
// the company's backup approver (Samantha at Levi Homes) is told. Every decision is kept.
//
// Emails are caught in one place, lib/email.js: an automatic email (not one a person sent
// themselves) to anyone outside the company, for a company on the CRM, becomes an approval
// holding the exact email. Other actions call create() with an executor registered here.
const { query } = require('../db');

const KINDS = { email: 'Email to a customer', sub_contact: 'Email to a sub or vendor', schedule: 'Schedule change', change_order: 'Change order', draw: 'Draw request', crew: 'Who’s working notice', report: 'Report', other: 'Other' };
const DEFAULTS = { remindHours: 4, escalateHours: 24 };
const EXECUTORS = {};
function register(kind, fn) { EXECUTORS[kind] = fn; }
// Executors that live in modules loaded on first use.
const LAZY = { schedule: './crmGantt', change_order: './crmChangeOrders', report: './crmWeeklyReports', draw: './crmDrawRequests', crew: './crmCrewNotices' };

function err(message, status = 400) { const e = new Error(message); e.status = status; return e; }
const clip = (s, n) => (s == null ? null : String(s).trim().slice(0, n) || null);
const emailsOf = (v) => (Array.isArray(v) ? v : [v]).filter(Boolean).map(x => String(x).toLowerCase().match(/[^\s<>"]+@[^\s<>"]+/)).filter(Boolean).map(m => m[0]);

async function settingsOf(tenantId) {
  const raw = await require('./crm').rawCrmSettings(tenantId).catch(() => ({}));
  const a = (raw && raw.approvals) || {};
  return {
    remindHours: Number.isFinite(+a.remindHours) && +a.remindHours > 0 ? +a.remindHours : DEFAULTS.remindHours,
    escalateHours: Number.isFinite(+a.escalateHours) && +a.escalateHours > 0 ? +a.escalateHours : DEFAULTS.escalateHours,
    backupUserId: typeof a.backupUserId === 'string' ? a.backupUserId : null
  };
}
async function saveSettings(tenantId, patch) {
  const cur = await settingsOf(tenantId);
  const next = { ...cur };
  if (patch.remindHours !== undefined) next.remindHours = Math.min(72, Math.max(1, Math.round(+patch.remindHours || DEFAULTS.remindHours)));
  if (patch.escalateHours !== undefined) next.escalateHours = Math.min(168, Math.max(2, Math.round(+patch.escalateHours || DEFAULTS.escalateHours)));
  if (patch.backupUserId !== undefined) {
    if (patch.backupUserId && !(await query(`SELECT 1 FROM users WHERE id::text = $1 AND tenant_id = $2 AND disabled_at IS NULL`, [String(patch.backupUserId), tenantId])).rows.length) throw err('That person isn’t on the team.');
    next.backupUserId = patch.backupUserId || null;
  }
  if (next.escalateHours <= next.remindHours) next.escalateHours = next.remindHours + 1;
  const raw = await require('./crm').rawCrmSettings(tenantId);
  await query('UPDATE business_profile SET crm_settings = $1 WHERE tenant_id = $2', [JSON.stringify({ ...raw, approvals: next }), tenantId]);
  return next;
}

// Who approves for a project: its project manager, else whoever handles it, else the owner.
async function approverFor(tenantId, dealId) {
  if (dealId) {
    const d = (await query(`SELECT d.pm_user_id, d.owner_user_id FROM crm_deals d WHERE d.id = $1 AND d.tenant_id = $2`, [dealId, tenantId])).rows[0];
    for (const id of [d && d.pm_user_id, d && d.owner_user_id]) {
      if (id && (await query(`SELECT 1 FROM users WHERE id = $1 AND disabled_at IS NULL`, [id])).rows.length) return id;
    }
  }
  const o = (await query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner' AND disabled_at IS NULL AND NOT checkin_excluded AND app IN ('crm', 'both') ORDER BY created_at LIMIT 1`, [tenantId])).rows[0];
  return o ? o.id : null;
}
// Who hears when the PM doesn't answer: the one picked in settings, else the first admin, else the owner.
async function backupFor(tenantId, approverId) {
  const s = await settingsOf(tenantId);
  if (s.backupUserId && s.backupUserId !== approverId) return s.backupUserId;
  const r = (await query(`SELECT id FROM users WHERE tenant_id = $1 AND role IN ('admin', 'owner') AND disabled_at IS NULL AND NOT checkin_excluded AND app IN ('crm', 'both') AND id IS DISTINCT FROM $2
    ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, created_at LIMIT 1`, [tenantId, approverId])).rows[0];
  return r ? r.id : null;
}

async function create({ tenantId, dealId = null, kind = 'other', title, toLabel = null, payload }) {
  const approver = await approverFor(tenantId, dealId);
  const row = (await query(
    `INSERT INTO crm_approvals (tenant_id, deal_id, kind, title, to_label, payload, approver_user_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [tenantId, dealId, KINDS[kind] ? kind : 'other', clip(title, 300) || 'Waiting for approval', clip(toLabel, 300), JSON.stringify(payload || {}), approver])).rows[0];
  if (dealId) await require('./crm').logActivity({ tenantId, dealId, kind: 'system', body: `Waiting for approval: ${KINDS[row.kind].toLowerCase()}${toLabel ? ` to ${clip(toLabel, 120)}` : ''}, “${clip(title, 140)}”.` }).catch(() => {});
  return row;
}

// ---------- emails (from lib/email.js) ----------
// The team's own addresses never need approval: only email leaving the company does.
async function companyOf(recipients, hint) {
  if (hint && hint.tenantId) return { tenantId: hint.tenantId, dealId: hint.dealId || null, kind: hint.kind || null, who: null };
  for (const em of recipients) {
    const c = (await query(
      `SELECT d.tenant_id, d.id AS deal_id, c.name FROM crm_contacts c JOIN crm_deals d ON d.contact_id = c.id JOIN tenants t ON t.id = d.tenant_id
       WHERE LOWER(c.email) = $1 AND 'crm' = ANY(t.products) ORDER BY d.last_activity_at DESC LIMIT 1`, [em])).rows[0];
    if (c) return { tenantId: c.tenant_id, dealId: c.deal_id, kind: 'email', who: c.name };
    const v = (await query(`SELECT v.tenant_id, v.name FROM crm_vendors v JOIN tenants t ON t.id = v.tenant_id WHERE LOWER(v.email) = $1 AND v.archived = false AND 'crm' = ANY(t.products) LIMIT 1`, [em])).rows[0];
    if (v) return { tenantId: v.tenant_id, dealId: null, kind: 'sub_contact', who: v.name };
  }
  return null;
}
// Returns the approval it became, or null when it isn't one to hold (internal, or not a CRM company's).
async function interceptEmail(msg) {
  const all = [...emailsOf(msg.to), ...emailsOf(msg.cc)];
  if (!all.length) return null;
  const team = new Set((await query(`SELECT LOWER(email) AS e FROM users WHERE LOWER(email) = ANY($1)`, [all])).rows.map(r => r.e));
  const outside = all.filter(e => !team.has(e));
  if (!outside.length) return null;
  const co = await companyOf(outside, msg.approval);
  if (!co) return null;
  const { approval, essential, automatic, ...email } = msg;
  const a = await create({ tenantId: co.tenantId, dealId: (approval && approval.dealId) || co.dealId, kind: (approval && approval.kind) || co.kind || 'email',
    title: (approval && approval.title) || email.subject || '(no subject)', toLabel: co.who ? `${co.who} <${outside[0]}>` : outside.join(', '),
    payload: { email, ...(approval && approval.ref ? { ref: approval.ref } : {}) } });
  return a;
}

// ---------- deciding ----------
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const textToHtml = (t) => `<div style="font-family:Arial,sans-serif;font-size:17px;color:#14202b;line-height:1.55;max-width:560px">${String(t || '').split(/\n{2,}/).map(p => `<p>${esc(p).replace(/\n/g, '<br>').replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}</p>`).join('')}</div>`;
// The words of an email, for reading and editing.
function textOf(email) {
  if (email.text) return String(email.text);
  return String(email.html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\n{3,}/g, '\n\n').trim();
}

async function mayDecide(user, a) {
  if (!user || user.tenant_id !== a.tenant_id) return false;
  if (a.approver_user_id === user.id || ['owner', 'admin'].includes(user.role)) return true;
  return (await backupFor(a.tenant_id, a.approver_user_id)) === user.id;
}

async function load(tenantId, id) {
  if (!/^\d{1,18}$/.test(String(id))) throw err('Not found.', 404);
  const a = (await query(`SELECT * FROM crm_approvals WHERE id = $1 AND tenant_id = $2`, [id, tenantId])).rows[0];
  if (!a) throw err('Not found.', 404);
  return a;
}

async function decide({ tenantId, user, id, decision, edits = null, reason = null }) {
  const a = await load(tenantId, id);
  if (!(await mayDecide(user, a))) throw err('Only the project’s PM (or the owner, an admin or the backup) can decide this.', 403);
  if (a.status !== 'pending') throw err(a.status === 'approved' ? 'This was already approved.' : 'This was already decided.', 409);
  // Claim it first, so two people can't both send it.
  const claimed = (await query(`UPDATE crm_approvals SET status = $3, decided_at = now(), decided_by = $4, reason = $5 WHERE id = $1 AND tenant_id = $2 AND status = 'pending' RETURNING *`,
    [a.id, tenantId, decision === 'reject' ? 'rejected' : 'approved', user.id, clip(reason, 1000)])).rows[0];
  if (!claimed) throw err('Someone else just decided this.', 409);
  let result = null, changed = null;
  if (decision !== 'reject') {
    try {
      if (a.payload && a.payload.email) {
        const email = { ...a.payload.email };
        if (edits && (edits.subject !== undefined || edits.text !== undefined)) {
          changed = {};
          if (edits.subject !== undefined && clip(edits.subject, 300) && clip(edits.subject, 300) !== email.subject) { changed.subject = { from: email.subject, to: clip(edits.subject, 300) }; email.subject = clip(edits.subject, 300); }
          if (edits.text !== undefined && String(edits.text).trim() && String(edits.text).trim() !== textOf(a.payload.email).trim()) { changed.text = true; email.text = String(edits.text).trim().slice(0, 20000); email.html = textToHtml(email.text); }
          if (!Object.keys(changed).length) changed = null;
        }
        const r = await require('./email').sendEmail({ ...email, approved: true });
        result = r && r.id ? 'Sent' : r && r.paused ? 'Held by the email pause' : 'Sent';
      } else if (EXECUTORS[a.kind] || (LAZY[a.kind] && (require(LAZY[a.kind]), EXECUTORS[a.kind]))) {
        result = clip(await EXECUTORS[a.kind]({ tenantId, user, approval: a, payload: a.payload, edits }), 500) || 'Done';
      } else result = 'Approved';
    } catch (e) {
      await query(`UPDATE crm_approvals SET status = 'failed', result = $2 WHERE id = $1`, [a.id, clip(e.message, 500)]);
      throw err(`Approved, but it didn’t go out: ${e.message}`, 502);
    }
  }
  await query(`UPDATE crm_approvals SET result = $2, edits = $3 WHERE id = $1`, [a.id, result, changed ? JSON.stringify(changed) : null]);
  // The automatic email it came from (lib/crmPlaybooks.js): now sent, or not.
  const ref = a.payload && a.payload.ref;
  if (ref && ref.playbookSendId) await query(`UPDATE crm_playbook_sends SET status = $2, sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE sent_at END, cancel_reason = CASE WHEN $2 = 'cancelled' THEN 'rejected' ELSE cancel_reason END WHERE id = $1 AND status = 'approval'`,
    [ref.playbookSendId, decision === 'reject' ? 'cancelled' : 'sent']).catch(e => console.error('[crmApprovals] playbook status:', e.message));
  // A change order's quote request (lib/crmChangeOrders.js): now sent, or not.
  if (ref && ref.coQuoteId) await require('./crmChangeOrders').quoteDecided(ref.coQuoteId, decision !== 'reject').catch(e => console.error('[crmApprovals] quote status:', e.message));
  // A weekly client report (lib/crmWeeklyReports.js) rejected: not sent this week.
  if (decision === 'reject' && a.payload && a.payload.weeklyReportId) await query(`UPDATE crm_client_reports SET status = 'skipped', decided_by = $2, updated_at = now() WHERE id = $1 AND status = 'pending'`, [a.payload.weeklyReportId, user.id]).catch(e => console.error('[crmApprovals] weekly report:', e.message));
  // A draw request (lib/crmDrawRequests.js) rejected: set aside.
  if (decision === 'reject' && a.payload && a.payload.crewNoticeId) await require('./crmCrewNotices').skip(a.payload.crewNoticeId, user.id).catch(e => console.error('[crmApprovals] crew notice status:', e.message));
  if (decision === 'reject' && a.payload && a.payload.drawRequestId) await require('./crmDrawRequests').skip(a.payload.drawRequestId, user.id).catch(e => console.error('[crmApprovals] draw status:', e.message));
  await query(`UPDATE crm_inbox SET status = 'done', resolved_at = now() WHERE tenant_id = $1 AND dedupe_key LIKE $2 AND status = 'open'`, [tenantId, `approval:${a.id}:%`]);
  const verb = decision === 'reject' ? 'Rejected' : changed ? 'Edited and approved' : 'Approved';
  const what = `${KINDS[a.kind] || 'Item'}${a.to_label ? ` to ${a.to_label}` : ''}: “${a.title}”`;
  await require('./crmAudit').log({ tenantId, actor: user, action: decision === 'reject' ? 'approval_rejected' : 'approval_approved', targetId: a.id, targetName: what, detail: [verb, reason ? `Why: ${reason}` : null, result].filter(Boolean).join('. ') });
  if (a.deal_id) await require('./crm').logActivity({ tenantId, dealId: a.deal_id, kind: 'system', userId: user.id, body: `${verb} by ${user.name || user.email}: ${what}${reason ? ` (${clip(reason, 200)})` : ''}.` }).catch(() => {});
  return view({ ...a, ...claimed, result, edits: changed });
}

// ---------- deciding from the email (no sign-in) ----------
// The reminder email carries a link for the PM (and the backup's email one for the backup): it
// shows what's waiting, with Approve and Reject. It works only for that person, only while it's
// waiting, and for 14 days. Ones that need checking first (a draw's amount, who's coming, the
// weekly report) open in Eagle I instead.
const crypto = require('crypto');
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
async function linkFor(a, userId, appUrl = require('./appUrl').appUrl()) {
  if (!userId) return `${appUrl}/crm/app#approvals`;
  const token = crypto.randomBytes(24).toString('hex');
  await query(`INSERT INTO crm_approval_links (token_hash, approval_id, user_id) VALUES ($1, $2, $3)`, [tokenHash(token), a.id, userId]);
  return `${appUrl}/ap/${token}`;
}
async function byLink(token) {
  if (!/^[0-9a-f]{48}$/.test(String(token || ''))) throw err('This link isn’t right. Use the link in the email.', 404);
  const l = (await query(`SELECT l.approval_id, u.id, u.tenant_id, u.role, u.name, u.email FROM crm_approval_links l JOIN users u ON u.id = l.user_id
    WHERE l.token_hash = $1 AND l.created_at > now() - interval '14 days' AND u.disabled_at IS NULL`, [tokenHash(token)])).rows[0];
  if (!l) throw err('This link has expired. Open Eagle I to see what’s waiting.', 404);
  const a = (await query(`${SELECT} WHERE a.id = $1`, [l.approval_id])).rows[0];
  if (!a) throw err('This was removed.', 404);
  return { a, user: { id: l.id, tenant_id: l.tenant_id, role: l.role, name: l.name, email: l.email } };
}
const CHECK_FIRST = (a) => !!(a.payload && (a.payload.drawRequestId || a.payload.crewNoticeId || a.payload.weeklyReportId)) || a.kind === 'change_order';
async function linkView(token) {
  const { a, user } = await byLink(token);
  const v = view(a);
  return { ...v, you: user.name || user.email, checkFirst: CHECK_FIRST(a), appLink: `${require('./appUrl').appUrl()}/crm/app#approvals` };
}
async function reviseByLink(token, said) {
  const { a, user } = await byLink(token);
  return require('./crmRevise').revise({ tenantId: a.tenant_id, user, id: a.id, said });
}
async function decideByLink(token, { decision, reason = null }) {
  const { a, user } = await byLink(token);
  if (!['approve', 'reject'].includes(decision)) throw err('Tap Approve or Reject.');
  if (decision === 'approve' && CHECK_FIRST(a)) throw err('This one needs checking first. Open it in Eagle I.', 409);
  return decide({ tenantId: a.tenant_id, user, id: a.id, decision, reason });
}

// ---------- lists ----------
function view(a) {
  const email = a.payload && a.payload.email;
  return {
    id: String(a.id), kind: a.kind, kindLabel: KINDS[a.kind] || 'Other', title: a.title, to: a.to_label, dealId: a.deal_id, deal: a.deal_title || null,
    status: a.status, createdAt: a.created_at, decidedAt: a.decided_at, decidedBy: a.decided_by_name || null, approver: a.approver_name || null, approverId: a.approver_user_id,
    reason: a.reason, result: a.result, edited: !!a.edits, reminded: !!a.reminded_at, escalated: !!a.escalated_at,
    reportId: (a.payload && a.payload.weeklyReportId) || null,
    drawRequestId: (a.payload && a.payload.drawRequestId) || null,
    crewNoticeId: (a.payload && a.payload.crewNoticeId) || null,
    subject: email ? email.subject : null, text: email ? textOf(email).slice(0, 20000) : (a.payload && a.payload.summary) || null,
    canChange: require('./crmRevise').canRevise(a), revisions: (a.payload && Array.isArray(a.payload.revisions) ? a.payload.revisions : []).slice(-3)
  };
}
const SELECT = `SELECT a.*, d.title AS deal_title, COALESCE(au.name, au.email) AS approver_name, COALESCE(du.name, du.email) AS decided_by_name
  FROM crm_approvals a LEFT JOIN crm_deals d ON d.id = a.deal_id LEFT JOIN users au ON au.id = a.approver_user_id LEFT JOIN users du ON du.id = a.decided_by`;

// What's waiting: mine (as the PM), plus everything for the owner, admins and the backup.
async function pending({ tenantId, user, all = false }) {
  const boss = ['owner', 'admin'].includes(user.role) || (await settingsOf(tenantId)).backupUserId === user.id;
  const rows = (await query(`${SELECT} WHERE a.tenant_id = $1 AND a.status = 'pending' AND ($2::boolean OR a.approver_user_id = $3) ORDER BY a.created_at LIMIT 200`, [tenantId, !!(all && boss), user.id])).rows;
  return { items: rows.map(view), canSeeAll: boss };
}
async function log({ tenantId, user, dealId = null, limit = 100 }) {
  const boss = ['owner', 'admin'].includes(user.role);
  const rows = (await query(`${SELECT} WHERE a.tenant_id = $1 AND a.status <> 'pending' AND ($2::uuid IS NULL OR a.deal_id = $2) AND ($3::boolean OR a.approver_user_id = $4 OR a.decided_by = $4)
    ORDER BY a.decided_at DESC NULLS LAST LIMIT $5`, [tenantId, dealId, boss, user.id, Math.min(+limit || 100, 300)])).rows;
  return rows.map(view);
}
async function counts(tenantId, userId) {
  return (await query(`SELECT COUNT(*)::int AS n FROM crm_approvals WHERE tenant_id = $1 AND status = 'pending' AND approver_user_id = $2`, [tenantId, userId])).rows[0].n;
}

// ---------- reminders, then the backup ----------
async function processApprovals({ now = new Date(), send = null, appUrl = require('./appUrl').appUrl() } = {}) {
  const { sendEmail } = require('./email');
  const mail = send || sendEmail;
  const working = require('./crmEmailWatch').workingHours(now);
  const sum = { reminded: 0, escalated: 0 };
  if (!working) return sum;
  const rows = (await query(`${SELECT} WHERE a.status = 'pending' AND (a.reminded_at IS NULL OR a.escalated_at IS NULL) ORDER BY a.created_at LIMIT 300`)).rows;
  const cfg = new Map();
  for (const a of rows) {
    if (!cfg.has(a.tenant_id)) cfg.set(a.tenant_id, await settingsOf(a.tenant_id));
    const s = cfg.get(a.tenant_id);
    const hours = (now - new Date(a.created_at)) / 3600000;
    // In words people use: "3 hours", "a day", "7 days" (not "170 hours").
    const howLong = (h) => h < 1.5 ? 'an hour' : h < 24 ? `${Math.round(h)} hours` : h < 36 ? 'a day' : `${Math.round(h / 24)} days`;
    const link = `${appUrl}/crm/app#approvals`;
    const what = `${KINDS[a.kind] || 'An item'}${a.to_label ? ` to ${a.to_label}` : ''}: “${a.title}”${a.deal_title ? ` (${a.deal_title})` : ''}`;
    try {
      if (!a.reminded_at && hours >= s.remindHours && a.approver_user_id) {
        const u = (await query(`SELECT email, name FROM users WHERE id = $1`, [a.approver_user_id])).rows[0];
        await require('./crm').addInboxItem({ tenantId: a.tenant_id, dealId: a.deal_id, kind: 'approval', dedupeKey: `approval:${a.id}:remind`, title: `Waiting for your approval: ${clip(a.title, 120)}`, detail: `${what}. Waiting ${howLong(hours)}.` });
        // Gets through the email pause: an approval nobody hears about stops the work.
        if (u) await mail({ essential: true, to: u.email, subject: `Waiting for your approval: ${clip(a.title, 90)}`, text: `Hi ${String(u.name || '').split(' ')[0] || 'there'},\n\nThis is waiting for your OK before it goes out:\n${what}\n\n${CHECK_FIRST(a) ? 'See it here, no sign-in needed:' : 'Approve or reject it here, no sign-in needed:'}\n${await linkFor(a, a.approver_user_id, appUrl)}\n\nTo change it first, open Eagle I: ${link}\n\nIf it isn’t decided in the next ${Math.max(1, Math.round(s.escalateHours - hours))} hours, ${'your backup'} will be told.` });
        await query(`UPDATE crm_approvals SET reminded_at = now() WHERE id = $1`, [a.id]);
        sum.reminded++;
      } else if (a.reminded_at && !a.escalated_at && hours >= s.escalateHours) {
        const backup = await backupFor(a.tenant_id, a.approver_user_id);
        const b = backup ? (await query(`SELECT id, email, name FROM users WHERE id = $1`, [backup])).rows[0] : null;
        await require('./crm').addInboxItem({ tenantId: a.tenant_id, dealId: a.deal_id, kind: 'approval', dedupeKey: `approval:${a.id}:escalate`, title: `${a.approver_name || 'The PM'} hasn’t approved: ${clip(a.title, 110)}`, detail: `${what}. Waiting ${howLong(hours)}. You can approve, edit or reject it.` });
        // In the backup's 5pm email (lib/crmTeamMail.js); it's in Needs you straight away.
        if (b) await (require('./crmTeamMail').holder(a.tenant_id, { kind: 'job', dealId: a.deal_id, ref: `approval:${a.id}:escalate` }))({ to: b.email, subject: `Not approved yet (${howLong(hours)}): ${clip(a.title, 80)}`, text: `Hi ${String(b.name || '').split(' ')[0] || 'there'},\n\n${a.approver_name || 'The PM'} hasn’t approved this yet, after ${howLong(hours)}:\n${what}\n\n${CHECK_FIRST(a) ? 'See it here, no sign-in needed:' : 'Approve or reject it here, no sign-in needed:'}\n${await linkFor(a, b.id, appUrl)}\n\nTo change it first, open Eagle I: ${link}` });
        await query(`UPDATE crm_approvals SET escalated_at = now() WHERE id = $1`, [a.id]);
        sum.escalated++;
      }
    } catch (e) { console.error('[crmApprovals]', a.id, e.message); }
  }
  return sum;
}

module.exports = { mayDecide, linkFor, linkView, decideByLink, reviseByLink, KINDS, DEFAULTS, register, settingsOf, saveSettings, approverFor, backupFor, create, interceptEmail, decide, pending, log, counts, processApprovals, textOf, view };
