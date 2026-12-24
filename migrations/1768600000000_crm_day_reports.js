/* Eagle I CRM: the 5pm daily email becomes a page in Eagle I (lib/crmDayReports.js).
   crm_day_reports: each person's daily report as it was sent (what was in it), kept 60 days;
     the email is short and links to it.
   crm_email_facts: new details the AI found in an email (a phone number, an address, the job's
     value, news about the job), asked in the daily report "Is this right?" before anything is saved. */
exports.up = (pgm) => {
  pgm.sql(`CREATE TABLE IF NOT EXISTS crm_day_reports (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id uuid REFERENCES users(id) ON DELETE CASCADE,
    to_email text NOT NULL,
    day date NOT NULL,
    subject text NOT NULL,
    items jsonb NOT NULL DEFAULT '[]',
    fyi jsonb,
    opened_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now())`);
  pgm.sql(`CREATE INDEX IF NOT EXISTS crm_day_reports_person ON crm_day_reports (tenant_id, to_email, created_at DESC)`);
  pgm.sql(`CREATE TABLE IF NOT EXISTS crm_email_facts (
    id bigserial PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    deal_id uuid NOT NULL REFERENCES crm_deals(id) ON DELETE CASCADE,
    thread_id bigint REFERENCES crm_mail_threads(id) ON DELETE SET NULL,
    user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    field text NOT NULL,
    value text NOT NULL,
    current text,
    quote text,
    from_name text,
    email_at timestamptz,
    status text NOT NULL DEFAULT 'open',
    saved_value text,
    decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
    decided_at timestamptz,
    told_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now())`);
  pgm.sql(`CREATE UNIQUE INDEX IF NOT EXISTS crm_email_facts_once ON crm_email_facts (tenant_id, deal_id, field, lower(value))`);
  pgm.sql(`CREATE INDEX IF NOT EXISTS crm_email_facts_open ON crm_email_facts (tenant_id, status, user_id)`);
};
exports.down = (pgm) => { pgm.sql('DROP TABLE IF EXISTS crm_email_facts; DROP TABLE IF EXISTS crm_day_reports;'); };
