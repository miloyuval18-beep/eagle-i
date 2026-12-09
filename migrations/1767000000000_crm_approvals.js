// Nothing Eagle I does on its own goes out until the project's PM approves it (lib/crmApprovals.js):
// each automatic email to someone outside the company, and later schedule changes, change
// orders and draw requests, waits here. The PM approves, edits or rejects it; unanswered, the PM
// is reminded, then the backup (Samantha at Levi) is told. Every decision is kept.
exports.up = (pgm) => {
  pgm.createTable('crm_approvals', {
    id: { type: 'bigserial', primaryKey: true },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    deal_id: { type: 'uuid', references: 'crm_deals', onDelete: 'SET NULL' },
    kind: { type: 'varchar(30)', notNull: true }, // email | sub_contact | schedule | change_order | draw | report | other
    title: { type: 'text', notNull: true },
    to_label: { type: 'text' },
    payload: { type: 'jsonb', notNull: true }, // what runs when approved (the full email, or an action)
    edits: { type: 'jsonb' }, // what the approver changed
    approver_user_id: { type: 'uuid', references: 'users', onDelete: 'SET NULL' },
    status: { type: 'varchar(12)', notNull: true, default: 'pending' }, // pending | approved | rejected | failed
    reason: { type: 'text' },
    result: { type: 'text' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    reminded_at: { type: 'timestamptz' },
    escalated_at: { type: 'timestamptz' },
    decided_at: { type: 'timestamptz' },
    decided_by: { type: 'uuid', references: 'users', onDelete: 'SET NULL' }
  }, { ifNotExists: true });
  pgm.createIndex('crm_approvals', ['tenant_id', 'status', 'created_at'], { ifNotExists: true });
  pgm.createIndex('crm_approvals', ['approver_user_id', 'status'], { ifNotExists: true });
};
exports.down = (pgm) => { pgm.dropTable('crm_approvals', { ifExists: true }); };
