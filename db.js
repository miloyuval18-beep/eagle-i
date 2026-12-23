// Single shared Postgres pool, used by every route module.
const { Pool } = require('pg');
const { AsyncLocalStorage } = require('async_hooks');

if (!process.env.DATABASE_URL) {
  console.warn('WARNING: DATABASE_URL is not set — database-backed routes will fail.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Render's managed Postgres requires SSL; local Postgres usually doesn't
  // present a cert, so only require it when NOT explicitly running local.
  ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false }
});

// pg.Pool emits 'error' for problems on already-idle clients (e.g. the DB
// restarting) outside any in-flight query. Without a handler here, Node
// treats that as an uncaught exception and kills the whole process.
pool.on('error', (err) => {
  console.error('Unexpected error on idle Postgres client:', err.message);
});

// ---------- Practice: do it for real, then take it all back ----------
// practice(fn) runs fn exactly as usual, but every database change it makes (through
// query(), pool.query() or pool.connect()) happens inside one transaction that is rolled
// back at the end, and nothing leaves Eagle I: outside calls that would send or change
// something (email, Google, Stripe…) are answered "ok" without going out. Used by the
// practice meeting (lib/crmAssistant.js), so it behaves exactly like a real one.
const als = new AsyncLocalStorage();
const inPractice = () => !!als.getStore();
const realQuery = pool.query.bind(pool);
const realConnect = pool.connect.bind(pool);
const TX = /^\s*(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK)\b/i;

// One statement at a time on the practice connection, each in its own savepoint, so a
// failed statement (caught by the code that ran it) doesn't spoil the rest.
function practiceRun(s, text, params) {
  if (s.done) return Promise.resolve({ rows: [], rowCount: 0 }); // late background work: nothing to do
  const run = async () => {
    const n = ++s.n;
    await s.client.query(`SAVEPOINT q${n}`);
    try { const r = await s.client.query(text, params); await s.client.query(`RELEASE SAVEPOINT q${n}`); return r; }
    catch (e) { await s.client.query(`ROLLBACK TO SAVEPOINT q${n}`).catch(() => {}); throw e; }
  };
  const p = s.lock.then(run, run);
  s.lock = p.catch(() => {});
  return p;
}
// A transaction inside practice (pool.connect + BEGIN…COMMIT) becomes a savepoint.
function practiceClient(s) {
  const stack = [];
  const raw = (sql) => { const p = s.lock.then(() => s.done ? null : s.client.query(sql)); s.lock = p.catch(() => {}); return p; };
  return {
    query(text, params) {
      const sql = typeof text === 'string' ? text : (text && text.text) || '';
      const m = TX.exec(sql);
      if (m) {
        const w = m[1].toUpperCase();
        if (w === 'BEGIN' || w === 'START TRANSACTION') { const name = `t${++s.n}`; stack.push(name); return raw(`SAVEPOINT ${name}`).then(() => ({ rows: [] })); }
        const name = stack.pop(); if (!name) return Promise.resolve({ rows: [] });
        return raw(w === 'ROLLBACK' ? `ROLLBACK TO SAVEPOINT ${name}` : `RELEASE SAVEPOINT ${name}`).then(() => ({ rows: [] }));
      }
      return typeof text === 'string' ? practiceRun(s, text, params) : practiceRun(s, text.text, text.values);
    },
    release() {},
    on() {}, removeListener() {}
  };
}
pool.query = function (text, params, cb) {
  const s = als.getStore();
  if (!s || typeof params === 'function' || typeof cb === 'function') return realQuery(text, params, cb);
  return typeof text === 'string' ? practiceRun(s, text, params) : practiceRun(s, text.text, text.values);
};
pool.connect = function (cb) {
  const s = als.getStore();
  if (!s || typeof cb === 'function') return realConnect(cb);
  return Promise.resolve(practiceClient(s));
};

async function practice(fn) {
  const client = await realConnect();
  const s = { client, n: 0, lock: Promise.resolve(), done: false };
  await client.query('BEGIN');
  try { return await als.run(s, fn); }
  finally {
    await s.lock;
    s.done = true;
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

// Nothing leaves during practice: calls that would send or change something outside get a
// plain "ok". Reading (GET) still works, and so does the AI itself and Eagle I's voice.
const ALLOW_OUT = /^https:\/\/(api\.anthropic\.com|texttospeech\.googleapis\.com|oauth2\.googleapis\.com\/token)/i;
if (typeof globalThis.fetch === 'function' && !globalThis.fetch.__practice) {
  const realFetch = globalThis.fetch;
  const guarded = function (input, init) {
    if (als.getStore()) {
      const url = typeof input === 'string' ? input : (input && (input.url || input.href)) || String(input);
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD' && !ALLOW_OUT.test(url)) {
        return Promise.resolve(new Response(JSON.stringify({ id: 'practice', practice: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
    }
    return realFetch.apply(this, arguments);
  };
  guarded.__practice = true;
  globalThis.fetch = guarded;
}

module.exports = { pool, query: (text, params) => pool.query(text, params), practice, inPractice };
