/* Eagle I CRM: when a draw request must be paid.
   crm_draw_watch.pay_days: the days to pay a draw request, as the job's contract says (read with
   the draw schedule). Without it, the company's setting is used (crm_settings.draws.dueDays). */
exports.up = (pgm) => { pgm.addColumns('crm_draw_watch', { pay_days: { type: 'integer' } }, { ifNotExists: true }); };
exports.down = (pgm) => { pgm.dropColumns('crm_draw_watch', ['pay_days'], { ifExists: true }); };
