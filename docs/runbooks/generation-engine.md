# Runbook — Independent Generation Engine (wired, default off)

**Do not enable this integration yet.** The Mavly side is wired into the real
generation path, but the Bench API's POST currently returns
`503 EGRESS_POLICY_UNAVAILABLE`. The adapter requests deny-all E2B internet
access and installation is offline-only; neither provider enforcement nor cached
dependency coverage has been validated live. No live/staging generation has been
validated. A healthy `/health` response is not generation evidence.

## 1. Required service configuration

The following is the exact variable-name mapping for a controlled staging
deployment. Leave the feature flag off until all blockers below are resolved.

### Mavly Railway application/worker

```bash
MAVLY_GENERATION_ENGINE_ENABLED=0
# Optional canary. Empty = every eligible project. For the first staging run set
# exactly one internal project id, then clear it to roll out automatically.
MAVLY_GENERATION_ENGINE_PROJECTS=
# Optional explicit opt-out; always wins.
MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS=
MAVLY_GENERATION_ENGINE_URL=https://<public-HTTPS-origin-assigned-by-Railway>
MAVLY_GENERATION_ENGINE_TOKEN=<same-secret-value-as-sidecar-token>
MAVLY_GENERATION_ENGINE_TIMEOUT_SECONDS=15
MAVLY_GENERATION_ENGINE_POLL_MS=2000
MAVLY_GENERATION_ENGINE_MAX_WAIT_SECONDS=240
MAVLY_GENERATION_ENGINE_MAX_PROMPT_CHARS=6000
```

`MAVLY_GENERATION_ENGINE_URL` must be the actual public HTTPS origin Railway
assigns to the Bench service (or a domain the operator has already configured),
with no path, query, fragment or trailing slash. Do not copy the placeholder
above as a literal domain. The token is server-only and is never a `NEXT_PUBLIC_*`
variable.

### OpenHands Bench Railway service

```bash
MAVLY_OPENHANDS_BENCH_TOKEN=<same-secret-value-as-Mavly-token>
OPENROUTER_API_KEY=<server-only-OpenRouter-key>
E2B_API_KEY=<server-only-E2B-key>
MAVLY_OPENHANDS_BENCH_E2B_TEMPLATE=<operator-created-template-id>
MAVLY_OPENHANDS_BENCH_MAX_CONCURRENT=1
MAVLY_OPENHANDS_BENCH_WALL_CLOCK_SECONDS=900
MAVLY_OPENHANDS_BENCH_MAX_COST_USD=1.50
```

The template ID is operator-provided; no template, Railway domain or secret is
invented here. Do not place the OpenRouter or E2B key in Mavly's service, or
inside the sandbox. See `openhands-bench/.env.example` for optional bounds.

## 2. Current blockers

- E2B sandbox creation requests deny-all internet access, and npm installation
  is offline-only. The provider-enforced policy and availability of every
  required dependency in the deployed template cache have not been verified.
  The Bench service's engine and benchmark create routes therefore still fail
  closed with `503 EGRESS_POLICY_UNAVAILABLE`; do not change this code-owned
  gate based on static inspection alone.
- The engine reports aggregate usage only (`providerRequests`, token counts,
  optional cost). It does not produce Mavly's per-request provider-attempt
  ledger, so per-attempt usage rows are not written for engine runs; run-level
  cost is recorded only when the engine reports it as known.
- No OpenHands generation, E2B build/runtime, cleanup, persistence or controlled
  staging acceptance has been observed. No five-minute performance claim is
  supported.

## 3. Future acceptance gate

Only after the blockers are resolved, use one approved internal staging project
and require all of the following before considering any cohort:

1. Contract/auth/version/idempotency/cancellation tests pass on the deployed
   service.
2. Agent initialization and OpenRouter model connectivity are evidenced.
3. E2B workspace creation, file extraction, install/build/runtime/health and
   confirmed cleanup all succeed.
4. `parseEngineResult` and `engineOutcomeIsSuccess` accept the exact result.
5. Files are persisted through the durable run path, and provider-attempt
   accounting, credits, snapshots and lease fencing remain correct.
6. A second request/retry does not create duplicate provider work or duplicate
   credit deductions.
7. Actual run durations are measured across representative prompts before
   changing any budget.

Do not widen to production projects as part of this rollout. Keep the existing
platform pipeline as the fallback.

## 4. Rollback

Keep `MAVLY_GENERATION_ENGINE_ENABLED=0`. If a staging rollout is started, unset
the flag (global kill switch) or add the project to
`MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS`; the platform pipeline remains the
fallback for every ineligible run. No engine database migration exists.

## 7. Railway Sandboxes — do not enable for builds yet

Railway has no per-host egress allowlist and no deny-all-while-alive mode. The
current verification build allows exactly three hosts. Enabling Railway for
untrusted build execution would weaken that control. The config requires
`MAVLY_RAILWAY_SANDBOX_EGRESS_ACK=1` and still reports
`securityEquivalent: false`. Use it only for the admin smoke test until a
host-level egress control exists.
