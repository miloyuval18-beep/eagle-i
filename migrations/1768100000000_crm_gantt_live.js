/* Eagle I CRM: the Gantt chart lives in Eagle I, and approvals can be decided from the email.

   1. crm_gantts.source: where each version of a job's Gantt chart came from: 'file' (a chart a PM
      sent), 'edited' (changed on the job's Gantt chart in Eagle I), 'daily' (the PM's daily update,
      approved). The newest version is the job's Gantt chart. edited_by: who saved or approved it.
   2. crm_approval_links: a link in the reminder email that lets the PM (or the backup) approve or
      reject without signing in. One per person per approval; it stops working once it's decided. */
exports.up = (pgm) => {
  pgm.addColumns('crm_gantts', {
    source: { type: 'varchar(10)', notNull: true, default: 'file' },
    edited_by: { type: 'uuid', references: 'users', onDelete: 'SET NULL' }
  }, { ifNotExists: true });
  pgm.createTable('crm_approval_links', {
    id: { type: 'bigserial', primaryKey: true },
    token_hash: { type: 'varchar(64)', notNull: true, unique: true },
    approval_id: { type: 'bigint', notNull: true, references: 'crm_approvals', onDelete: 'CASCADE' },
    user_id: { type: 'uuid', notNull: true, references: 'users', onDelete: 'CASCADE' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  }, { ifNotExists: true });
};
exports.down = (pgm) => {
  pgm.dropTable('crm_approval_links', { ifExists: true });
  pgm.dropColumns('crm_gantts', ['source', 'edited_by'], { ifExists: true });
};
