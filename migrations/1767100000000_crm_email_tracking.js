// Email tracking (phase 1, lib/crmEmailSort.js, lib/crmEmailStats.js): every email between the
// company and someone outside it is kept (not only ones with a known customer), sorted to a job
// and client, so how often each PM talks to each client can be measured.
//  - crm_emails: who the outside person is and what they are (client, sub/vendor, other), how
//    the email was sorted, and the Gmail conversation it belongs to (one sorted email sorts the rest).
//  - crm_email_links: addresses Eagle I has learned (a client's spouse, their work address, a sub)
//    and which job they belong to.
//  - crm_mailboxes: how far back the history has been read.
exports.up = (pgm) => {
  pgm.addColumns('crm_emails', {
    thread_id: { type: 'text' },
    other_email: { type: 'text' }, // the person outside the company
    other_name: { type: 'text' },
    party: { type: 'varchar(10)' }, // client | vendor | other | personal
    vendor_id: { type: 'uuid', references: 'crm_vendors', onDelete: 'SET NULL' },
    sorted_by: { type: 'varchar(10)' }, // contact | link | thread | ai | person
    needs_sort: { type: 'boolean', notNull: true, default: false },
    sort_tried_at: { type: 'timestamptz' },
    history: { type: 'boolean', notNull: true, default: false } // read when catching up on older mail
  }, { ifNotExists: true });
  pgm.createIndex('crm_emails', ['tenant_id', 'thread_id'], { ifNotExists: true });
  pgm.createIndex('crm_emails', ['tenant_id', 'needs_sort'], { ifNotExists: true, where: 'needs_sort' });
  pgm.createIndex('crm_emails', ['tenant_id', 'deal_id', 'sent_at'], { ifNotExists: true });
  pgm.createTable('crm_email_links', {
    id: { type: 'bigserial', primaryKey: true },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    email: { type: 'text', notNull: true },
    deal_id: { type: 'uuid', references: 'crm_deals', onDelete: 'CASCADE' },
    party: { type: 'varchar(10)', notNull: true }, // client | vendor | other
    source: { type: 'varchar(10)', notNull: true }, // ai | person
    created_by: { type: 'uuid', references: 'users', onDelete: 'SET NULL' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  }, { ifNotExists: true });
  pgm.createIndex('crm_email_links', ['tenant_id', 'email'], { ifNotExists: true });
  pgm.addColumns('crm_mailboxes', { history_before: { type: 'bigint' }, history_done: { type: 'boolean', notNull: true, default: false } }, { ifNotExists: true });
};
exports.down = (pgm) => {
  pgm.dropTable('crm_email_links', { ifExists: true });
  pgm.dropColumns('crm_mailboxes', ['history_before', 'history_done'], { ifExists: true });
  pgm.dropColumns('crm_emails', ['thread_id', 'other_email', 'other_name', 'party', 'vendor_id', 'sorted_by', 'needs_sort', 'sort_tried_at', 'history'], { ifExists: true });
};
