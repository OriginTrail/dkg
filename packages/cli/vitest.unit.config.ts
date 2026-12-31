import { defineConfig } from 'vitest/config';
import { hardhatTestEnvironment } from '../../scripts/lib/hardhat-test-env.mjs';

const runsDaemonHttpBehavior = process.argv.some((arg) =>
  arg.includes('daemon-http-behavior-extra.test.ts'),
);

const hardhatEnv = runsDaemonHttpBehavior ? hardhatTestEnvironment() : undefined;

export default defineConfig({
  test: {
    include: runsDaemonHttpBehavior
      ? ['test/daemon-http-behavior-extra.test.ts']
      : [
          'test/semantic-runtime-program-page.test.ts',
          'test/semantic-runtime-graph-configuration-limits.test.ts',
          'test/async-share-bound-recovery.test.ts',
          'test/async-share-completion-lock.test.ts',
          'test/write-preflight-diagnostics.test.ts',
          'test/durable-synchronous-share*.test.ts',
          'test/durable-share-snapshot-writes.test.ts',
          'test/share-missing-recipient-key.test.ts',
          'test/durable-private-payload-recovery.test.ts',
          'test/durable-gossip-signer-lookup.test.ts',
          'test/durable-share-preparation-race.test.ts',
          'test/durable-inventory-worker.test.ts',
          'test/durable-superseded-vm-ownership.test.ts',
          'test/durable-unregistered-author-process.test.ts',
          'test/promote-route-not-persisted.test.ts',
          'test/public-snapshot-job.test.ts',
          'test/public-checkpoint-job.test.ts',
          'test/public-checkpoint-config.test.ts',
          'test/daemon-api-exposure-warning.test.ts',
          'test/snapshot-job-isolation.test.ts',
          'test/sync-checkpoint-command.test.ts',
          'test/core-chain-cache-config.test.ts',
          'test/mcp-claude-relocated.test.ts',
          'test/mcp-uninstall-command.test.ts',
          'test/mcp-uninstall.test.ts',
          'test/mcp-setup.test.ts',
          'test/mcp-config-document.test.ts',
          'test/mcp-launch-command.test.ts',
          'test/mcp-physical-config.test.ts',
          'test/mcp-config-metadata.test.ts',
          'test/rdf-parser.test.ts',
          'test/api-client.test.ts',
          'test/api-client-authority-retry.test.ts',
          'test/context-graph-read-model.test.ts',
          'test/finalized-publish-options.test.ts',
          'test/confirmed-catalog-obligation-response.test.ts',
          'test/messenger-outbox-memory.test.ts',
          'test/live-daemon-isolation.test.ts',
          'test/async-vm-publish-registration.test.ts',
          'test/catalog-publication-admission-route.test.ts',
          // #2892 — real in-memory queue and supervisor; no chain or daemon process.
          'test/async-promote-supervisor-bookkeeping.test.ts',
          'test/promote-queue-config.test.ts',
          // OT-RFC-73 P10b — queue retention wiring: config, the one timer, the daemon-only start, the share sweep over the queue's own store object, the usage line.
          'test/retention-config.test.ts',
          'test/retention-timer.test.ts',
          'test/retention-sweeps.test.ts',
          'test/retention-share-sweep.test.ts',
          // OT-RFC-73 P11 — the publisher sweep over the daemon admission instance's own store object and claim transaction, with real publisher rows.
          'test/retention-publisher-sweep.test.ts',
          'test/retention-runtime-scope.test.ts',
          'test/daemon-queue-retention-live.test.ts',
          'test/async-admission-usage-retention.test.ts',
          // #1828 — durable-admission recovery lookup route (pure handler, no hardhat).
          'test/publisher-job-by-intent-route.test.ts',
          'test/publisher-job-failure-routes.test.ts',
          'test/publisher-journal-route.test.ts',
          'test/publisher-clear-job-route.test.ts',
          'test/clear-job-cli.test.ts',
          // GH#2270 follow-up — who may force-clear a job whose transaction may still land.
          // A pure route-handler test, no hardhat, so it belongs in this lane.
          'test/publisher-clear-job-override-authz.test.ts',
          // #1890 — shared request-body boundary for the four publisher admin
          // POST routes (pure handler, no hardhat). Belongs in the fast lane
          // alongside its clear-job sibling above.
          'test/publisher-admin-body-boundary.test.ts',
          'test/publisher-live-control.test.ts',
          'test/publisher-live-control-route.test.ts',
          // #1828 — daemon-boot intent-index backfill wiring (fail-open contract).
          'test/vm-publish-intent-backfill.test.ts',
          'test/agent-connect-routes.test.ts',
          'test/agent-chat-update-term-validation.test.ts',
          'test/messages-peer-filter-route.test.ts',
          'test/preferred-relays.test.ts',
          'test/lan-addresses.test.ts',
          'test/reconcile-503-mapping.test.ts',
          'test/sealed-create-retry-route.test.ts',
          // Mock-chain live daemon running scripts/lib/manifest.mjs; no Hardhat.
          'test/import-manifest-live.test.ts',
          // Mock-chain live daemon with the MCP, OpenClaw and Hermes clients; no Hardhat.
          'test/client-contract-live.test.ts',
          'test/config.test.ts',
          'test/config-written-whole.test.ts',
          'test/semantic-runtime.test.ts',
          'test/semantic-runtime-inbox.test.ts',
          'test/semantic-runtime-bound-inbox.test.ts',
          'test/semantic-runtime-query-adapter.test.ts',
          'test/semantic-runtime-query-pins.test.ts',
          'test/semantic-runtime-program-policy.test.ts',
          'test/semantic-runtime-program-bindings.test.ts',
          'test/semantic-runtime-graph-configuration-limits.test.ts',
          'test/semantic-runtime-execution-output.test.ts',
          'test/local-private-first-write.test.ts',
          'test/write-preflight-resilience.test.ts',
          'test/semantic-runtime-asset-program.test.ts',
          'test/semantic-runtime-receipt-lifecycle.test.ts',
          'test/semantic-runtime-native-assets.test.ts',
          'test/semantic-runtime-sparql-adapter.test.ts',
          'test/semantic-runtime-configuration-api.test.ts',
          'test/semantic-runtime-binding-pin.test.ts',
          'test/semantic-runtime-studio-authority.test.ts',
          'test/semantic-runtime-n8n-authority.test.ts',
          'test/semantic-runtime-n8n-recovery.test.ts',
          'test/semantic-runtime-routes.test.ts',
          'test/semantic-runtime-safe-llm-adapter.test.ts',
          'test/semantic-runtime-local-llm-adapter.test.ts',
          'test/semantic-runtime-n8n-adapter.test.ts',
          'test/semantic-runtime-n8n-native.test.ts',
          'test/semantic-runtime-n8n-wire.test.ts',
          'test/semantic-runtime-n8n-fingerprint.test.ts',
          'test/semantic-runtime-remote-execute-adapter.test.ts',
          'test/daemon-log-rotation.test.ts',
          'test/daemon-log-rotation-io.test.ts',
          'test/status-route-rpc.test.ts',
          'test/status-small-routes.test.ts',
          // Pure: in-process status route and a chain adapter over scripted endpoints.
          'test/status-chain-rpc.test.ts',
          // Pure: in-process balances route over a scripted endpoint and a refused port.
          'test/wallet-balances-route-rpc.test.ts',
          'test/backpressure-route.test.ts',
          'test/notifications-route-bounded.test.ts',
      'test/status-route-store-quads.test.ts',
      'test/store-reachability.test.ts',
      'test/query-route-lifecycle.test.ts',
      'test/query-internal-limit-route.test.ts',
      'test/bounded-query.test.ts',
      'test/query-route-unheld-context-graph.test.ts',
      'test/entity-search.test.ts',
      'test/query-catalog-profile-route.test.ts',
      // The catalog filter of the query-catalog read on a real store.
      'test/query-catalog-filter.test.ts',
          'test/context-graph-route-read-authority.test.ts',
          'test/knowledge-assets-local-curator-read.test.ts',
          'test/agent-drafts-and-files.test.ts',
      'test/publisher-jobs-graph-inventory.test.ts',
          'test/genui-read-authority.test.ts',
      'test/store-unavailable-response.test.ts',
          'test/status-command-store.test.ts',
          // Local-LLM command parsing/session controls are pure and never spawn
          // MCP or llama.cpp in this fast lane.
          'test/llm-command.test.ts',
          'test/daemon-local-llm-route.test.ts',
          'test/daemon-local-llm-service.test.ts',
          'test/local-llm-runtime-factory.test.ts',
          'test/memory-graph-events.test.ts',
          // Read-authority gate on POST /api/memory/search — a pure route-handler
          // test (fake req/res, stubbed agent + vector store), no hardhat.
          'test/memory-search-read-authority.test.ts',
          // Guarded per-view fan-out on the same route (pure handler).
          'test/memory-search-guarded-query-path.test.ts',
          'test/memory-turn-route.test.ts',
          'test/memory-turn-lifecycle.test.ts',
          'test/chat-turn-persistence-session-recovery.test.ts',
          'test/trust-endpoint-validation.test.ts',
          'test/daemon/plugin-loader.test.ts',
          'test/daemon/routes/plugins.test.ts',
          'test/daemon-pca-routes.test.ts',
          'test/knowledge-assets-error-mapping.test.ts',
          'test/share-job-retirement.test.ts',
          'test/knowledge-assets-publish-authority-route.test.ts',
          'test/promote-admission-route.test.ts',
          'test/async-share-control-busy-admission.test.ts',
          'test/daemon-identity-wallet-routes.test.ts',
          // The dashboard shell carries the operator token only for trusted
          // local requests (loopback socket and loopback Host). Pure helpers
          // plus a real HTTP server; no hardhat.
          'test/daemon-ui-token-delivery.test.ts',
          // Node-wide routes accept only node-admin callers. Pure route
          // handlers plus one live daemon on the mock chain; no hardhat.
          'test/node-admin-scope-routes.test.ts',
          'test/peer-info-command.test.ts',
          'test/daemon-operator-scope-live.test.ts',
          // Operator-only CPU profile: route, recorder and command with a fake
          // inspector session; real profiles in a child process and in one
          // live daemon on the mock chain.
          'test/cpu-profile.test.ts',
          'test/cpu-profile-command.test.ts',
          'test/cpu-profile-real.test.ts',
          'test/cpu-profile-live.test.ts',
          // A node whose home lies on a small file system that fills up: one live
          // daemon on the mock chain. Linux only, mounts a tmpfs with sudo.
          'test/full-disk-live.test.ts',
          // The HTTP API's limit settings (corsOrigins, rateLimit, maxInFlightRequests,
          // maxConnections) on live daemons on the mock chain. Waits out one rate window.
          'test/api-limits-live.test.ts',
          // Node-admin read-graph commands: routes on a real read-graph layer, command and client.
          'test/read-graphs-route.test.ts',
          'test/daemon-read-graph-rollback-wiring.test.ts',
          'test/start-read-graph-rollback-wiring.test.ts',
          'test/read-graphs-command.test.ts',
          'test/private-access-route.test.ts',
          // R8 — #1085 /register policy-matrix route tests, extracted from
          // daemon-http-behavior-extra so they run here (pure route handler,
          // no hardhat/daemon spawn) instead of the daemon-http lane.
          'test/daemon-context-graph-register.test.ts',
          // Private-CG bootstrap readiness: clean-empty responses are only
          // terminal when authoritative metadata has been confirmed.
          'test/context-graph-subscribe-readiness.test.ts',
          'test/approved-member-empty-graph-first-write.test.ts',
          'test/context-graph-empty-vm-readiness.test.ts',
          'test/context-graph-empty-vm-repeat.test.ts',
      'test/context-graph-settlement-coordinator.test.ts',
          'test/context-graph-subscribe-empty-vm.test.ts',
          // A public graph its subscribe job left unproven gets the job again
          // (#3207). The real catch-up worker behind a fake thread; no hardhat.
          'test/context-graph-readiness-repeat.test.ts',
          // So does a registered public graph whose job ran before its RFC-64
          // authority was accepted (#3281). Same worker and fake thread.
          'test/context-graph-readiness-repeat-authority.test.ts',
          // A member that already holds the graph is proven synced by a
          // catch-up that finds nothing missing (#3296). Same worker and fake thread.
          'test/context-graph-held-content-readiness.test.ts',
          // A persisted subscription restored unsynced gets a catch-up job
          // (#3251). Agent double and stub runner; no hardhat.
          'test/context-graph-activation-catchup.test.ts',
          'test/context-graph-activation-committed.test.ts',
          'test/synced-graph-missing-definition.test.ts',
      'test/context-graph-activation-provisional.test.ts',
          // A write into a graph this node is still catching up waits for the
          // catch-up, bounded; a restarted owner's first write into its own
          // registered graph goes through. Same worker and fake thread.
          'test/context-graph-write-readiness.test.ts',
          'test/context-graph-owner-write-after-restart.test.ts',
          'test/context-graph-write-readiness-shutdown.test.ts',
          'test/write-answer-deadline-request.test.ts',
          'test/undescribed-graph-first-write.test.ts',
          'test/context-graph-authority-attribution.test.ts',
          'test/context-graph-catchup-readiness.test.ts',
          // Subscribing by an on-chain name hash (Base #33): route, catch-up
          // text and the public status summary. Pure handler, no hardhat.
          'test/context-graph-name-hash-subscribe-route.test.ts',
          'test/context-graph-name-adoption-crash.test.ts',
          // Full commit /api/status reports without build-info: git in a
          // source checkout, else <DKG home>/.current-commit. Mocked git.
          'test/current-commit-full.test.ts',
          // Catch-up status by a resolved name hash: who sees the job. Real
          // agent and mock chain, no hardhat.
          'test/context-graph-name-hash-catchup-status.test.ts',
          // Subscribing by on-chain numeric id (`dkg subscribe 32` / `#32`):
          // the real route over a real agent and a mock chain. No hardhat.
          'test/context-graph-on-chain-id-subscribe.test.ts',
          'test/context-graph-on-chain-id-startup.test.ts',
          'test/context-graph-on-chain-id-helpers.test.ts',
          'test/context-graph-readiness-swm-shortfall.test.ts',
          'test/context-graph-readiness-migration.test.ts',
          'test/catalog-readiness-replay-integration.test.ts',
          // R9 — PCA advisory wire derivation (pure) + CLI register-agent output
          // rendering (in-process, mocked ApiClient). No hardhat/daemon.
          'test/pca-confirmation-wire.test.ts',
          'test/pca-command-render.test.ts',
          'test/auth.test.ts',
          'test/agent-http-auth.test.ts',
          'test/encryption-enrollment-routes.test.ts',
          'test/agent-encryption-key-routes.test.ts',
          'test/request-actor-authentication.test.ts',
          // Pure logic — no hardhat needed. Adding to the unit config means
          // contributors can run it via `pnpm test:unit` in ~2s instead of
          // paying the 2-minute hardhat-boot tax of the default config.
          'test/resolve-standalone-install.test.ts',
          'test/auto-update.test.ts',
          'test/auto-update-lock.test.ts',
          'test/auto-update-jitter.test.ts',
          'test/auto-update-holdoff-gate.test.ts',
          'test/auto-update-holdoff-store.test.ts',
          'test/auto-update-polling.test.ts',
          'test/auto-update-runner.test.ts',
          'test/auto-update-workspace-clean.test.ts',
          'test/auto-update-build-output.test.ts',
          'test/maintenance-update-gate.test.ts',
          'test/update-source-refusal.test.ts',
          'test/node-runtime-preflight.test.ts',
          'test/outbound-brotli-refusal.test.ts',
          'test/dkg-doctor.test.ts',
          'test/doctor-command-config.test.ts',
          'test/metrics-collector-config.test.ts',
          'test/init.test.ts',
          'test/init-command.test.ts',
          'test/init-chain-config.test.ts',
          'test/start-store-preflight.test.ts',
          'test/nat-status.test.ts',
          'test/core-prereq-check.test.ts',
          'test/random-sampling-status.test.ts',
          'test/catchup-proof.test.ts',
          'test/catchup-runner.test.ts',
          'test/catchup-runner-worker-impl.test.ts',
          'test/catchup-runner-worker-lifecycle.test.ts',
          'test/catchup-runner-agent-bridge.test.ts',
          'test/catchup-selected-bridge.test.ts',
          // The bounded wait of a catch-up job for its graph's selected SWM
          // lane, on its own with fake timers; the job-level cases stay in the
          // bridge suite above.
          'test/catchup-selected-lane.test.ts',
          'test/shared-memory-catchup-admission.test.ts',
          // A job whose graph one peer gave whole ends with the first pass of a
          // relay that keeps resetting its streams. Bridge, worker and the
          // agent's continuation policy, on fake time.
          'test/catchup-resetting-peer-continuation.test.ts',
          // W1 §6.6/§6.7 — catch-up request/job accounting (I7–I9) and the
          // producer-quiescent shutdown drain. Real WorkerCatchupRunner behind
          // a fake worker thread; no hardhat.
          'test/daemon-catchup-telemetry-shutdown.test.ts',
          // #3052 — graceful shutdown ends the share admission waits before its first await.
          'test/daemon-share-admission-shutdown.test.ts',
          'test/catchup-runner-worker-killswitch.test.ts',
          // #2050 — `DKG_SWM_CATCHUP_PASS_BUDGET_MS=0` continuation-pass kill
          // switch, end to end through the worker with per-job config resolution.
          'test/catchup-runner-worker-pass-budget-killswitch.test.ts',
          // #2050 — the sibling lever, `DKG_SWM_CATCHUP_MAX_PASSES=1`.
          'test/catchup-runner-worker-max-passes-cap.test.ts',
          // #2050 — a deferred CONTINUATION pass must not demote a job that
          // already succeeded (the daemon route short-circuits classification
          // on the job-level scalar), and denial counts DISTINCT peers.
          'test/catchup-runner-worker-continuation-deferral.test.ts',
          'test/catchup-round-parity.test.ts',
          'test/relay-status-block.test.ts',
          // `/api/status` → `eventLoopDelay`: the gauge with a fake histogram
          // plus one real-histogram smoke test, and the route block shape.
          'test/event-loop-delay-monitor.test.ts',
          // The periodic `resource_usage` line: its fields and its schedule.
          'test/resource-usage-log.test.ts',
          // The periodic `sync_progress` line: its fields, its schedule and when it is silent.
          'test/sync-progress-log.test.ts',
          // The periodic `async_admission_usage` line, the HTTP admission trace behind it and
          // the routes' phase labels.
          'test/async-admission-usage-log.test.ts',
          'test/async-admission-trace.test.ts',
          'test/async-admission-routes.test.ts',
          'test/supervisor-liveness.test.ts',
          'test/liveness-diagnostics.test.ts',
          'test/liveness-supervisor-log.test.ts',
          'test/foreground-supervisor-command.test.ts',
          'test/promote-async-routes.test.ts',
          // OT-RFC-73 P9b — the opt-in paged mode of the two job list routes (real queues over HTTP, no hardhat).
          'test/job-list-paging-routes.test.ts',
          // OT-RFC-73 P9b — --cursor, --page-size and --all of the two list commands, and the client path helpers.
          'test/job-list-paging-cli.test.ts',
          'test/list-open-private-cli.test.ts',
          'test/promote-async-daemon-lifecycle.test.ts',
          'test/daemon-ka-transport.test.ts',
          // Pure HTTP classification coverage for chain transport failures,
          // including preserving a known transaction hash on endpoint exhaustion.
          'test/chain-rpc-transport-status.test.ts',
          'test/async-promote-worker.test.ts',
          'test/async-share-evidence-worker.test.ts',
          'test/share-reconciliation-route.test.ts',
          'test/share-inventory-route.test.ts',
          // #2315 — privacy-bounded diagnostics and hostile logger isolation.
          'test/async-promote-worker-diagnostics.test.ts',
          'test/async-promote-error-classification.test.ts',
          'test/async-promote-publisher-recovery.test.ts',
          'test/async-promote-swm-pointer-recovery.test.ts',
          // A seller's offer through several versions: real agent, publisher and store, a chain without a node. No hardhat.
          'test/marketplace-offer-renewal.test.ts',
          'test/marketplace-offer-open-publish.test.ts',
          'test/marketplace-offer-stopped-node.test.ts',
          'test/async-promote-bookkeeping-recovery.test.ts',
          'test/async-promote-queue-e2e.test.ts',
          'test/knowledge-assets-1116-share-errors.test.ts',
      'test/knowledge-assets-author-errors.test.ts',
      'test/knowledge-assets-publish-errors-1.test.ts',
      'test/knowledge-assets-publish-errors-2.test.ts',
      'test/knowledge-assets-author-selection.test.ts',
      'test/knowledge-assets-registration.test.ts',
      'test/knowledge-assets-stale-update.test.ts',
          'test/knowledge-asset-pull-recovery.test.ts',
          'test/knowledge-assets-sub-graph-refusal.test.ts',
          'test/expired-share-write-route.test.ts',
          'test/share-during-publish-route.test.ts',
          'test/import-file-over-finished-asset.test.ts',
          'test/import-artifact-routes.test.ts',
          'test/shared-memory-catchup-durable.test.ts',
          'test/skill-endpoint.test.ts',
          // Reconciled metric-count snapshot and exact-query parity. No hardhat.
          'test/metrics-queries.test.ts',
          'test/store-count-metrics.test.ts',
          // #1066 Item 1 — metrics presence gate. Pure logic (injected clock).
          'test/metrics-presence.test.ts',
          'test/rpc-usage-log.test.ts',
          'test/rpc-usage-snapshot-route.test.ts',
          'test/publisher-runner-rpc-usage.test.ts',
          'test/publisher-runtime-cleanup.test.ts',
          'test/publisher-startup-admission.test.ts',
          'test/publisher-startup-lifecycle.test.ts',
          'test/publisher-deferred-lifecycle.test.ts',
          'test/daemon-publisher-startup-cancellation.test.ts',
          // Deferred publisher startup retried after chain-unavailable failures, incl. real attempts against refused endpoints.
          'test/publisher-startup-retry.test.ts',
          'test/daemon-checkpoint-startup.test.ts',
          // What /api/status, /api/info and the log exporter say about auto-update, from a real daemon boot on a fake agent.
          'test/daemon-auto-update-status-wiring.test.ts',
          'test/publisher-availability.test.ts',
          'test/log-sink.test.ts',
          'test/log-lifecycle.test.ts',
          'test/telemetry-runtime.test.ts',
          'test/update-telemetry-status.test.ts',
          'test/dashboard-log-volume-pruner.test.ts',
          'test/dashboard-retention-pruner.test.ts',
          // RFC 120 / plan PR 1 + 2 — Blazegraph support. Pure logic
          // (mocked fetch + in-memory config); cheap to keep in the
          // fast unit lane.
          'test/chain-reset-wipe.test.ts',
          'test/chain-reset-wipe-outcome.test.ts',
          'test/chain-reset-wipe-backup.test.ts',
          'test/daemon-chain-reset-wipe.test.ts',
          'test/store-health-check.test.ts',
          'test/validate-store-config.test.ts',
          'test/store-wizard.test.ts',
          'test/blazegraph-docker.test.ts',
          'test/blazegraph-jvm.test.ts',
          'test/blazegraph-heap-move.test.ts',
          'test/blazegraph-heap-command.test.ts',
          'test/blazegraph-container-settings.test.ts',
          'test/blazegraph-image-metadata.test.ts',
          'test/store-identity-tag.test.ts',
          'test/store-identity-wait.test.ts',
          'test/publisher-runner-lu11.test.ts',
          'test/publisher-runner-ack-transport.test.ts',
          'test/publisher-runner-published-event.test.ts',
          'test/publisher-runtime-snapshot-store-injection.test.ts',
          'test/publisher-default-snapshot-retirement.test.ts',
          'test/publisher-runtime-chain-config.test.ts',
          'test/publisher-ka-recovery.test.ts',
          // #2270 — the runner's chain lookup reports WHICH chain fact it found
          // (pending vs proven-absent vs inconclusive), and the two-state
          // resolver derived from it. Pure logic over stub adapters.
          'test/publisher-chain-proof-resolution.test.ts',
          // #3591 — the claim gate's balance reads, through each wallet's own adapter.
          'test/publisher-wallet-balances.test.ts',
          // #1836 — publisher.maxRetries must propagate through
          // createPublisherControlFromStore (incl. a literal 0). Pure logic.
          'test/publisher-maxretries-1836.test.ts',
          // #1836 — config→construction wiring seam (runDaemonInner forwards
          // config.publisher.maxRetries into both admission constructors).
          'test/publisher-maxretries-wiring-1836.test.ts',
          // #2270 — the four retry knobs must reach the publisher instance whose
          // scheduler/sweep run (config→construction seam, #1836 class), the
          // daemon must reject a bad knob at config validation instead of
          // mid-boot construction, and `publisher enable` must not erase them.
          'test/publisher-retry-tuning-wiring-2270.test.ts',
          'test/publisher-retry-tuning-boot-validation-2270.test.ts',
          'test/publisher-enable-preserves-keys-2270.test.ts',
          // #2270 — what the daemon TELLS an operator: the three retry counts on
          // POST /api/publisher/retry, the derived `retryState` on the job-detail
          // routes (real publisher control, no hardhat), and the CLI rendering.
          'test/publisher-retry-surfacing-2270.test.ts',
          'test/publisher-retry-command-output-2270.test.ts',
          // OT-RFC-73 P11 (AC7) and #3551: the offline inspector refuses every command while a daemon is running.
          'test/publisher-offline-write-guard.test.ts',
          // #3551: the offline reads open the store read-only and leave its file unchanged (real store files, no hardhat).
          'test/publisher-offline-read-only.test.ts',
          // #1828 — daemon-boot wiring seam (runDaemonInner invokes the VM-publish
          // intent-index backfill with the admission publisher control).
          'test/publisher-backfill-wiring-1828.test.ts',
          // Public snapshot paging — one SQLite-indexed store must reach the
          // agent sync responder, admission publisher, and background runtime.
          'test/daemon-snapshot-page-index-wiring.test.ts',
          // Protocol persistence stores (node-store): runDaemonInner composes
          // every one over a seeded legacy node-ui.db; no hardhat, no network.
          'test/daemon-protocol-store-wiring.test.ts',
          // The typed composition seam behind that wiring: createProtocolStores
          // over one shared connection, real DashboardDB.
          'test/protocol-persistence.test.ts',
          // SQLite-backed vector store. Pure local DB coverage; no hardhat.
          'test/vector-store-extra.test.ts',
          'test/memory-vector-tenant-isolation.test.ts',
          'test/snapshot-page-index-store.test.ts',
          'test/join-policy-store.test.ts',
          // Release 2 — managed local Oxigraph server (opt-in). Pure logic
          // + injected fetch/spawn/fs; no network, no real binary.
          'test/oxigraph-binary.test.ts',
          'test/oxigraph-listen-port.test.ts',
          'test/daemon-startup-wait.test.ts',
          'test/oxigraph-server.test.ts',
          'test/oxigraph-server-native.test.ts',
          'test/merged-member-revision-native.test.ts',
          // A peer's write with a malformed term, on the pinned real server.
          'test/peer-write-term-validation-oxigraph-server.test.ts',
          'test/oxigraph-server-wal.test.ts',
          'test/oxigraph-managed-start-options.test.ts',
          'test/oxigraph-wal-maintenance.test.ts',
          'test/oxigraph-wal.test.ts',
          'test/pre-agent-store-boot.test.ts',
          'test/oxigraph-launch-strategy.test.ts',
          'test/oxigraph-parent-watchdog.test.ts',
          'test/oxigraph-orphan-lifecycle.test.ts',
          'test/oxigraph-orphan-policy.test.ts',
          'test/oxigraph-reclaim-policy.test.ts',
          'test/oxigraph-orphan-native.test.ts',
          'test/process-inventory.test.ts',
          'test/oxigraph-managed.test.ts',
          // The sync responder against the real pinned executable, started as
          // a node starts its managed store: page cost of a large metadata
          // graph under the store's own client deadline.
          'test/sync-large-graph-store-deadline-native.test.ts',
          // #761 — context graph write-target validation (from main).
          'test/context-graph-write-path-validation.test.ts',
          // Track B — write-preflight resilience when the local store is
          // slow/closed. Real resolver + real agent probe + real (closed)
          // OxigraphWorkerStore; no hardhat needed.
          'test/write-preflight-resilience.test.ts',
          // OT-RFC-73 S4a — concurrent write preflights share one probe: who may
          // share, when a probe in flight stops being joinable, the optional
          // result cache, the switches. Fake agent; the seam test runs the real
          // probe, store observer and resolver. Neither needs hardhat.
          'test/write-preflight-coalescing.test.ts',
          'test/write-preflight-coalescing-seam.test.ts',
          // The operator's unresolved-write window reaches DKGAgent.create from runDaemonInner.
          'test/daemon-write-preflight-window-wiring.test.ts',
          // A store-busy refusal in the preflight's follow-up reads answers 503
          // at both async admission routes.
          'test/write-preflight-store-busy-route.test.ts',
          'test/http-literal-size-validation.test.ts',
          'test/writable-quad-terms.test.ts',
          'test/http-quad-term-validation.test.ts',
          // CLI subprocess smoke with stub daemon only; no hardhat needed.
          'test/context-graph-join-policy-cli.test.ts',
          'test/context-graph-join-policy-route.test.ts',
          'test/context-graph-join-request-route.test.ts',
          'test/assertion-cli-smoke.test.ts',
          'test/knowledge-asset-cli-smoke-validation.test.ts',
          'test/knowledge-asset-cli-smoke-mapping.test.ts',
          'test/knowledge-asset-cli-smoke-lifecycle.test.ts',
          'test/devnet-publish-helpers-smoke.test.ts',
          'test/knowledge-asset-share-catalog-handoff.test.ts',
          'test/async-job-failure-cli.test.ts',
          'test/share-still-running-cli.test.ts',
          'test/okf-lifecycle-importer.test.ts',
          'test/okf-subcommands.test.ts',
          'test/okf-private-lifecycle.test.ts',
          'test/okf-subgraph-roundtrip.test.ts',
          'test/ontology-install-route.test.ts',
          'test/okf-scoped-verify.test.ts',
          'test/epcis-route-readiness.test.ts',
          'test/epcis-event-graphs.test.ts',
          // Notifications-pane redesign (A3) — assertion_activity emitter
          // helper. Pure logic + a tmp SQLite DashboardDB, no hardhat.
          'test/activity-notification.test.ts',
          'test/published-operation.test.ts',
          // Notifications-pane redesign (A4) — scoped GET/POST route. Real
          // DashboardDB + mocked agent; no hardhat.
          'test/notifications-route.test.ts',
          'test/notifications-route-pca.test.ts',
          // Local-agent bridge routes are mocked HTTP/runtime tests; include
          // timeout attribution regressions in the fast unit lane too.
          'test/daemon-openclaw.part-*.test.ts',
          // Canonical spec of the shared durable-turn owner (created / duplicate /
          // transition ranking, per-turn lock, failure paths) behind the three
          // local-agent persist-turn routes below; a fake store, no hardhat.
          'test/chat-turn-persistence.test.ts',
          'test/daemon-openclaw-persistence.test.ts',
          // The persist-turn answer of all three channels, per outcome, as raw text.
          'test/durable-chat-turn-response.test.ts',
          // Real DKGAgent + real chat-memory stack behind a real HTTP server; no hardhat.
          'test/openclaw-persist-turn.e2e.test.ts',
          'test/daemon-hermes.test.ts',
          'test/hermes-response-timeout-config.test.ts',
          'test/daemon-prime-agent.test.ts',
          'test/daemon-prime-agent-persistence.test.ts',
          'test/daemon-sse-final-frame.test.ts',
          // Proxy keepalives on the Hermes and OpenClaw chat streams (#3886).
          'test/local-agent-sse-keepalive.test.ts',
          // Who may message the operator's OpenClaw, Hermes and Prime Agent; a stand-in bridge.
          'test/local-agent-chat-scope-routes.test.ts',
          'test/chain-discovery-scan-mode.test.ts',
          'test/chain-discovery-scan-storage.test.ts',
          'test/context-graph-list-cli.test.ts',
          'test/peer-text-output.test.ts',
          'test/daemon-chat-log-wiring.test.ts',
          'test/daemon-join-notifications.test.ts',
          'test/daemon-published-operation-wiring.test.ts',
          'test/daemon-sync-progress-wiring.test.ts',
          'test/context-graph-list-filter-route.test.ts',
          'test/historical-context-graph-discovery.test.ts',
          'test/context-graph-subscriptions-route.test.ts',
          'test/context-graph-authority-route.test.ts',
          // Daemon call-site wiring guard: runDaemonInner passes the resolved
          // syncAgentsMeta into DKGAgent.create. Fully mocked (network/agent/
          // wallets) — no hardhat.
          'test/daemon-context-graph-bootstrap.test.ts',
          'test/daemon-sync-agents-meta-wiring.test.ts',
          'test/daemon-storage-ack-timing-wiring.test.ts',
          'test/daemon-wallet-rpc-wiring.test.ts',
          'test/daemon-managed-boot-wiring.test.ts',
          // OT-RFC-73 P14 — the store control path's default and its store.controlReservedSlots setting: the
          // config type and loader, and the daemon configuring the path before any store call. No hardhat.
          'test/store-control-path-config.test.ts',
          'test/daemon-store-control-path-wiring.test.ts',
          'test/daemon-api-bind-guard.test.ts',
          'test/request-origin-guard.test.ts',
        ],
    testTimeout: 120_000,
    // The usual 10 s are short for a hook that starts a node, on a busy CI machine.
    hookTimeout: 60_000,
    globalSetup: runsDaemonHttpBehavior ? ['../chain/test/hardhat-global-setup.ts'] : [],
    env: hardhatEnv,
    maxWorkers: 1,
  },
});
