/* Eagle I CRM: Eagle I as the boss's right hand (lib/crmBoss.js).
   crm_boss_steps: each step of the follow-up chain taken once (reminded, the boss told, the weekly scorecard sent).
   crm_boss_scores: each person's weekly scorecard, kept to compare with the next week. */
exports.up = (pgm) => {
  pgm.sql(`CREATE TABLE IF NOT EXISTS crm_boss_steps (
    tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    item_key text NOT NULL,
    step smallint NOT NULL,
    user_id uuid REFERENCES users(id) ON DELETE CASCADE,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, item_key, step))`);
  pgm.sql(`CREATE TABLE IF NOT EXISTS crm_boss_scores (
    tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    week date NOT NULL,
    data jsonb NOT NULL,
    PRIMARY KEY (tenant_id, user_id, week))`);
};
exports.down = (pgm) => { pgm.sql('DROP TABLE IF EXISTS crm_boss_scores; DROP TABLE IF EXISTS crm_boss_steps;'); };
