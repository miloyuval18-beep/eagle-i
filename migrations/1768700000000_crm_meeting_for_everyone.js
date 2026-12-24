/* Eagle I CRM: the "Have a meeting with Eagle I" button is on everyone's Home screen, not only
   the people it was switched on for. Each person can still take it off Home (and put it back
   from Ask Eagle I); new people start with it on. */
exports.up = (pgm) => {
  pgm.alterColumn('users', 'home_meeting', { default: true });
  pgm.sql(`UPDATE users SET home_meeting = true WHERE home_meeting = false`);
};
exports.down = (pgm) => { pgm.alterColumn('users', 'home_meeting', { default: false }); };
