// Transactional email via Resend, called with plain fetch — matches this
// codebase's hand-rolled fetch-wrapper style (routes/social.js, lib/anthropic.js)
// rather than pulling in an SDK dependency for one endpoint.

// RESEND_API_BASE points at a stand-in when testing locally; normally Resend itself.
const RESEND_BASE = () => process.env.RESEND_API_BASE || 'https://api.resend.com';

// The site-wide pause (app_flags 'email_pause'): while it's on, automatic email is held
// (reminders, follow-ups, digests, a stage's emails, alerts…). What still goes out: sign-in
// codes and password resets (essential), and anything a person sent themselves, meaning
// whatever is sent while a signed-in team member's own request runs (asPerson below):
// an invite, an estimate, an invoice, an email they wrote. Automatic emails that a person's
// action sets off pass `automatic: true` so they're still held. Each email held back is
// logged in email_held. Checked at most every 20 seconds.
const { AsyncLocalStorage } = require('async_hooks');
const PERSON = new AsyncLocalStorage();
function asPerson(req, res, next) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.session && req.session.userId) return PERSON.run({ person: true }, next);
  next();
}
const sentByPerson = () => !!(PERSON.getStore() || {}).person;
let PAUSE = { at: 0, on: false };
async function paused() {
  if (Date.now() - PAUSE.at < 20000) return PAUSE.on;
  let on = false;
  try { on = !!(((await require('../db').query(`SELECT value FROM app_flags WHERE key = 'email_pause'`)).rows[0] || {}).value || {}).on; } catch (e) { on = PAUSE.on; }
  PAUSE = { at: Date.now(), on };
  return on;
}
async function setPaused(on) {
  const { query } = require('../db');
  await query(`INSERT INTO app_flags (key, value, updated_at) VALUES ('email_pause', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify({ on: !!on })]);
  PAUSE = { at: Date.now(), on: !!on };
  return { on: !!on };
}

async function sendEmail({ to, subject, html, text, replyTo, fromName, fromAddress, bcc, cc, headers, attachments, essential = false, automatic = false, approved = false, approval = null }) {
  // The approval rule (lib/crmApprovals.js): an automatic email to someone outside the company
  // waits for the project's PM. What a person sends themselves, sign-in codes, and approved
  // emails go straight on.
  if (!essential && !approved && !(sentByPerson() && !automatic)) {
    try {
      const a = await require('./crmApprovals').interceptEmail({ to, subject, html, text, replyTo, fromName, fromAddress, bcc, cc, headers, attachments, approval });
      if (a) return { id: null, held: true, approval: String(a.id) };
    } catch (e) {
      // Never send something that should have waited: held, and the reason logged.
      console.error('[email] approval check failed, holding it:', e.message);
      return { id: null, held: true, error: e.message };
    }
  }
  if (!essential && !approved && !(sentByPerson() && !automatic) && await paused()) {
    const list = (Array.isArray(to) ? to : [to]).filter(Boolean);
    try { for (const e of list.length ? list : [null]) await require('../db').query('INSERT INTO email_held (to_email, subject) VALUES ($1, $2)', [e ? String(e).slice(0, 300) : null, String(subject || '').slice(0, 300)]); } catch (e) { /* the log is best-effort */ }
    return { id: null, paused: true };
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error('RESEND_API_KEY is not set on the server.');
  }
  const defaultFrom = process.env.RESEND_FROM_EMAIL || 'Eagle I <onboarding@resend.dev>';
  // The actual send address has to stay on a domain this Resend account has
  // verified (SPF/DKIM) — Resend, like any provider, rejects (or spam-flags)
  // a From address on a domain it doesn't control. What we CAN honestly do
  // is swap the display name to the tenant's business name, so a recipient
  // sees e.g. "ABC Roofing" <onboarding@resend.dev> instead of "Eagle I"
  // <...> — real per-tenant sending would need each tenant to verify their
  // own domain with Resend, a whole separate setup flow, not something
  // this code can do on their behalf.
  const addressMatch = defaultFrom.match(/<([^>]+)>\s*$/);
  const defaultName = defaultFrom.replace(/<[^<>]*>\s*$/, '').trim().replace(/^"(.*)"$/, '$1') || null;
  // A company that has verified its own sending domain (lib/sendingDomain.js)
  // sends from its own address instead of the shared one.
  const senderAddress = fromAddress && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(fromAddress) ? fromAddress
    : (addressMatch ? addressMatch[1] : defaultFrom);
  // Quoted per RFC 5322 so a company name containing a comma, colon, or
  // quote (e.g. "Smith, Jones & Co") can't be misread as a second address
  // or break the header. Falls back to the default display name (not just
  // dropping it) so a caller that passes fromAddress without fromName still
  // gets a real name attached — previously this silently discarded
  // fromAddress entirely and fell back to the shared default sender.
  const displayName = fromName || defaultName;
  const quotedName = displayName ? `"${displayName.replace(/[\\"]/g, '\\$&')}"` : null;
  const from = quotedName ? `${quotedName} <${senderAddress}>` : senderAddress;

  const payload = { from, to: Array.isArray(to) ? to : [to], subject, html, text };
  // Reply-To is either a reply+<kind>-<id>@<inbound domain> address this
  // app controls (see buildReplyToAddress — lets a reply be captured by
  // routes/inboundEmail.js and shown on the dashboard, then relayed on),
  // or — when inbound isn't configured — the tenant's own email directly,
  // so a reply still reaches them via plain email routing either way.
  // Omitted entirely when neither is available (reply then just goes to
  // `from`).
  if (replyTo) payload.reply_to = replyTo;
  // Lets a tenant with a verified sending domain see a real copy of their
  // own outreach land in an inbox they actually check, instead of only
  // being visible in Eagle I's dashboard or Resend's own logs.
  if (bcc) payload.bcc = [bcc];
  // Extra message headers (e.g. List-Unsubscribe on outreach email).
  if (headers) payload.headers = headers;
  if (cc && cc.length) payload.cc = cc;
  // Files: [{ filename, content (base64) }].
  if (attachments && attachments.length) payload.attachments = attachments;

  const r = await fetch(`${RESEND_BASE()}/emails`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload)
  });
  const body = await r.json();
  if (!r.ok) {
    throw new Error(body.message || `Resend request failed (${r.status})`);
  }
  return body; // { id }
}

// Fetches the full body of an email Resend received on our behalf — the
// email.received webhook itself only carries metadata (from/to/subject),
// not text/html, so this is a required second call to actually show a
// reply's content anywhere.
async function getReceivedEmail(emailId) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error('RESEND_API_KEY is not set on the server.');
  }
  const r = await fetch(`${RESEND_BASE()}/emails/receiving/${emailId}`, {
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  const body = await r.json();
  if (!r.ok) {
    throw new Error(body.message || `Resend request failed (${r.status})`);
  }
  return body; // { from, to, subject, html, text, ... }
}

// One attachment of a received email, as bytes (a vendor's quote). Resend lists
// attachments on the received email; each has a short-lived download link.
async function getReceivedAttachment(emailId, att) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey || !att) return null;
  let url = att.download_url || null;
  if (!url && emailId && att.id) {
    const r = await fetch(`${RESEND_BASE()}/emails/receiving/${emailId}/attachments/${att.id}`, { headers: { Authorization: `Bearer ${apiKey}` } });
    if (!r.ok) return null;
    url = (await r.json()).download_url || null;
  }
  if (!url || !/^https:\/\//.test(url)) return null;
  const f = await fetch(url);
  if (!f.ok) return null;
  return Buffer.from(await f.arrayBuffer());
}

const REPLY_KINDS = new Set(['vendor', 'review', 'partner', 'crm', 'day', 'bid', 'gantt', 'coquote']);

// A reply+<kind>-<id>@<inbound domain> address, unique per outreach send —
// how routes/inboundEmail.js's webhook matches an incoming reply back to
// the exact vendor_outreach/review_requests row it's for. Returns null
// when RESEND_INBOUND_DOMAIN isn't configured, so callers can fall back to
// reply-straight-to-the-tenant instead.
function buildReplyToAddress(kind, id) {
  if (!REPLY_KINDS.has(kind)) throw new Error(`Unknown reply kind "${kind}".`);
  const domain = process.env.RESEND_INBOUND_DOMAIN;
  if (!domain) return null;
  return `reply+${kind}-${id}@${domain}`;
}

module.exports = { sendEmail, paused, setPaused, getReceivedEmail, getReceivedAttachment, buildReplyToAddress, asPerson, sentByPerson };
