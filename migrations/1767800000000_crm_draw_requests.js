// Phase 10: draw schedules and draw requests. A job's draws come from its contract (in its Drive
// folder), the Gantt chart or the PM. When a draw's milestone is reached, Eagle I drafts the draw
// request; the PM approves it; it goes to the client and the office and into the job's Drive folder.
// Once a week (or on the PM's own timeline) the daily update asks if a draw is due (crm_draw_watch).
exports.up = (pgm) => {
  pgm.addColumns('crm_draws', {
    amount: { type: 'numeric(14,2)' }, // a fixed amount, when the contract gives one instead of a share
    milestone: { type: 'text' }, // what has to be done, in the contract's words
    source: { type: 'varchar(12)' }, // contract | gantt | pm | template | manual
    source_file_id: { type: 'uuid', references: 'crm_files', onDelete: 'set null' },
    requested_at: { type: 'timestamptz' },
    unknown_amount: { type: 'boolean', notNull: true, default: false } // marked on the Gantt chart with no amount: the PM fills it in
  });

  pgm.createTable('crm_draw_requests', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'cascade' },
    deal_id: { type: 'uuid', notNull: true, references: 'crm_deals', onDelete: 'cascade' },
    draw_id: { type: 'uuid', references: 'crm_draws', onDelete: 'set null' },
    number: { type: 'integer', notNull: true }, // draw request #1, #2… on this job
    title: { type: 'text', notNull: true },
    amount: { type: 'numeric(14,2)', notNull: true },
    contract_total: { type: 'numeric(14,2)' },
    previous: { type: 'numeric(14,2)' }, // requested before this one
    status: { type: 'varchar(10)', notNull: true, default: 'pending' }, // pending | sent | skipped
    reason: { type: 'varchar(12)' }, // gantt | schedule | pm | manual | complete
    reason_note: { type: 'text' },
    letter: { type: 'text' },
    pm_user_id: { type: 'uuid', references: 'users', onDelete: 'set null' },
    approval_id: { type: 'bigint' },
    tokens: { type: 'text[]', notNull: true, default: '{}' },
    token_users: { type: 'jsonb', notNull: true, default: '{}' }, // a link opened from the CRM by someone other than the PM: theirs
    file_id: { type: 'uuid', references: 'crm_files', onDelete: 'set null' },
    sent_at: { type: 'timestamptz' },
    sent_to: { type: 'text[]' },
    decided_by: { type: 'uuid', references: 'users', onDelete: 'set null' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.createIndex('crm_draw_requests', ['deal_id', 'number']);
  pgm.createIndex('crm_draw_requests', 'tokens', { method: 'gin' });
  // One open or sent request per draw.
  pgm.sql(`CREATE UNIQUE INDEX crm_draw_requests_one ON crm_draw_requests (draw_id) WHERE draw_id IS NOT NULL AND status IN ('pending', 'sent')`);

  pgm.createTable('crm_draw_watch', {
    deal_id: { type: 'uuid', primaryKey: true, references: 'crm_deals', onDelete: 'cascade' },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'cascade' },
    next_ask: { type: 'date' }, // the next daily update that asks
    timeline: { type: 'text' }, // the PM's words ("end of the week"), while following their timeline
    last_asked: { type: 'date' },
    last_answer: { type: 'jsonb' },
    schedule_read_at: { type: 'timestamptz' }, // the contract was last read for the draw schedule
    schedule_note: { type: 'text' },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
};

exports.down = (pgm) => {
  pgm.dropTable('crm_draw_watch', { ifExists: true });
  pgm.dropTable('crm_draw_requests', { ifExists: true });
  pgm.dropColumns('crm_draws', ['amount', 'milestone', 'source', 'source_file_id', 'requested_at', 'unknown_amount'], { ifExists: true });
};
