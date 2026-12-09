// Phase 2: the daily 3pm job update, and the PMs' weekly Gantt charts it reads.
//  - crm_job_updates: one update per job a PM manages, per weekday. The PM opens it from the
//    3pm email without signing in (the link's token, kept hashed), talks or types with Eagle I
//    and adds photos; when it's done a summary goes on the job (its files and site log).
//  - crm_gantt_requests: the weekly email asking each PM for their Gantt charts (Maria copied);
//    they reply with the files attached, or upload them from the link.
//  - crm_gantts: each Gantt chart received, per job, with what Eagle I read from it.
exports.up = (pgm) => {
  pgm.createTable('crm_job_updates', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    deal_id: { type: 'uuid', notNull: true, references: 'crm_deals', onDelete: 'CASCADE' },
    user_id: { type: 'uuid', notNull: true, references: 'users', onDelete: 'CASCADE' },
    day: { type: 'date', notNull: true },
    token_hash: { type: 'text' },
    status: { type: 'varchar(10)', notNull: true, default: 'new' }, // new | sent | started | done
    thread_id: { type: 'uuid', references: 'crm_ai_threads', onDelete: 'SET NULL' },
    opener: { type: 'text' },
    summary: { type: 'jsonb' },
    summary_file_id: { type: 'uuid', references: 'crm_files', onDelete: 'SET NULL' },
    photo_file_ids: { type: 'uuid[]', notNull: true, default: '{}' },
    sent_at: { type: 'timestamptz' }, started_at: { type: 'timestamptz' }, completed_at: { type: 'timestamptz' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  }, { ifNotExists: true });
  pgm.addConstraint('crm_job_updates', 'crm_job_updates_one', { unique: ['deal_id', 'user_id', 'day'] });
  pgm.createIndex('crm_job_updates', 'token_hash', { ifNotExists: true });
  pgm.createIndex('crm_job_updates', ['deal_id', 'day'], { ifNotExists: true });
  pgm.createTable('crm_gantt_requests', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    user_id: { type: 'uuid', notNull: true, references: 'users', onDelete: 'CASCADE' },
    week: { type: 'date', notNull: true },
    token_hash: { type: 'text' },
    sent_at: { type: 'timestamptz' },
    received_at: { type: 'timestamptz' },
    files: { type: 'integer', notNull: true, default: 0 },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  }, { ifNotExists: true });
  pgm.addConstraint('crm_gantt_requests', 'crm_gantt_requests_one', { unique: ['user_id', 'week'] });
  pgm.createTable('crm_gantts', {
    id: { type: 'bigserial', primaryKey: true },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    deal_id: { type: 'uuid', references: 'crm_deals', onDelete: 'CASCADE' },
    request_id: { type: 'uuid', references: 'crm_gantt_requests', onDelete: 'SET NULL' },
    user_id: { type: 'uuid', references: 'users', onDelete: 'SET NULL' },
    file_id: { type: 'uuid', references: 'crm_files', onDelete: 'SET NULL' },
    filename: { type: 'text' },
    phases: { type: 'jsonb' }, // [{ name, start, end, percent, status }]
    notes: { type: 'text' },
    received_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  }, { ifNotExists: true });
  pgm.createIndex('crm_gantts', ['deal_id', 'received_at'], { ifNotExists: true });
};
exports.down = (pgm) => {
  pgm.dropTable('crm_gantts', { ifExists: true });
  pgm.dropTable('crm_gantt_requests', { ifExists: true });
  pgm.dropTable('crm_job_updates', { ifExists: true });
};
