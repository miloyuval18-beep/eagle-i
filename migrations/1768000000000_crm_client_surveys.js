/* Eagle I CRM: the client survey, and skills on ID cards.

   1. crm_workers.skills: what each person is good at, shown on their ID card.
   2. crm_deals.survey_every: how often the job's client gets the survey (off | 2weeks | monthly |
      2months | 3months). Monthly unless changed on the job.
   3. crm_client_surveys: each survey sent to a client: punctuality, communication and quality of
      work (1 to 5) and any issues. It feeds the PM's record (crm_pm_ledger, kind client_survey). */
exports.up = (pgm) => {
  pgm.addColumns('crm_workers', { skills: { type: 'text[]', notNull: true, default: '{}' } });
  pgm.addColumns('crm_deals', { survey_every: { type: 'varchar(10)', notNull: true, default: 'monthly' } });
  pgm.createTable('crm_client_surveys', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'CASCADE' },
    deal_id: { type: 'uuid', notNull: true, references: 'crm_deals', onDelete: 'CASCADE' },
    pm_user_id: { type: 'uuid', references: 'users', onDelete: 'SET NULL' },
    tokens: { type: 'text[]', notNull: true, default: '{}' }, // hashes of the links (the first email and the reminder)
    sent_to: { type: 'text' },
    sent_by: { type: 'uuid', references: 'users', onDelete: 'SET NULL' }, // someone tapped "Send one now"
    sent_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    reminded_at: { type: 'timestamptz' },
    answered_at: { type: 'timestamptz' },
    punctuality: { type: 'smallint' },
    communication: { type: 'smallint' },
    quality: { type: 'smallint' },
    issues: { type: 'text' },
    followed_up_at: { type: 'timestamptz' }, // the issues were looked into
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.createIndex('crm_client_surveys', ['deal_id', 'sent_at']);
  pgm.createIndex('crm_client_surveys', 'tokens', { method: 'gin' });
};

exports.down = (pgm) => {
  pgm.dropTable('crm_client_surveys');
  pgm.dropColumns('crm_deals', ['survey_every']);
  pgm.dropColumns('crm_workers', ['skills']);
};
