import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE g3_desk_generation_fence (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      environment_id TEXT,
      project_id TEXT,
      active_thread_id TEXT,
      desk_generation INTEGER NOT NULL CHECK (typeof(desk_generation) = 'integer'),
      previous_thread_id TEXT,
      previous_generation INTEGER,
      rotated_at TEXT,
      last_idempotency_key TEXT,
      updated_at TEXT NOT NULL,
      CHECK (
        (desk_generation = 0
          AND environment_id IS NULL AND project_id IS NULL AND active_thread_id IS NULL
          AND previous_thread_id IS NULL AND previous_generation IS NULL AND rotated_at IS NULL
          AND last_idempotency_key IS NULL)
        OR
        (desk_generation = 1
          AND environment_id IS NOT NULL AND project_id IS NOT NULL AND active_thread_id IS NOT NULL
          AND previous_thread_id IS NULL AND previous_generation IS NULL AND rotated_at IS NULL
          AND last_idempotency_key IS NOT NULL AND length(last_idempotency_key) > 0)
        OR
        (desk_generation >= 2
          AND desk_generation <= 9007199254740991
          AND environment_id IS NOT NULL AND project_id IS NOT NULL AND active_thread_id IS NOT NULL
          AND previous_thread_id IS NOT NULL AND previous_generation IS NOT NULL
          AND previous_thread_id <> active_thread_id
          AND previous_generation = desk_generation - 1
          AND rotated_at IS NOT NULL
          AND last_idempotency_key IS NOT NULL AND length(last_idempotency_key) > 0)
      )
    )
  `;
  yield* sql`
    INSERT INTO g3_desk_generation_fence (
      id, environment_id, project_id, active_thread_id, desk_generation,
      previous_thread_id, previous_generation, rotated_at, last_idempotency_key, updated_at
    ) VALUES (1, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  `;
  yield* sql`
    CREATE TABLE g3_desk_retired_threads (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE g3_native_request_reservations_v009 (
      environment_id TEXT NOT NULL,
      reservation_id TEXT NOT NULL,
      invocation_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      driver TEXT NOT NULL CHECK (driver IN ('codex', 'claudeAgent', 'antigravity')),
      creation_response_mode TEXT NOT NULL CHECK (creation_response_mode IN ('message', 'live')),
      expires_at INTEGER NOT NULL,
      provider_turn_id TEXT NOT NULL,
      native_request_id TEXT NOT NULL,
      request_id TEXT NOT NULL UNIQUE,
      creation_sequence INTEGER NOT NULL UNIQUE,
      creation_digest TEXT NOT NULL,
      PRIMARY KEY (environment_id, reservation_id),
      UNIQUE (environment_id, invocation_id),
      UNIQUE (environment_id, provider_turn_id, native_request_id)
    )
  `;
  yield* sql`
    INSERT INTO g3_native_request_reservations_v009 (
      environment_id, reservation_id, invocation_id, scope_key,
      driver, creation_response_mode, expires_at, provider_turn_id,
      native_request_id, request_id, creation_sequence, creation_digest
    )
    SELECT
      environment_id, reservation_id, invocation_id, scope_key,
      'codex', 'message', expires_at, provider_turn_id,
      native_request_id, request_id, creation_sequence, creation_digest
    FROM g3_native_request_reservations
  `;
  yield* sql`
    DROP TABLE g3_native_request_reservations
  `;
  yield* sql`
    ALTER TABLE g3_native_request_reservations_v009 RENAME TO g3_native_request_reservations
  `;
  yield* sql`
    CREATE TABLE g3_desk_reservation_grants (
      environment_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      server_instance_id TEXT NOT NULL,
      reservation_id TEXT NOT NULL,
      handoff_key TEXT NOT NULL,
      invocation_id TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('create', 'lookup')),
      card_kind TEXT NOT NULL CHECK (card_kind IN ('user_input', 'relayed_question', 'secret_request')),
      project_id TEXT NOT NULL,
      item_id TEXT NOT NULL CHECK (length(item_id) > 0),
      pm_thread_id TEXT NOT NULL,
      owner_generation TEXT NOT NULL,
      desk_thread_id TEXT NOT NULL,
      desk_generation INTEGER NOT NULL CHECK (desk_generation >= 1 AND desk_generation <= 9007199254740991),
      driver TEXT CHECK (driver IS NULL OR driver IN ('codex', 'claudeAgent', 'antigravity')),
      response_capability TEXT CHECK (response_capability IS NULL OR response_capability IN ('message', 'live')),
      run_id TEXT,
      provider_turn_id TEXT,
      native_request_id TEXT,
      envelope_sha256 TEXT NOT NULL,
      envelope_json TEXT,
      credential_sha256 TEXT NOT NULL,
      issued_at_ms INTEGER NOT NULL,
      grant_expires_at_ms INTEGER NOT NULL,
      reservation_expires_at_ms INTEGER NOT NULL,
      consumed_at_ms INTEGER,
      consumed_by_sequence INTEGER,
      revoked_at_ms INTEGER,
      revoke_reason TEXT,
      orphan_reconciled_at_ms INTEGER,
      terminal_state TEXT,
      tombstoned_at_ms INTEGER,
      retention_until_ms INTEGER NOT NULL,
      PRIMARY KEY (environment_id, grant_id),
      UNIQUE (environment_id, credential_sha256),
      CHECK (reservation_id = handoff_key),
      CHECK (grant_expires_at_ms > issued_at_ms AND grant_expires_at_ms <= issued_at_ms + 60000),
      CHECK (operation = 'lookup' OR grant_expires_at_ms <= reservation_expires_at_ms),
      CHECK (retention_until_ms >= grant_expires_at_ms),
      CHECK (NOT (consumed_at_ms IS NOT NULL AND revoked_at_ms IS NOT NULL)),
      CHECK (
        (revoked_at_ms IS NULL AND revoke_reason IS NULL)
        OR (revoked_at_ms IS NOT NULL AND revoke_reason IS NOT NULL AND length(revoke_reason) > 0)
      ),
      CHECK (
        orphan_reconciled_at_ms IS NULL
        OR (operation = 'create' AND consumed_at_ms IS NULL
            AND (revoked_at_ms IS NOT NULL OR orphan_reconciled_at_ms >= grant_expires_at_ms))
      ),
      CHECK (
        (operation = 'create' AND tombstoned_at_ms IS NULL AND terminal_state IS NULL AND envelope_json IS NOT NULL)
        OR (operation = 'create' AND consumed_at_ms IS NOT NULL AND tombstoned_at_ms IS NOT NULL AND envelope_json IS NULL AND terminal_state IS NOT NULL AND length(terminal_state) > 0)
        OR (operation = 'lookup' AND tombstoned_at_ms IS NULL AND terminal_state IS NULL AND envelope_json IS NULL)
      ),
      CHECK (
        (card_kind = 'user_input' AND driver IS NOT NULL AND response_capability IS NOT NULL)
        OR (card_kind <> 'user_input' AND driver IS NULL AND response_capability IS NULL AND run_id IS NULL AND provider_turn_id IS NULL AND native_request_id IS NULL)
      ),
      CHECK (
        (run_id IS NULL AND provider_turn_id IS NULL AND native_request_id IS NULL)
        OR (run_id IS NOT NULL AND provider_turn_id IS NOT NULL AND native_request_id IS NOT NULL)
      )
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_g3_desk_reservation_grants_create_inv
      ON g3_desk_reservation_grants (environment_id, reservation_id, invocation_id)
      WHERE operation = 'create'
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_g3_desk_reservation_grants_active_create
      ON g3_desk_reservation_grants (environment_id, reservation_id)
      WHERE operation = 'create' AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_g3_desk_reservation_grants_active_native_request
      ON g3_desk_reservation_grants (environment_id, provider_turn_id, native_request_id)
      WHERE operation = 'create' AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL
        AND provider_turn_id IS NOT NULL AND native_request_id IS NOT NULL
  `;
  yield* sql`
    CREATE UNIQUE INDEX idx_g3_desk_reservation_grants_committed_create
      ON g3_desk_reservation_grants (environment_id, reservation_id)
      WHERE operation = 'create' AND consumed_at_ms IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX idx_g3_desk_reservation_grants_lookup
      ON g3_desk_reservation_grants (environment_id, reservation_id, operation, consumed_at_ms)
  `;
  yield* sql`
    CREATE INDEX idx_g3_desk_reservation_grants_rotation
      ON g3_desk_reservation_grants (environment_id, operation, desk_generation)
      WHERE consumed_at_ms IS NULL AND revoked_at_ms IS NULL
  `;
  yield* sql`
    CREATE INDEX idx_g3_desk_reservation_grants_orphan_reconcile
      ON g3_desk_reservation_grants (environment_id, grant_expires_at_ms, revoked_at_ms)
      WHERE operation = 'create' AND consumed_at_ms IS NULL AND orphan_reconciled_at_ms IS NULL
  `;
  yield* sql`
    CREATE INDEX idx_g3_desk_reservation_grants_retention
      ON g3_desk_reservation_grants (retention_until_ms, operation, consumed_at_ms)
  `;
  yield* sql`
    CREATE TABLE g3_desk_orphan_keys (
      environment_id TEXT NOT NULL,
      reservation_id TEXT NOT NULL,
      project_id TEXT NOT NULL CHECK (length(project_id) > 0),
      item_id TEXT NOT NULL CHECK (length(item_id) > 0),
      disposition TEXT NOT NULL CHECK (
        disposition IN ('reconciled', 'pending_removed_project_maintenance', 'pending_ordinary_reconciliation')
      ),
      recorded_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (environment_id, reservation_id),
      CHECK (updated_at_ms >= recorded_at_ms)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX idx_g3_desk_orphan_keys_disposition
      ON g3_desk_orphan_keys (environment_id, disposition, project_id, item_id)
  `;
  yield* sql`
    CREATE TABLE g3_project_secret_cutover_fence (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('legacy_open', 'draining', 'cutover_active')),
      fence_generation INTEGER NOT NULL DEFAULT 0 CHECK (fence_generation >= 0),
      fenced_at TEXT,
      fenced_by TEXT,
      activated_at TEXT,
      rolled_back_at TEXT,
      rolled_back_reason TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, project_id)
    )
  `;
  yield* sql`
    CREATE TABLE g3_secret_handoffs (
      environment_id TEXT NOT NULL,
      handoff_key TEXT NOT NULL,
      project_id TEXT NOT NULL,
      owner_pm_thread_id TEXT NOT NULL,
      owner_generation TEXT NOT NULL,
      consumer_thread_id TEXT NOT NULL,
      delivery TEXT NOT NULL CHECK (delivery IN ('secretRef', 'file')),
      secret_refs_json TEXT,
      file_binding_json TEXT,
      state TEXT NOT NULL CHECK (state IN ('ready', 'claimed', 'consumed', 'purged', 'expired')),
      claimed_at TEXT,
      consumed_at TEXT,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, handoff_key)
    )
  `;
  yield* sql`
    CREATE INDEX idx_g3_secret_handoffs_consumer
      ON g3_secret_handoffs (environment_id, consumer_thread_id, state)
  `;
  yield* sql`
    CREATE TABLE g3_desk_card_relays (
      environment_id TEXT NOT NULL,
      handoff_key TEXT NOT NULL,
      project_id TEXT NOT NULL,
      item_id TEXT NOT NULL CHECK (length(item_id) > 0),
      pm_thread_id TEXT NOT NULL,
      owner_generation TEXT NOT NULL,
      consumer_thread_id TEXT,
      card_kind TEXT NOT NULL CHECK (card_kind IN ('user_input', 'relayed_question', 'secret_request', 'approval')),
      origin_id TEXT NOT NULL,
      origin_revision INTEGER NOT NULL,
      provider_turn_id TEXT,
      native_request_id TEXT,
      callback_request_id TEXT,
      answer_delivery_mode TEXT CHECK (answer_delivery_mode IN ('live', 'message', 'relayed_question', 'secret_handoff')),
      answer_request_id TEXT UNIQUE,
      native_item_id TEXT,
      desk_thread_id TEXT NOT NULL,
      desk_generation INTEGER NOT NULL CHECK (desk_generation BETWEEN 1 AND 9007199254740991),
      desk_surface_generation INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL CHECK (state IN (
        'reserved', 'attached_to_desk', 'needs_resurface', 'answer_committed', 'dispatched',
        'uncertain', 'delivery_failed', 'rollback_draining', 'cancelled_for_option_a', 'option_a_active',
        'acknowledged', 'declined', 'expired', 'cancelled', 'orphaned'
      )),
      fallback_deadline_at INTEGER NOT NULL,
      settlement_deadline_at INTEGER,
      option_a_turn_item_id TEXT,
      option_a_cancelled_at TEXT,
      resurface_requested_at TEXT,
      fallback_enqueued_at TEXT,
      fallback_delivered_at TEXT,
      client_acked_at TEXT,
      client_ack_session_id TEXT,
      answer_command_id TEXT UNIQUE,
      answer_digest TEXT,
      destination_receipt_json TEXT,
      answer_provenance_json TEXT,
      cancel_reason TEXT,
      expires_at TEXT,
      expires_at_ms INTEGER,
      digest_closed_at TEXT,
      closure_block_reason TEXT,
      closure_next_retry_at_ms INTEGER,
      closure_retry_delay_ms INTEGER,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, handoff_key),
      UNIQUE (environment_id, pm_thread_id, card_kind, origin_id)
    )
  `;
  yield* sql`
    CREATE INDEX idx_g3_desk_card_relays_fallback
      ON g3_desk_card_relays (state, client_acked_at, fallback_deadline_at)
  `;
  yield* sql`
    CREATE INDEX idx_g3_desk_card_relays_closure
      ON g3_desk_card_relays (environment_id, closure_next_retry_at_ms, updated_at)
      WHERE digest_closed_at IS NULL AND state IN ('acknowledged', 'declined', 'expired', 'cancelled', 'orphaned')
  `;
  yield* sql`
    CREATE TABLE g3_desk_card_delivery_acks (
      environment_id TEXT NOT NULL,
      handoff_key TEXT NOT NULL,
      desk_surface_generation INTEGER NOT NULL,
      client_session_id TEXT NOT NULL,
      acked_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, handoff_key, desk_surface_generation)
    )
  `;
  yield* sql`
    CREATE TABLE g3_desk_fallback_outbox (
      environment_id TEXT NOT NULL,
      handoff_key TEXT NOT NULL,
      desk_surface_generation INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'cancelled')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      last_error TEXT,
      PRIMARY KEY (environment_id, handoff_key, desk_surface_generation)
    )
  `;
  yield* sql`
    CREATE TABLE g3_desk_orphan_closure (
      environment_id TEXT NOT NULL,
      reservation_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      closure_block_reason TEXT NOT NULL,
      closure_next_retry_at_ms INTEGER,
      closure_retry_delay_ms INTEGER,
      PRIMARY KEY (environment_id, reservation_id)
    )
  `;
});
