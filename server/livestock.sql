-- =============================================================================
-- Livestock IIMS 2.0 - database schema (single source of truth)
-- One database: livestock. MySQL 5.6+ compatible; the embedded engine uses the
-- same file (server/src/db/dialect.ts translates the few MySQL-only clauses).
--
-- Table prefixes mark data ownership (SRS ARCH-01). Each application gets a
-- database handle that refuses SQL touching another prefix:
--   sys_  shared infrastructure (server core)   erp_  ERP
--   mes_  MES                                   cps_  CPS
--
-- Rules for editing (the server parses this file):
--   * one statement per CREATE TABLE / CREATE INDEX, ending with ;
--   * one column per line inside CREATE TABLE
--   * new columns are added to existing databases automatically on start;
--     renames and drops need a manual migration
--   * timestamps are ISO-8601 UTC strings (VARCHAR(32)); dates are YYYY-MM-DD
-- =============================================================================

CREATE DATABASE IF NOT EXISTS livestock DEFAULT CHARACTER SET utf8mb4;
USE livestock;

-- -----------------------------------------------------------------------------
-- SYSTEM (shared infrastructure): security, configuration, audit, backup catalogue
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS sys_users (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(191) NOT NULL,
  full_name VARCHAR(191),
  role VARCHAR(191) NOT NULL,
  password_hash VARCHAR(191) NOT NULL,
  salt VARCHAR(191) NOT NULL,
  status VARCHAR(191) NOT NULL DEFAULT 'active',
  must_change_password BIGINT NOT NULL DEFAULT 0,
  failed_attempts BIGINT NOT NULL DEFAULT 0,
  locked_until VARCHAR(32),
  last_login VARCHAR(32),
  created_at VARCHAR(32) NOT NULL,
  specialties VARCHAR(191)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_sys_users_username ON sys_users (username);

CREATE TABLE IF NOT EXISTS sys_sessions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  token_hash VARCHAR(191) NOT NULL,
  user_id BIGINT NOT NULL,
  ip VARCHAR(191),
  created_at VARCHAR(32) NOT NULL,
  expires_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_sys_sessions_token_hash ON sys_sessions (token_hash);

CREATE TABLE IF NOT EXISTS sys_audit_log (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ts VARCHAR(32) NOT NULL,
  level VARCHAR(191) NOT NULL DEFAULT 'INFO',
  module VARCHAR(191) NOT NULL,
  username VARCHAR(191),
  action VARCHAR(191) NOT NULL,
  entity VARCHAR(191),
  entity_id VARCHAR(191),
  detail MEDIUMTEXT,
  ip VARCHAR(191)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_sys_audit_log_ts ON sys_audit_log (ts);
CREATE INDEX ix_sys_audit_log_module ON sys_audit_log (module);

CREATE TABLE IF NOT EXISTS sys_settings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  skey VARCHAR(191) NOT NULL,
  svalue MEDIUMTEXT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_sys_settings_skey ON sys_settings (skey);

CREATE TABLE IF NOT EXISTS sys_backups (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) NOT NULL,
  scope VARCHAR(191) NOT NULL,
  kind VARCHAR(191) NOT NULL,
  manifest MEDIUMTEXT NOT NULL,
  size_bytes BIGINT,
  status VARCHAR(191) NOT NULL,
  verified_at VARCHAR(32),
  created_by VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_sys_backups_name ON sys_backups (name);

-- -----------------------------------------------------------------------------
-- ERP (enterprise resources) - owned by erp/api only
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS erp_org_units (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  name VARCHAR(191) NOT NULL,
  unit_type VARCHAR(191) NOT NULL,
  parent_id BIGINT,
  contact VARCHAR(191),
  phone VARCHAR(191),
  email VARCHAR(191),
  address VARCHAR(191),
  status VARCHAR(191) NOT NULL DEFAULT 'active',
  description MEDIUMTEXT,
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_erp_org_units_code ON erp_org_units (code);

CREATE TABLE IF NOT EXISTS erp_farms (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  name VARCHAR(191) NOT NULL,
  org_unit_id BIGINT,
  farm_type VARCHAR(191),
  manager VARCHAR(191),
  phone VARCHAR(191),
  email VARCHAR(191),
  address VARCHAR(191),
  area_ha DOUBLE,
  capacity BIGINT,
  production_unit_code VARCHAR(191),
  status VARCHAR(191) NOT NULL DEFAULT 'active',
  description MEDIUMTEXT,
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_erp_farms_code ON erp_farms (code);

CREATE TABLE IF NOT EXISTS erp_feed_items (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  name VARCHAR(191) NOT NULL,
  category VARCHAR(191) NOT NULL,
  unit VARCHAR(191) NOT NULL,
  stock_qty DOUBLE NOT NULL DEFAULT 0,
  unit_price DOUBLE NOT NULL DEFAULT 0,
  reorder_level DOUBLE NOT NULL DEFAULT 0,
  lot VARCHAR(191),
  expiry VARCHAR(191),
  status VARCHAR(191) NOT NULL DEFAULT 'active',
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_erp_feed_items_code ON erp_feed_items (code);

CREATE TABLE IF NOT EXISTS erp_stock_movements (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  item_id BIGINT NOT NULL,
  kind VARCHAR(191) NOT NULL,
  qty DOUBLE NOT NULL,
  balance_after DOUBLE NOT NULL,
  ref VARCHAR(191),
  note MEDIUMTEXT,
  username VARCHAR(191),
  ts VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_erp_stock_movements_item_id ON erp_stock_movements (item_id);

-- -----------------------------------------------------------------------------
-- MES (official production and scientific records) - owned by mes/api only
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS mes_production_units (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  unit_code VARCHAR(191) NOT NULL,
  name VARCHAR(191) NOT NULL,
  species VARCHAR(191),
  status VARCHAR(191) NOT NULL DEFAULT 'active',
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_production_units_unit_code ON mes_production_units (unit_code);

CREATE TABLE IF NOT EXISTS mes_reg_sequences (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  unit_code VARCHAR(191) NOT NULL,
  reg_year BIGINT NOT NULL,
  last_seq BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_reg_sequences_unit_code_reg_year ON mes_reg_sequences (unit_code, reg_year);

CREATE TABLE IF NOT EXISTS mes_groups (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  name VARCHAR(191) NOT NULL,
  group_type VARCHAR(191) NOT NULL,
  species VARCHAR(191),
  breed VARCHAR(191),
  status VARCHAR(191) NOT NULL DEFAULT 'active',
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_groups_code ON mes_groups (code);

CREATE TABLE IF NOT EXISTS mes_animals (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  reg_id VARCHAR(191) NOT NULL,
  unit_code VARCHAR(191) NOT NULL,
  reg_year BIGINT NOT NULL,
  seq BIGINT NOT NULL,
  individual_no VARCHAR(191) NOT NULL,
  name VARCHAR(191),
  species VARCHAR(191) NOT NULL,
  breed VARCHAR(191) NOT NULL,
  strain VARCHAR(191),
  sex VARCHAR(191) NOT NULL,
  birth_date VARCHAR(191),
  entry_date VARCHAR(191),
  sire_id BIGINT,
  dam_id BIGINT,
  rfid VARCHAR(191),
  qr_code VARCHAR(191),
  visual_id VARCHAR(191),
  group_code VARCHAR(191),
  status VARCHAR(191) NOT NULL DEFAULT 'active',
  is_pedigree_only BIGINT NOT NULL DEFAULT 0,
  merged_into BIGINT,
  inbreeding_f DOUBLE,
  version BIGINT NOT NULL DEFAULT 1,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_animals_reg_id ON mes_animals (reg_id);
CREATE INDEX ix_mes_animals_unit_code_individual_no ON mes_animals (unit_code, individual_no);
CREATE INDEX ix_mes_animals_rfid ON mes_animals (rfid);
CREATE INDEX ix_mes_animals_sire_id ON mes_animals (sire_id);
CREATE INDEX ix_mes_animals_dam_id ON mes_animals (dam_id);
CREATE INDEX ix_mes_animals_group_code ON mes_animals (group_code);
CREATE INDEX ix_mes_animals_status ON mes_animals (status);

CREATE TABLE IF NOT EXISTS mes_animal_events (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  event_type VARCHAR(191) NOT NULL,
  event_date VARCHAR(191) NOT NULL,
  from_group VARCHAR(191),
  to_group VARCHAR(191),
  detail MEDIUMTEXT,
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_animal_events_animal_id ON mes_animal_events (animal_id);
CREATE INDEX ix_mes_animal_events_event_date ON mes_animal_events (event_date);
CREATE INDEX ix_mes_animal_events_event_type ON mes_animal_events (event_type);

CREATE TABLE IF NOT EXISTS mes_duplicate_flags (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  candidate_id BIGINT NOT NULL,
  reason VARCHAR(191) NOT NULL,
  status VARCHAR(191) NOT NULL DEFAULT 'open',
  resolution MEDIUMTEXT,
  resolved_by VARCHAR(191),
  resolved_at VARCHAR(32),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_duplicate_flags_status ON mes_duplicate_flags (status);

CREATE TABLE IF NOT EXISTS mes_pedigree_corrections (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  parent_role VARCHAR(191) NOT NULL,
  old_parent_id BIGINT,
  new_parent_id BIGINT,
  reason VARCHAR(191) NOT NULL,
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_pedigree_corrections_animal_id ON mes_pedigree_corrections (animal_id);

CREATE TABLE IF NOT EXISTS mes_weights (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  weight_kg DOUBLE NOT NULL,
  measured_at VARCHAR(32) NOT NULL,
  source VARCHAR(191) NOT NULL,
  device_code VARCHAR(191),
  cps_event_uid VARCHAR(191),
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_weights_cps_event_uid ON mes_weights (cps_event_uid);
CREATE INDEX ix_mes_weights_animal_id ON mes_weights (animal_id);

CREATE TABLE IF NOT EXISTS mes_transfer_packages (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  package_id VARCHAR(191) NOT NULL,
  direction VARCHAR(191) NOT NULL,
  source_unit VARCHAR(191),
  dest_unit VARCHAR(191),
  date_from VARCHAR(191),
  date_to VARCHAR(191),
  record_count BIGINT,
  checksum VARCHAR(191),
  encrypted BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(191) NOT NULL,
  detail MEDIUMTEXT,
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_transfer_packages_package_id_direction ON mes_transfer_packages (package_id, direction);

-- ---- Precision nutrition (MES-05, NUT-01..04) --------------------------------
-- Feed ingredient library. Composition is on a dry-matter (DM) basis; price is per kg as fed.
-- max_inclusion_pct is a SAFETY limit (NUT-04): no formulation may exceed it.
CREATE TABLE IF NOT EXISTS mes_feed_ingredients (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  name VARCHAR(191) NOT NULL,
  category VARCHAR(191) NOT NULL,
  dm_pct DOUBLE NOT NULL,
  price_per_kg DOUBLE NOT NULL DEFAULT 0,
  available_kg DOUBLE,
  min_inclusion_pct DOUBLE NOT NULL DEFAULT 0,
  max_inclusion_pct DOUBLE NOT NULL DEFAULT 100,
  composition MEDIUMTEXT NOT NULL,
  source VARCHAR(191),
  status VARCHAR(191) NOT NULL DEFAULT 'active',
  version BIGINT NOT NULL DEFAULT 1,
  updated_by VARCHAR(191),
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_feed_ingredients_code ON mes_feed_ingredients (code);

-- Calculated requirements (NUT-01): standard + version, inputs and results kept for traceability.
CREATE TABLE IF NOT EXISTS mes_nutrition_requirements (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) NOT NULL,
  species VARCHAR(191) NOT NULL,
  standard VARCHAR(191) NOT NULL,
  target_type VARCHAR(191) NOT NULL,
  target_code VARCHAR(191),
  inputs MEDIUMTEXT NOT NULL,
  results MEDIUMTEXT NOT NULL,
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_nutrition_requirements_target_code ON mes_nutrition_requirements (target_code);

-- Least-cost formulation runs (NUT-02/03): the full problem, solver result and verification.
CREATE TABLE IF NOT EXISTS mes_feed_optimization_runs (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) NOT NULL,
  requirement_id BIGINT,
  status VARCHAR(191) NOT NULL,
  problem MEDIUMTEXT NOT NULL,
  solution MEDIUMTEXT,
  diagnosis MEDIUMTEXT,
  cost_per_kg_dm DOUBLE,
  solver VARCHAR(191) NOT NULL,
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_feed_optimization_runs_status ON mes_feed_optimization_runs (status);

-- Feed prescriptions (NUT-04): drafted from an optimal run, approved by a nutrition specialist
-- other than the prescriber; equipment limits are checked when drafting.
CREATE TABLE IF NOT EXISTS mes_feed_prescriptions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  run_id BIGINT NOT NULL,
  target_type VARCHAR(191) NOT NULL,
  target_code VARCHAR(191) NOT NULL,
  head_count BIGINT NOT NULL,
  dmi_kg_per_head DOUBLE NOT NULL,
  batches_per_day BIGINT NOT NULL DEFAULT 1,
  batch_kg_as_fed DOUBLE NOT NULL,
  mixer_capacity_kg DOUBLE NOT NULL,
  start_date VARCHAR(32) NOT NULL,
  end_date VARCHAR(32),
  status VARCHAR(191) NOT NULL DEFAULT 'draft',
  prescribed_by VARCHAR(191) NOT NULL,
  reviewed_by VARCHAR(191),
  reviewed_at VARCHAR(32),
  review_note MEDIUMTEXT,
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_feed_prescriptions_code ON mes_feed_prescriptions (code);
CREATE INDEX ix_mes_feed_prescriptions_status ON mes_feed_prescriptions (status);

-- ---- Genetic evaluation (GEN-01, GEN-04, GEN-05) -----------------------------
-- Phenotype records. contemporary_group = animals managed and measured together
-- (fixed effect in the model). source: manual, weights (derived from MES weights) or import.
CREATE TABLE IF NOT EXISTS mes_animal_phenotypes (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  trait VARCHAR(191) NOT NULL,
  value DOUBLE NOT NULL,
  measured_at VARCHAR(32) NOT NULL,
  contemporary_group VARCHAR(191) NOT NULL,
  source VARCHAR(191) NOT NULL,
  note VARCHAR(191),
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_animal_phenotypes_animal_id ON mes_animal_phenotypes (animal_id);
CREATE INDEX ix_mes_animal_phenotypes_trait ON mes_animal_phenotypes (trait);

-- One evaluation run: model, variance parameters, dataset fingerprint and validation results.
-- status: current (the official result for its trait), archived, or rejected.
CREATE TABLE IF NOT EXISTS mes_genetic_evaluations (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  trait VARCHAR(191) NOT NULL,
  model VARCHAR(191) NOT NULL,
  heritability DOUBLE NOT NULL,
  phenotypic_variance DOUBLE,
  n_records BIGINT NOT NULL,
  n_animals BIGINT NOT NULL,
  n_groups BIGINT NOT NULL,
  dataset_sha256 VARCHAR(191) NOT NULL,
  reliability_method VARCHAR(191) NOT NULL,
  validation MEDIUMTEXT,
  summary MEDIUMTEXT,
  status VARCHAR(191) NOT NULL,
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_genetic_evaluations_trait ON mes_genetic_evaluations (trait);

CREATE TABLE IF NOT EXISTS mes_breeding_values (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  evaluation_id BIGINT NOT NULL,
  animal_id BIGINT NOT NULL,
  trait VARCHAR(191) NOT NULL,
  ebv DOUBLE NOT NULL,
  reliability DOUBLE NOT NULL,
  n_records BIGINT NOT NULL DEFAULT 0,
  n_progeny BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_breeding_values_evaluation_id_animal_id ON mes_breeding_values (evaluation_id, animal_id);
CREATE INDEX ix_mes_breeding_values_animal_id ON mes_breeding_values (animal_id);

-- Selection index I = sum(weight x EBV) with units and economic weights (GEN-04).
CREATE TABLE IF NOT EXISTS mes_selection_indices (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  name VARCHAR(191) NOT NULL,
  species VARCHAR(191) NOT NULL,
  weights MEDIUMTEXT NOT NULL,
  objective MEDIUMTEXT,
  status VARCHAR(191) NOT NULL DEFAULT 'active',
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_selection_indices_code ON mes_selection_indices (code);

-- ---- Mating optimization (BRD-01..04) -----------------------------------------
-- Known genetic defect status per animal (from laboratory tests).
CREATE TABLE IF NOT EXISTS mes_genetic_defects (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  defect VARCHAR(191) NOT NULL,
  status VARCHAR(191) NOT NULL,
  tested_at VARCHAR(32),
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_genetic_defects_animal_id_defect ON mes_genetic_defects (animal_id, defect);

-- Frozen semen inventory: lets a culled or remote sire be used while doses remain.
CREATE TABLE IF NOT EXISTS mes_semen_stock (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sire_id BIGINT NOT NULL,
  batch VARCHAR(191) NOT NULL,
  doses BIGINT NOT NULL,
  cost_per_dose DOUBLE NOT NULL DEFAULT 0,
  storage VARCHAR(191),
  collected_at VARCHAR(32),
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_semen_stock_sire_id_batch ON mes_semen_stock (sire_id, batch);

-- A mating scenario: parameters, the optimal assignment and its constraint check.
-- Specialist (breeding) approval by someone other than the planner (BRD-03).
CREATE TABLE IF NOT EXISTS mes_mating_scenarios (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  name VARCHAR(191) NOT NULL,
  params MEDIUMTEXT NOT NULL,
  result MEDIUMTEXT NOT NULL,
  status VARCHAR(191) NOT NULL DEFAULT 'draft',
  planned_by VARCHAR(191) NOT NULL,
  reviewed_by VARCHAR(191),
  reviewed_at VARCHAR(32),
  review_note MEDIUMTEXT,
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_mating_scenarios_code ON mes_mating_scenarios (code);

CREATE TABLE IF NOT EXISTS mes_mating_assignments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  scenario_id BIGINT NOT NULL,
  dam_id BIGINT NOT NULL,
  sire_id BIGINT NOT NULL,
  role VARCHAR(191) NOT NULL,
  use_semen BIGINT NOT NULL DEFAULT 0,
  score DOUBLE NOT NULL,
  offspring_f DOUBLE NOT NULL,
  expected_index DOUBLE,
  cost DOUBLE NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_mating_assignments_scenario_id ON mes_mating_assignments (scenario_id);

-- ---- Reproduction (MES-03) ----------------------------------------------------
-- A service (natural or AI). service_no counts services of the dam in the current cycle
-- (2+ = repeat mating). status: open, pregnant, not_pregnant, calved, aborted.
CREATE TABLE IF NOT EXISTS mes_matings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  dam_id BIGINT NOT NULL,
  sire_id BIGINT NOT NULL,
  mating_date VARCHAR(32) NOT NULL,
  method VARCHAR(191) NOT NULL,
  semen_stock_id BIGINT,
  scenario_id BIGINT,
  service_no BIGINT NOT NULL DEFAULT 1,
  offspring_f DOUBLE,
  expected_due VARCHAR(32),
  status VARCHAR(191) NOT NULL DEFAULT 'open',
  technician VARCHAR(191),
  note MEDIUMTEXT,
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_matings_code ON mes_matings (code);
CREATE INDEX ix_mes_matings_dam_id ON mes_matings (dam_id);
CREATE INDEX ix_mes_matings_sire_id ON mes_matings (sire_id);

CREATE TABLE IF NOT EXISTS mes_pregnancy_checks (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  mating_id BIGINT NOT NULL,
  check_date VARCHAR(32) NOT NULL,
  result VARCHAR(191) NOT NULL,
  method VARCHAR(191),
  note MEDIUMTEXT,
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_pregnancy_checks_mating_id ON mes_pregnancy_checks (mating_id);

-- A parturition (birth, stillbirth or abortion) with its litter; live offspring are
-- registered as animals with sire and dam (offspring holds their ids).
CREATE TABLE IF NOT EXISTS mes_births (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  mating_id BIGINT,
  dam_id BIGINT NOT NULL,
  sire_id BIGINT,
  birth_date VARCHAR(32) NOT NULL,
  outcome VARCHAR(191) NOT NULL,
  litter_size BIGINT NOT NULL DEFAULT 0,
  live_born BIGINT NOT NULL DEFAULT 0,
  calving_ease BIGINT,
  gestation_days BIGINT,
  offspring MEDIUMTEXT,
  note MEDIUMTEXT,
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_births_dam_id ON mes_births (dam_id);

CREATE TABLE IF NOT EXISTS mes_weanings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  wean_date VARCHAR(32) NOT NULL,
  weight_kg DOUBLE NOT NULL,
  age_days BIGINT NOT NULL,
  adjusted_200d DOUBLE,
  to_group VARCHAR(191),
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_weanings_animal_id ON mes_weanings (animal_id);

-- ---- Veterinary & disease (MES-06; VET-01..03; AT-07) -------------------------
-- Per-animal vital signs: manual entry or forwarded by CPS (tagged readings).
-- kind: body_temperature (°C), activity (count/day), intake (kg/day), rumination (min/day).
CREATE TABLE IF NOT EXISTS mes_vital_signs (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  kind VARCHAR(191) NOT NULL,
  value DOUBLE NOT NULL,
  unit VARCHAR(191),
  measured_at VARCHAR(32) NOT NULL,
  source VARCHAR(191) NOT NULL,
  device_code VARCHAR(191),
  cps_event_uid VARCHAR(191),
  username VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_vital_signs_cps_event_uid ON mes_vital_signs (cps_event_uid);
CREATE INDEX ix_mes_vital_signs_animal_id_kind ON mes_vital_signs (animal_id, kind);

-- Health records. record_type: vaccination, treatment, diagnosis, mortality, biosecurity,
-- anti_epizootic, observation. status: recorded (no approval needed), pending (awaiting a
-- veterinarian), approved, rejected. withdrawal_until blocks sale and slaughter.
CREATE TABLE IF NOT EXISTS mes_health_records (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(191) NOT NULL,
  record_type VARCHAR(191) NOT NULL,
  animal_id BIGINT,
  group_code VARCHAR(191),
  unit_code VARCHAR(191),
  event_date VARCHAR(32) NOT NULL,
  disease VARCHAR(191),
  diagnosis MEDIUMTEXT,
  medicine VARCHAR(191),
  dose VARCHAR(191),
  route VARCHAR(191),
  withdrawal_days BIGINT,
  withdrawal_until VARCHAR(32),
  campaign VARCHAR(191),
  detail MEDIUMTEXT,
  status VARCHAR(191) NOT NULL,
  recorded_by VARCHAR(191) NOT NULL,
  approved_by VARCHAR(191),
  approved_at VARCHAR(32),
  review_note MEDIUMTEXT,
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_mes_health_records_code ON mes_health_records (code);
CREATE INDEX ix_mes_health_records_animal_id ON mes_health_records (animal_id);
CREATE INDEX ix_mes_health_records_record_type ON mes_health_records (record_type);
CREATE INDEX ix_mes_health_records_campaign ON mes_health_records (campaign);

CREATE TABLE IF NOT EXISTS mes_quarantines (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  start_date VARCHAR(32) NOT NULL,
  end_date VARCHAR(32),
  reason MEDIUMTEXT NOT NULL,
  location VARCHAR(191),
  status VARCHAR(191) NOT NULL DEFAULT 'open',
  started_by VARCHAR(191) NOT NULL,
  released_by VARCHAR(191),
  release_note MEDIUMTEXT,
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_quarantines_animal_id ON mes_quarantines (animal_id);

-- Health risk alerts: preliminary model output with uncertainty, data quality, model
-- version and reasons. decision: alert or abstain (manual review). A veterinarian
-- confirms or dismisses every alert (VET-03, AT-07).
CREATE TABLE IF NOT EXISTS mes_health_alerts (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  animal_id BIGINT NOT NULL,
  model_version VARCHAR(191) NOT NULL,
  generated_at VARCHAR(32) NOT NULL,
  risk DOUBLE NOT NULL,
  risk_low DOUBLE NOT NULL,
  risk_high DOUBLE NOT NULL,
  data_quality DOUBLE NOT NULL,
  decision VARCHAR(191) NOT NULL,
  status VARCHAR(191) NOT NULL DEFAULT 'open',
  reasons MEDIUMTEXT NOT NULL,
  inputs MEDIUMTEXT NOT NULL,
  reviewed_by VARCHAR(191),
  reviewed_at VARCHAR(32),
  review_note MEDIUMTEXT,
  health_record_id BIGINT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX ix_mes_health_alerts_animal_id ON mes_health_alerts (animal_id);
CREATE INDEX ix_mes_health_alerts_status ON mes_health_alerts (status);

-- -----------------------------------------------------------------------------
-- CPS (device registry and acquisition events) - owned by cps/api only
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cps_devices (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  device_code VARCHAR(191) NOT NULL,
  name VARCHAR(191) NOT NULL,
  category VARCHAR(191) NOT NULL,
  protocol VARCHAR(191),
  address VARCHAR(191),
  location VARCHAR(191),
  status VARCHAR(191) NOT NULL DEFAULT 'offline',
  enabled BIGINT NOT NULL DEFAULT 1,
  last_seen VARCHAR(32),
  calibrated_at VARCHAR(191),
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_cps_devices_device_code ON cps_devices (device_code);

CREATE TABLE IF NOT EXISTS cps_acquisition_events (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_uid VARCHAR(191) NOT NULL,
  device_code VARCHAR(191) NOT NULL,
  data_type VARCHAR(191) NOT NULL,
  value_num DOUBLE,
  value_text VARCHAR(191),
  unit VARCHAR(191),
  animal_rfid VARCHAR(191),
  captured_at VARCHAR(32) NOT NULL,
  received_at VARCHAR(32) NOT NULL,
  status VARCHAR(191) NOT NULL,
  raw MEDIUMTEXT,
  forward_state VARCHAR(191) NOT NULL DEFAULT 'n/a',
  forward_attempts BIGINT NOT NULL DEFAULT 0,
  forward_error VARCHAR(191)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX ux_cps_acquisition_events_event_uid ON cps_acquisition_events (event_uid);
CREATE INDEX ix_cps_acquisition_events_captured_at ON cps_acquisition_events (captured_at);
CREATE INDEX ix_cps_acquisition_events_device_code ON cps_acquisition_events (device_code);
CREATE INDEX ix_cps_acquisition_events_forward_state ON cps_acquisition_events (forward_state);
