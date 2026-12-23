/* Eagle I CRM: a big "Have a meeting with Eagle I" button on a person's Home screen.
   users.home_meeting: on for the people who use meetings (Moran at Levi to start); they can
   take it off Home, and put it back from Ask Eagle I. */
exports.up = (pgm) => { pgm.addColumns('users', { home_meeting: { type: 'boolean', notNull: true, default: false } }, { ifNotExists: true }); };
exports.down = (pgm) => { pgm.dropColumns('users', ['home_meeting'], { ifExists: true }); };
