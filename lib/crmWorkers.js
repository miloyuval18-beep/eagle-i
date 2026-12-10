// Phase 11: worker ID cards. One card per person who works at a client's home, the company's
// own crew or a sub's: name, photo, company, trade and role, licenses, certifications and years
// of experience. The office keeps them up to date (Jobs → 🪪 ID cards); the daily notice to the
// client (lib/crmCrewNotices.js) shows the cards of whoever is coming.
const { query } = require('../db');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const PHOTO_MAX = 2.5 * 1024 * 1024;
const SOON_DAYS = 30;
function err(message, status = 400) { const e = new Error(message); e.status = status; return e; }
const text = (v, n) => { const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n); return s || null; };
const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const isUuid = (v) => /^[0-9a-f-]{36}$/i.test(String(v || ''));

// A license or certification: current, expiring within 30 days, or expired.
function standing(x, day = today()) {
  if (!x.expires) return 'current';
  if (x.expires < day) return 'expired';
  return x.expires <= addDays(day, SOON_DAYS) ? 'soon' : 'current';
}
function cleanQuals(list, kind) {
  return (Array.isArray(list) ? list : []).slice(0, 12).map(x => {
    const o = { name: text(x && x.name, 120) };
    if (kind === 'license') { o.number = text(x && x.number, 60); o.state = text(x && x.state, 30); } else o.issuer = text(x && x.issuer, 120);
    const e = String((x && x.expires) || '').slice(0, 10);
    o.expires = DATE_RE.test(e) ? e : null;
    return o;
  }).filter(x => x.name);
}

async function companyName(tenantId) {
  const t = (await query(`SELECT company_name FROM tenants WHERE id = $1`, [tenantId])).rows[0];
  return (t && t.company_name) || 'Our crew';
}

// The card as the office and the client see it.
function card(r, crewName, day = today()) {
  const years = r.experience_since ? Math.max(0, Number(day.slice(0, 4)) - r.experience_since) : null;
  const q = (l) => (l || []).map(x => ({ ...x, standing: standing(x, day) }));
  return {
    id: r.id, name: r.name, kind: r.kind, vendorId: r.vendor_id || null,
    company: r.kind === 'crew' ? crewName : (r.vendor_name || r.company || 'Subcontractor'),
    trade: r.trade || r.vendor_trade || null, role: r.role || null, years, skills: r.skills || [],
    licenses: q(r.licenses), certifications: q(r.certifications),
    phone: r.phone || null, email: r.email || null, notes: r.notes || null, active: r.active,
    hasPhoto: !!r.has_photo, photoAt: r.photo_at || null, updatedAt: r.updated_at
  };
}
const SELECT = `SELECT w.id, w.tenant_id, w.name, w.kind, w.vendor_id, w.company, w.trade, w.role, w.experience_since, w.skills, w.licenses, w.certifications,
  w.phone, w.email, w.notes, w.active, w.photo IS NOT NULL AS has_photo, w.photo_at, w.updated_at, v.name AS vendor_name, v.trade AS vendor_trade
  FROM crm_workers w LEFT JOIN crm_vendors v ON v.id = w.vendor_id`;

async function list(tenantId, { all = false } = {}) {
  const rows = (await query(`${SELECT} WHERE w.tenant_id = $1 ${all ? '' : 'AND w.active'} ORDER BY w.kind, COALESCE(v.name, w.company, ''), w.name`, [tenantId])).rows;
  const crew = await companyName(tenantId);
  return rows.map(r => card(r, crew));
}
async function cards(tenantId, ids) {
  if (!ids.length) return [];
  const rows = (await query(`${SELECT} WHERE w.tenant_id = $1 AND w.id = ANY($2)`, [tenantId, ids])).rows;
  const crew = await companyName(tenantId);
  return rows.map(r => card(r, crew));
}
async function get(tenantId, id) {
  if (!isUuid(id)) throw err('ID card not found.', 404);
  const r = (await query(`${SELECT} WHERE w.tenant_id = $1 AND w.id = $2`, [tenantId, id])).rows[0];
  if (!r) throw err('ID card not found.', 404);
  return card(r, await companyName(tenantId));
}

async function save({ tenantId, id = null, body, userId = null }) {
  const b = body || {};
  const name = text(b.name, 120);
  if (!name) throw err('Add the person’s name.');
  const kind = b.kind === 'sub' ? 'sub' : 'crew';
  let vendorId = null, company = null;
  if (kind === 'sub') {
    if (b.vendorId) {
      if (!isUuid(b.vendorId) || !(await query(`SELECT 1 FROM crm_vendors WHERE id = $1 AND tenant_id = $2`, [b.vendorId, tenantId])).rows.length) throw err('That sub isn’t in your list.');
      vendorId = b.vendorId;
    } else company = text(b.company, 160);
    if (!vendorId && !company) throw err('Pick the sub’s company.');
  }
  let since = null;
  if (b.years !== undefined && b.years !== null && String(b.years).trim() !== '') {
    const raw = String(b.years).trim().replace(/\s*(years?|yrs?)\.?$/i, '');
    const y = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isFinite(y) || y < 0 || y > 70) throw err('Years of experience should be a number, like 12.');
    since = Number(today().slice(0, 4)) - Math.round(y);
  }
  const email = text(b.email, 200);
  if (email && !EMAIL_RE.test(email)) throw err('That email address doesn’t look right.');
  // Skills: a list, or typed with commas ("Tile, waterproofing, grout repair").
  const skills = [...new Set((Array.isArray(b.skills) ? b.skills : String(b.skills || '').split(/[,;\n]/)).map(x => text(x, 60)).filter(Boolean))].slice(0, 15);
  const vals = [name, kind, vendorId, company, text(b.trade, 80), text(b.role, 80), since, JSON.stringify(cleanQuals(b.licenses, 'license')),
    JSON.stringify(cleanQuals(b.certifications, 'cert')), text(b.phone, 40), email, text(b.notes, 1000)];
  let row;
  if (id) {
    if (!isUuid(id)) throw err('ID card not found.', 404);
    row = (await query(`UPDATE crm_workers SET name = $3, kind = $4, vendor_id = $5, company = $6, trade = $7, role = $8, experience_since = $9, licenses = $10, certifications = $11,
      phone = $12, email = $13, notes = $14, active = COALESCE($15, active), skills = $16, updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING id`, [id, tenantId, ...vals, typeof b.active === 'boolean' ? b.active : null, skills])).rows[0];
    if (!row) throw err('ID card not found.', 404);
  } else {
    row = (await query(`INSERT INTO crm_workers (tenant_id, name, kind, vendor_id, company, trade, role, experience_since, licenses, certifications, phone, email, notes, created_by, skills)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`, [tenantId, ...vals, userId, skills])).rows[0];
  }
  if (b.photo && b.photo.data) await setPhoto({ tenantId, id: row.id, dataBase64: b.photo.data, contentType: b.photo.type });
  return get(tenantId, row.id);
}

async function setPhoto({ tenantId, id, dataBase64, contentType }) {
  const type = String(contentType || '').toLowerCase();
  if (!PHOTO_TYPES.includes(type)) throw err('The photo should be a JPEG or PNG picture.');
  const buf = Buffer.from(String(dataBase64 || '').replace(/^data:[^,]+,/, ''), 'base64');
  if (!buf.length) throw err('That photo came through empty. Try again.');
  if (buf.length > PHOTO_MAX) throw err('That photo is too big. Try a smaller one.');
  const r = await query(`UPDATE crm_workers SET photo = $3, photo_type = $4, photo_at = now(), updated_at = now() WHERE id = $1 AND tenant_id = $2`, [id, tenantId, buf, type]);
  if (!r.rowCount) throw err('ID card not found.', 404);
  // Kept in Drive too (Company / ID cards), as a new file each time.
  const w = (await query(`SELECT w.name, COALESCE(v.name, w.company, '') AS company FROM crm_workers w LEFT JOIN crm_vendors v ON v.id = w.vendor_id WHERE w.id = $1`, [id])).rows[0] || {};
  await require('./crmDrive').addCompanyFile(tenantId, ['ID cards'], { filename: `${w.name || 'Worker'}${w.company ? ` (${w.company})` : ''} photo ${today()}.${type === 'image/png' ? 'png' : 'jpg'}`, buf, mime: type });
  return true;
}
async function photo(tenantId, id) {
  if (!isUuid(id)) return null;
  const r = (await query(`SELECT photo, photo_type FROM crm_workers WHERE id = $1 AND tenant_id = $2 AND photo IS NOT NULL`, [id, tenantId])).rows[0];
  return r ? { buf: r.photo, type: r.photo_type } : null;
}
async function setActive({ tenantId, id, active }) {
  if (!isUuid(id)) throw err('ID card not found.', 404);
  const r = await query(`UPDATE crm_workers SET active = $3, updated_at = now() WHERE id = $1 AND tenant_id = $2`, [id, tenantId, !!active]);
  if (!r.rowCount) throw err('ID card not found.', 404);
  return true;
}

// The office can photograph a license or certificate: Eagle I reads it into the card's fields.
async function readCard({ dataBase64, contentType, tenantId = null }) {
  const type = String(contentType || '').toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(type)) throw err('Use a photo (JPEG or PNG) or a PDF.');
  const data = String(dataBase64 || '').replace(/^data:[^,]+,/, '');
  if (!data) throw err('That file came through empty.');
  if (Buffer.byteLength(data, 'base64') > 8 * 1024 * 1024) throw err('That file is too big.');
  const ai = require('./anthropic');
  const out = await ai.generateJSON(`This is a photo or scan of a worker's license, certification or ID card from a construction trade (e.g. a state license, an OSHA card, an EPA lead-safe certificate, a manufacturer's installer certificate).
Read it. Return ONLY JSON: {"name": "the person's full name"|null, "trade": "e.g. Electrical, Plumbing"|null, "company": "a company named on it"|null,
"licenses": [{"name": "e.g. Master Electrician", "number": "...", "state": "e.g. TX", "expires": "YYYY-MM-DD"|null}],
"certifications": [{"name": "e.g. OSHA 30", "issuer": "...", "expires": "YYYY-MM-DD"|null}]}
A government trade license goes in licenses; training and safety cards and certificates go in certifications. Leave out anything you can't read.`, 900,
  { images: [{ mediaType: type, data }] });
  // The scan itself is kept in Drive (Company / ID cards / License scans).
  if (tenantId) {
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }[type];
    await require('./crmDrive').addCompanyFile(tenantId, ['ID cards', 'License scans'], { filename: `${text(out && out.name, 120) || 'Unknown name'} license ${today()}.${ext}`, buf: Buffer.from(data, 'base64'), mime: type });
  }
  return {
    name: text(out && out.name, 120), trade: text(out && out.trade, 80), company: text(out && out.company, 160),
    licenses: cleanQuals(out && out.licenses, 'license'), certifications: cleanQuals(out && out.certifications, 'cert')
  };
}

// Runs on the background tick: licenses and certifications running out within 30 days.
async function scanCards() {
  const rows = (await query(`SELECT w.id, w.tenant_id, w.name, w.licenses, w.certifications FROM crm_workers w JOIN tenants t ON t.id = w.tenant_id
    WHERE w.active AND 'crm' = ANY(t.products) AND (jsonb_array_length(w.licenses) > 0 OR jsonb_array_length(w.certifications) > 0)`)).rows;
  const crm = require('./crm');
  const day = today();
  let n = 0;
  for (const w of rows) {
    for (const q of [...(w.licenses || []), ...(w.certifications || [])]) {
      const s = standing(q, day);
      if (s === 'current') continue;
      const when = new Date(q.expires + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
      if (await crm.addInboxItem({ tenantId: w.tenant_id, kind: 'worker_card', dedupeKey: `wcard:${w.id}:${q.name}:${q.expires}`,
        title: `${w.name}’s ${q.name} ${s === 'expired' ? 'has expired' : 'expires soon'}`,
        detail: `On their ID card, it ${s === 'expired' ? 'expired' : 'expires'} ${when}. Ask them for the new one and update the card (Jobs → ID cards). Until then it isn’t shown to clients.` }).catch(() => false)) n++;
    }
  }
  return { flagged: n };
}

module.exports = { list, cards, get, save, setPhoto, photo, setActive, readCard, scanCards, standing, cleanQuals, card };
