// A meeting with Eagle I: what the meeting screen is sent while the work happens, the
// meeting's way of talking, changing a project's numbers, and the voice engine setting.
const { R } = require('./_local');
delete process.env.RESEND_API_KEY;
process.env.ANTHROPIC_API_KEY = 'test-only';
const assert = require('assert/strict');
const ai = require(R + '/lib/anthropic');
const { query, pool } = require(R + '/db');
const crm = require(R + '/lib/crm'); const A = require(R + '/lib/crmAssistant');
const voice = require(R + '/lib/voiceEngines');

let script = []; const seen = [];
ai.setClient(async ({ system, messages, tools, effort }) => {
  seen.push({ system, effort, tools: tools.map(t => t.name) });
  const next = script.shift();
  if (!next) throw new Error('script ran out');
  return next(messages);
});
const say = (text) => () => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });
const use = (name, input, text = '', id = 'tu_' + Math.random().toString(36).slice(2, 8)) => () => ({ content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', id, name, input }], stop_reason: 'tool_use' });

(async () => {
  const t = (await query(`INSERT INTO tenants (company_name, industry, products) VALUES ('Meet Co', 'home_services', '{crm}') RETURNING id`)).rows[0].id;
  try {
    const owner = (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role) VALUES ($1, 'moran@meet.test', 'x', 'Moran Levi', 'owner') RETURNING id`, [t])).rows[0].id;
    const josh = (await query(`INSERT INTO users (tenant_id, email, password_hash, name, role) VALUES ($1, 'josh@meet.test', 'x', 'Josh Park', 'project_manager') RETURNING id`, [t])).rows[0].id;
    const ctx = { tenantId: t, userId: owner, name: 'Moran Levi', role: 'owner', manager: true, baseUrl: 'https://x' };
    const deal = await crm.createDeal({ tenantId: t, name: 'Ana Ruiz', email: 'ana@meet.test', address: '12 Oak St, Houston TX 77079', title: 'Ruiz kitchen', stage: 'proposal', value: '80000' });

    // 1. The meeting's way of talking, quicker thinking, and what it says while it works.
    const th = await A.createThread(ctx);
    const ev = [];
    script = [
      use('update_deal', { deal_id: deal.id, value: 82500, pm: 'Josh' }, 'Let me update Ruiz.'),
      say('Done. Ruiz is now eighty-two five, and Josh runs it.')
    ];
    const r = await A.runTurn(ctx, { threadId: th.id, text: 'Make Ruiz 82,500 and give it to Josh', meeting: true, onEvent: (e) => ev.push(e) });
    assert.match(seen[0].system, /working meeting/); assert.match(seen[0].system, /spoken out loud/);
    assert.equal(seen[0].effort, 'low');
    assert.ok(seen[0].tools.includes('update_deal'));
    assert.match(r.text, /eighty-two five/);
    // The screen gets: what it said, the step starting (no ids shown), and the step done with old → new.
    assert.deepEqual(ev.map(e => e.type), ['say', 'step', 'stepDone']);
    assert.equal(ev[0].text, 'Let me update Ruiz.');
    assert.equal(ev[1].tool, 'update_deal'); assert.equal(ev[1].deal, deal.id); assert.equal(ev[1].label, 'Updated the project');
    assert.ok(!ev[1].input.some(([k]) => /id/.test(k)), 'ids are not shown');
    assert.deepEqual(ev[2].show.changed.map(c => [c.what, c.from, c.to]), [['Contract value', '$80,000', '$82,500'], ['Project manager', 'nobody', 'Josh Park']]);
    assert.equal(ev[2].ok, true); assert.equal(ev[2].deal, deal.id);
    const d = await crm.getDeal(t, deal.id);
    assert.equal(Number(d.value), 82500); assert.equal(d.pm_name, 'Josh Park');

    // 2. A plain chat keeps its normal prompt and effort.
    const th2 = await A.createThread(ctx);
    script = [say('Hi')];
    await A.runTurn(ctx, { threadId: th2.id, text: 'hi' });
    assert.doesNotMatch(seen[seen.length - 1].system, /working meeting/);
    assert.equal(seen[seen.length - 1].effort, 'medium');

    // 3. Without "See money", the price can't be changed (the name still can).
    const pctx = { ...ctx, role: 'project_manager', manager: false, perms: { deals: true, money: false } };
    const th3 = await A.createThread(pctx);
    const ev3 = [];
    script = [use('update_deal', { deal_id: deal.id, value: 1 }), say('I can’t change the price for you.')];
    await A.runTurn(pctx, { threadId: th3.id, text: 'make it a dollar', meeting: true, onEvent: (e) => ev3.push(e) });
    assert.equal(ev3.find(e => e.type === 'stepDone').ok, false);
    assert.equal(Number((await crm.getDeal(t, deal.id)).value), 82500);

    // 4. A failed step is shown as failed; a card (email) reaches the screen with its summary.
    const ev4 = [];
    script = [use('update_deal', { deal_id: deal.id }), use('email_homeowner', { deal_id: deal.id, subject: 'New price', body: 'Hi Ana, the new price is $82,500.' }), say('It’s on your screen. Want me to send it?')];
    const r4 = await A.runTurn(ctx, { threadId: th.id, text: 'email Ana the new price', meeting: true, onEvent: (e) => ev4.push(e) });
    assert.equal(ev4.find(e => e.type === 'stepDone').ok, false);
    const act = ev4.find(e => e.type === 'action');
    assert.ok(act && act.summary && act.step, 'the card is sent to the screen');
    assert.equal(r4.actions[0].status, 'pending');

    // 5. Someone who sees only their own projects can't change or email about anyone else's,
    //    even when the model tries (Ruiz is Josh's now; Patel is not).
    const other = await crm.createDeal({ tenantId: t, name: 'Priya Patel', email: 'priya@meet.test', address: '9 Elm St, Houston TX 77079', title: 'Patel bath', stage: 'proposal', value: '30000' });
    // Built the way the screens build it: the assistant's permissions give PMs every tool.
    const team = require(R + '/lib/crmTeam');
    const jrow = (await query('SELECT * FROM users WHERE id = $1', [josh])).rows[0];
    const jctx = { tenantId: t, userId: josh, name: 'Josh Park', role: 'project_manager', manager: false, perms: team.aiPermsOf(jrow), user: jrow };
    assert.equal(jctx.perms.all_projects, true, 'the assistant’s permissions say every project…');
    const th5 = await A.createThread(jctx);
    const ev5 = [];
    script = [use('update_deal', { deal_id: other.id, value: 1 }), use('email_homeowner', { deal_id: other.id, subject: 'Hi', message: 'Hello' }), use('update_deal', { deal_id: deal.id, title: 'Ruiz kitchen and bath' }), say('Patel isn’t one of yours. Ruiz is renamed.')];
    const r5 = await A.runTurn(jctx, { threadId: th5.id, text: 'make Patel a dollar and email Priya, and rename Ruiz', meeting: true, onEvent: (e) => ev5.push(e) });
    const dones = ev5.filter(e => e.type === 'stepDone');
    assert.equal(dones[0].ok, false); assert.match(dones[0].error, /isn’t one of theirs/);
    assert.equal(dones[1].ok, false, 'no email card for someone else’s project');
    assert.equal(dones[2].ok, true, 'their own project still works');
    assert.equal(r5.actions.length, 0);
    assert.equal(Number((await crm.getDeal(t, other.id)).value), 30000);
    assert.equal((await crm.getDeal(t, deal.id)).title, 'Ruiz kitchen and bath');

    // 6. The meeting's start note reads as "Meeting started" in the chat and doesn't name it.
    const th6 = await A.createThread(ctx);
    script = [say('Morning.')];
    await A.runTurn(ctx, { threadId: th6.id, text: '(The meeting just started.)', meeting: true });
    const t6 = await A.threadView(ctx, th6.id);
    assert.equal(t6.thread.title, null, 'not named after the start note');
    assert.equal(t6.messages[0].text, '🤝 Meeting started');

    // 7. A practice meeting: everything runs the same, nothing is kept or sent.
    const pth = await A.createThread(ctx, 'Practice meeting', 'practice');
    assert.equal((await A.listThreads(ctx)).some(x => x.id === pth.id), false, 'practice stays out of the chat list');
    const wasValue = Number((await crm.getDeal(t, deal.id)).value), wasStage = (await crm.getDeal(t, deal.id)).stage;
    const evp = [];
    script = [use('update_deal', { deal_id: deal.id, value: 99000 }), use('move_stage', { deal_id: deal.id, stage: 'signed' }), say('Done. Want me to move it?')];
    const rp = await A.runTurn(ctx, { threadId: pth.id, text: 'make Ruiz 99,000 and move it to signed', meeting: true, onEvent: (e) => evp.push(e) });
    assert.match(seen[seen.length - 1].system, /PRACTICE meeting/);
    const pd = evp.find(e => e.type === 'stepDone' && e.ok);
    assert.deepEqual(pd.show.changed.find(c => c.what === 'Contract value').to, '$99,000', 'the screen shows the change as if it happened');
    assert.equal(Number((await crm.getDeal(t, deal.id)).value), wasValue, '…but it isn’t kept');
    assert.equal(rp.actions.length, 1);
    const dp = await A.decideAction(ctx, rp.actions[0].id, true);
    assert.equal(dp.status, 'done'); assert.match(dp.result.text, /^Practice: nothing was actually sent or saved/);
    assert.equal((await crm.getDeal(t, deal.id)).stage, wasStage, 'the approved card didn’t really move it');
    // The practice layer itself: a transaction inside, a caught failure, outside calls held back.
    const db = require(R + '/db');
    const inner = await db.practice(async () => {
      const c = await pool.connect(); await c.query('BEGIN'); await c.query('UPDATE crm_deals SET title = $1 WHERE id = $2', ['X', deal.id]); await c.query('COMMIT'); c.release();
      try { await query('SELECT * FROM no_such_table'); } catch (e) {}
      const r = await fetch('https://api.resend.com/emails', { method: 'POST', body: '{}' });
      return { title: (await query('SELECT title FROM crm_deals WHERE id = $1', [deal.id])).rows[0].title, out: await r.json() };
    });
    assert.equal(inner.title, 'X'); assert.equal(inner.out.practice, true, 'nothing went out');
    assert.notEqual((await crm.getDeal(t, deal.id)).title, 'X');

    // 8. The voice engine: the browser's unless another is set up and ready.
    assert.equal(voice.config().engine, 'browser');
    process.env.VOICE_ENGINE = 'someday-realtime';
    assert.equal(voice.current(), 'browser', 'an engine that isn’t there falls back');
    voice.ENGINES.testvoice = { ready: () => true, session: async () => ({ token: 'short-lived' }) };
    process.env.VOICE_ENGINE = 'testvoice';
    assert.equal(voice.config().engine, 'testvoice');
    assert.deepEqual(await voice.session(ctx), { engine: 'testvoice', token: 'short-lived' });
    voice.ENGINES.testvoice.ready = () => false;
    assert.equal(voice.current(), 'browser', 'not ready (no key): the browser engine');
    delete voice.ENGINES.testvoice; delete process.env.VOICE_ENGINE;
    await assert.rejects(voice.session(ctx), /needs no session/);

    // 9. The agenda and the notes onto each project: meeting-only tools; the screen is told;
    //    someone who sees only their projects gets no one else's on the agenda or in notes.
    script = [say('Hi')];
    await A.runTurn(ctx, { threadId: (await A.createThread(ctx)).id, text: 'hi' });
    assert.ok(!seen[seen.length - 1].tools.includes('meeting_agenda') && !seen[seen.length - 1].tools.includes('save_meeting_notes'), 'not in a plain chat');
    const th9 = await A.createThread(ctx), ev9 = [];
    script = [use('meeting_agenda', { items: [{ title: 'Ruiz kitchen', status: 'now', deal_id: deal.id }, { title: 'Patel bath', status: 'whatever', deal_id: other.id }, { title: '  ', status: 'todo' }] }), say('Ruiz first.')];
    await A.runTurn(ctx, { threadId: th9.id, text: 'Today I want to go over Ruiz then Patel', meeting: true, onEvent: (e) => ev9.push(e) });
    assert.match(seen[seen.length - 1].system, /meeting_agenda/);
    const ag = ev9.find(e => e.type === 'agenda');
    assert.deepEqual(ag.items, [{ title: 'Ruiz kitchen', status: 'now', deal: deal.id }, { title: 'Patel bath', status: 'todo', deal: other.id }]);
    script = [use('save_meeting_notes', { notes: [{ deal_id: deal.id, note: 'Price set to 82,500.' }, { deal_id: other.id, note: 'Leak is fixed.' }, { deal_id: 'nope', note: 'x' }] }), say('We set Ruiz and checked Patel.')];
    await A.runTurn(ctx, { threadId: th9.id, text: '(The meeting is ending.)', meeting: true, onEvent: (e) => ev9.push(e) });
    const nt = ev9.find(e => e.type === 'notes');
    assert.deepEqual(nt.saved.map(x => x.title).sort(), ['Patel bath', 'Ruiz kitchen and bath']);
    const notes9 = (await query(`SELECT deal_id, body FROM crm_activities WHERE tenant_id = $1 AND kind = 'note' AND body LIKE '🤝 From the meeting%'`, [t])).rows;
    assert.equal(notes9.length, 2); assert.ok(notes9.some(n => n.deal_id === deal.id && /82,500/.test(n.body)));
    const hist9 = (await query(`SELECT content FROM crm_ai_messages WHERE thread_id = $1 AND role = 'user' ORDER BY id DESC LIMIT 1`, [th9.id])).rows[0];
    assert.doesNotMatch(JSON.stringify(hist9.content), /_saved/, 'the screen-only list stays out of the conversation');
    const th9j = await A.createThread(jctx), ev9j = [];
    script = [use('meeting_agenda', { items: [{ title: 'Ruiz', status: 'now', deal_id: deal.id }, { title: 'Patel', status: 'todo', deal_id: other.id }] }), use('save_meeting_notes', { notes: [{ deal_id: deal.id, note: 'Josh note.' }, { deal_id: other.id, note: 'Should not land.' }] }), say('ok')];
    await A.runTurn(jctx, { threadId: th9j.id, text: 'go over Ruiz and Patel', meeting: true, onEvent: (e) => ev9j.push(e) });
    assert.equal(ev9j.find(e => e.type === 'agenda').items[1].deal, null, 'someone else’s project: no link');
    assert.deepEqual(ev9j.find(e => e.type === 'notes').saved.map(x => x.id), [deal.id]);
    assert.equal((await query(`SELECT 1 FROM crm_activities WHERE deal_id = $1 AND body LIKE '%Should not land%'`, [other.id])).rows.length, 0);
    const pth9 = await A.createThread(ctx, 'Practice meeting', 'practice');
    script = [use('save_meeting_notes', { notes: [{ deal_id: deal.id, note: 'Practice note only.' }] }), say('ok')];
    await A.runTurn(ctx, { threadId: pth9.id, text: '(The meeting is ending.)', meeting: true });
    assert.equal((await query(`SELECT 1 FROM crm_activities WHERE body LIKE '%Practice note only%'`)).rows.length, 0, 'practice keeps no notes');

    console.log('MEETING SCENARIO PASSED');
  } finally { ai.setClient(null); await query('DELETE FROM tenants WHERE id = $1', [t]); await pool.end(); }
})().catch(e => { console.error('MEETING SCENARIO FAILED', e); process.exit(1); });
