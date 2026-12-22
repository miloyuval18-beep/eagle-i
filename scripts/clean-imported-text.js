// One-time cleanup: customer documents brought over from Buildertrend should read like the
// company's own. Takes "Buildertrend" off estimate titles, intros, "accepted by" and invoice
// notes, and drops cost codes ("4000 - 4999 Full Enclosure · 4010 - Roofing Labor") from
// estimate sections. Safe to run twice.  Usage: node scripts/clean-imported-text.js
const { query, pool } = require('../db');
(async () => {
  const r = {};
  r.titles = (await query(`UPDATE crm_estimates SET title = regexp_replace(title, '^Buildertrend estimate\\s*[—–-]\\s*', '') WHERE title ~* '^Buildertrend estimate'`)).rowCount;
  r.intros = (await query(`UPDATE crm_estimates SET intro = NULLIF(btrim(replace(intro, 'Brought over from Buildertrend. Prices are as they were there.', '')), '') WHERE intro LIKE '%Brought over from Buildertrend%'`)).rowCount;
  r.accepted = (await query(`UPDATE crm_estimates SET accepted_name = NULL WHERE accepted_name ILIKE 'buildertrend'`)).rowCount;
  r.notes = (await query(`UPDATE crm_invoices SET note = NULLIF(btrim(regexp_replace(note, 'Brought over from Buildertrend \\(was #[^)]*\\)\\.?', '')), '') WHERE note LIKE '%Brought over from Buildertrend%'`)).rowCount;
  // "Unassigned · 2070 - Footings And Foundation Labor" -> "Footings And Foundation Labor"
  r.sections = (await query(`UPDATE crm_estimate_lines SET section = NULLIF(btrim(regexp_replace(regexp_replace(regexp_replace(section, '^Unassigned\\s*·\\s*', ''), '\\m[0-9]{3,5}\\s*-\\s*[0-9]{3,5}\\s+', '', 'g'), '\\m[0-9]{3,5}\\s*-\\s*', '', 'g')), '')
    WHERE section ~ '^Unassigned' OR section ~ '\\m[0-9]{3,5}\\s*-\\s*'`)).rowCount;
  // "5045 Cabinet Material and Labor" / "Building 1 · 5600 Plumbing Fixture Allowance": a code with no dash.
  r.codes = (await query(`UPDATE crm_estimate_lines SET section = regexp_replace(section, '(^|·\\s*)[0-9]{4}\\s+([A-Za-z])', '\\1\\2', 'g') WHERE section ~ '(^|·\\s*)[0-9]{4}\\s+[A-Za-z]'`)).rowCount;
  console.log(JSON.stringify(r));
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
