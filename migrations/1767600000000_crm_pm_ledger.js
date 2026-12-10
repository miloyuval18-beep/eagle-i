// Phase 7: accountability. One record per thing a PM was expected to do (a daily update, a weekly
// client report, a promise, a client email to answer, an approval…) and how it went: on time, late
// (and by how much), missed, skipped. Filled from the source records every hour and kept on its
// own (names copied in), so it lasts even if a job or a person is removed. The quarterly grade
// will be worked out from it later; nothing here grades anyone.
exports.up = (pgm) => {
  pgm.createTable('crm_pm_ledger', {
    id: { type: 'bigserial', primaryKey: true },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'cascade' },
    user_id: { type: 'uuid', references: 'users', onDelete: 'set null' }, // the PM it counts for
    user_name: { type: 'text' },
    deal_id: { type: 'uuid', references: 'crm_deals', onDelete: 'set null' },
    job_title: { type: 'text' },
    kind: { type: 'varchar(24)', notNull: true }, // daily_update | weekly_report | client_contact | client_reply | client_email_out | commitment | issue | approval | gantt_chart | co_work_unsigned
    ref: { type: 'text', notNull: true }, // the source record's id
    day: { type: 'date', notNull: true }, // the day it counts on (for quarters)
    due_at: { type: 'timestamptz' },
    done_at: { type: 'timestamptz' },
    outcome: { type: 'varchar(16)', notNull: true }, // on_time | late | missed | skipped | pending | not_asked | talked | no_talk | resolved | open | escalated | sent | flagged
    minutes_late: { type: 'integer' }, // or minutes taken, for replies and approvals (see detail)
    detail: { type: 'jsonb', notNull: true, default: '{}' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.addConstraint('crm_pm_ledger', 'crm_pm_ledger_one', { unique: ['tenant_id', 'kind', 'ref'] });
  pgm.createIndex('crm_pm_ledger', ['tenant_id', 'user_id', 'day']);
  pgm.createIndex('crm_pm_ledger', ['tenant_id', 'kind', 'day']);
};

exports.down = (pgm) => {
  pgm.dropTable('crm_pm_ledger', { ifExists: true });
};
