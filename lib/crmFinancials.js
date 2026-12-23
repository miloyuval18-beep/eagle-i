// Financials (crm.html, the Financials tab): every job's money on one screen, and the totals on top.
// Contract, billed, paid, the next draw, what's spent and on order, with the job's photo and status.
// Only real numbers from Eagle I: invoices, draw requests and the draw schedule, costs, purchase
// orders and change orders. A project manager without "See every project" gets only their jobs
// (the route passes the scope from lib/crmScope.js).
const { query } = require('../db');

const n = (v) => Math.round(Number(v || 0) * 100) / 100;

async function overview(tenantId, { hidden = null, includeDone = false } = {}) {
  const stages = includeDone ? ['signed', 'production', 'complete'] : ['signed', 'production'];
  const rows = (await query(
    `SELECT d.id, d.title, d.stage, d.value, d.pm_user_id, d.cost_budget, d.updated_at, c.name AS client, p.address, u.name AS pm_name, u.email AS pm_email,
            -- Signed change orders not yet in the job's value (signed AND invoiced ones were added to it: lib/crmChangeOrders.js maybeApply).
            (SELECT COALESCE(SUM(amount), 0) FROM crm_change_orders co WHERE co.deal_id = d.id AND co.status = 'approved' AND co.applied_at IS NULL) AS co_approved,
            (SELECT COALESCE(SUM(amount), 0) FROM crm_change_orders co WHERE co.deal_id = d.id AND co.status = 'sent') AS co_waiting,
            (SELECT COUNT(*)::int FROM crm_change_orders co WHERE co.deal_id = d.id AND co.status = 'sent') AS co_waiting_n,
            (SELECT COALESCE(SUM(amount), 0) FROM crm_invoices i WHERE i.deal_id = d.id AND i.status IN ('sent', 'paid')) AS billed,
            (SELECT COALESCE(SUM(COALESCE(paid_amount, amount)), 0) FROM crm_invoices i WHERE i.deal_id = d.id AND i.status = 'paid') AS paid,
            (SELECT COALESCE(SUM(amount), 0) FROM crm_invoices i WHERE i.deal_id = d.id AND i.status = 'sent') AS open_inv,
            (SELECT COUNT(*)::int FROM crm_invoices i WHERE i.deal_id = d.id AND i.status = 'sent') AS open_inv_n,
            (SELECT COALESCE(SUM(amount), 0) FROM crm_invoices i WHERE i.deal_id = d.id AND i.status = 'sent' AND i.due_date < CURRENT_DATE) AS overdue,
            (SELECT COUNT(*)::int FROM crm_invoices i WHERE i.deal_id = d.id AND i.status = 'sent' AND i.due_date < CURRENT_DATE) AS overdue_n,
            (SELECT COALESCE(SUM(amount), 0) FROM crm_costs k WHERE k.deal_id = d.id) AS spent,
            (SELECT COALESCE(SUM(total), 0) FROM crm_purchase_orders o WHERE o.deal_id = d.id AND o.status = 'sent') AS on_order,
            (SELECT COUNT(*)::int FROM crm_purchase_orders o WHERE o.deal_id = d.id AND o.status = 'sent') AS on_order_n,
            (SELECT COALESCE(SUM(total), 0) FROM crm_purchase_orders o WHERE o.deal_id = d.id AND o.status = 'sent' AND o.needed_by BETWEEN CURRENT_DATE AND CURRENT_DATE + 7) AS due7,
            (SELECT COUNT(*)::int FROM crm_purchase_orders o WHERE o.deal_id = d.id AND o.status = 'sent' AND o.needed_by BETWEEN CURRENT_DATE AND CURRENT_DATE + 7) AS due7_n,
            (SELECT cost_total FROM crm_estimates e WHERE e.deal_id = d.id AND e.kind = 'construction' AND e.status = 'accepted' ORDER BY accepted_at DESC LIMIT 1) AS est_cost,
            (SELECT json_build_object('id', r.id, 'number', r.number, 'title', r.title, 'amount', r.amount, 'status', r.status)
               FROM crm_draw_requests r WHERE r.deal_id = d.id AND r.status IN ('pending', 'sent') ORDER BY r.number LIMIT 1) AS draw_req,
            (SELECT json_build_object('id', w.id, 'title', w.title, 'amount', w.amount, 'pct', w.pct, 'position', w.position)
               FROM crm_draws w WHERE w.deal_id = d.id AND w.requested_at IS NULL AND w.invoice_id IS NULL ORDER BY w.position LIMIT 1) AS draw_next,
            (SELECT COUNT(*)::int FROM crm_draws w WHERE w.deal_id = d.id AND (w.requested_at IS NOT NULL OR w.invoice_id IS NOT NULL)) AS draws_done,
            (SELECT f.id FROM crm_files f WHERE f.deal_id = d.id AND f.content_type LIKE 'image/%' AND f.superseded_at IS NULL ORDER BY f.created_at DESC LIMIT 1) AS photo_id
     FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id LEFT JOIN crm_properties p ON p.id = d.property_id LEFT JOIN users u ON u.id = d.pm_user_id
     WHERE d.tenant_id = $1 AND d.stage = ANY($2) ORDER BY (d.stage = 'production') DESC, d.value DESC NULLS LAST, d.updated_at DESC`, [tenantId, stages])).rows
    .filter(r => !hidden || !hidden(r.id));

  const jobs = rows.map(r => {
    const contract = n(Number(r.value || 0) + Number(r.co_approved || 0));
    const billed = n(r.billed), paid = n(r.paid);
    const budget = r.est_cost != null ? n(r.est_cost) : r.cost_budget != null ? n(r.cost_budget) : null;
    // The next draw: one already asked for (waiting for the PM's OK, or sent to the client), else the next on the schedule.
    let draw = null;
    if (r.draw_req) draw = { number: r.draw_req.number, title: r.draw_req.title, amount: n(r.draw_req.amount), state: r.draw_req.status === 'sent' ? 'sent' : 'waiting' };
    else if (r.draw_next) {
      const amt = r.draw_next.amount != null ? n(r.draw_next.amount) : r.draw_next.pct != null && contract ? n(contract * Number(r.draw_next.pct) / 100) : null;
      draw = { number: Number(r.draws_done || 0) + 1, title: r.draw_next.title, amount: amt, state: 'next' };
    }
    return {
      id: r.id, title: r.title, address: r.address || null, client: r.client, stage: r.stage,
      pmUserId: r.pm_user_id, pm: r.pm_name || (r.pm_email ? r.pm_email.split('@')[0] : null),
      status: r.stage === 'complete' ? 'Complete' : r.stage === 'production' ? 'In production' : 'Contract signed',
      contract, billed, billedPct: contract ? Math.round(billed / contract * 100) : null,
      paid, paidPct: contract ? Math.round(paid / contract * 100) : null,
      draw, spent: n(r.spent), budget, spentPct: budget ? Math.round(Number(r.spent) / budget * 100) : null,
      onOrder: n(r.on_order), onOrderN: r.on_order_n,
      openInvoices: n(r.open_inv), openInvoicesN: r.open_inv_n, overdue: n(r.overdue), overdueN: r.overdue_n,
      coWaiting: n(r.co_waiting), coWaitingN: r.co_waiting_n, due7: n(r.due7), due7N: r.due7_n,
      photo: r.photo_id ? `/api/crm/files/${r.photo_id}` : null
    };
  });

  const sum = (k) => n(jobs.reduce((t, j) => t + Number(j[k] || 0), 0));
  const cnt = (k) => jobs.reduce((t, j) => t + Number(j[k] || 0), 0);
  const asked = jobs.filter(j => j.draw && j.draw.state !== 'next');
  return {
    jobs,
    totals: {
      contract: sum('contract'), billed: sum('billed'), paid: sum('paid'),
      pendingDraws: { amount: n(asked.reduce((t, j) => t + Number(j.draw.amount || 0), 0)), count: asked.length },
      onOrder: { amount: sum('onOrder'), count: cnt('onOrderN') },
      openInvoices: { amount: sum('openInvoices'), count: cnt('openInvoicesN') },
      changeOrders: { amount: sum('coWaiting'), count: cnt('coWaitingN') },
      due7: { amount: sum('due7'), count: cnt('due7N') },
      overdue: { amount: sum('overdue'), count: cnt('overdueN') }
    }
  };
}

module.exports = { overview };
