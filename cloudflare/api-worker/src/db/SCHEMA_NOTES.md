> **Correction (supersedes every mention of a "safety-net" trigger below):** the schema has NO
> `updated_at` triggers. They were removed because they replaced a legitimate second write of the same
> transaction timestamp with wall-clock time. Every UPDATE of a table marked **[set_updated_at]** must set
> `updated_at = ctx.now` explicitly, as Postgres' BEFORE UPDATE trigger did (including rows changed by a
> foreign-key SET NULL, where that matters). Timestamp columns are CHECKed with a `strftime` round trip, not
> `GLOB` (Durable Object SQLite limits LIKE/GLOB patterns to 50 bytes).

# SQLite schema notes (Postgres → Durable Object SQLite)

Source of truth: the final-state Postgres reference (all 86 Supabase migrations applied).
Files: `migrations/0002_schema.ts` (41 STRICT tables, 67 indexes, 9 safety-net triggers) and
`migrations/0003_seed.ts` (rows the migrations inserted). Table names drop the schema prefix
(`public.classes` → `classes`, `private.user_roles` → `user_roles`); column names and order are
unchanged. FKs to `auth.users(id)` now reference `auth_users(id)` (created by `0001_auth.ts`).

Counts: all 56 FKs, 14 UNIQUE constraints, 6 unique indexes and all 118 named CHECK constraints
are present under their Postgres names. 117 CHECKs are exact; 1 is only half expressible (a.1).
The 4 trigram GIN indexes were dropped (a.7). No RLS, grants or Postgres triggers are ported.

## (a) Rules SQLite does not enforce: TypeScript must enforce these

1. **`schedule_import_models_supported_thinking_levels_check`**: Postgres had
   `cardinality(supported_thinking_levels) > 0 AND supported_thinking_levels <@ ARRAY['minimal','low','medium','high']`.
   SQLite enforces "valid JSON array, length > 0". It cannot check that **every element is a string in
   {minimal, low, medium, high}** (no subqueries/`json_each` in CHECK), so TypeScript must check it.
2. **Deferred constraint triggers (`DEFERRABLE INITIALLY DEFERRED`)**, checked at commit in Postgres.
   Run these in TS at the end of every write transaction that touches the tables:
   - `validate_slots_after_class_change` (classes, AFTER INSERT / UPDATE OF status) and
     `validate_slots_after_slot_change` (class_meeting_slots, AFTER INSERT/UPDATE/DELETE) →
     `private.validate_class_has_meeting_slots()`: an **active class must have ≥ 1 `class_meeting_slots` row**
     (`meeting_slots_required`, 23514).
   - `validate_enrollment_schedule_after_enrollment` (class_enrollments, AFTER INSERT / UPDATE OF class_id,
     academic_term, active) and `validate_enrollment_schedule_after_slot` (class_enrollment_meeting_slots,
     AFTER INSERT/UPDATE/DELETE) → `private.validate_enrollment_schedule()`: every **active** enrollment must
     pass `assert_enrollment_schedule_allowed(class_id, academic_term, slots)` and
     `assert_no_schedule_conflict(student_id, class_id, academic_term, enrollment_id, false, slots)`.
     These enforce the semester- and A/B-day-aware conflict rules.
3. **Integrity rules that ran in BEFORE row triggers.** They are listed again in (c), but they are
   rules that reject writes, not side effects:
   - `bell_schedule_blocks_validate`: no two blocks of one schedule may overlap in time
     (`bell_schedule_blocks_overlap`), and time order must follow `position` (`bell_schedule_blocks_out_of_order`).
   - `course_names_normalize`: `name := normalize_course_display(name)`, which must still be 2–120 chars
     after normalization (`invalid_course_name`). `normalized_name := normalize_search(name)`.
   - `prevent_course_name_alias_collision`: a non-merged course's `normalized_name` must not equal an
     alias's `normalized_alias` that belongs to another course (`course_name_conflicts_with_alias`, 23505).
   - `normalize_course_name_alias_fields`: normalizes `alias`/`normalized_alias`, and rejects an empty
     normalized alias (`invalid_course_alias`). It also rejects an alias equal to a non-merged course's
     `normalized_name` (`alias_matches_canonical_name` / `alias_conflicts_with_course_name`, 23505). It sets `updated_at`.
   - `classes_enforce_term_rules` / `class_enrollments_enforce_term_rules` / `course_names_enforce_term_rules`:
     `term_policy` vs. `default_academic_term` / enrollment term rules, plus `class_term_locked` (only admins can
     change `default_academic_term`).
   - `profiles_enforce_admin_grade_changes`: only admins or service code may change `grade`. The exception is
     the onboarding transition (self, null → value, `onboarding_completed` false → true)
     (`grade_changes_require_administrator`, 42501).
   - `force_special_course_teacher_na`: Lunch/Study Hall (`special_course_teacher_not_applicable`) force
     `teacher_last_name = 'N/A'` and its normalized form.
4. **`rate_limit_events.id`** was `GENERATED ALWAYS AS IDENTITY`. Postgres rejected explicit ids, but SQLite
   (`INTEGER PRIMARY KEY AUTOINCREMENT`) accepts them. Never supply an id.
5. **Type-level validation that Postgres did implicitly:**
   - `uuid` columns accept any TEXT. Postgres also lowercased uuid input, so lowercase ids from untrusted
     input before writing or comparing.
   - `integer`/`smallint` ranges (±2^31 / ±2^15) are no longer enforced. Every smallint column already has a
     narrow CHECK. Integer columns such as `timing_ms`, `request_count`, `attempt_count` and `learned_count`
     are now 64-bit.
   - Postgres `text` rejected NUL characters; SQLite does not.
6. **Enum ordering.** Postgres enums sort and compare (`<`, `ORDER BY`) in declaration order. TEXT sorts
   alphabetically. The two orders match for `day_type`, `academic_term`, `class_status` and `course_name_status`.
   They do **not** match for `course_term_policy`, `privacy_setting`, `report_reason`, `report_status`,
   `schedule_access_request_status`, `schedule_action`, `schedule_engine_job_status` and
   `schedule_engine_notification_status`. Use an explicit `CASE` order for any `ORDER BY` on these columns.
   (The enum `ORDER BY`s in the current function bodies use `day_type`/`academic_term`, which are safe, or an explicit `CASE`.)
7. **Dropped trigram GIN indexes** (search moves to TS): `classes_normalized_teacher_trgm_idx`,
   `course_name_aliases_normalized_alias_trgm_idx`, `course_names_normalized_name_trgm_idx`,
   `profiles_normalized_name_trgm_idx`. The functions `search_classes`, `search_course_names`,
   `guest_search_classes` and `guest_search_course_names` used pg_trgm similarity operators.
8. **`auth.users` trigger** `on_auth_user_created` (AFTER INSERT → `private.handle_new_auth_user()`). It inserted
   `profiles(id, full_name)` with the name from `raw_user_meta_data.full_name`/`name`, or 'New Student'. It also
   inserted `account_moderation(user_id)`, both `ON CONFLICT DO NOTHING`. Account creation in TS must do both.

Everything else is exact. That includes every regex CHECK, rewritten with `GLOB` plus `length`:
`event_logs_event_type_check`, `app_issues_fingerprint_check`, `app_issue_events_event_id_check`,
`bell_schedule_definitions_schedule_key_check`, `schedule_import_models_model_id_check` and
`schedule_import_guest_rate_limits_guest_key_check`. It also includes the partial unique indexes
(`schedule_access_requests_pending_pair_idx`, `bell_schedule_blocks_unique_period_idx`,
`bell_schedule_one_scheduled_claim_per_day_idx`, `schedule_engine_replacement_courses_non_study_unique_idx`;
in the last one, Postgres `NOT LIKE 'study hall%'` on `lower(btrim(x))` became `NOT GLOB 'study hall*'` on
`lower(trim(x))`, the case-sensitive equivalent).

## (b) Representation changes

| Postgres | SQLite | Notes |
|---|---|---|
| `uuid` | `TEXT` | `gen_random_uuid()` default → random v4-shaped lowercase text (also `schedule_share_links.token`). |
| `timestamptz` | `TEXT` | `YYYY-MM-DDTHH:MM:SS.sssZ` (exactly `Date#toISOString()`). Every timestamp column has an **extra GLOB format CHECK**, so `datetime('now')`-style values are rejected. Precision drops from µs to ms. `DEFAULT now()`/`clock_timestamp()` → `strftime('%Y-%m-%dT%H:%M:%fZ','now')`, which is per statement; Postgres `now()` was per transaction, so pass one JS timestamp through a multi-statement write if rows must share it. |
| `date` | `TEXT` `YYYY-MM-DD` | Extra CHECK `date(x) IS x`, which rejects invalid dates. Columns: `bell_schedule_sync_runs.claimed_school_date`, `school_day_assignments.school_date`, `school_year_settings.{school_year_start, semester_2_start, school_year_end, last_scheduled_claim_date}`. |
| `time` | `TEXT` `HH:MM:SS` | Extra CHECK (GLOB format, `<= '24:00:00'`). No fractional seconds. Columns: `bell_schedule_definitions.warning_time`, `bell_schedule_blocks.{start_time,end_time}`, `school_year_settings.sync_time`. `start_time < end_time` works as a string comparison. |
| `boolean` | `INTEGER` 0/1 | `CHECK (x IN (0,1))`. Partial index `enrollments_shared_class_idx` is `WHERE active = 1` (was `WHERE active`); write `active = 1` in queries so the planner uses it. Results come back as numbers, so convert to boolean in the API layer. |
| `singleton boolean PRIMARY KEY CHECK (singleton)` | `singleton INTEGER PRIMARY KEY` (=1) | Applies to `app_issue_settings`, `club_prompt_settings`, `homepage_layout_settings`, `homepage_statistic_settings`, `schedule_import_settings` and `school_year_settings`. This is a rowid alias, always `1`. |
| enums | `TEXT` + `CHECK IN (...)` | Labels from the Postgres enums. Inline enum checks are unnamed, so errors show the expression. See (a.6) for ordering. |
| `jsonb` | `TEXT` + `CHECK (json_valid(x))` | `jsonb_typeof(x) = 'array'/'object'` → `json_type(x) = ...`, exact. Unlike jsonb, text JSON keeps key order, whitespace and duplicate keys as written, so compare parsed values, not strings. Write with `JSON.stringify`. |
| `text[]` | `TEXT` JSON array | Only `schedule_import_models.supported_thinking_levels`. Seeded as `["minimal","low","medium","high"]`. |
| `bigint GENERATED ALWAYS AS IDENTITY` | `INTEGER PRIMARY KEY AUTOINCREMENT` | `rate_limit_events.id`. |
| `bigint` counters | `INTEGER` | `app_issues.event_count`, `homepage_statistic_settings.minimum_value` and `user_activity_metrics.*_count` are integer counts. |

- There are **no** `interval`, `numeric`, `double`, `inet`, `citext` or stored generated columns in the final
  schema. The interval convention (INTEGER seconds) is therefore unused. Interval math inside the functions,
  for example `now() - interval '8 days'` in rate limiting and pruning, must be done in TS with ISO strings.
- Columns `"position"`, `"rank"` and `"action"` are quoted in the DDL as a precaution. Quoting is optional in queries.
- **Error messages differ from Postgres.** Named CHECKs raise `CHECK constraint failed: <constraint_name>`.
  UNIQUE/PK violations raise `UNIQUE constraint failed: <table>.<col>, ...`, which names columns, not the
  constraint. FK violations raise `FOREIGN KEY constraint failed`, with no name. Code that branched on Postgres
  SQLSTATE or constraint names (e.g. 23505 + `schedule_access_requests_pending_pair_idx`) must map from these
  messages, or pre-check.
- Seeds: `bell_schedule_blocks` ids (random in Postgres) and all seed timestamps come from the reference
  database, not production. A production data import should overwrite them with production values.
  `event_logs` has one seeded row (`redundant_logs_pruned`).
- `updated_at`: only the 9 tables in (c) marked **[set_updated_at]** had an automatic trigger. They now have an
  AFTER UPDATE safety-net trigger (`<table>_touch_updated_at`) that fires only when the UPDATE left
  `updated_at` unchanged. Other tables with `updated_at` (`app_issue_settings`, `bell_schedule_definitions`,
  `club_prompt_settings`, `course_name_aliases` (set by its normalize trigger), `homepage_*_settings`,
  `schedule_access_grants`, `schedule_access_requests`, `school_day_assignments`, `school_year_settings`,
  `user_activity_metrics`) were set explicitly by function code, and TS must keep doing that.

## (c) Postgres row triggers per table (NOT ported; port them into the TS write helpers)

Format: `name`: timing/events → function. `[set_updated_at]` means the trigger is covered by the SQLite safety net.

- **profiles**: `profiles_normalize` BEFORE INSERT/UPDATE OF full_name → `normalize_profile_fields` (full_name := normalize_display, normalized_name := normalize_search) · `profiles_enforce_admin_grade_changes` BEFORE UPDATE OF grade → `enforce_admin_only_grade_changes` · `profiles_set_updated_at` BEFORE UPDATE [set_updated_at] · `profiles_capture_events` AFTER INSERT/UPDATE → `capture_profile_events` (account_created; profile_name_changed; schedule_privacy_changed)
- **course_names**: `course_names_normalize` BEFORE INSERT/UPDATE OF name → `normalize_course_name_fields` · `prevent_course_name_alias_collision` BEFORE INSERT/UPDATE OF name, normalized_name, status · `course_names_set_updated_at` BEFORE UPDATE [set_updated_at] · `course_names_enforce_term_rules` AFTER UPDATE OF name, normalized_name, term_policy → `enforce_course_name_term_rules` · `course_names_capture_event` AFTER INSERT/UPDATE/DELETE → `capture_course_name_event` (UPDATE logs only if name or status changed)
- **course_name_aliases**: `normalize_course_name_alias_fields` BEFORE INSERT/UPDATE OF alias, course_name_id → `normalize_course_alias_fields`
- **classes**: `classes_normalize_section` BEFORE INSERT/UPDATE OF teacher_last_name → `normalize_class_section_fields` (teacher name normalization + normalized_teacher_last_name) · `force_special_course_teacher_na` BEFORE INSERT/UPDATE OF course_name_id, teacher_last_name, normalized_teacher_last_name · `classes_enforce_term_rules` BEFORE INSERT/UPDATE OF course_name_id, default_academic_term → `enforce_class_term_rules` · `classes_set_updated_at` BEFORE UPDATE [set_updated_at] · `classes_capture_event` AFTER INSERT/UPDATE/DELETE → `capture_class_event` (UPDATE logs only if course_name_id/teacher_last_name/default_academic_term/is_double_period/status changed) · `validate_slots_after_class_change` deferred CONSTRAINT AFTER INSERT/UPDATE OF status → `validate_class_has_meeting_slots`
- **class_meeting_slots**: `class_meeting_slots_sync_fixed_enrollments` AFTER INSERT/UPDATE/DELETE → `sync_class_slot_to_fixed_enrollments`. Unless the course `term_policy` is `flexible_attendance` or `lunch`, it mirrors slot adds/removes into `class_enrollment_meeting_slots` of every **active** enrollment of the class. · `validate_slots_after_slot_change` deferred CONSTRAINT AFTER INSERT/UPDATE/DELETE → `validate_class_has_meeting_slots`
- **class_enrollments**: `class_enrollments_enforce_term_rules` BEFORE INSERT/UPDATE OF class_id, academic_term → `enforce_enrollment_term_rules` (`assert_enrollment_term_allowed`) · `enrollments_set_updated_at` BEFORE UPDATE [set_updated_at] · `class_enrollments_copy_default_slots` AFTER INSERT/UPDATE OF class_id → `copy_default_slots_to_enrollment`. If the enrollment has no slots, it copies the class's `class_meeting_slots`. · `class_enrollments_capture_event` AFTER INSERT/UPDATE/DELETE → `capture_enrollment_event` (user_joined_class / user_left_class / user_removed_from_class, with class + slot metadata) · `validate_enrollment_schedule_after_enrollment` deferred CONSTRAINT AFTER INSERT/UPDATE OF class_id, academic_term, active → `validate_enrollment_schedule`
- **class_enrollment_meeting_slots**: `validate_enrollment_schedule_after_slot` deferred CONSTRAINT AFTER INSERT/UPDATE/DELETE → `validate_enrollment_schedule`
- **schedule_access_grants**: `schedule_access_grants_capture_event` AFTER INSERT/UPDATE → `capture_access_grant_event` (schedule_access_allowed on insert/un-revoke; schedule_access_revoked)
- **schedule_access_requests**: `schedule_access_requests_capture_event` AFTER INSERT/UPDATE → `capture_access_request_event`
- **schedule_share_links**: `schedule_share_links_set_updated_at` BEFORE UPDATE [set_updated_at] · `schedule_share_links_capture_event` AFTER INSERT/UPDATE → `capture_share_link_event` (created / regenerated / revoked)
- **schedule_change_history**: `schedule_history_capture_event` AFTER INSERT → `capture_schedule_history_event`
- **audit_logs**: `audit_logs_capture_event` AFTER INSERT → `capture_admin_audit_event` (mirrors every audit row into `event_logs` with category `admin`)
- **schedule_engine_jobs**: `schedule_engine_jobs_set_updated_at` BEFORE UPDATE [set_updated_at] · `capture_schedule_engine_job_event` AFTER UPDATE OF status, notification_status → `capture_schedule_engine_job_event`
- **account_moderation**: `moderation_set_updated_at` BEFORE UPDATE [set_updated_at] · `account_moderation_capture_event` AFTER UPDATE → `capture_moderation_event` (account_suspended / account_unsuspended / account_deletion_requested)
- **bell_schedule_blocks**: `bell_schedule_blocks_validate` BEFORE INSERT/UPDATE → `validate_bell_schedule_block`
- **schedule_import_models**: `schedule_import_models_set_updated_at` BEFORE UPDATE [set_updated_at]
- **schedule_import_settings**: `schedule_import_settings_set_updated_at` BEFORE UPDATE [set_updated_at]
- **auth.users** (now `auth_users`): `on_auth_user_created` AFTER INSERT → `handle_new_auth_user` (see a.8)
- No row triggers: event_logs, reports, schedule_engine_results, schedule_engine_replacements,
  schedule_engine_replacement_courses, user_roles, super_admins, user_activity_metrics, rate_limit_events,
  app_issues, app_issue_events, app_issue_users, app_issue_settings, app_issue_ingest_windows,
  bell_schedule_definitions, bell_schedule_sync_runs, school_day_assignments, school_year_settings,
  club_prompt_settings, homepage_layout_settings, homepage_statistic_settings, schedule_import_diagnostic_logs,
  schedule_import_rate_limits, schedule_import_guest_rate_limits.

`UPDATE OF col` triggers in Postgres fired only when `col` appeared in the UPDATE's SET list, even if its value did
not change. They did not fire for FK `SET NULL` actions on other columns.

## (d) FK cascade / SET NULL paths that reach tables with row triggers

Postgres fired row triggers on rows changed by referential actions. `ON DELETE CASCADE` fires DELETE triggers.
`ON DELETE SET NULL` is an UPDATE of the FK column, so it fires plain `UPDATE` triggers, but not `UPDATE OF <other col>`
triggers. SQLite applies the same FK actions. The only trigger it fires is the safety-net `updated_at` trigger,
which was verified to fire on SET NULL and matches Postgres `set_updated_at`. Every other side effect below must
be reproduced explicitly in TS. Cascade order within one delete is not guaranteed in either engine.

1. **Delete `auth_users` row → `profiles` CASCADE** (profiles has no DELETE trigger), which then:
   - `class_enrollments` CASCADE → **`capture_enrollment_event` DELETE**. For each *active* enrollment it logs
     `user_left_class` if actor = student, else `user_removed_from_class`, into `event_logs` (no FK, row survives).
     → `class_enrollment_meeting_slots` CASCADE → `validate_enrollment_schedule` (deferred; no-op because the
     enrollment is gone).
   - `account_moderation` CASCADE (no DELETE trigger). `schedule_access_grants` and `schedule_access_requests`
     CASCADE (INSERT/UPDATE triggers only, so nothing fires). `schedule_share_links` CASCADE (nothing).
     `schedule_engine_jobs` CASCADE (UPDATE trigger only, so nothing) → results/replacements/replacement_courses
     CASCADE (no triggers). `rate_limit_events`, `schedule_import_rate_limits`, `schedule_import_diagnostic_logs`,
     `app_issue_users` and `user_roles` CASCADE (no triggers).
   - **SET NULL that fires UPDATE triggers:**
     - `classes.created_by` → `classes_set_updated_at` (updated_at bumps) + `classes_capture_event`
       (no log, because no tracked field changed).
     - `course_names.created_by` → `course_names_set_updated_at` + `course_names_capture_event`
       (no log, because name/status are unchanged).
     - `account_moderation.suspended_by` (on *other* users' rows) → `moderation_set_updated_at` +
       `account_moderation_capture_event` (no log, because suspended_at/deleted_at are unchanged).
     - `schedule_import_settings.updated_by` → `schedule_import_settings_set_updated_at`.
     The `updated_at` bumps happen automatically in SQLite via the safety net. The capture triggers log nothing
     in these cases, so nothing else needs porting.
   - SET NULL with no triggers: `reports.*`, `schedule_change_history.{student_id,changed_by}`,
     `audit_logs.administrator_id`, `course_name_aliases.created_by` (its trigger is `UPDATE OF alias,
     course_name_id`), `user_roles.granted_by`, `app_issues.resolved_by`, `app_issue_events.user_id`,
     `bell_schedule_definitions.created_by`, `bell_schedule_sync_runs.actor_id`, `school_day_assignments.updated_by`,
     and `*_settings.updated_by`.
   - Also from `auth_users`: `super_admins` CASCADE / `granted_by` SET NULL and `user_activity_metrics`
     CASCADE (no triggers).
2. **Delete `classes` row** (fires `classes_capture_event` → `class_deleted` directly), then:
   - `class_meeting_slots` CASCADE → **`sync_class_slot_to_fixed_enrollments` DELETE**, per slot. It deletes the
     matching `class_enrollment_meeting_slots` of active enrollments, which are being cascaded away anyway.
     `validate_class_has_meeting_slots` (deferred) passes because the class is gone.
   - `class_enrollments` CASCADE → **`capture_enrollment_event` DELETE** for each active enrollment
     (`user_removed_from_class`, or `user_left_class` if the actor is that student) → slots CASCADE as in 1.
   - `reports.reported_class_id` SET NULL (no triggers).
3. **Delete `class_enrollments` row** → `class_enrollment_meeting_slots` CASCADE → deferred
   `validate_enrollment_schedule` (no-op because the enrollment is gone). The enrollment's own DELETE fires
   `capture_enrollment_event`.
4. **Delete `course_names` row**: `classes` is `ON DELETE RESTRICT`, so a delete fails while sections exist.
   `course_name_aliases` CASCADE has no DELETE trigger. The course row itself fires `course_names_capture_event` DELETE.
5. **Delete `bell_schedule_definitions` row** → `bell_schedule_blocks` CASCADE (its trigger is INSERT/UPDATE only,
   so nothing fires). `school_day_assignments.schedule_id` and `school_year_settings.default_schedule_id` are
   NO ACTION, so the delete fails while either references the definition.
6. **Delete `bell_schedule_sync_runs` row** → `school_day_assignments.sync_run_id` SET NULL (no triggers; `updated_at`
   is *not* bumped, same as Postgres).
7. Deletes of `schedule_engine_jobs` and `app_issues` only cascade into tables with no triggers.
