// Background tick that sends due follow-ups (see lib/followUps.js). Same shape
// as the other workers: a module-level guard so ticks never overlap.
const { processDueFollowUps } = require('./followUps');
const { processDueQueue } = require('./outreachQueue');
const { processDueReminders } = require('./reviewReminders');
const { processMonthlyReports } = require('./monthlyReport');
const { refreshPending } = require('./sendingDomain');
const crm = require('./crm');
const crmPlaybooks = require('./crmPlaybooks');

const TICK_MS = 5 * 60 * 1000;
let started = false;
let running = false;

let tickStartedAt = 0;
async function tick() {
  // Never two at once, but a tick stuck for 20 minutes (a call that never
  // answered) mustn't stop every email and reminder for good.
  if (running && Date.now() - tickStartedAt < 20 * 60 * 1000) return;
  if (running) console.error('[followUpWorker] previous tick stuck for 20+ minutes; starting a new one');
  running = true;
  tickStartedAt = Date.now();
  try {
    // Scheduled first emails go before follow-ups, so a follow-up never beats the email it follows.
    const q = await processDueQueue();
    if (q.claimed) console.log('[outreachQueue]', JSON.stringify(q));
    const s = await processDueFollowUps();
    if (s.claimed) console.log('[followUps]', JSON.stringify(s));
    const rr = await processDueReminders();
    if (rr.claimed) console.log('[reviewReminders]', JSON.stringify(rr));
    const mr = await processMonthlyReports();
    if (mr.checked) console.log('[monthlyReport]', JSON.stringify(mr));
    const sd = await refreshPending();
    if (sd.checked) console.log('[sendingDomain]', JSON.stringify(sd));
    // Emails Eagle I couldn't sort on its own: the AI reads them against the projects (lib/crmEmailSort.js).
    const es = await require('./crmEmailSort').processSorting().catch(e => { console.error('[crmEmailSort] failed:', e.message); return {}; });
    if (es.tried) console.log('[crmEmailSort]', JSON.stringify(es));
    // Phase 2: Monday's request for the PMs' Gantt charts, and the 3pm daily job updates.
    const gr = await require('./crmGantt').processRequests().catch(e => { console.error('[crmGantt] failed:', e.message); return {}; });
    if (gr.asked) console.log('[crmGantt]', JSON.stringify(gr));
    const ju = await require('./crmJobUpdates').processUpdates().catch(e => { console.error('[crmJobUpdates] failed:', e.message); return {}; });
    if (ju.emailed) console.log('[crmJobUpdates]', JSON.stringify(ju));
    // Phase 7: the PM ledger (accountability), brought up to date once an hour.
    const pl = await require('./crmAccountability').processLedger().catch(e => { console.error('[crmAccountability] failed:', e.message); return null; });
    if (pl) console.log('[crmAccountability]', JSON.stringify(pl));
    // Phase 10: draw schedules read from the contracts in Drive; draw milestones done on the Gantt chart.
    const dq = await require('./crmDrawRequests').processDraws().catch(e => { console.error('[crmDrawRequests] failed:', e.message); return {}; });
    if (dq.read || dq.drafted) console.log('[crmDrawRequests]', JSON.stringify(dq));
    // Phase 11: the who's-working notice to each client before a working day (a changed crew waits for the PM).
    const cw = await require('./crmCrewNotices').processNotices().catch(e => { console.error('[crmCrewNotices] failed:', e.message); return {}; });
    if (cw.sent || cw.held || cw.drafted) console.log('[crmCrewNotices]', JSON.stringify(cw));
    // The client survey: monthly (or as set on the job), weekday mornings; one reminder.
    const sv = await require('./crmSurveys').processSurveys().catch(e => { console.error('[crmSurveys] failed:', e.message); return {}; });
    if (sv.sent || sv.reminded) console.log('[crmSurveys]', JSON.stringify(sv));
    // Mondays 7am: the leadership brief (jobs board, each PM's week, money, surveys) to the owner and admins.
    const lb = await require('./crmLeadership').processBriefs().catch(e => { console.error('[crmLeadership] failed:', e.message); return {}; });
    if (lb.sent) console.log('[crmLeadership]', JSON.stringify(lb));
    // Phase 6: Fridays 4pm the weekly client reports (PM's OK), 4:30 reminder, 5pm Samantha; next week's plans.
    const wr = await require('./crmWeeklyReports').processWeekly().catch(e => { console.error('[crmWeeklyReports] failed:', e.message); return {}; });
    if (wr.built || wr.reminded || wr.escalated || wr.plans) console.log('[crmWeeklyReports]', JSON.stringify(wr));
    // Phase 5: 5pm, who hasn't sent today's daily update.
    const jm = await require('./crmDailyReports').processMissing().catch(e => { console.error('[crmDailyReports] failed:', e.message); return {}; });
    if (jm.sent) console.log('[crmDailyReports] 5pm', JSON.stringify(jm));
    // The 6pm job-updates email is now part of the owner's and admins' 5pm email (lib/crmLeadership.js daySection).
    // Approvals nobody has answered: a reminder to the PM, then the backup (lib/crmApprovals.js).
    // Phase 4: unsigned change orders get a reminder each working day; signed ones not invoiced remind the office.
    const cf = await require('./crmChangeOrders').processFollowups().catch(e => { console.error('[crmChangeOrders] failed:', e.message); return {}; });
    if (cf.reminded || cf.office) console.log('[crmChangeOrders]', JSON.stringify(cf));
    const ap = await require('./crmApprovals').processApprovals().catch(e => { console.error('[crmApprovals] failed:', e.message); return {}; });
    if (ap.reminded || ap.escalated) console.log('[crmApprovals]', JSON.stringify(ap));
    // Invites Eagle I staff queued for a resend (lib/crmTeam.js).
    const ri = await require('./crmTeam').processResendQueue().catch(e => { console.error('[crmTeam] invite resend failed:', e.message); return {}; });
    if (ri.out && ri.out.length) console.log('[crmTeam] invite resends', JSON.stringify(ri));
    // The pipeline: automatic emails, the "Needs you" check, and Monday's weekly summary.
    const cp = await crmPlaybooks.processDueSends();
    if (cp.claimed) console.log('[crmPlaybooks]', JSON.stringify(cp));
    const ce = await crm.scanExceptions();
    if (ce.waiting || ce.stalled) console.log('[crm] needs-you', JSON.stringify(ce));
    // Monday's weekly report (successes, challenges, the team) for companies on the CRM.
    const ws = await require('./crmReports').processWeeklyReports();
    if (ws.sent) console.log('[crm] weekly reports', JSON.stringify(ws));
    // Subs whose insurance runs out within 30 days.
    const vi = await require('./crmJobs').scanVendorInsurance();
    if (vi.flagged) console.log('[crmJobs] insurance', JSON.stringify(vi));
    // Phase 11: licenses and certifications on ID cards running out.
    const wc = await require('./crmWorkers').scanCards().catch(e => { console.error('[crmWorkers] failed:', e.message); return {}; });
    if (wc.flagged) console.log('[crmWorkers] cards', JSON.stringify(wc));
    // Home-file care reminders and warranty check-ins.
    const hc = await require('./crmLifetime').scanHomeCare();
    if (hc.care || hc.warranty) console.log('[crmLifetime]', JSON.stringify(hc));
    // On the 2nd: a nudge to enter last month's marketing spend.
    const sr = await require('./crmMarketing').scanSpendReminder();
    if (sr.reminded) console.log('[crmMarketing]', JSON.stringify(sr));
    // Fridays: this week's homeowner update drafted for every job underway.
    const wu = await require('./crmAssist').processWeeklyUpdates();
    if (wu.drafted) console.log('[crmAssist] weekly updates', JSON.stringify(wu));
    // Every two weeks during construction: "how is it going?" to the homeowner.
    const hp = await require('./crmPulse').processPulses();
    if (hp.sent) console.log('[crmPulse]', JSON.stringify(hp));
    // Email watch: follow-ups for unanswered emails, reminders for unanswered ones.
    const ew = await require('./crmEmailWatch').processWatch().catch(e => { console.error('[crmEmailWatch] failed:', e.message); return {}; });
    // The recycle bin keeps things 30 days (lib/crmTrash.js).
    await require('./crmTrash').purge().catch(e => console.error('[crmTrash] purge failed:', e.message));
    if (ew.followups || ew.autoSent || ew.reminders || ew.escalated) console.log('[crmEmailWatch]', JSON.stringify(ew));
    // 7am: each person's morning email. Early morning: rain on outdoor work.
    const dg = await require('./crmDaily').processDigests();
    if (dg.sent) console.log('[crmDaily] digests', JSON.stringify(dg));
    const wx = await require('./crmDaily').scanWeather();
    if (wx.flagged) console.log('[crmDaily] weather', JSON.stringify(wx));
    // Subs confirm their dates three days out.
    const sc = await require('./crmSubs').processConfirmations();
    if (sc.asked || sc.flagged) console.log('[crmSubs]', JSON.stringify(sc));
    // 3:30pm on weekdays: the daily check-in email; 6pm: the owners' and admins' summary of the day.
    const ci = await require('./crmCheckins').processCheckins();
    if (ci.sent) console.log('[crmCheckins]', JSON.stringify(ci));
    // The 6pm check-in summary is now part of the owner's and admins' 5pm email (lib/crmLeadership.js daySection).
    // Price this project: reminders the day prices are due; the estimate built once they're in.
    const pz = await require('./crmPricing').processPricing().catch(e => { console.error('[crmPricing] failed:', e.message); return {}; });
    if (pz.built || pz.reminded || pz.stuck) console.log('[crmPricing]', JSON.stringify(pz));
    // Orders to get ready and send on time (a person sends them); permits holding up a phase, inspections due.
    const od = await require('./crmOrdering').processOrdering().catch(e => { console.error('[crmOrdering] failed:', e.message); return {}; });
    if (od.ready || od.due) console.log('[crmOrdering]', JSON.stringify(od));
    const pm = await require('./crmPermits').processPermits().catch(e => { console.error('[crmPermits] failed:', e.message); return {}; });
    if (pm.holding || pm.stale || pm.expiring) console.log('[crmPermits]', JSON.stringify(pm));
    // Quiet deals get a suggested next move; overdue invoices get a reminder drafted.
    const coach = require('./crmCoach');
    const sa = await coach.adviseStalled();
    if (sa.advised) console.log('[crmCoach] next moves', JSON.stringify(sa));
    const cn = await coach.scanCollections();
    if (cn.drafted) console.log('[crmCoach] reminders drafted', JSON.stringify(cn));
    // Signed jobs: requests that sound like change orders, cost and schedule outlook, photo checks.
    const cc = await require('./crmChangeCatcher').scanForChanges();
    if (cc.caught) console.log('[crmChangeCatcher]', JSON.stringify(cc));
    const fc = await require('./crmForecast').scanJobs();
    if (fc.flagged) console.log('[crmForecast]', JSON.stringify(fc));
    const ph = await require('./crmPhotoAi').scanPhotos();
    if (ph.checked) console.log('[crmPhotoAi]', JSON.stringify(ph));
    // Customer emails from the company's Google Workspace onto their deals.
    const gs = await require('./crmGoogle').processGoogleSync();
    if (gs.mailboxes) console.log('[crmGoogle]', JSON.stringify(gs));
    // Project files to and from the company's Google Drive.
    // Projects from the folders already in a company's Drive, when someone asked (lib/crmDriveProjects.js).
    const dp = await require('./crmDriveProjects').processRequests().catch(e => { console.error('[crmDriveProjects] failed:', e.message); return {}; });
    if (dp.done) console.log('[crmDriveProjects]', JSON.stringify(dp));
    const dl = await require('./crmDriveProjects').processFileLinks().catch(e => { console.error('[crmDriveProjects] files failed:', e.message); return {}; });
    if (dl.linked) console.log('[crmDriveProjects] files', JSON.stringify(dl));
    // Every project's whole Drive folder, a few each tick (folders outside Eagle I's own drive, and folders in folders).
    const dr = await require('./crmDriveProjects').rescanDue().catch(e => { console.error('[crmDriveProjects] rescan failed:', e.message); return {}; });
    if (dr.added || dr.updated || dr.removed || dr.errors) console.log('[crmDriveProjects] rescan', JSON.stringify(dr));
    const dv = await require('./crmDrive').processDriveSync();
    if (dv.pushed || dv.added || dv.updated || dv.removed || dv.errors) console.log('[crmDrive]', JSON.stringify(dv));
    // Eagle I as the boss's right hand: every task with a person and a date, promises and client contact checked,
    // late tasks chased (the person, then the owner), photo checks grouped, Friday's scorecard (lib/crmBoss.js).
    const bs = await require('./crmBoss').processBoss().catch(e => { console.error('[crmBoss] failed:', e.message); return {}; });
    if (bs.filled || bs.closed || bs.touch || bs.reminded || bs.told || bs.photos || bs.scorecards) console.log('[crmBoss]', JSON.stringify(bs));
    const gb = await require('./crmGoogle').backfillBodies();
    if (gb.filled) console.log('[crmGoogle] email text', JSON.stringify(gb));
  } catch (err) {
    console.error('[followUps] tick failed:', err.message);
  } finally {
    // 5pm: each person's one email with everything that was for them today; urgent things straight away (lib/crmTeamMail.js).
    // Here, after everything else, and even if a step above failed, so it can't be held up.
    try {
      const eod = await require('./crmTeamMail').processEndOfDay();
      if (eod.sent) console.log('[crmTeamMail] end-of-day emails', JSON.stringify(eod));
    } catch (e) { console.error('[crmTeamMail] end of day failed:', e.message); }
    running = false;
    require('./crmHealth').beat('followUpWorker'); // the self-check watches this (lib/crmHealth.js)
  }
}

function startFollowUpWorker() {
  if (started) return;
  started = true;
  setTimeout(tick, 60 * 1000); // first check a minute after boot, then every 5
  setInterval(tick, TICK_MS);
}

module.exports = { startFollowUpWorker, tick };
