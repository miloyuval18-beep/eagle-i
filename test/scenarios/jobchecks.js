// Phase 8, the additional checks in the PM's daily update: the day's plan picks up the inspections due
// (and a permit not posted), deliveries due, coming phases whose materials aren't confirmed ordered,
// subs on site, work that covers things up, outdoor work against the 3-day forecast, closeout near the
// end, and what's almost done (and what comes next). Safety is reported at once to Moran and Samantha.
// Submitting it: a failed inspection tells Samantha and puts the re-inspection on the schedule (and
// the permit), the permit is marked posted, a delivery is received or the office chases it, a late
// order is flagged, subs are rated (the subs list shows it), punch items are added, the walkthrough
// and the next phase go on the schedule and the calendar, and Monday's Gantt email lists them.
// Cover-ups need photos. Sections that don't apply don't count.
const { R } = require('./_local');
const assert = require('assert/strict');
const http = require('http');
process.env.CRM_EMAIL_TEST_ADDRESSES = '1';
delete process.env.ANTHROPIC_API_KEY;
const { query, pool } = require(R + '/db');
const L = (m) => require(R + '/lib/' + m);
const crm = L('crm'), G = L('crmJobGuide'), JC = L('crmJobChecks'), JU = L('crmJobUpdates');
const tag = Date.now().toString(36);

const sent = [];
const resend = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
  try { sent.push(JSON.parse(b)); } catch (e) { /* not JSON */ }
  res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'em_' + sent.length })); }); });
const to = (addr) => sent.filter(m => [].concat(m.to || []).some(x => String(x).includes(addr)));
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const nextWork = (day, n = 1) => { let d = day, k = 0; while (k < n) { d = addDays(d, 1); if (new Date(d + 'T12:00:00Z').getUTCDay() % 6) k++; } return d; };

(async () => {
  await new Promise(r => resend.listen(0, r));
  process.env.RESEND_API_KEY = 're_test'; process.env.RESEND_API_BASE = `http://127.0.0.1:${resend.address().port}`;
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Check Homes', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const D = `chk${tag}.test`;
    await query(`INSERT INTO business_profile (tenant_id, email, address) VALUES ($1, $2, '1 Main St, Houston TX 77002')`, [t, `office@${D}`]);
    const add = async (n, role, name) => (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role, app) VALUES ($1, $2, 'x', $3, $4, 'crm') RETURNING id`, [t, `${n}@${D}`, name, role])).rows[0].id;
    const levi = await add('levi', 'owner', 'Moran Levi'), sam = await add('admin', 'admin', 'Samantha V.'), alex = await add('alex', 'project_manager', 'Alex Cheng');
    const maria = await add('office', 'member', 'Maria Vidal');
    await L('crmApprovals').saveSettings(t, { backupUserId: sam });
    const deal = await crm.createDeal({ tenantId: t, name: 'Ana Ruiz', title: 'Ruiz kitchen', address: '12 Oak St, Houston TX 77008', userId: levi });
    await crm.changeStage({ tenantId: t, dealId: deal.id, stage: 'production', userId: levi });
    await crm.updateDeal({ tenantId: t, dealId: deal.id, patch: { pmUserId: alex }, userId: levi });
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    const v = async (name, trade) => (await query(`INSERT INTO crm_vendors (tenant_id, name, trade) VALUES ($1, $2, $3) RETURNING id`, [t, name, trade])).rows[0].id;
    const bayou = await v('Bayou Drywall', 'Drywall'), gulf = await v('Gulf Roofing', 'Roofing');
    const item = async (title, start, end, vendor = null, status = 'doing', pos = 0) => (await query(`INSERT INTO crm_job_items (tenant_id, deal_id, title, start_date, end_date, status, vendor_id, position) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`, [t, deal.id, title, start, end, status, vendor, pos])).rows[0].id;
    await item('Drywall hang', addDays(day, -2), day, bayou, 'doing', 1);           // ends today, covers things up, a sub on site
    await item('Paint', nextWork(day, 1), nextWork(day, 3), null, 'todo', 2);        // what comes next
    await item('Roof framing', nextWork(day, 1), nextWork(day, 2), gulf, 'todo', 3); // outdoor, next 3 days
    await item('Cabinets', nextWork(day, 8), nextWork(day, 9), null, 'todo', 4);     // lead time to check
    await item('Punch list', nextWork(day, 9), nextWork(day, 9), null, 'todo', 5);   // the end is near
    const permit = (await query(`INSERT INTO crm_permits (tenant_id, deal_id, title, status, inspections) VALUES ($1, $2, 'Building permit', 'approved', $3) RETURNING id`,
      [t, deal.id, JSON.stringify([{ i: 0, name: 'Insulation inspection', status: 'due' }, { i: 1, name: 'Final inspection', status: 'todo' }])])).rows[0].id;
    const po = (await query(`INSERT INTO crm_purchase_orders (tenant_id, deal_id, vendor_id, number, title, status, needed_by) VALUES ($1, $2, $3, 1, 'Drywall mud and tape', 'sent', $4) RETURNING id`, [t, deal.id, bayou, day])).rows[0].id;
    const po2 = (await query(`INSERT INTO crm_purchase_orders (tenant_id, deal_id, number, title, status, needed_by) VALUES ($1, $2, 2, 'Paint', 'sent', $3) RETURNING id`, [t, deal.id, day])).rows[0].id;
    await query(`INSERT INTO crm_punch_items (tenant_id, deal_id, issue) VALUES ($1, $2, 'Touch up hall paint')`, [t, deal.id]);
    // The forecast: rain the day after tomorrow.
    const rainDay = addDays(day, 2);
    L('crmDaily').setHttp(async (url) => ({ json: async () => /census/.test(url) ? { result: { addressMatches: [{ coordinates: { x: -95.4, y: 29.8 } }] } }
      : /points/.test(url) ? { properties: { forecast: 'https://api.weather.gov/fc' } }
      : { properties: { periods: [1, 2, 3].map(n => ({ isDaytime: true, startTime: addDays(day, n) + 'T06:00:00-06:00', probabilityOfPrecipitation: { value: addDays(day, n) === rainDay ? 80 : 10 }, shortForecast: addDays(day, n) === rainDay ? 'Showers' : 'Sunny' })) } } }));
    const u = (await query(`INSERT INTO crm_job_updates (tenant_id, deal_id, user_id, day, status, sent_at) VALUES ($1, $2, $3, $4, 'started', now()) RETURNING *`, [t, deal.id, alex, day])).rows[0];

    // 1. The plan.
    const plan = await G.buildPlan(u);
    const c = plan.checks;
    assert.deepEqual(c.inspections.map(x => x.name), ['Insulation inspection']); assert.match(c.inspections[0].ref, new RegExp(`^p:${permit}:0$`));
    assert.deepEqual(c.permitsToPost.map(p => p.title), ['Building permit']);
    assert.deepEqual(c.deliveries.map(d => d.what).sort(), ['Drywall mud and tape', 'Paint']);
    assert.deepEqual(c.leadTimes.map(x => x.phase), ['Paint', 'Roof framing', 'Cabinets', 'Punch list']);
    assert.deepEqual(c.subsToday, ['Bayou Drywall']); assert.deepEqual(c.coverups, ['Drywall hang']);
    assert.deepEqual(c.weather.outdoor.map(x => x.phase), ['Roof framing']); assert.ok(c.weather.days.some(d => d.day === rainDay && d.rain === 80));
    assert.ok(c.closeout); assert.equal(c.closeout.punchOpen, 1);
    assert.equal(c.endingSoon[0].phase, 'Drywall hang'); assert.equal(c.endingSoon[0].next, 'Paint');
    const ins = G.instructions({ name: 'Alex Cheng' }, { title: 'Ruiz kitchen', client: 'Ana Ruiz' }, plan, { answers: {}, photo_areas: {} });
    for (const re of [/8b\. safety/, /Insulation inspection/, /Is the \[permit\] posted/, /Drywall mud and tape/, /Are its materials ordered/, /Bayou Drywall/, /Before \[it\] gets covered/, /80% rain \(Showers\)/, /near its end/, /Do we need to schedule what comes next/]) assert.match(ins, re);

    // 2. Safety: told at once.
    sent.length = 0;
    G.registerTools();
    const S = await L('crmAssistant').TOOLS.ju_safety.run({ jobUpdateId: u.id }, { kind: 'injury', what: 'Helper cut his hand on a drywall knife', who: 'Luis (Bayou Drywall)', care: 'First aid, back to work' });
    assert.equal(S.reported, true); assert.deepEqual(S.told.sort(), ['Moran', 'Samantha']);
    for (const who of [`levi@${D}`, `admin@${D}`]) { const m = to(who); assert.equal(m.length, 1, who); assert.match(m[0].subject, /⚠ Injury on Ruiz kitchen \(Alex Cheng\)/); assert.match(m[0].text, /drywall knife/); }
    const inc = (await query(`SELECT kind, who, notified FROM crm_safety_incidents WHERE tenant_id = $1`, [t])).rows;
    assert.equal(inc.length, 1); assert.equal(inc[0].kind, 'injury');
    assert.equal((await query(`SELECT answers->'safety'->>'incident' AS i FROM crm_job_updates WHERE id = $1`, [u.id])).rows[0].i, 'true');

    // 3. Cover-ups need photos; sections that don't apply don't count.
    const answers = {
      safety: { incident: true, reported: ['x'] },
      areas: { list: ['Kitchen'] },
      inspections: { items: [{ ref: `p:${permit}:0`, name: 'Insulation inspection', booked: true, result: 'failed', failed_items: 'Gaps at the window', reinspect_date: nextWork(day, 2) }, { name: 'Plumbing top-out', booked: true, date: nextWork(day, 4) }], posted: [{ id: permit, posted: true }] },
      deliveries: { items: [{ ref: `po:${po}`, what: 'Drywall mud and tape', arrived: true, complete: true, damaged: false }, { ref: `po:${po2}`, what: 'Paint', arrived: true, complete: false, damaged: true, note: 'two cans dented' }],
        lead_times: [{ phase: 'Cabinets', starts: nextWork(day, 8), ordered: false, lead_days: 21 }, { phase: 'Roof framing', ordered: true }], new_deliveries: [{ what: 'Countertops', date: nextWork(day, 6) }] },
      quality: { checked: true, mismatches: ['Outlet over the island is 6 inches off the plan'], cover_ups: ['Kitchen walls'] },
      subs: { items: [{ sub: 'Bayou Drywall', showed: true, on_time: true, clean: false, quality: 4, note: 'left scraps' }] },
      weather: { checked: true, at_risk: [{ phase: 'Roof framing', day: rainDay }], plan: 'Tarp it and swap to inside trim' },
      closeout: { punch_complete: false, punch_add: [{ location: 'Pantry', issue: 'Door rubs' }], final_cleaning_date: null, walkthrough_date: nextWork(day, 9), warranties_manuals: 'not yet', missing: 'dishwasher manual' },
      next_up: { items: [{ after: 'Drywall hang', next: 'Paint', scheduled: false, date: nextWork(day, 1), crew_booked: false, materials_ready: true }] }
    };
    await query(`UPDATE crm_job_updates SET answers = $2, plan = $3 WHERE id = $1`, [u.id, JSON.stringify(answers), JSON.stringify(plan)]);
    const ps = G.photoState({ answers, photo_areas: {} });
    assert.deepEqual(ps.areas, ['Kitchen', 'Before cover-up: Kitchen walls']); assert.equal(ps.ok, false);
    const noWeather = JC.skips('weather', { checks: { ...c, weather: null } }), yesSafety = JC.skips('safety', { checks: {} });
    assert.equal(noWeather, true); assert.equal(yesSafety, false);

    // 4. Submitting it.
    sent.length = 0;
    const fresh = (await query(`SELECT * FROM crm_job_updates WHERE id = $1`, [u.id])).rows[0];
    const acts = await G.submit(fresh, { title: 'Ruiz kitchen', client: 'Ana Ruiz', pm: 'Alex Cheng' }, { headline: 'Drywall done.', done: [], issues: [], next: [], client: [], materials: [] });
    const p = (await query(`SELECT inspections, posted_at FROM crm_permits WHERE id = $1`, [permit])).rows[0];
    assert.equal(p.inspections[0].status, 'failed'); assert.equal(p.inspections[0].note, 'Gaps at the window'); assert.ok(p.posted_at);
    const items = (await query(`SELECT title, start_date, added_kind FROM crm_job_items WHERE deal_id = $1 AND added_by_update = $2 ORDER BY start_date, title`, [deal.id, u.id])).rows.map(r => [r.title, r.added_kind]);
    assert.deepEqual(items.map(x => x[0]).sort(), ['Client walkthrough', 'Delivery: Countertops', 'Inspection: Plumbing top-out', 'Re-inspection: Insulation inspection'].sort());
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM crm_events WHERE deal_id = $1 AND source_key LIKE 'ju:%'`, [deal.id])).rows[0].n, 4, 'and on the calendar');
    assert.equal((await query(`SELECT COUNT(*)::int AS n FROM crm_job_items WHERE deal_id = $1 AND title = 'Paint'`, [deal.id])).rows[0].n, 1, 'already on the schedule: not twice');
    assert.ok(acts.samantha.some(s => /Failed inspection: Insulation inspection \(Gaps at the window\); re-inspection/.test(s)));
    assert.ok(acts.samantha.some(s => /Materials for Cabinets won't make it: 21-day lead time/.test(s)));
    assert.ok(acts.samantha.some(s => /Delivery damaged: Paint/.test(s)));
    assert.ok(acts.samantha.some(s => /doesn't match the plans or selections: Outlet over the island/i.test(s)));
    assert.equal((await query(`SELECT status FROM crm_purchase_orders WHERE id = $1`, [po])).rows[0].status, 'received');
    const tasks = (await query(`SELECT title, assignee_user_id FROM crm_tasks WHERE deal_id = $1`, [deal.id])).rows;
    for (const re of [/Paint came incomplete/, /Paint arrived damaged \(two cans dented\)/, /order the materials for Cabinets/, /schedule the final cleaning/, /book the crew for Paint/]) assert.ok(tasks.some(x => re.test(x.title)), String(re));
    assert.ok(tasks.every(x => x.assignee_user_id === maria), 'the office’s');
    const rating = (await query(`SELECT sub_name, vendor_id, on_time, clean, quality FROM crm_sub_ratings WHERE update_id = $1`, [u.id])).rows[0];
    assert.deepEqual([rating.sub_name, rating.vendor_id, rating.on_time, rating.clean, rating.quality], ['Bayou Drywall', bayou, true, false, 4]);
    assert.deepEqual((await query(`SELECT issue FROM crm_punch_items WHERE deal_id = $1 ORDER BY position`, [deal.id])).rows.map(r => r.issue), ['Touch up hall paint', 'Door rubs']);
    const fus = (await query(`SELECT kind, text FROM crm_job_followups WHERE from_update = $1`, [u.id])).rows.map(r => r.text);
    assert.ok(fus.some(x => /warranties and manuals.*dishwasher manual/.test(x))); assert.ok(fus.some(x => /Outlet over the island/.test(x)));
    assert.ok(!fus.some(x => /Rain plan/.test(x)), 'a plan was given');
    assert.equal((await query(`SELECT subject, body, link FROM crm_team_mail WHERE to_email = $1 AND sent_at IS NULL ORDER BY id`, [`admin@${D}`])).rows.filter(m => /things need you/.test(m.subject)).length, 1, 'Samantha hears once, with all of it, in her 5pm email');
    assert.equal(acts.safety && acts.safety[0], 'reported', 'already reported, not twice');
    assert.equal(to(`levi@${D}`).length, 0);


    // 5. The written report has the checks.
    const secs = JSON.stringify(JU.reportSections(answers));
    for (const re of [/Safety/, /Incident reported/, /Insulation inspection: FAILED \(Gaps at the window\)/, /Paint: incomplete, DAMAGED/, /Cabinets.*materials NOT ordered, 21-day lead time/, /Photographed before cover-up: Kitchen walls/, /Bayou Drywall: on time yes, clean no, quality 4 of 5/, /Plan: Tarp it/, /Client walkthrough: 20/, /After Drywall hang: Paint/]) assert.match(secs, re);

    // 6. Monday's list for the Gantt chart, and the sub's rating.
    const added = await JC.addedSince(alex, new Date(Date.now() - 3600000));
    assert.equal(added.length, 4); assert.ok(added.every(x => x.job === 'Ruiz kitchen'));
    const r = (await JC.subRatings(t)).find(x => x.name === 'Bayou Drywall');
    assert.deepEqual([r.days, r.onTimePct, r.cleanPct, r.quality, r.score], [1, 100, 0, 4, 3.5]);
    const vend = (await L('crmJobs').listVendors(t)).find(x => x.id === bayou);
    assert.equal(vend.rating.score, 3.5);

    // 7. The plan the next day: the posted permit and the received delivery aren't asked again.
    const plan2 = await G.buildPlan({ ...u, id: u.id });
    assert.equal(plan2.checks.permitsToPost.length, 0); assert.ok(!plan2.checks.deliveries.some(d => d.what === 'Drywall mud and tape'));
    assert.ok(!plan2.checks.leadTimes.some(x => x.phase === 'Roof framing'), 'confirmed ordered');

    console.log('JOB CHECKS SCENARIO PASSED');
  } catch (e) {
    console.error('JOB CHECKS SCENARIO FAILED:', e);
    process.exitCode = 1;
  } finally {
    L('crmDaily').setHttp(null);
    resend.close();
    await query('DELETE FROM tenants WHERE id = $1', [t]).catch(() => {});
    await pool.end();
  }
})();
