/* Eagle I CRM, phase 11: worker ID cards and the daily "who's at your home" notice.

   1. crm_workers: an ID card for each worker, Levi's own crew or a sub's: name, photo,
      company, trade and role, licenses, certifications and years of experience. The office
      keeps them up to date.
   2. crm_crew_assignments: who does a piece of a job (a schedule item, a Gantt phase, or the
      crew on the job every working day), when it isn't simply "the sub on that item".
   3. crm_crew_notices: the notice sent to the client before each working day, with who is
      coming and what each one is working on. A changed crew waits for the PM's approval. */
exports.up = (pgm) => {
  pgm.createTable('crm_workers', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    name: { type: 'text', notNull: true },
    kind: { type: 'varchar(8)', notNull: true, default: 'crew' }, // crew (the company's own) | sub
    vendor_id: { type: 'uuid', references: 'crm_vendors', onDelete: 'SET NULL' },
    company: { type: 'text' }, // a sub's company not in the vendor list
    trade: { type: 'text' },
    role: { type: 'text' }, // e.g. Foreman, Lead carpenter, Helper
    experience_since: { type: 'integer' }, // the year they started in the trade (years of experience)
    licenses: { type: 'jsonb', notNull: true, default: '[]' }, // [{ name, number, state, expires }]
    certifications: { type: 'jsonb', notNull: true, default: '[]' }, // [{ name, issuer, expires }]
    phone: { type: 'text' },
    email: { type: 'text' },
    notes: { type: 'text' },
    photo: { type: 'bytea' },
    photo_type: { type: 'varchar(40)' },
    photo_at: { type: 'timestamptz' },
    active: { type: 'boolean', notNull: true, default: true },
    created_by: { type: 'uuid', references: 'users', onDelete: 'SET NULL' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.createIndex('crm_workers', ['tenant_id', 'active']);
  pgm.createIndex('crm_workers', 'vendor_id');

  pgm.createTable('crm_crew_assignments', {
    deal_id: { type: 'uuid', notNull: true, references: 'crm_deals', onDelete: 'CASCADE' },
    key: { type: 'text', notNull: true }, // item:<job item id> | phase:<gantt phase name> | crew (every working day)
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    worker_ids: { type: 'uuid[]', notNull: true, default: '{}' },
    updated_by: { type: 'uuid', references: 'users', onDelete: 'SET NULL' },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.addConstraint('crm_crew_assignments', 'crm_crew_assignments_pk', { primaryKey: ['deal_id', 'key'] });

  pgm.createTable('crm_crew_notices', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    deal_id: { type: 'uuid', notNull: true, references: 'crm_deals', onDelete: 'CASCADE' },
    day: { type: 'date', notNull: true },
    kind: { type: 'varchar(8)', notNull: true, default: 'daily' }, // daily | update (the crew changed after it was sent)
    workers: { type: 'jsonb', notNull: true, default: '[]' }, // [{ id, name, company, trade, role, doing: [..] }]
    worker_ids: { type: 'uuid[]', notNull: true, default: '{}' },
    gaps: { type: 'jsonb', notNull: true, default: '[]' }, // work that day with no one on file
    changes: { type: 'jsonb' }, // { added: [names], removed: [names], first: bool }
    note: { type: 'text' }, // the PM's note to the client
    status: { type: 'varchar(10)', notNull: true, default: 'pending' }, // pending | sent | held | skipped | expired | replaced
    approval_id: { type: 'bigint' },
    pm_user_id: { type: 'uuid', references: 'users', onDelete: 'SET NULL' },
    tokens: { type: 'text[]', notNull: true, default: '{}' },
    token_users: { type: 'jsonb', notNull: true, default: '{}' },
    sent_at: { type: 'timestamptz' },
    sent_to: { type: 'text[]' },
    decided_by: { type: 'uuid', references: 'users', onDelete: 'SET NULL' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.createIndex('crm_crew_notices', ['deal_id', 'day']);
  pgm.createIndex('crm_crew_notices', 'tokens', { method: 'gin' });
};

exports.down = (pgm) => {
  pgm.dropTable('crm_crew_notices');
  pgm.dropTable('crm_crew_assignments');
  pgm.dropTable('crm_workers');
};
