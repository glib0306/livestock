# Livestock IIMS 2.0: Phase 1 + Phase 2 build

This is an offline livestock management system made of three applications that share one local server:

| App | URL | Role |
|---|---|---|
| **ERP** | `/erp/` | Organization, farms, feed and material stock, livestock overview (read from MES) |
| **MES** | `/mes/` | Official livestock records: registration IDs, production groups, pedigree and inbreeding, duplicate review, weights, data transfer; feed formulation and prescriptions; genetic evaluation (BLUP), selection indices and mating plans; reproduction records; veterinary records and health risk screening |
| **CPS** | `/cps/` | Device registry, data acquisition, identification, buffered forwarding to MES |
| **Server console** | `/server/` | Services, database, users and roles, audit log, backup and restore, settings |

Everything runs on one computer or LAN server. There are no CDNs or cloud services, and no internet connection is needed at runtime.

## Requirements

- **Node.js 12.22 or later.** The build targets the legacy Node 12 line; newer versions also work.
- The code is **TypeScript**, compiled with TypeScript 4.9 (which runs on Node 12). Compiled output goes to `server/dist/`.
- **One database, `livestock`, defined by one schema file: [server/livestock.sql](server/livestock.sql).** By default it runs on embedded SQLite (sql.js, WebAssembly) in a single file, `server/data/livestock.sqlite`, so no database server is needed. MySQL 5.6 or later is optional (see below).

## Install

```bash
npm install          # on a machine with internet access (includes the TypeScript compiler)
npm test             # builds, then runs the tests: security, acceptance tests, pedigree maths
```

**Offline install:** run `npm install` on a connected machine with the same OS family, then copy the whole folder, including `node_modules/`, to the target server. No native modules are compiled, so the folder is portable between machines.

## Run

```bash
npm start            # compiles the TypeScript (npm run build), then starts the server
```

`npm run build` compiles everything into `server/dist/`. `npm run typecheck` checks the types without writing any files.

The server listens on `0.0.0.0:8080` by default and prints its LAN addresses. Open `http://<server>:8080/` for the portal.

**First login.** On first start the server creates the `admin` account with a random password. The password is printed to the console and written to `server/data/INITIAL_ADMIN_PASSWORD.txt`. You must change it when you first sign in. Delete the file afterwards.

### Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `IIMS_HOST` | `0.0.0.0` | Listen address. Use `127.0.0.1` on a standalone computer. |
| `IIMS_PORT` | `8080` | HTTP and WebSocket port |
| `IIMS_DATA_DIR` | `server/data` | Embedded database file (`livestock.sqlite`) and the initial-password file |
| `IIMS_BACKUP_DIR` | `<data dir>/backups` | Backup sets |
| `IIMS_DB` | *(sqlite)* | Set to `mysql` to use MySQL |
| `IIMS_MYSQL_HOST` / `_PORT` / `_USER` / `_PASSWORD` / `_DATABASE` | `127.0.0.1` / `3306` / `iims` / *(empty)* / `livestock` | MySQL connection |

Settings that users change at runtime are edited in **Server console → System Settings**. These include the site name, the backup time and retention, session length, and the production unit ID pattern.

## Demo data and device simulator

These scripts are for evaluation only. All of the data they create is fictitious.

```bash
npm run seed             # stop the server first; refuses if animals already exist
npm start
# in another terminal: an account with CPS write access
IIMS_USER=admin IIMS_PASSWORD=... npm run simulate -- --url http://127.0.0.1:8080
```

The seed creates:
- 2 production units and 2 farms
- 90 live animals with a 4-generation pedigree, including 12 pedigree-only ancestors
- 3 open duplicate flags
- feed stock
- 6 devices with a day of readings

The simulator posts readings the way a real gateway would. If you stop the server, the simulator buffers the readings. When the server is back, it resends them as one batch. Duplicates are not created, because each reading carries a stable `event_uid`.

To keep demo data apart from real data, use a separate data directory. For example: `IIMS_DATA_DIR=./server/demo-data npm run seed`.

## The database: livestock.sql

[server/livestock.sql](server/livestock.sql) is the only schema. It defines one database, `livestock`, in MySQL 5.6–compatible SQL. The server reads it on every start:

- **New database:** every table and index is created.
- **Existing database:** columns added to the file since the last start are added automatically and recorded in the audit log. Renaming or dropping a column needs a manual migration.
- **Embedded engine:** the same file is used, with three small translations (the auto-increment key, the table options, and `IF NOT EXISTS` on indexes).

Each table name starts with its owner's prefix:
- `sys_` for the shared server core: users, sessions, audit, settings and the backup catalogue
- `erp_`, `mes_` and `cps_` for the three applications

Each application gets a database handle that rejects any SQL naming another application's table. ERP, MES and CPS therefore cannot read or write each other's data (ARCH-01).

### MySQL mode

```bash
mysql -u root -p < server/livestock.sql      # optional: the server also creates the database on start
IIMS_DB=mysql IIMS_MYSQL_USER=iims IIMS_MYSQL_PASSWORD=... npm start
```

The MySQL user needs rights to create the `livestock` database and its tables, unless they already exist. **The MySQL engine has not been tested against a live MySQL server.** Validate it before production use.

## How the requirements are met

**Architecture**
- **ARCH-01, data ownership.** Each app can only touch tables with its own prefix, and the database handle enforces this at runtime:
  - ERP reads livestock figures from the MES service layer.
  - CPS hands readings to MES through the forwarder.
  - Shared infrastructure lives in the `sys_` tables: users, sessions, audit, settings and the backup catalogue.
- **ARCH-04, CPS buffering.**
  - Every reading is stored in `cps_acquisition_events` first.
  - The forwarder retries any pending readings every 5 s.
  - MES rejects duplicates by `event_uid`, so a replay is idempotent.
  - When a tag is unmatched or ambiguous, the reading goes to a review queue instead of being guessed.

**MES records**
- **Registration IDs** use the format `ProductionUnitID_Year_Sequence`, for example `025983460_25_28`. Sequences are issued per unit and year inside a transaction.
- **Duplicates** are flagged and are never merged automatically. A supervisor decides whether the records are *distinct* or should be *merged*. A merge moves the offspring, events and weights to the kept record and marks the other record as merged.
- **Pedigree:**
  - Inbreeding F is computed with the tabular (kinship) method over the full recorded ancestry.
  - Cycles and impossible birth orders are rejected.
  - When a parent is corrected, the F values of all descendants are recalculated.
  - Pedigree-only ancestors are excluded from inventory.
- **Data transfer:**
  - Packages carry a SHA-256 checksum and an Ed25519 signature, and can be encrypted with AES-256-GCM using a passphrase.
  - A package from an untrusted signer is refused unless an Administrator trusts its key.
  - Import is idempotent and never overwrites existing records. Conflicting records are reported instead of being applied.

**MES Phase 2: precision nutrition** (`mes/api/nutrition*.ts`, `lp.ts`)
- **NUT-01 requirements.** Versioned standards: NASEM 2016 / NRC 2000 beef growing equations (`NASEM-BEEF-2016/growing-v1`), plus a manual standard. Each saved requirement keeps its inputs and results.
- **NUT-02 ingredient library.** Dry-matter composition, price, stock and inclusion limits. Every change bumps the version and is audited.
- **NUT-03 least-cost formulation.** A linear program (two-phase simplex, in `lp.ts`) on a dry-matter basis.
  - Users may tighten requirement limits but never loosen them. Ingredient safety limits always apply.
  - Every solution is re-checked against every hard constraint before it is stored (**AT-03**).
  - When no mix works, the run is stored as infeasible, with a per-constraint diagnosis. Nothing is relaxed automatically.
- **NUT-04 prescriptions.** Created only from a verified optimal ration.
  - The mixer capacity (`mixer_capacity_kg` setting) is enforced.
  - A user with the *nutrition* specialty, other than the prescriber, must approve. Approval supersedes the target's previous prescription.

**MES Phase 2: genetic evaluation and mating** (`mes/api/genetics*.ts`, `blup.ts`, `mating.ts`, `flow.ts`)
- **Phenotypes.** Phenotypes are kept per trait with a contemporary group (by default the production group and year). ADG is derived from the weighings by regression.
- **GEN-01 pedigree BLUP animal model.** Henderson's A⁻¹ with inbreeding, solved by preconditioned conjugate gradients.
  - Reliabilities are exact up to 2,000 animals, approximate above that. The method is recorded with each run.
  - The solver reproduces Mrode's textbook Example 3.1.
  - Each run stores its parameters and a SHA-256 fingerprint of the data. It becomes the trait's *current* evaluation, and the previous one is archived, not overwritten.
  - Forward validation (LR method) masks the youngest 20 % of recorded animals. It reports the dispersion slope, correlation and predictive ability, with warnings.
- **GEN-04 selection indices.** I = Σ w·EBV, with ranking. Missing EBVs count as the base value and are flagged.
- **BRD-01..04 mating plans.** Hard constraints:
  - same species
  - dams are live Seed Females
  - sires are Seed Males, or any male with frozen semen in stock (for example a culled sire), up to its doses
  - offspring F at or below the limit
  - no recessive defect shared by both parents
  - sire capacity

  The assignment is exact (min-cost flow). It serves as many dams as possible, then maximises a normalised weighted score of offspring merit, low inbreeding and low cost.
  - Each dam also gets an auxiliary sire. Unassigned and excluded animals are listed with reasons.
  - The plan is re-checked before it is stored (**AT-05**).
  - A *breeding* specialist other than the planner must approve. Approval is refused if the herd has changed since planning.
- **Specialties** (*nutrition*, *veterinary*, *breeding*) are set per user in the server console.

**MES-03 reproduction** (`mes/api/reproduction*.ts`)
- **Matings**, natural or AI:
  - An AI service draws one dose from the semen stock and is refused when the batch is empty.
  - Culled sires can be used only through AI.
  - A dam recorded as pregnant cannot be served again.
  - A second service in the same cycle is counted as a repeat, and the earlier service is marked not pregnant.
  - Related pairs are recorded with an inbreeding warning, because the mating already happened.
- **Plans:** a mating that cites a mating plan must come from an approved plan and use that plan's main or auxiliary sire for the dam.
- **Pregnancy checks, births and abortions:**
  - Live offspring are registered through normal MES registration, with sire and dam, so IDs, pedigree and inbreeding apply.
  - Stillborn offspring are counted in the litter but not registered.
  - Birth weights become phenotypes.
  - Gestation length is checked against the species norm.
- **Weaning** records the weight and computes the BIF 200-day adjusted weight, which becomes a weaning-weight phenotype. **Promotion** to Candidate or Seed groups requires weaning.
- **Utilization:** for sires, services, conception rate and offspring; for dams, services per conception, births and mean birth interval.

**MES-06 veterinary and disease** (`mes/api/health*.ts`)
- **Records:** vaccination (one animal, or a whole group as a campaign), treatment, diagnosis, mortality, observation, biosecurity and anti-epizootic measures.
  - Diagnosis, treatment and cause of death are **pending** until a user with the *veterinary* specialty, other than the author, approves them. A veterinarian's own entry counts as approved.
  - A mortality record takes the animal out of inventory immediately.
- **Food safety:** sale and slaughter are refused during a medicine **withdrawal period** or an open **quarantine**. The withdrawal still applies when a treatment record is rejected, because the medicine was given. Only a veterinarian can release an animal from quarantine.
- **Vital signs (VET-02):** body temperature, activity, feed intake and rumination, entered manually or **forwarded by CPS**. CPS forwards readings tagged with an animal; ambient sensor readings stay in CPS, and implausible values go to the CPS review queue.
- **Health risk screen (VET-02/03, AT-07):** model `vet-baseline-v1`. It is a transparent rule-based logistic score with documented fixed weights, not a trained model. It combines temperature against species norms, growth against the group median, intake, activity and rumination drops, case history and age.
  - Every output shows the risk with a range, a data-quality score, the model version and its reasons.
  - It **abstains** and asks for manual review when an input is physiologically implausible, or when there is a signal but too little data.
  - A veterinarian must confirm or dismiss every alert. Confirming can record a diagnosis.
  - Trained models (CatBoost, TCN and so on) belong to the planned AI engine and would run under their own model version.

**Server**
- **Backups** are full or per domain (`sys`, `erp`, `mes`, `cps`). Each domain is saved as a compressed dump of its tables and listed in a manifest with SHA-256 hashes. This works the same way on the embedded engine and on MySQL.
  - Verification checks the hashes, and checks that every table and column still exists in `livestock.sql`.
  - Restore verifies the set first and takes a safety backup.
  - It replaces only the tables of the domains you select, in one transaction.
  - It requires an Administrator, who must type the backup name to confirm.
- **Security:**
  - Passwords are hashed with PBKDF2-SHA512.
  - Session tokens are stored only as hashes.
  - An account locks after 5 failed logins.
  - Roles are Administrator, Manager, Operator and Viewer, with permissions set per module.
  - Every change is recorded in the audit log.
  - A strict Content Security Policy is applied (no inline scripts).

The test suite in `server/test/` covers:
- acceptance tests AT-01, 02, 03, 05, 07, 08, 10, 11, 13 and 14
- NUT-01..04, GEN-01 (including the Mrode example through the API), GEN-04, BRD-03, MES-03, MES-06, VET-02/03
- optimality of the LP and assignment solvers against exhaustive search
- MES-01, 02 and 04
- security
- the pedigree maths
- the `livestock.sql` schema rules, including automatic column migration

## Project layout

The top level holds only the `erp/`, `mes/`, `cps/`, `server/` and `node_modules/` folders, plus `package.json`, `package-lock.json` and this README. Put new code inside those folders.

```
erp/ mes/ cps/   api/*.ts (service + routes) and web/ (app.ts, index.html) per application
server/livestock.sql   database schema (single source of truth)
server/src/      config, app wiring, db (schema reader, engines, ownership guard), core (auth, audit, settings, backup, ws)
server/web/      server console UI (app.ts)
server/shared/   UI framework (iims.ts), styles, portal page (served at /shared)
server/scripts/  seed-demo, device-simulator
server/tsconfig.json, server/tsconfig.web.json   back-end and browser builds
server/dist/     compiled JavaScript (generated by npm run build)
server/test/     test runner and suites
server/data/     livestock.sqlite and backups (created on first start)
```

## Scope of this build (Phase 1 + Phase 2 part)

**Working:**
- everything listed under "How the requirements are met"
- MES Feed & Nutrition; Breeding & Pairing (evaluations, indices, defects, semen, mating plans, matings, births, weaning, utilization); Veterinary & Disease
- the ERP organization, farms, and feed/material screens
- the CPS device, acquisition, identification, weight, feeding and health event screens
- the full server console

**Planned, shown in the UI as marked placeholders:**
- genomic evaluation (GEN-02/03) and Optimal Contribution Selection
- trained veterinary and vision models (the AI engine)
- procurement, sales, finance and HR (ERP)
- production data and protocol drivers for RS232, RS485, Modbus and MQTT (CPS)
- the AI engine (Python worker) and vision measurement

## Known limitations

- The embedded store keeps the database in memory and rewrites `livestock.sqlite` after each write. This is fine for a farm-scale dataset (tens of thousands of animals). For larger installs, use MySQL.
- The MySQL engine is untested, as noted above.
- Backups made before the single-database change (one `.sqlite` file per domain) cannot be restored into the `livestock` database.
- The UI is English only, with no i18n yet.
- Genetic evaluation is single-trait, with one record per animal (the latest). Repeatability and multi-trait models are not included yet.
- Nutrient requirement equations cover growing beef cattle. Other species and classes use the manual standard.
- The demo feed values are typical book values for illustration only.
- Devices must post over HTTP/JSON, either directly or through a gateway. Direct serial and fieldbus drivers are planned for Phase 4.
- On some Windows/Node 12 builds the OS does not report CPU idle time. In that case the console shows the CPU as "–".
