/* Eagle I CRM: inviting someone to rejoin.
   crm_invites.replaces_user_id: their old login is turned off when the invite goes out, and accepting
   the invite (with Google, for a Google-only company) turns that same login back on. Their jobs,
   to-dos, check-ins, daily updates and history stay with them; nothing is deleted. */
exports.up = (pgm) => { pgm.addColumns('crm_invites', { replaces_user_id: { type: 'uuid', references: 'users', onDelete: 'set null' } }, { ifNotExists: true }); };
exports.down = (pgm) => { pgm.dropColumns('crm_invites', ['replaces_user_id'], { ifExists: true }); };
