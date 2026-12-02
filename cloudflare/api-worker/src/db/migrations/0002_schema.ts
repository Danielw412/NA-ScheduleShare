export default /* sql */ `
-- ---------------------------------------------------------------------------
-- 0002_schema: final-state ScheduleShare schema (former Postgres schemas
-- "public" and "private"), translated to SQLite STRICT tables.
--
-- Representation conventions (see src/db/SCHEMA_NOTES.md for the full list):
--   uuid        -> TEXT (lowercase canonical form)
--   timestamptz -> TEXT, UTC ISO-8601 with milliseconds and "Z"
--                  (Date.prototype.toISOString() format), CHECKed by a strftime round trip
--   date        -> TEXT YYYY-MM-DD (CHECK date(x) IS x)
--   time        -> TEXT HH:MM:SS (24h, zero padded)
--   boolean     -> INTEGER 0/1
--   enum        -> TEXT with CHECK (col IN (...labels...))
--   jsonb/array -> TEXT holding JSON (CHECK json_valid)
-- Postgres triggers, RLS policies and grants are NOT ported here. That includes
-- set_updated_at: application code sets updated_at explicitly on every update.
-- ---------------------------------------------------------------------------

-- ===========================================================================
-- Former schema "public"
-- ===========================================================================

CREATE TABLE profiles (
  id TEXT NOT NULL,
  full_name TEXT NOT NULL DEFAULT 'New Student',
  normalized_name TEXT NOT NULL DEFAULT 'new student',
  grade INTEGER,
  privacy_setting TEXT NOT NULL DEFAULT 'classmates' CHECK (privacy_setting IN ('private', 'classmates', 'school')),
  onboarding_completed INTEGER NOT NULL DEFAULT 0 CHECK (onboarding_completed IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  students_visited_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', students_visited_at) IS students_visited_at),
  last_login_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', last_login_at) IS last_login_at),
  last_active_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', last_active_at) IS last_active_at),
  CONSTRAINT profiles_pkey PRIMARY KEY (id),
  CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth_users(id) ON DELETE CASCADE,
  CONSTRAINT profiles_full_name_check CHECK (length(full_name) >= 2 AND length(full_name) <= 100),
  CONSTRAINT profiles_grade_check CHECK (grade IN (9, 10, 11, 12))
) STRICT;
CREATE INDEX profiles_grade_idx ON profiles (grade);

CREATE TABLE course_names (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'merged')),
  source TEXT NOT NULL DEFAULT 'user',
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  term_policy TEXT NOT NULL DEFAULT 'full_year' CHECK (term_policy IN ('full_year', 'semester', 'flexible_attendance', 'sectioned_attendance', 'lunch', 'variable_credit', 'versioned')),
  CONSTRAINT course_names_pkey PRIMARY KEY (id),
  CONSTRAINT course_names_created_by_fkey FOREIGN KEY (created_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT course_names_name_check CHECK (length(name) >= 2 AND length(name) <= 120),
  CONSTRAINT course_names_source_check CHECK (source IN ('approved', 'legacy', 'user', 'admin'))
) STRICT;
CREATE INDEX course_names_active_name_idx ON course_names (normalized_name) WHERE status = 'active';
CREATE INDEX course_names_created_by_idx ON course_names (created_by);
CREATE UNIQUE INDEX course_names_normalized_name_key ON course_names (normalized_name);

CREATE TABLE course_name_aliases (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  course_name_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'admin',
  source_import_id TEXT,
  created_by TEXT,
  learned_count INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', last_seen_at) IS last_seen_at),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT course_name_aliases_pkey PRIMARY KEY (id),
  CONSTRAINT course_name_aliases_course_name_id_fkey FOREIGN KEY (course_name_id) REFERENCES course_names(id) ON DELETE CASCADE,
  CONSTRAINT course_name_aliases_created_by_fkey FOREIGN KEY (created_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT course_name_aliases_alias_check CHECK (length(alias) >= 2 AND length(alias) <= 160),
  CONSTRAINT course_name_aliases_learned_count_check CHECK (learned_count > 0),
  CONSTRAINT course_name_aliases_source_check CHECK (source IN ('admin', 'import_correction', 'migration', 'system'))
) STRICT;
CREATE INDEX course_name_aliases_course_name_id_idx ON course_name_aliases (course_name_id);
CREATE INDEX course_name_aliases_created_by_idx ON course_name_aliases (created_by) WHERE created_by IS NOT NULL;
CREATE UNIQUE INDEX course_name_aliases_normalized_alias_key ON course_name_aliases (normalized_alias);

CREATE TABLE classes (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  teacher_last_name TEXT NOT NULL,
  normalized_teacher_last_name TEXT NOT NULL,
  default_academic_term TEXT NOT NULL DEFAULT 'full_year' CHECK (default_academic_term IN ('full_year', 'semester_1', 'semester_2')),
  is_double_period INTEGER NOT NULL DEFAULT 0 CHECK (is_double_period IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'merged')),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  course_name_id TEXT NOT NULL,
  CONSTRAINT classes_pkey PRIMARY KEY (id),
  CONSTRAINT classes_course_name_id_fkey FOREIGN KEY (course_name_id) REFERENCES course_names(id) ON DELETE RESTRICT,
  CONSTRAINT classes_created_by_fkey FOREIGN KEY (created_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT classes_teacher_name_check CHECK (length(teacher_last_name) >= 2 AND length(teacher_last_name) <= 120)
) STRICT;
CREATE INDEX classes_active_section_match_idx ON classes (course_name_id, normalized_teacher_last_name, default_academic_term, created_at, id) WHERE status = 'active';
CREATE INDEX classes_course_name_status_idx ON classes (course_name_id, status);
CREATE INDEX classes_created_by_idx ON classes (created_by);

CREATE TABLE class_meeting_slots (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  class_id TEXT NOT NULL,
  day_type TEXT NOT NULL CHECK (day_type IN ('A', 'B')),
  period_number INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT class_meeting_slots_pkey PRIMARY KEY (id),
  CONSTRAINT class_meeting_slots_class_id_fkey FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  CONSTRAINT class_meeting_slots_class_id_day_type_period_number_key UNIQUE (class_id, day_type, period_number),
  CONSTRAINT class_meeting_slots_period_number_check CHECK (period_number >= 1 AND period_number <= 9)
) STRICT;
CREATE INDEX class_slots_lookup_idx ON class_meeting_slots (day_type, period_number, class_id);

CREATE TABLE class_enrollments (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  student_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  academic_term TEXT NOT NULL DEFAULT 'full_year' CHECK (academic_term IN ('full_year', 'semester_1', 'semester_2')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT class_enrollments_pkey PRIMARY KEY (id),
  CONSTRAINT class_enrollments_class_id_fkey FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  CONSTRAINT class_enrollments_student_id_fkey FOREIGN KEY (student_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT class_enrollments_student_id_class_id_key UNIQUE (student_id, class_id)
) STRICT;
CREATE INDEX enrollments_class_active_idx ON class_enrollments (class_id, active, student_id);
CREATE INDEX enrollments_shared_class_idx ON class_enrollments (student_id, class_id) WHERE active = 1;
CREATE INDEX enrollments_student_active_idx ON class_enrollments (student_id, active, class_id);

CREATE TABLE class_enrollment_meeting_slots (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  enrollment_id TEXT NOT NULL,
  day_type TEXT NOT NULL CHECK (day_type IN ('A', 'B')),
  period_number INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT class_enrollment_meeting_slots_pkey PRIMARY KEY (id),
  CONSTRAINT class_enrollment_meeting_slots_enrollment_id_fkey FOREIGN KEY (enrollment_id) REFERENCES class_enrollments(id) ON DELETE CASCADE,
  CONSTRAINT class_enrollment_meeting_slot_enrollment_id_day_type_period_key UNIQUE (enrollment_id, day_type, period_number),
  CONSTRAINT class_enrollment_meeting_slots_period_number_check CHECK (period_number >= 1 AND period_number <= 9)
) STRICT;
CREATE INDEX enrollment_slots_period_lookup_idx ON class_enrollment_meeting_slots (day_type, period_number, enrollment_id);

CREATE TABLE schedule_access_grants (
  owner_id TEXT NOT NULL,
  viewer_id TEXT NOT NULL,
  granted_via TEXT NOT NULL DEFAULT 'manual',
  granted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', granted_at) IS granted_at),
  revoked_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', revoked_at) IS revoked_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT schedule_access_grants_pkey PRIMARY KEY (owner_id, viewer_id),
  CONSTRAINT schedule_access_grants_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT schedule_access_grants_viewer_id_fkey FOREIGN KEY (viewer_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT schedule_access_grants_check CHECK (owner_id <> viewer_id),
  CONSTRAINT schedule_access_grants_granted_via_check CHECK (granted_via IN ('manual', 'request'))
) STRICT;
CREATE INDEX schedule_access_grants_owner_active_idx ON schedule_access_grants (owner_id, viewer_id) WHERE revoked_at IS NULL;
CREATE INDEX schedule_access_grants_viewer_active_idx ON schedule_access_grants (viewer_id, owner_id) WHERE revoked_at IS NULL;

CREATE TABLE schedule_access_requests (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  requester_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'canceled')),
  requester_read_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', requester_read_at) IS requester_read_at),
  responded_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', responded_at) IS responded_at),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT schedule_access_requests_pkey PRIMARY KEY (id),
  CONSTRAINT schedule_access_requests_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT schedule_access_requests_requester_id_fkey FOREIGN KEY (requester_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT schedule_access_requests_check CHECK (requester_id <> owner_id),
  CONSTRAINT schedule_access_requests_check1 CHECK ((status = 'pending') = (responded_at IS NULL))
) STRICT;
CREATE INDEX schedule_access_requests_owner_pending_idx ON schedule_access_requests (owner_id, updated_at DESC) WHERE status = 'pending';
CREATE INDEX schedule_access_requests_requester_updates_idx ON schedule_access_requests (requester_id, updated_at DESC) WHERE status IN ('approved', 'declined');
CREATE UNIQUE INDEX schedule_access_requests_pending_pair_idx ON schedule_access_requests (requester_id, owner_id) WHERE status = 'pending';

CREATE TABLE schedule_share_links (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  owner_id TEXT NOT NULL,
  token TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT schedule_share_links_pkey PRIMARY KEY (id),
  CONSTRAINT schedule_share_links_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT schedule_share_links_owner_id_key UNIQUE (owner_id),
  CONSTRAINT schedule_share_links_token_key UNIQUE (token)
) STRICT;

CREATE TABLE schedule_change_history (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  student_id TEXT,
  "action" TEXT NOT NULL CHECK ("action" IN ('class_added', 'class_removed', 'class_replaced', 'term_changed', 'meeting_slots_changed', 'admin_schedule_change')),
  previous_value TEXT CHECK (previous_value IS NULL OR json_valid(previous_value)),
  new_value TEXT CHECK (new_value IS NULL OR json_valid(new_value)),
  changed_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT schedule_change_history_pkey PRIMARY KEY (id),
  CONSTRAINT schedule_change_history_changed_by_fkey FOREIGN KEY (changed_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT schedule_change_history_student_id_fkey FOREIGN KEY (student_id) REFERENCES profiles(id) ON DELETE SET NULL
) STRICT;
CREATE INDEX history_student_created_idx ON schedule_change_history (student_id, created_at DESC);
CREATE INDEX schedule_change_history_changed_by_idx ON schedule_change_history (changed_by);

CREATE TABLE reports (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  reporter_id TEXT,
  reported_user_id TEXT,
  reported_class_id TEXT,
  reason_category TEXT NOT NULL CHECK (reason_category IN ('suspicious_user', 'inappropriate_name', 'incorrect_class_information', 'duplicate_class', 'other')),
  explanation TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_review', 'resolved', 'dismissed')),
  assigned_admin_id TEXT,
  resolution_notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  resolved_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', resolved_at) IS resolved_at),
  reported_course_name_snapshot TEXT,
  CONSTRAINT reports_pkey PRIMARY KEY (id),
  CONSTRAINT reports_assigned_admin_id_fkey FOREIGN KEY (assigned_admin_id) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT reports_reported_class_id_fkey FOREIGN KEY (reported_class_id) REFERENCES classes(id) ON DELETE SET NULL,
  CONSTRAINT reports_reported_user_id_fkey FOREIGN KEY (reported_user_id) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT reports_reporter_id_fkey FOREIGN KEY (reporter_id) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT reports_check1 CHECK ((status IN ('resolved', 'dismissed')) = (resolved_at IS NOT NULL)),
  CONSTRAINT reports_explanation_check CHECK (explanation IS NULL OR length(explanation) <= 2000),
  CONSTRAINT reports_resolution_notes_check CHECK (resolution_notes IS NULL OR length(resolution_notes) <= 4000),
  CONSTRAINT reports_target_required CHECK (reported_user_id IS NOT NULL OR reported_class_id IS NOT NULL OR reported_course_name_snapshot IS NOT NULL OR reason_category = 'other')
) STRICT;
CREATE INDEX reports_assigned_admin_id_idx ON reports (assigned_admin_id);
CREATE INDEX reports_class_idx ON reports (reported_class_id, created_at DESC) WHERE reported_class_id IS NOT NULL;
CREATE INDEX reports_open_created_idx ON reports (created_at DESC) WHERE status IN ('open', 'in_review');
CREATE INDEX reports_reporter_id_idx ON reports (reporter_id);
CREATE INDEX reports_user_idx ON reports (reported_user_id, created_at DESC) WHERE reported_user_id IS NOT NULL;

CREATE TABLE audit_logs (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  administrator_id TEXT,
  action_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  before_values TEXT CHECK (before_values IS NULL OR json_valid(before_values)),
  after_values TEXT CHECK (after_values IS NULL OR json_valid(after_values)),
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT audit_logs_pkey PRIMARY KEY (id),
  CONSTRAINT audit_logs_administrator_id_fkey FOREIGN KEY (administrator_id) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT audit_logs_action_type_check CHECK (length(action_type) >= 2 AND length(action_type) <= 100),
  CONSTRAINT audit_logs_reason_check CHECK (reason IS NULL OR length(reason) <= 2000),
  CONSTRAINT audit_logs_target_type_check CHECK (target_type IN ('user', 'class', 'course_name', 'report', 'role', 'enrollment', 'ai_model_config', 'ai_diagnostic_log', 'homepage_settings'))
) STRICT;
CREATE INDEX audit_created_idx ON audit_logs (created_at DESC);
CREATE INDEX audit_logs_administrator_id_idx ON audit_logs (administrator_id);
CREATE INDEX audit_target_idx ON audit_logs (target_type, target_id, created_at DESC);

CREATE TABLE event_logs (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  log_category TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_user_id TEXT,
  actor_name TEXT,
  subject_user_id TEXT,
  subject_name TEXT,
  target_type TEXT,
  target_id TEXT,
  result TEXT,
  metadata TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT event_logs_pkey PRIMARY KEY (id),
  -- Postgres: event_type ~ '^[a-z][a-z0-9_]{2,79}$' (exact rewrite)
  CONSTRAINT event_logs_event_type_check CHECK (length(event_type) >= 3 AND length(event_type) <= 80 AND event_type GLOB '[a-z]*' AND event_type NOT GLOB '*[^a-z0-9_]*'),
  CONSTRAINT event_logs_log_category_check CHECK (log_category IN ('security', 'audit', 'import', 'admin')),
  CONSTRAINT event_logs_metadata_check CHECK (json_type(metadata) = 'object')
) STRICT;
CREATE INDEX event_logs_actor_user_id_idx ON event_logs (actor_user_id, created_at DESC) WHERE actor_user_id IS NOT NULL;
CREATE INDEX event_logs_category_created_at_idx ON event_logs (log_category, created_at DESC);
CREATE INDEX event_logs_created_at_idx ON event_logs (created_at DESC);
CREATE INDEX event_logs_event_type_created_at_idx ON event_logs (event_type, created_at DESC);
CREATE INDEX event_logs_subject_user_id_idx ON event_logs (subject_user_id, created_at DESC) WHERE subject_user_id IS NOT NULL;
CREATE INDEX event_logs_target_id_idx ON event_logs (target_id, created_at DESC) WHERE target_id IS NOT NULL;

CREATE TABLE schedule_engine_jobs (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'cancelled', 'completed', 'failed')),
  email_notification INTEGER NOT NULL DEFAULT 1 CHECK (email_notification IN (0, 1)),
  notification_status TEXT NOT NULL DEFAULT 'pending' CHECK (notification_status IN ('not_requested', 'pending', 'sent', 'failed')),
  notification_sent_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', notification_sent_at) IS notification_sent_at),
  notification_error TEXT,
  worker_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  queued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', queued_at) IS queued_at),
  claimed_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', claimed_at) IS claimed_at),
  processing_started_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', processing_started_at) IS processing_started_at),
  heartbeat_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', heartbeat_at) IS heartbeat_at),
  completed_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', completed_at) IS completed_at),
  failed_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', failed_at) IS failed_at),
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  cancelled_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', cancelled_at) IS cancelled_at),
  no_valid_schedule_reason TEXT,
  CONSTRAINT schedule_engine_jobs_pkey PRIMARY KEY (id),
  CONSTRAINT schedule_engine_jobs_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT schedule_engine_jobs_attempt_count_check CHECK (attempt_count >= 0),
  CONSTRAINT schedule_engine_jobs_cancelled_timestamp_check CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT schedule_engine_jobs_check CHECK ((email_notification = 1 AND notification_status IN ('pending', 'sent', 'failed')) OR (email_notification = 0 AND notification_status = 'not_requested')),
  CONSTRAINT schedule_engine_jobs_check1 CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  CONSTRAINT schedule_engine_jobs_check2 CHECK ((status = 'failed') = (failed_at IS NOT NULL)),
  CONSTRAINT schedule_engine_jobs_check3 CHECK (status <> 'processing' OR (worker_id IS NOT NULL AND claimed_at IS NOT NULL AND processing_started_at IS NOT NULL)),
  CONSTRAINT schedule_engine_jobs_error_message_check CHECK (error_message IS NULL OR length(error_message) <= 4000),
  CONSTRAINT schedule_engine_jobs_no_valid_schedule_reason_check CHECK (no_valid_schedule_reason IS NULL OR (length(no_valid_schedule_reason) >= 1 AND length(no_valid_schedule_reason) <= 4000)),
  CONSTRAINT schedule_engine_jobs_notification_error_check CHECK (notification_error IS NULL OR length(notification_error) <= 2000),
  CONSTRAINT schedule_engine_jobs_worker_id_check CHECK (worker_id IS NULL OR (length(worker_id) >= 1 AND length(worker_id) <= 200))
) STRICT;
CREATE INDEX schedule_engine_jobs_active_user_idx ON schedule_engine_jobs (user_id, created_at, id) WHERE status IN ('queued', 'processing');
CREATE INDEX schedule_engine_jobs_queue_idx ON schedule_engine_jobs (created_at, id) WHERE status = 'queued';
CREATE INDEX schedule_engine_jobs_user_history_idx ON schedule_engine_jobs (user_id, created_at DESC, id DESC);

CREATE TABLE schedule_engine_results (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  job_id TEXT NOT NULL,
  "rank" INTEGER NOT NULL,
  prediction TEXT NOT NULL CHECK (json_valid(prediction)),
  development_placeholder INTEGER NOT NULL DEFAULT 0 CHECK (development_placeholder IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT schedule_engine_results_pkey PRIMARY KEY (id),
  CONSTRAINT schedule_engine_results_job_id_fkey FOREIGN KEY (job_id) REFERENCES schedule_engine_jobs(id) ON DELETE CASCADE,
  CONSTRAINT schedule_engine_results_job_id_rank_key UNIQUE (job_id, "rank"),
  CONSTRAINT schedule_engine_results_prediction_check CHECK (json_type(prediction) = 'object'),
  CONSTRAINT schedule_engine_results_rank_check CHECK ("rank" >= 1 AND "rank" <= 4)
) STRICT;
CREATE INDEX schedule_engine_results_job_idx ON schedule_engine_results (job_id, "rank");

CREATE TABLE schedule_engine_replacements (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  job_id TEXT NOT NULL,
  "position" INTEGER NOT NULL,
  enrollment_id TEXT NOT NULL,
  current_course_name_id TEXT NOT NULL,
  current_course_name TEXT NOT NULL,
  replacement_course_name_id TEXT,
  replacement_course_name TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT schedule_engine_replacements_pkey PRIMARY KEY (id),
  CONSTRAINT schedule_engine_replacements_job_id_fkey FOREIGN KEY (job_id) REFERENCES schedule_engine_jobs(id) ON DELETE CASCADE,
  CONSTRAINT schedule_engine_replacements_job_id_enrollment_id_key UNIQUE (job_id, enrollment_id),
  CONSTRAINT schedule_engine_replacements_job_id_position_key UNIQUE (job_id, "position"),
  CONSTRAINT schedule_engine_replacements_job_id_replacement_course_name_key UNIQUE (job_id, replacement_course_name_id),
  CONSTRAINT schedule_engine_replacements_current_course_name_check CHECK (length(current_course_name) >= 1 AND length(current_course_name) <= 200),
  CONSTRAINT schedule_engine_replacements_position_check CHECK ("position" >= 1 AND "position" <= 5),
  CONSTRAINT schedule_engine_replacements_replacement_course_name_check CHECK (length(replacement_course_name) >= 1 AND length(replacement_course_name) <= 200)
) STRICT;
CREATE INDEX schedule_engine_replacements_course_idx ON schedule_engine_replacements (replacement_course_name_id);
CREATE INDEX schedule_engine_replacements_enrollment_idx ON schedule_engine_replacements (enrollment_id);
CREATE INDEX schedule_engine_replacements_job_idx ON schedule_engine_replacements (job_id, "position");

CREATE TABLE schedule_engine_replacement_courses (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  job_id TEXT NOT NULL,
  "position" INTEGER NOT NULL,
  course_name_id TEXT NOT NULL,
  course_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT schedule_engine_replacement_courses_pkey PRIMARY KEY (id),
  CONSTRAINT schedule_engine_replacement_courses_job_id_fkey FOREIGN KEY (job_id) REFERENCES schedule_engine_jobs(id) ON DELETE CASCADE,
  CONSTRAINT schedule_engine_replacement_courses_job_id_position_key UNIQUE (job_id, "position"),
  CONSTRAINT schedule_engine_replacement_courses_course_name_check CHECK (length(course_name) >= 1 AND length(course_name) <= 200),
  CONSTRAINT schedule_engine_replacement_courses_position_check CHECK ("position" >= 1 AND "position" <= 5)
) STRICT;
CREATE INDEX schedule_engine_replacement_courses_course_idx ON schedule_engine_replacement_courses (course_name_id);
CREATE INDEX schedule_engine_replacement_courses_job_idx ON schedule_engine_replacement_courses (job_id, "position");
-- Postgres: WHERE lower(btrim(course_name)) !~~ 'study hall%' (NOT LIKE, case-sensitive);
-- GLOB is the case-sensitive equivalent of LIKE here.
CREATE UNIQUE INDEX schedule_engine_replacement_courses_non_study_unique_idx ON schedule_engine_replacement_courses (job_id, course_name_id) WHERE lower(trim(course_name)) NOT GLOB 'study hall*';

-- ===========================================================================
-- Former schema "private"
-- ===========================================================================

CREATE TABLE account_moderation (
  user_id TEXT NOT NULL,
  suspended_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', suspended_at) IS suspended_at),
  suspended_by TEXT,
  suspension_reason TEXT,
  deleted_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at) IS deleted_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT account_moderation_pkey PRIMARY KEY (user_id),
  CONSTRAINT account_moderation_suspended_by_fkey FOREIGN KEY (suspended_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT account_moderation_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT account_moderation_check CHECK ((suspended_at IS NULL) = (suspension_reason IS NULL)),
  CONSTRAINT account_moderation_suspension_reason_check CHECK (suspension_reason IS NULL OR length(suspension_reason) <= 1000)
) STRICT;
CREATE INDEX account_moderation_suspended_by_idx ON account_moderation (suspended_by);

CREATE TABLE user_roles (
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('administrator')),
  granted_by TEXT,
  granted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', granted_at) IS granted_at),
  CONSTRAINT user_roles_pkey PRIMARY KEY (user_id),
  CONSTRAINT user_roles_granted_by_fkey FOREIGN KEY (granted_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT user_roles_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX user_roles_granted_by_idx ON user_roles (granted_by);

CREATE TABLE super_admins (
  user_id TEXT NOT NULL,
  granted_by TEXT,
  granted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', granted_at) IS granted_at),
  CONSTRAINT super_admins_pkey PRIMARY KEY (user_id),
  CONSTRAINT super_admins_granted_by_fkey FOREIGN KEY (granted_by) REFERENCES auth_users(id) ON DELETE SET NULL,
  CONSTRAINT super_admins_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth_users(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX super_admins_granted_by_idx ON super_admins (granted_by) WHERE granted_by IS NOT NULL;

CREATE TABLE user_activity_metrics (
  user_id TEXT NOT NULL,
  share_button_press_count INTEGER NOT NULL DEFAULT 0,
  schedule_import_count INTEGER NOT NULL DEFAULT 0,
  schedule_access_request_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT user_activity_metrics_pkey PRIMARY KEY (user_id),
  CONSTRAINT user_activity_metrics_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth_users(id) ON DELETE CASCADE,
  CONSTRAINT user_activity_metrics_schedule_access_request_count_check CHECK (schedule_access_request_count >= 0),
  CONSTRAINT user_activity_metrics_schedule_import_count_check CHECK (schedule_import_count >= 0),
  CONSTRAINT user_activity_metrics_share_button_press_count_check CHECK (share_button_press_count >= 0)
) STRICT;

-- Postgres: id bigint GENERATED ALWAYS AS IDENTITY
CREATE TABLE rate_limit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  action_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT rate_limit_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT rate_limit_events_action_key_check CHECK (length(action_key) >= 2 AND length(action_key) <= 80)
) STRICT;
CREATE INDEX rate_limit_user_action_idx ON rate_limit_events (user_id, action_key, created_at DESC);

CREATE TABLE app_issues (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  fingerprint TEXT NOT NULL,
  source TEXT NOT NULL,
  level TEXT NOT NULL,
  title TEXT NOT NULL,
  culprit TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  event_count INTEGER NOT NULL DEFAULT 0,
  user_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', first_seen_at) IS first_seen_at),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', last_seen_at) IS last_seen_at),
  first_release TEXT,
  last_release TEXT,
  environment TEXT,
  regressed_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', regressed_at) IS regressed_at),
  resolved_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', resolved_at) IS resolved_at),
  resolved_by TEXT,
  CONSTRAINT app_issues_pkey PRIMARY KEY (id),
  CONSTRAINT app_issues_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT app_issues_fingerprint_key UNIQUE (fingerprint),
  CONSTRAINT app_issues_culprit_check CHECK (culprit IS NULL OR length(culprit) <= 300),
  CONSTRAINT app_issues_environment_check CHECK (environment IS NULL OR length(environment) <= 32),
  CONSTRAINT app_issues_event_count_check CHECK (event_count >= 0),
  -- Postgres: fingerprint ~ '^[a-z0-9_-]{8,64}$' (exact rewrite)
  CONSTRAINT app_issues_fingerprint_check CHECK (length(fingerprint) >= 8 AND length(fingerprint) <= 64 AND fingerprint NOT GLOB '*[^a-z0-9_-]*'),
  CONSTRAINT app_issues_first_release_check CHECK (first_release IS NULL OR length(first_release) <= 64),
  CONSTRAINT app_issues_last_release_check CHECK (last_release IS NULL OR length(last_release) <= 64),
  CONSTRAINT app_issues_level_check CHECK (level IN ('debug', 'info', 'warning', 'error', 'fatal')),
  CONSTRAINT app_issues_source_check CHECK (source IN ('web', 'edge_function', 'worker', 'schedule_engine')),
  CONSTRAINT app_issues_status_check CHECK (status IN ('open', 'resolved', 'ignored')),
  CONSTRAINT app_issues_title_check CHECK (length(title) >= 1 AND length(title) <= 300),
  CONSTRAINT app_issues_user_count_check CHECK (user_count >= 0)
) STRICT;
CREATE INDEX app_issues_status_last_seen_idx ON app_issues (status, last_seen_at DESC);

CREATE TABLE app_issue_events (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  issue_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  user_id TEXT,
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  exception_type TEXT,
  stacktrace TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(stacktrace)),
  breadcrumbs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(breadcrumbs)),
  tags TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(tags)),
  context TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(context)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT app_issue_events_pkey PRIMARY KEY (id),
  CONSTRAINT app_issue_events_issue_id_fkey FOREIGN KEY (issue_id) REFERENCES app_issues(id) ON DELETE CASCADE,
  CONSTRAINT app_issue_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT app_issue_events_event_id_key UNIQUE (event_id),
  CONSTRAINT app_issue_events_breadcrumbs_check CHECK (json_type(breadcrumbs) = 'array'),
  CONSTRAINT app_issue_events_context_check CHECK (json_type(context) = 'object'),
  -- Postgres: event_id ~ '^[0-9a-f]{32}$' (exact rewrite)
  CONSTRAINT app_issue_events_event_id_check CHECK (length(event_id) = 32 AND event_id NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT app_issue_events_exception_type_check CHECK (exception_type IS NULL OR length(exception_type) <= 120),
  CONSTRAINT app_issue_events_level_check CHECK (level IN ('debug', 'info', 'warning', 'error', 'fatal')),
  CONSTRAINT app_issue_events_message_check CHECK (length(message) >= 1 AND length(message) <= 500),
  CONSTRAINT app_issue_events_stacktrace_check CHECK (json_type(stacktrace) = 'array'),
  CONSTRAINT app_issue_events_tags_check CHECK (json_type(tags) = 'object')
) STRICT;
CREATE INDEX app_issue_events_created_idx ON app_issue_events (created_at);
CREATE INDEX app_issue_events_issue_created_idx ON app_issue_events (issue_id, created_at DESC);
CREATE INDEX app_issue_events_user_idx ON app_issue_events (user_id) WHERE user_id IS NOT NULL;

CREATE TABLE app_issue_users (
  issue_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  CONSTRAINT app_issue_users_pkey PRIMARY KEY (issue_id, user_id),
  CONSTRAINT app_issue_users_issue_id_fkey FOREIGN KEY (issue_id) REFERENCES app_issues(id) ON DELETE CASCADE,
  CONSTRAINT app_issue_users_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX app_issue_users_user_idx ON app_issue_users (user_id);

CREATE TABLE app_issue_settings (
  singleton INTEGER NOT NULL DEFAULT 1 CHECK (singleton IN (0, 1)),
  ingest_enabled INTEGER NOT NULL DEFAULT 1 CHECK (ingest_enabled IN (0, 1)),
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT app_issue_settings_pkey PRIMARY KEY (singleton),
  CONSTRAINT app_issue_settings_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT app_issue_settings_singleton_check CHECK (singleton = 1)
) STRICT;

CREATE TABLE app_issue_ingest_windows (
  window_start TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', window_start) IS window_start),
  scope TEXT NOT NULL,
  event_count INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT app_issue_ingest_windows_pkey PRIMARY KEY (window_start, scope),
  CONSTRAINT app_issue_ingest_windows_scope_check CHECK (length(scope) >= 3 AND length(scope) <= 64)
) STRICT;

CREATE TABLE bell_schedule_definitions (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  schedule_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  campus_scope TEXT NOT NULL,
  warning_time TEXT CHECK (warning_time GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND warning_time <= '24:00:00'),
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  archived_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', archived_at) IS archived_at),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT bell_schedule_definitions_pkey PRIMARY KEY (id),
  CONSTRAINT bell_schedule_definitions_created_by_fkey FOREIGN KEY (created_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT bell_schedule_definitions_schedule_key_key UNIQUE (schedule_key),
  CONSTRAINT bell_schedule_definitions_campus_scope_check CHECK (campus_scope IN ('BOTH', 'NAI', 'NASH')),
  CONSTRAINT bell_schedule_definitions_display_name_check CHECK (length(trim(display_name)) >= 2 AND length(trim(display_name)) <= 100),
  -- Postgres: schedule_key ~ '^[a-z0-9][a-z0-9_]{1,62}$' (exact rewrite)
  CONSTRAINT bell_schedule_definitions_schedule_key_check CHECK (length(schedule_key) >= 2 AND length(schedule_key) <= 63 AND schedule_key GLOB '[a-z0-9]*' AND schedule_key NOT GLOB '*[^a-z0-9_]*')
) STRICT;

CREATE TABLE bell_schedule_blocks (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  schedule_id TEXT NOT NULL,
  "position" INTEGER NOT NULL,
  block_kind TEXT NOT NULL,
  label TEXT NOT NULL,
  period_number INTEGER,
  start_time TEXT NOT NULL CHECK (start_time GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND start_time <= '24:00:00'),
  end_time TEXT NOT NULL CHECK (end_time GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND end_time <= '24:00:00'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  CONSTRAINT bell_schedule_blocks_pkey PRIMARY KEY (id),
  CONSTRAINT bell_schedule_blocks_schedule_id_fkey FOREIGN KEY (schedule_id) REFERENCES bell_schedule_definitions(id) ON DELETE CASCADE,
  CONSTRAINT bell_schedule_blocks_schedule_id_position_key UNIQUE (schedule_id, "position"),
  CONSTRAINT bell_schedule_block_time_order CHECK (start_time < end_time),
  CONSTRAINT bell_schedule_blocks_block_kind_check CHECK (block_kind IN ('class', 'non_class')),
  CONSTRAINT bell_schedule_blocks_label_check CHECK (length(trim(label)) >= 1 AND length(trim(label)) <= 80),
  CONSTRAINT bell_schedule_blocks_period_number_check CHECK (period_number >= 1 AND period_number <= 9),
  CONSTRAINT bell_schedule_blocks_position_check CHECK ("position" >= 1 AND "position" <= 30),
  CONSTRAINT bell_schedule_period_kind CHECK ((block_kind = 'class' AND period_number IS NOT NULL) OR (block_kind = 'non_class' AND period_number IS NULL))
) STRICT;
CREATE UNIQUE INDEX bell_schedule_blocks_unique_period_idx ON bell_schedule_blocks (schedule_id, period_number) WHERE period_number IS NOT NULL;

CREATE TABLE bell_schedule_sync_runs (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  trigger_type TEXT NOT NULL,
  status TEXT NOT NULL,
  actor_id TEXT,
  claimed_school_date TEXT CHECK (date(claimed_school_date) IS claimed_school_date),
  model_id TEXT,
  source_hash TEXT,
  source_section TEXT,
  raw_gemini_json TEXT CHECK (raw_gemini_json IS NULL OR json_valid(raw_gemini_json)),
  validated_extraction TEXT CHECK (validated_extraction IS NULL OR json_valid(validated_extraction)),
  evidence TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence)),
  applied_dates TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(applied_dates)),
  skipped_dates TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(skipped_dates)),
  error_message TEXT,
  timing_ms INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  completed_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', completed_at) IS completed_at),
  CONSTRAINT bell_schedule_sync_runs_pkey PRIMARY KEY (id),
  CONSTRAINT bell_schedule_sync_runs_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT bell_schedule_sync_runs_status_check CHECK (status IN ('running', 'previewed', 'succeeded', 'skipped', 'failed')),
  CONSTRAINT bell_schedule_sync_runs_timing_ms_check CHECK (timing_ms IS NULL OR (timing_ms >= 0 AND timing_ms <= 300000)),
  CONSTRAINT bell_schedule_sync_runs_trigger_type_check CHECK (trigger_type IN ('scheduled', 'manual', 'preview'))
) STRICT;
CREATE INDEX bell_schedule_sync_runs_created_idx ON bell_schedule_sync_runs (created_at DESC);
CREATE UNIQUE INDEX bell_schedule_one_scheduled_claim_per_day_idx ON bell_schedule_sync_runs (claimed_school_date) WHERE trigger_type = 'scheduled';

CREATE TABLE school_day_assignments (
  school_date TEXT NOT NULL CHECK (date(school_date) IS school_date),
  campus TEXT NOT NULL,
  day_type TEXT,
  no_school INTEGER NOT NULL DEFAULT 0 CHECK (no_school IN (0, 1)),
  schedule_id TEXT,
  source TEXT NOT NULL,
  manual_locked INTEGER NOT NULL DEFAULT 0 CHECK (manual_locked IN (0, 1)),
  evidence TEXT,
  sync_run_id TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT school_day_assignments_pkey PRIMARY KEY (school_date, campus),
  CONSTRAINT school_day_assignments_schedule_id_fkey FOREIGN KEY (schedule_id) REFERENCES bell_schedule_definitions(id),
  CONSTRAINT school_day_assignments_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT school_day_sync_run_fk FOREIGN KEY (sync_run_id) REFERENCES bell_schedule_sync_runs(id) ON DELETE SET NULL,
  CONSTRAINT school_day_assignments_campus_check CHECK (campus IN ('NAI', 'NASH')),
  CONSTRAINT school_day_assignments_day_type_check CHECK (day_type IN ('A', 'B')),
  CONSTRAINT school_day_assignments_source_check CHECK (source IN ('manual', 'ai')),
  CONSTRAINT school_day_manual_lock_source CHECK (manual_locked = 0 OR source = 'manual'),
  CONSTRAINT school_day_schedule_state CHECK ((no_school = 1 AND schedule_id IS NULL) OR (no_school = 0 AND schedule_id IS NOT NULL))
) STRICT;
CREATE INDEX school_day_assignments_date_idx ON school_day_assignments (school_date);

CREATE TABLE school_year_settings (
  singleton INTEGER NOT NULL DEFAULT 1 CHECK (singleton IN (0, 1)),
  school_year_start TEXT NOT NULL CHECK (date(school_year_start) IS school_year_start),
  semester_2_start TEXT NOT NULL CHECK (date(semester_2_start) IS semester_2_start),
  school_year_end TEXT NOT NULL CHECK (date(school_year_end) IS school_year_end),
  default_schedule_id TEXT NOT NULL,
  school_timezone TEXT NOT NULL DEFAULT 'America/New_York',
  sync_enabled INTEGER NOT NULL DEFAULT 0 CHECK (sync_enabled IN (0, 1)),
  sync_time TEXT NOT NULL DEFAULT '06:00:00' CHECK (sync_time GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND sync_time <= '24:00:00'),
  bell_schedule_document_url TEXT NOT NULL,
  newsletter_document_url TEXT NOT NULL,
  last_scheduled_claim_date TEXT CHECK (date(last_scheduled_claim_date) IS last_scheduled_claim_date),
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT school_year_settings_pkey PRIMARY KEY (singleton),
  CONSTRAINT school_year_settings_default_schedule_id_fkey FOREIGN KEY (default_schedule_id) REFERENCES bell_schedule_definitions(id),
  CONSTRAINT school_year_settings_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT school_year_date_order CHECK (school_year_start < semester_2_start AND semester_2_start <= school_year_end),
  CONSTRAINT school_year_settings_school_timezone_check CHECK (school_timezone = 'America/New_York'),
  CONSTRAINT school_year_settings_singleton_check CHECK (singleton = 1)
) STRICT;

CREATE TABLE club_prompt_settings (
  singleton INTEGER NOT NULL DEFAULT 1 CHECK (singleton IN (0, 1)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  delay_seconds INTEGER NOT NULL DEFAULT 180,
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  why_scheduleshare_enabled INTEGER NOT NULL DEFAULT 1 CHECK (why_scheduleshare_enabled IN (0, 1)),
  CONSTRAINT club_prompt_settings_pkey PRIMARY KEY (singleton),
  CONSTRAINT club_prompt_settings_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT club_prompt_settings_delay_seconds_check CHECK (delay_seconds >= 30 AND delay_seconds <= 3600),
  CONSTRAINT club_prompt_settings_singleton_check CHECK (singleton = 1)
) STRICT;

CREATE TABLE homepage_layout_settings (
  singleton INTEGER NOT NULL DEFAULT 1 CHECK (singleton IN (0, 1)),
  layout TEXT NOT NULL DEFAULT 'balanced',
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT homepage_layout_settings_pkey PRIMARY KEY (singleton),
  CONSTRAINT homepage_layout_settings_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT homepage_layout_settings_layout_check CHECK (layout IN ('balanced', 'bell_schedule')),
  CONSTRAINT homepage_layout_settings_singleton_check CHECK (singleton = 1)
) STRICT;

CREATE TABLE homepage_statistic_settings (
  singleton INTEGER NOT NULL DEFAULT 1 CHECK (singleton IN (0, 1)),
  shown INTEGER NOT NULL DEFAULT 0 CHECK (shown IN (0, 1)),
  statistic_key TEXT NOT NULL DEFAULT 'students_joined',
  minimum_value INTEGER NOT NULL DEFAULT 25,
  activity_scope TEXT NOT NULL DEFAULT 'total',
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT homepage_statistic_settings_pkey PRIMARY KEY (singleton),
  CONSTRAINT homepage_statistic_settings_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT homepage_statistic_settings_activity_scope_check CHECK (activity_scope IN ('total', 'recent')),
  CONSTRAINT homepage_statistic_settings_minimum_value_check CHECK (minimum_value >= 0 AND minimum_value <= 1000000000),
  CONSTRAINT homepage_statistic_settings_singleton_check CHECK (singleton = 1),
  CONSTRAINT homepage_statistic_settings_statistic_key_check CHECK (statistic_key IN ('students_joined', 'schedules_uploaded', 'class_connections'))
) STRICT;
CREATE INDEX homepage_statistic_settings_updated_by_idx ON homepage_statistic_settings (updated_by);

CREATE TABLE schedule_import_models (
  model_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  supports_image_input INTEGER NOT NULL DEFAULT 0 CHECK (supports_image_input IN (0, 1)),
  supports_structured_output INTEGER NOT NULL DEFAULT 0 CHECK (supports_structured_output IN (0, 1)),
  supported_thinking_levels TEXT NOT NULL CHECK (json_valid(supported_thinking_levels)),
  max_output_tokens INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  CONSTRAINT schedule_import_models_pkey PRIMARY KEY (model_id),
  CONSTRAINT schedule_import_models_display_name_check CHECK (length(display_name) >= 2 AND length(display_name) <= 100),
  CONSTRAINT schedule_import_models_max_output_tokens_check CHECK (max_output_tokens >= 256 AND max_output_tokens <= 65536),
  -- Postgres: model_id ~ '^gemini-[a-z0-9.-]+$' (exact rewrite)
  CONSTRAINT schedule_import_models_model_id_check CHECK (model_id GLOB 'gemini-?*' AND substr(model_id, 8) NOT GLOB '*[^a-z0-9.-]*'),
  -- Postgres: cardinality(x) > 0 AND x <@ ARRAY['minimal','low','medium','high'].
  -- Only the non-empty-array half is expressible here; the element-membership
  -- half is TypeScript-enforced (see SCHEMA_NOTES.md).
  CONSTRAINT schedule_import_models_supported_thinking_levels_check CHECK (json_type(supported_thinking_levels) = 'array' AND json_array_length(supported_thinking_levels) > 0)
) STRICT;

CREATE TABLE schedule_import_settings (
  singleton INTEGER NOT NULL DEFAULT 1 CHECK (singleton IN (0, 1)),
  active_model_id TEXT NOT NULL,
  thinking_level TEXT NOT NULL,
  output_token_limit INTEGER NOT NULL,
  rate_limit_max INTEGER NOT NULL,
  rate_limit_window_seconds INTEGER NOT NULL,
  diagnostic_retention_seconds INTEGER NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  progress_bar_duration_ms INTEGER NOT NULL DEFAULT 6500,
  retry_incomplete_results INTEGER NOT NULL DEFAULT 1 CHECK (retry_incomplete_results IN (0, 1)),
  CONSTRAINT schedule_import_settings_pkey PRIMARY KEY (singleton),
  CONSTRAINT schedule_import_settings_active_model_id_fkey FOREIGN KEY (active_model_id) REFERENCES schedule_import_models(model_id),
  CONSTRAINT schedule_import_settings_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT schedule_import_settings_diagnostic_retention_seconds_check CHECK (diagnostic_retention_seconds >= 300 AND diagnostic_retention_seconds <= 86400),
  CONSTRAINT schedule_import_settings_output_token_limit_check CHECK (output_token_limit >= 256 AND output_token_limit <= 8192),
  CONSTRAINT schedule_import_settings_progress_bar_duration_ms_check CHECK (progress_bar_duration_ms >= 1000 AND progress_bar_duration_ms <= 30000),
  CONSTRAINT schedule_import_settings_rate_limit_max_check CHECK (rate_limit_max >= 1 AND rate_limit_max <= 100),
  CONSTRAINT schedule_import_settings_rate_limit_window_seconds_check CHECK (rate_limit_window_seconds >= 60 AND rate_limit_window_seconds <= 86400),
  CONSTRAINT schedule_import_settings_singleton_check CHECK (singleton = 1),
  CONSTRAINT schedule_import_settings_thinking_level_check CHECK (thinking_level IN ('minimal', 'low', 'medium', 'high'))
) STRICT;
CREATE INDEX schedule_import_settings_active_model_id_idx ON schedule_import_settings (active_model_id);
CREATE INDEX schedule_import_settings_updated_by_idx ON schedule_import_settings (updated_by);

CREATE TABLE schedule_import_diagnostic_logs (
  id TEXT NOT NULL DEFAULT (lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)),2), substr('89ab', 1 + (abs(random()) % 4), 1), substr(hex(randomblob(2)),2), hex(randomblob(6))))),
  administrator_id TEXT NOT NULL,
  status TEXT NOT NULL,
  model_id TEXT NOT NULL,
  thinking_level TEXT NOT NULL,
  output_token_limit INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  raw_output TEXT,
  parsed_output TEXT CHECK (parsed_output IS NULL OR json_valid(parsed_output)),
  validation_errors TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(validation_errors)),
  provider_error TEXT CHECK (provider_error IS NULL OR json_valid(provider_error)),
  timing_ms INTEGER NOT NULL,
  image_metadata TEXT NOT NULL CHECK (json_valid(image_metadata)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  expires_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  CONSTRAINT schedule_import_diagnostic_logs_pkey PRIMARY KEY (id),
  CONSTRAINT schedule_import_diagnostic_logs_administrator_id_fkey FOREIGN KEY (administrator_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT schedule_import_diagnostic_logs_model_id_fkey FOREIGN KEY (model_id) REFERENCES schedule_import_models(model_id),
  CONSTRAINT schedule_import_diagnostic_logs_image_metadata_check CHECK (json_type(image_metadata) = 'array'),
  CONSTRAINT schedule_import_diagnostic_logs_output_token_limit_check CHECK (output_token_limit >= 256 AND output_token_limit <= 8192),
  CONSTRAINT schedule_import_diagnostic_logs_prompt_check CHECK (length(prompt) >= 1 AND length(prompt) <= 20000),
  CONSTRAINT schedule_import_diagnostic_logs_raw_output_check CHECK (raw_output IS NULL OR length(raw_output) <= 200000),
  CONSTRAINT schedule_import_diagnostic_logs_status_check CHECK (status IN ('success', 'validation_error', 'provider_error')),
  CONSTRAINT schedule_import_diagnostic_logs_thinking_level_check CHECK (thinking_level IN ('minimal', 'low', 'medium', 'high')),
  CONSTRAINT schedule_import_diagnostic_logs_timing_ms_check CHECK (timing_ms >= 0),
  CONSTRAINT schedule_import_diagnostic_logs_validation_errors_check CHECK (json_type(validation_errors) = 'array')
) STRICT;
CREATE INDEX schedule_import_diagnostic_logs_administrator_id_idx ON schedule_import_diagnostic_logs (administrator_id);
CREATE INDEX schedule_import_diagnostic_logs_expiry_idx ON schedule_import_diagnostic_logs (expires_at);
CREATE INDEX schedule_import_diagnostic_logs_model_id_idx ON schedule_import_diagnostic_logs (model_id);

CREATE TABLE schedule_import_rate_limits (
  user_id TEXT NOT NULL,
  window_started_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', window_started_at) IS window_started_at),
  request_count INTEGER NOT NULL,
  expires_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  CONSTRAINT schedule_import_rate_limits_pkey PRIMARY KEY (user_id, window_started_at),
  CONSTRAINT schedule_import_rate_limits_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT schedule_import_rate_limits_request_count_check CHECK (request_count > 0)
) STRICT;
CREATE INDEX schedule_import_rate_limits_expiry_idx ON schedule_import_rate_limits (expires_at);

CREATE TABLE schedule_import_guest_rate_limits (
  guest_key TEXT NOT NULL,
  window_started_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', window_started_at) IS window_started_at),
  request_count INTEGER NOT NULL,
  expires_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  CONSTRAINT schedule_import_guest_rate_limits_pkey PRIMARY KEY (guest_key, window_started_at),
  -- Postgres: guest_key ~ '^[0-9a-f]{64}$' (exact rewrite)
  CONSTRAINT schedule_import_guest_rate_limits_guest_key_check CHECK (length(guest_key) = 64 AND guest_key NOT GLOB '*[^0-9a-f]*'),
  CONSTRAINT schedule_import_guest_rate_limits_request_count_check CHECK (request_count > 0)
) STRICT;
CREATE INDEX schedule_import_guest_rate_limits_expiry_idx ON schedule_import_guest_rate_limits (expires_at);

`
