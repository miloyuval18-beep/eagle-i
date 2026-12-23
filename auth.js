// Self-rolled email+password auth: bcrypt hashing, Postgres-backed sessions
// (connect-pg-simple), httpOnly/secure/sameSite cookies. No third-party
// auth vendor — see the plan's rationale in the repo's plan file.

const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { pool, query } = require('./db');
const { sendEmail } = require('./lib/email');

const BCRYPT_ROUNDS = 12;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

// Raw tokens go in emails/links; only their SHA-256 hash is ever stored, so
// a DB leak alone can't be used to reset a password or verify an email.
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// What device a sign-in is on, for "Devices signed in" (Account menu).
function deviceOf(req) {
  const ua = String(req.get('user-agent') || '');
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android phone' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows computer' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux computer' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return { name: br ? `${os}, ${br}` : os, at: new Date().toISOString() };
}

function sessionMiddleware() {
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    console.warn('WARNING: SESSION_SECRET is not set — using an insecure default. Set it before going live.');
  }
  return session({
    store: new pgSession({ pool, createTableIfMissing: true }),
    secret: secret || 'dev-only-insecure-secret-change-me',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
    }
  });
}

// Attach to routes that require a logged-in user. Populates req.tenantId / req.userId.
// A practice meeting can be held while seeing the CRM as someone else (view only): it never
// keeps or sends anything (db.practice). Only its own chat gets through; routes/crmAssistant.js
// checks that the chat really is a practice one (req.practiceOnly).
function practiceOk(req, path) {
  if (req.method !== 'POST') return false;
  if (path === '/api/crm/assistant/threads') return !!(req.body && req.body.practice === true);
  if (path === '/api/crm/voice/transcribe') return true; // turns speech into words; changes nothing
  return /^\/api\/crm\/assistant\/(threads\/[0-9a-f-]{36}\/messages|actions\/[0-9a-f-]{36})$/i.test(path);
}

function requireAuth(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: { message: 'Not logged in.' } });
  }
  req.userId = req.session.userId;
  req.tenantId = req.session.tenantId;
  // The Eagle I admin in a company's CRM (routes/admin.js): that company's data,
  // read only unless they opened it with full access. Connecting Google is never
  // allowed (it would link the admin's own Google account to the company).
  if (req.session.viewAs && /^\/(api\/crm|crm)(\/|$)/.test(req.originalUrl.split('?')[0])) {
    req.tenantId = req.session.viewAs;
    req.adminView = true;
    req.viewOnly = req.session.viewMode !== 'edit';
    // Which role the admin is seeing it as ("See as" in the admin bar): owner unless they picked another.
    req.viewRole = req.session.viewRole || 'owner';
    // Or as one of the company's people ("See as Maria"; a role is seen as its person, routes/admin.js):
    // the CRM exactly as that person sees it. View only stays view only; with full access the admin
    // works as that person. The mode is picked when the company is opened and never changes on a switch.
    req.adminUserId = req.session.userId;
    if (req.session.viewUser) { req.userId = req.session.viewUser; req.viewPerson = true; }
    const path = req.originalUrl.split('?')[0];
    if (/\/(oauth|google\/start|drive\/(on|connect))(\/|$)/.test(path)) return res.status(403).json({ error: { message: 'Connecting Google isn’t possible from the Eagle I admin view. The company connects its own.', code: 'view_only' } });
    if (req.viewOnly && practiceOk(req, path)) req.practiceOnly = true;
    else if (req.viewOnly && !['GET', 'HEAD'].includes(req.method) && path !== '/api/crm/client-error') return res.status(403).json({ error: { message: 'You’re looking at this company as the Eagle I admin, so nothing can be changed here. Open it with full access from the admin page to make changes.', code: 'view_only' } });
  } else if ((req.session.lookRole || req.session.lookUser) && /^\/(api\/crm|crm)(\/|$)/.test(req.originalUrl.split('?')[0])) {
    // A company's owner or admin seeing their own CRM as a role or one of their people sees it
    // ("See as", routes/crm.js): always view only, in their own company (checked on each request there).
    req.lookAs = true; req.lookBy = req.session.userId; req.viewOnly = true;
    if (req.session.lookUser) { req.userId = req.session.lookUser; req.viewPerson = true; } else req.lookRole = req.session.lookRole;
    const path = req.originalUrl.split('?')[0];
    if (practiceOk(req, path)) req.practiceOnly = true;
    else if (!['GET', 'HEAD'].includes(req.method) && !['/api/crm/client-error', '/api/crm/look-as', '/api/crm/look-as/exit'].includes(path)) {
      return res.status(403).json({ error: { message: 'You’re seeing the CRM as someone else sees it, so nothing can be changed here. Tap “Stop” at the top to go back to your own view.', code: 'view_only' } });
    }
  }
  next();
}

// Attach after requireAuth on platform-admin-only routes (read-only visibility
// across all tenants — not impersonation/write access to other tenants' data).
async function requireAdmin(req, res, next) {
  try {
    const result = await query('SELECT is_admin FROM users WHERE id = $1', [req.userId]);
    if (!result.rows.length || !result.rows[0].is_admin) {
      return res.status(403).json({ error: { message: 'Admin access required.' } });
    }
    next();
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to verify admin access: ' + err.message } });
  }
}

function registerAuthRoutes(app) {
  // Talk or type: how this login's assistant starts (Eagle I Marketing; the CRM uses /api/crm/me/ai-mode, same setting).
  app.patch('/api/me/ai-mode', requireAuth, async (req, res) => {
    const mode = (req.body || {}).mode;
    if (!['talk', 'text'].includes(mode)) return res.status(400).json({ error: { message: 'Pick talk or type.' } });
    try { await query('UPDATE users SET ai_mode = $2 WHERE id = $1', [req.userId, mode]); res.json({ mode }); }
    catch (err) { res.status(500).json({ error: { message: 'Failed to save.' } }); }
  });
  app.post('/api/auth/signup', async (req, res) => {
    const { email, password, companyName, industry, acceptedTerms, product } = req.body || {};
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: { message: 'A valid email is required.' } });
    }
    if (!password || password.length < 8) {
      return res.status(400).json({ error: { message: 'Password must be at least 8 characters.' } });
    }
    if (!companyName || !companyName.trim()) {
      return res.status(400).json({ error: { message: 'Company name is required.' } });
    }
    if (!acceptedTerms) {
      return res.status(400).json({ error: { message: 'You must accept the Terms of Service and Privacy Policy.' } });
    }
    const validIndustries = ['home_services', 'real_estate', 'professional_services', 'retail', 'other'];
    const safeIndustry = validIndustries.includes(industry) ? industry : 'other';

    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      // Eagle I CRM logins are separate from marketing logins: the same email can have one of each.
      const app = product === 'crm' ? 'crm' : 'marketing';
      const existing = await client.query(`SELECT id FROM users WHERE lower(email) = $1 AND app IN ($2, 'both')`, [email.toLowerCase(), app]);
      if (existing.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { message: 'An account with that email already exists.' } });
      }

      // The CRM (/crm) is sold as its own product; everyone else signs up for marketing.
      const products = product === 'crm' ? ['crm'] : ['marketing'];
      const tenantResult = await client.query(
        `INSERT INTO tenants (company_name, industry, products) VALUES ($1, $2, $3) RETURNING id`,
        [companyName.trim(), safeIndustry, products]
      );
      const tenantId = tenantResult.rows[0].id;

      await client.query(`INSERT INTO business_profile (tenant_id) VALUES ($1)`, [tenantId]);

      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      const verificationToken = crypto.randomBytes(32).toString('hex');
      const userResult = await client.query(
        `INSERT INTO users (tenant_id, email, password_hash, terms_accepted_at, email_verification_token_hash, email_verification_sent_at, app)
         VALUES ($1, $2, $3, now(), $4, now(), $5) RETURNING id`,
        [tenantId, email.toLowerCase(), passwordHash, hashToken(verificationToken), app]
      );

      await client.query('COMMIT');

      req.session.userId = userResult.rows[0].id;
      req.session.tenantId = tenantId;
      req.session.device = deviceOf(req);
      res.json({ ok: true, tenantId, products });

      // Best-effort — signup already succeeded and the user is logged in
      // regardless of whether this send works (e.g. RESEND_API_KEY unset).
      const verifyUrl = `${req.protocol}://${req.get('host')}/verify-email.html?token=${verificationToken}`;
      sendEmail({ essential: true,
        to: email.toLowerCase(),
        subject: product === 'crm' ? 'Verify your Eagle I CRM email' : 'Verify your Eagle I email',
        html: `<p>Welcome to Eagle I${product === 'crm' ? ' CRM' : ''}! <a href="${verifyUrl}">Confirm your email address</a> to secure your account.</p>`,
        text: `Welcome to Eagle I${product === 'crm' ? ' CRM' : ''}! Confirm your email address: ${verifyUrl}`
      }).catch(err => console.warn('Verification email not sent:', err.message));
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      res.status(500).json({ error: { message: 'Signup failed: ' + err.message } });
    } finally {
      if (client) client.release();
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: { message: 'Email and password are required.' } });
    }
    // Too many tries from one address or at one email: wait (stops password guessing).
    if (process.env.CRM_RATE_LIMITS !== 'off') {
      const { hit } = require('./lib/rateLimit');
      const em = String(email).trim().toLowerCase();
      if (hit(`mlogin:ip:${req.ip}`, 20, 15 * 60000) || hit(`mlogin:email:${em}`, 10, 15 * 60000)) return res.status(429).json({ error: { message: 'Too many tries. Wait about 15 minutes and try again, or use “Forgot password”.' } });
    }
    // Eagle I CRM has its own sign-in (/api/crm-auth/login); this one is for marketing.
    if ((req.body || {}).app === 'crm') {
      return require('./routes/crmAccounts').crmLogin(req, res);
    }
    try {
      const result = await query(`SELECT id, tenant_id, password_hash FROM users WHERE lower(email) = $1 AND app IN ('marketing', 'both')`, [email.toLowerCase()]);
      const user = result.rows[0];
      // Always run bcrypt.compare, even with a placeholder hash, so failed
      // lookups take the same time as failed password checks (no user-enumeration timing leak).
      const hashToCheck = user ? user.password_hash : '$2b$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidin.';
      const valid = await bcrypt.compare(password, hashToCheck);
      if (!user || !valid) {
        const crmOnly = !user && (await query(`SELECT 1 FROM users WHERE lower(email) = $1 AND app = 'crm'`, [email.toLowerCase()])).rows.length;
        return res.status(401).json({ error: { message: crmOnly ? 'That email is an Eagle I CRM login, which is separate. Sign in at /crm/login.' : 'Invalid email or password.' } });
      }
      req.session.userId = user.id;
      req.session.tenantId = user.tenant_id;
      req.session.device = deviceOf(req);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: { message: 'Login failed: ' + err.message } });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    req.session.destroy(() => res.json({ ok: true }));
  });

  app.get('/api/auth/me', async (req, res) => {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ error: { message: 'Not logged in.' } });
    }
    try {
      const result = await query(
        `SELECT u.email, u.email_verified, u.is_admin, t.id AS tenant_id, t.company_name, t.industry, t.plan_tier
         FROM users u JOIN tenants t ON t.id = u.tenant_id
         WHERE u.id = $1`,
        [req.session.userId]
      );
      if (!result.rows.length) return res.status(401).json({ error: { message: 'Not logged in.' } });
      const row = result.rows[0];
      res.json({ email: row.email, emailVerified: row.email_verified, isAdmin: row.is_admin, tenant_id: row.tenant_id, company_name: row.company_name, industry: row.industry, plan_tier: row.plan_tier });
    } catch (err) {
      res.status(500).json({ error: { message: 'Failed to load session: ' + err.message } });
    }
  });

  app.post('/api/auth/request-password-reset', async (req, res) => {
    const { email } = req.body || {};
    if ((req.body || {}).app === 'crm') {
      await require('./lib/crmAccounts').forgot({ email, baseUrl: `${req.protocol}://${req.get('host')}` }).catch(e => console.warn('CRM reset failed:', e.message));
      return res.json({ ok: true });
    }
    // Always respond ok:true regardless of whether the email exists, so this
    // endpoint can't be used to enumerate registered accounts.
    if (!email || !EMAIL_RE.test(email)) {
      return res.json({ ok: true });
    }
    try {
      const userRes = await query(`SELECT id FROM users WHERE lower(email) = $1 AND app IN ('marketing', 'both')`, [email.toLowerCase()]);
      if (userRes.rows.length) {
        const userId = userRes.rows[0].id;
        const token = crypto.randomBytes(32).toString('hex');
        await query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
          [userId, hashToken(token), new Date(Date.now() + RESET_TOKEN_TTL_MS)]
        );
        const resetUrl = `${req.protocol}://${req.get('host')}/reset-password.html?token=${token}`;
        sendEmail({ essential: true,
          to: email.toLowerCase(),
          subject: 'Reset your Eagle I password',
          html: `<p>Someone requested a password reset. <a href="${resetUrl}">Reset your password</a> — this link expires in 1 hour. If this wasn't you, ignore this email.</p>`,
          text: `Reset your password: ${resetUrl} (expires in 1 hour; ignore if this wasn't you)`
        }).catch(err => console.warn('Password reset email not sent:', err.message));
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: { message: 'Failed to process request: ' + err.message } });
    }
  });

  app.post('/api/auth/reset-password', async (req, res) => {
    const { token, newPassword } = req.body || {};
    if (!token || !newPassword || newPassword.length < 8) {
      return res.status(400).json({ error: { message: 'A valid token and a password of at least 8 characters are required.' } });
    }
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const tokenRes = await client.query(
        `SELECT id, user_id, account_id FROM password_reset_tokens
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
        [hashToken(token)]
      );
      if (!tokenRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: { message: 'That reset link is invalid or has expired.' } });
      }
      const { id: tokenId, user_id: userId, account_id: accountId } = tokenRes.rows[0];
      const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
      if (userId) await client.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, userId]);
      // A homeowner's or sub's account (lib/crmAccounts.js).
      else await client.query('UPDATE crm_accounts SET password_hash = $1 WHERE id = $2', [passwordHash, accountId]);
      await client.query('UPDATE password_reset_tokens SET used_at = now() WHERE id = $1', [tokenId]);
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      res.status(500).json({ error: { message: 'Failed to reset password: ' + err.message } });
    } finally {
      if (client) client.release();
    }
  });

  app.post('/api/auth/verify-email', async (req, res) => {
    const { token } = req.body || {};
    if (!token) return res.status(400).json({ error: { message: 'Missing token.' } });
    try {
      const result = await query(
        `UPDATE users SET email_verified = true, email_verification_token_hash = NULL
         WHERE email_verification_token_hash = $1 RETURNING id`,
        [hashToken(token)]
      );
      if (!result.rows.length) {
        return res.status(400).json({ error: { message: 'That verification link is invalid or already used.' } });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: { message: 'Failed to verify email: ' + err.message } });
    }
  });

  app.post('/api/auth/resend-verification', async (req, res) => {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ error: { message: 'Not logged in.' } });
    }
    try {
      const userRes = await query('SELECT email, email_verified FROM users WHERE id = $1', [req.session.userId]);
      if (!userRes.rows.length) return res.status(404).json({ error: { message: 'Account not found.' } });
      const user = userRes.rows[0];
      if (user.email_verified) return res.json({ ok: true, alreadyVerified: true });

      const token = crypto.randomBytes(32).toString('hex');
      await query(
        `UPDATE users SET email_verification_token_hash = $1, email_verification_sent_at = now() WHERE id = $2`,
        [hashToken(token), req.session.userId]
      );
      const verifyUrl = `${req.protocol}://${req.get('host')}/verify-email.html?token=${token}`;
      await sendEmail({ essential: true,
        to: user.email,
        subject: 'Verify your Eagle I email',
        html: `<p><a href="${verifyUrl}">Confirm your email address</a> to secure your account.</p>`,
        text: `Confirm your email address: ${verifyUrl}`
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(502).json({ error: { message: 'Failed to send verification email: ' + err.message } });
    }
  });

  app.post('/api/auth/change-password', async (req, res) => {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ error: { message: 'Not logged in.' } });
    }
    const { currentPassword, newPassword } = req.body || {};
    if (!newPassword || newPassword.length < 8) {
      return res.status(400).json({ error: { message: 'New password must be at least 8 characters.' } });
    }
    try {
      const userRes = await query('SELECT password_hash FROM users WHERE id = $1', [req.session.userId]);
      if (!userRes.rows.length) return res.status(404).json({ error: { message: 'Account not found.' } });
      const valid = await bcrypt.compare(currentPassword || '', userRes.rows[0].password_hash);
      if (!valid) return res.status(401).json({ error: { message: 'Current password is incorrect.' } });
      const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
      await query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, req.session.userId]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: { message: 'Failed to change password: ' + err.message } });
    }
  });

  app.post('/api/auth/change-email', async (req, res) => {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ error: { message: 'Not logged in.' } });
    }
    const { newEmail, password } = req.body || {};
    if (!newEmail || !EMAIL_RE.test(newEmail)) {
      return res.status(400).json({ error: { message: 'A valid email is required.' } });
    }
    try {
      const userRes = await query('SELECT password_hash FROM users WHERE id = $1', [req.session.userId]);
      if (!userRes.rows.length) return res.status(404).json({ error: { message: 'Account not found.' } });
      const valid = await bcrypt.compare(password || '', userRes.rows[0].password_hash);
      if (!valid) return res.status(401).json({ error: { message: 'Password is incorrect.' } });

      const existing = await query('SELECT id FROM users WHERE email = $1 AND id != $2', [newEmail.toLowerCase(), req.session.userId]);
      if (existing.rows.length) {
        return res.status(409).json({ error: { message: 'That email is already in use.' } });
      }
      const token = crypto.randomBytes(32).toString('hex');
      await query(
        `UPDATE users SET email = $1, email_verified = false, email_verification_token_hash = $2, email_verification_sent_at = now() WHERE id = $3`,
        [newEmail.toLowerCase(), hashToken(token), req.session.userId]
      );
      const verifyUrl = `${req.protocol}://${req.get('host')}/verify-email.html?token=${token}`;
      sendEmail({ essential: true,
        to: newEmail.toLowerCase(),
        subject: 'Verify your new Eagle I email',
        html: `<p><a href="${verifyUrl}">Confirm your new email address</a>.</p>`,
        text: `Confirm your new email address: ${verifyUrl}`
      }).catch(err => console.warn('Verification email not sent:', err.message));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: { message: 'Failed to change email: ' + err.message } });
    }
  });

  app.delete('/api/auth/account', async (req, res) => {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ error: { message: 'Not logged in.' } });
    }
    const { password } = req.body || {};
    try {
      const userRes = await query('SELECT password_hash, tenant_id FROM users WHERE id = $1', [req.session.userId]);
      if (!userRes.rows.length) return res.status(404).json({ error: { message: 'Account not found.' } });
      const valid = await bcrypt.compare(password || '', userRes.rows[0].password_hash);
      if (!valid) return res.status(401).json({ error: { message: 'Password is incorrect.' } });

      // Every tenant-scoped table has ON DELETE CASCADE back to tenants, so
      // deleting the tenant row removes all of this account's data in one go.
      await query('DELETE FROM tenants WHERE id = $1', [userRes.rows[0].tenant_id]);
      req.session.destroy(() => res.json({ ok: true }));
    } catch (err) {
      res.status(500).json({ error: { message: 'Failed to delete account: ' + err.message } });
    }
  });
}

module.exports = {
  deviceOf, sessionMiddleware, requireAuth, requireAdmin, registerAuthRoutes };
