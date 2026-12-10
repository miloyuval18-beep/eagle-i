// Phase 6: the weekly client report. Fridays at 4pm Central the week's daily reports for each job
// become one progress report with photos (plus change order, draw and schedule status), waiting
// for the PM's OK to go to the client. 4:30 unapproved: the PM is reminded; 5pm: Samantha is told.
exports.up = (pgm) => {
  pgm.createTable('crm_client_reports', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'cascade' },
    deal_id: { type: 'uuid', notNull: true, references: 'crm_deals', onDelete: 'cascade' },
    pm_user_id: { type: 'uuid', references: 'users', onDelete: 'set null' },
    week_start: { type: 'date', notNull: true }, // the Monday
    week_end: { type: 'date', notNull: true }, // the Friday
    status: { type: 'varchar(12)', notNull: true, default: 'pending' }, // pending | sent | skipped
    letter: { type: 'text' }, // the note to the client (the PM can change it)
    summary: { type: 'jsonb', notNull: true, default: '{}' }, // what Eagle I wrote: highlights, progress, next week
    facts: { type: 'jsonb', notNull: true, default: '{}' }, // change orders, draws, schedule and delays, photos used
    next_week: { type: 'jsonb' }, // the PM's plan for next week (Friday's daily update)
    file_id: { type: 'uuid', references: 'crm_files', onDelete: 'set null' }, // the PDF
    approval_id: { type: 'bigint' },
    tokens: { type: 'text[]', notNull: true, default: '{}' }, // the PM's no-sign-in review links (hashes)
    reminded_at: { type: 'timestamptz' },
    escalated_at: { type: 'timestamptz' },
    sent_at: { type: 'timestamptz' },
    sent_to: { type: 'text' },
    decided_by: { type: 'uuid', references: 'users', onDelete: 'set null' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.addConstraint('crm_client_reports', 'crm_client_reports_one_a_week', { unique: ['deal_id', 'week_start'] });
  pgm.createIndex('crm_client_reports', ['tenant_id', 'status']);
  pgm.createIndex('crm_client_reports', 'tokens', { method: 'gin' });
};

exports.down = (pgm) => {
  pgm.dropTable('crm_client_reports', { ifExists: true });
};
