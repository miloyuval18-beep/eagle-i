// Phase 4: change orders. The PM describes the change by talking to Eagle I (/co/<key>, no sign-in);
// Eagle I asks whether quotes are needed and emails the subs (each waiting for the PM's OK); the PM
// gives the totals and the change order form is filled in; the PM approves it, it goes to the client
// to sign and to the office to invoice; once both are done, the job's value, budget and schedule update.
exports.up = (pgm) => {
  pgm.createTable('crm_co_sessions', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'cascade' },
    deal_id: { type: 'uuid', notNull: true, references: 'crm_deals', onDelete: 'cascade' },
    user_id: { type: 'uuid', notNull: true, references: 'users', onDelete: 'cascade' }, // the PM talking
    tokens: { type: 'text[]', notNull: true, default: '{}' }, // hashes of its no-sign-in links (each email can carry a fresh one)
    thread_id: { type: 'uuid' },
    status: { type: 'varchar(12)', notNull: true, default: 'talking' }, // talking | priced | sent | done | cancelled
    draft: { type: 'jsonb', notNull: true, default: '{}' }, // what's changing, where, why, specs, quotes wanted
    contract: { type: 'jsonb' }, // what Eagle I read from the signed contract
    opener: { type: 'text' },
    source: { type: 'varchar(20)', notNull: true, default: 'crm' }, // crm | daily_update
    change_order_id: { type: 'uuid', references: 'crm_change_orders', onDelete: 'set null' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.createIndex('crm_co_sessions', 'deal_id');

  pgm.createTable('crm_co_quotes', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'cascade' },
    session_id: { type: 'uuid', notNull: true, references: 'crm_co_sessions', onDelete: 'cascade' },
    deal_id: { type: 'uuid', notNull: true, references: 'crm_deals', onDelete: 'cascade' },
    vendor_id: { type: 'uuid', references: 'crm_vendors', onDelete: 'set null' },
    vendor_name: { type: 'text', notNull: true },
    email: { type: 'text', notNull: true },
    trade: { type: 'text' },
    scope: { type: 'text', notNull: true },
    specs: { type: 'text' },
    due_day: { type: 'date' },
    status: { type: 'varchar(12)', notNull: true, default: 'approval' }, // approval | sent | received | rejected
    approval_id: { type: 'bigint' },
    reply_text: { type: 'text' },
    amount: { type: 'numeric(14,2)' },
    received_at: { type: 'timestamptz' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.createIndex('crm_co_quotes', 'session_id');

  pgm.addColumns('crm_change_orders', {
    session_id: { type: 'uuid' },
    reason: { type: 'text' },
    location: { type: 'text' },
    items: { type: 'jsonb' }, // [{ text, amount }]
    form: { type: 'jsonb' }, // the filled-in form's numbers: contract sums, dates
    approval_id: { type: 'bigint' }, // the PM's approval (crm_approvals)
    needs_invoice: { type: 'boolean', notNull: true, default: false }, // phase 4: applied once signed AND invoiced
    office_tokens: { type: 'text[]', notNull: true, default: '{}' }, // the office's no-sign-in links (hashes)
    invoiced_at: { type: 'timestamptz' },
    invoice_no: { type: 'text' },
    invoiced_by: { type: 'text' },
    applied_at: { type: 'timestamptz' },
    followups: { type: 'integer', notNull: true, default: 0 },
    last_followup_at: { type: 'timestamptz' },
    work_started_at: { type: 'timestamptz' },
    doc_file_id: { type: 'uuid' },
    signed_file_id: { type: 'uuid' }
  });
  pgm.createIndex('crm_co_sessions', 'tokens', { method: 'gin' });
  pgm.createIndex('crm_change_orders', 'office_tokens', { method: 'gin' });
  // Change orders signed before phase 4 already count in the job's value.
  pgm.sql(`UPDATE crm_change_orders SET applied_at = approved_at WHERE status = 'approved'`);
};

exports.down = (pgm) => {
  pgm.dropColumns('crm_change_orders', ['session_id', 'reason', 'location', 'items', 'form', 'approval_id', 'needs_invoice', 'office_tokens', 'invoiced_at', 'invoice_no', 'invoiced_by', 'applied_at', 'followups', 'last_followup_at', 'work_started_at', 'doc_file_id', 'signed_file_id']);
  pgm.dropTable('crm_co_quotes');
  pgm.dropTable('crm_co_sessions');
};
