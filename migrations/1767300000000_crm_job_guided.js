// Phase 3: the guided daily update. Each update keeps its question plan (what applies that day,
// with the specifics), the PM's answers by section, and which area each photo is of. Open issues,
// commitments ("done by tomorrow"), client promises and "remind me in X days" carry over in
// crm_job_followups until they're resolved; each day's update asks about the ones due.
exports.up = (pgm) => {
  pgm.addColumns('crm_job_updates', {
    plan: { type: 'jsonb' },
    answers: { type: 'jsonb', notNull: true, default: '{}' },
    photo_areas: { type: 'jsonb', notNull: true, default: '{}' }, // { fileId: area }
    actions: { type: 'jsonb' } // what submitting it set off (Samantha told, office tasks, delay notice…)
  }, { ifNotExists: true });
  pgm.createTable('crm_job_followups', {
    id: { type: 'bigserial', primaryKey: true },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    deal_id: { type: 'uuid', notNull: true, references: 'crm_deals', onDelete: 'CASCADE' },
    kind: { type: 'varchar(12)', notNull: true }, // issue | commitment | promise | reminder
    text: { type: 'text', notNull: true },
    due_day: { type: 'date' },
    status: { type: 'varchar(10)', notNull: true, default: 'open' }, // open | done
    plan: { type: 'text' },
    note: { type: 'text' },
    from_update: { type: 'uuid', references: 'crm_job_updates', onDelete: 'SET NULL' },
    closed_update: { type: 'uuid', references: 'crm_job_updates', onDelete: 'SET NULL' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    closed_at: { type: 'timestamptz' }
  }, { ifNotExists: true });
  pgm.createIndex('crm_job_followups', ['deal_id', 'status'], { ifNotExists: true });
};
exports.down = (pgm) => {
  pgm.dropTable('crm_job_followups', { ifExists: true });
  pgm.dropColumns('crm_job_updates', ['plan', 'answers', 'photo_areas', 'actions'], { ifExists: true });
};
