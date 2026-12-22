/* Eagle I CRM: companies whose team joins only with Google.
   tenants.crm_google_only: new team members can only make their login with "Continue with Google",
   which also connects their work Gmail (no email-and-password sign-ups, no joining without Gmail).
   crm_join_requests.gmail_token_enc / gmail_scopes: someone who joined with Google and is waiting to be let in;
   their Gmail is kept only once the owner or an admin lets them in (dropped if they're turned down). */
exports.up = (pgm) => {
  pgm.addColumns('tenants', { crm_google_only: { type: 'boolean', notNull: true, default: false } }, { ifNotExists: true });
  pgm.addColumns('crm_join_requests', { gmail_token_enc: { type: 'text' }, gmail_scopes: { type: 'text' } }, { ifNotExists: true });
};
exports.down = (pgm) => {
  pgm.dropColumns('tenants', ['crm_google_only'], { ifExists: true });
  pgm.dropColumns('crm_join_requests', ['gmail_token_enc', 'gmail_scopes'], { ifExists: true });
};
