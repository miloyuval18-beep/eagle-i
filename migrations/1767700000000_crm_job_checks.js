// Phase 8: the additional checks in the PM's daily update (inspections and permits, deliveries and
// lead times, quality and photos before cover-up, sub performance, safety, weather, closeout, and
// what comes next). Sub ratings and safety incidents are kept; schedule items the daily update adds
// are marked so Monday's Gantt email can ask the PM to add them to their chart.
exports.up = (pgm) => {
  pgm.createTable('crm_sub_ratings', {
    id: { type: 'bigserial', primaryKey: true },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'cascade' },
    deal_id: { type: 'uuid', references: 'crm_deals', onDelete: 'set null' },
    job_title: { type: 'text' },
    vendor_id: { type: 'uuid', references: 'crm_vendors', onDelete: 'set null' },
    sub_name: { type: 'text', notNull: true },
    day: { type: 'date', notNull: true },
    user_id: { type: 'uuid', references: 'users', onDelete: 'set null' }, // the PM who rated
    update_id: { type: 'uuid', references: 'crm_job_updates', onDelete: 'set null' },
    showed: { type: 'boolean' },
    on_time: { type: 'boolean' },
    clean: { type: 'boolean' },
    quality: { type: 'smallint' }, // 1 to 5
    note: { type: 'text' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.addConstraint('crm_sub_ratings', 'crm_sub_ratings_one', { unique: ['update_id', 'sub_name'] });
  pgm.createIndex('crm_sub_ratings', ['tenant_id', 'vendor_id']);
  pgm.createIndex('crm_sub_ratings', ['tenant_id', 'sub_name']);

  pgm.createTable('crm_safety_incidents', {
    id: { type: 'bigserial', primaryKey: true },
    tenant_id: { type: 'uuid', notNull: true, references: 'tenants', onDelete: 'cascade' },
    deal_id: { type: 'uuid', references: 'crm_deals', onDelete: 'set null' },
    job_title: { type: 'text' },
    update_id: { type: 'uuid', references: 'crm_job_updates', onDelete: 'set null' },
    user_id: { type: 'uuid', references: 'users', onDelete: 'set null' }, // the PM who reported it
    kind: { type: 'varchar(16)', notNull: true }, // injury | near_miss | property_damage
    what: { type: 'text', notNull: true },
    who: { type: 'text' }, // who was hurt or whose property
    care: { type: 'text' }, // treatment, or what was done
    day: { type: 'date', notNull: true },
    notified: { type: 'text[]', notNull: true, default: '{}' }, // who was told
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.createIndex('crm_safety_incidents', ['tenant_id', 'day']);

  pgm.addColumns('crm_permits', { posted_at: { type: 'date' } }); // the permit card posted on site
  pgm.addColumns('crm_job_items', {
    added_by_update: { type: 'uuid', references: 'crm_job_updates', onDelete: 'set null' },
    added_kind: { type: 'varchar(16)' } // inspection | reinspection | delivery | next_phase | walkthrough | cleaning
  });
};

exports.down = (pgm) => {
  pgm.dropColumns('crm_job_items', ['added_by_update', 'added_kind'], { ifExists: true });
  pgm.dropColumns('crm_permits', ['posted_at'], { ifExists: true });
  pgm.dropTable('crm_safety_incidents', { ifExists: true });
  pgm.dropTable('crm_sub_ratings', { ifExists: true });
};
