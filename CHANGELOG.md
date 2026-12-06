# Changelog

## 0.7.35 - 2026-12-06

- Expose program and symbol loading in the initial agent tool list so clients
  that cache tools can program without dynamic capability refresh. Keep safety
  profiles, lease fencing, image identity and Flash protections authoritative.
- Route single-core programming directly to loadProgram and reject paired reload
  requests that reuse one core as both CPU1 and CPU2.
- Reconnect only disconnected cores before symbols in current-session resident
  attach/restart workflows; stop before symbols/reset/run when reconnect fails.
- Include resident reconnects in worker command budgets and return connection evidence.
- Bundle an Agent command cookbook with task routing, validated JSON arguments,
  static-client troubleshooting and session/lease recovery guidance.

Validation: automated Mock coverage only; physical-board programming is not claimed.

## 0.7.34 - 2026-12-06

- Expose the existing safe launch workflow on the default agent surface so
  CPU1-only programming needs neither a pre-existing session nor dynamic
  capability-list refresh. CPU2 artifacts are not required for this path.
- Keep the safe launch response from redirecting callers to target-action
  tools and document the single-core programming contract.
- Preserve resident-image hash checks while directing new CPU1 images to
  programming rather than paired-image resident attachment.
- Clarify that opening a capability does not require a second approval for
  an already-authorized board operation; explicit project limits still apply.


## 0.7.33 - 2026-12-02

- Reuse successful `if-changed` preflight matches to avoid repeated artifact
  reads and prevent a skipped item from becoming an unchecked target write.
- Send MCP progress notifications during long program and launch requests
  when the client asks for progress.
- Document stripped C28x executables, JTAG clock comparisons and client
  timeouts for Flash programming.

## 0.7.32 - 2026-12-02

- Read F28P65x ePWM trip flags and project-routed CMPSS latch states in one
  core-scoped capture, preserving the raw words and per-register errors.
- Resolve stopped C28x word addresses against the loaded core image using TI
  OFD function ranges and DWARF lines, with image SHA-256 and source offsets.
- Add an opt-in breakpoint and DLOG hardware acceptance fixture that checks
  the CPU1 stop address, sentinel, CPU2 isolation and both wrapped channels.
  Physical board validation is pending.

## 0.7.31 - 2026-12-01

- Match TI's Eclipse launcher detection when starting DSS and prefer versioned
  CCS installations during discovery.
- Start persistent DSS with a single script, preserve Unicode paths and
  responses, and report the last startup stage and selected TI paths on failure.
- Preserve the installed configuration and board registry location during
  upgrades and repairs, including same-version source reinstalls.

## 0.7.30 - 2026-12-01

- Discover firmware images from configured search roots, the CCS workspace,
  or the working directory instead of assuming a fixed workspace path.
- Run MCP hardware acceptance against the registered board's target
  configuration after readiness passes, without requiring a global `.ccxml`.
- Batch CPU2 fault diagnostic memory reads while retaining per-address
  results for the stack and fault registers.

## 0.7.29 - 2026-12-01

- Batch up to 32 same-core raw-address reads in one persistent DSS request
  through `c2000_evaluateMany`.
- Return independent per-address results and avoid replaying register reads
  when a DSS response is lost.

## 0.7.28 - 2026-12-01

- Skip repeat program writes with `if-changed` when the same session
  successfully programmed identical bytes and the load options still match.
- Report DSS preparation and adapter load times for actual program writes.
- Require explicit target selection when C2000Ware includes multiple device
  targets.
- Document incremental CCS builds for firmware iteration.

## 0.7.27 - 2026-11-30

- Reject overlapping CPU1 and CPU2 Flash bank assignments before the
  conflicting write when linker maps or explicit bank information establish
  the overlap.
- Halt CPU1 and collect pre-run evidence before disconnecting CPU2 for
  firmware-owned boot. Report when CPU2 is held in reset during startup.
- Add an explicitly confirmed board lease release command for recovering an
  idle debug session without unregistering the board.
- Streamline the bundled workflow skills and verify that the installer
  installs them from the release package.

## 0.7.26 - 2026-11-29

- Add offline waveform analysis and comparison for saved DLOG and explicit
  interchange JSON: RMS/ripple/peaks, directional overshoot, observed settling,
  start/trigger alignment, time-weighted error and threshold verdicts.
- Export standalone HTML overlays with extrema-preserving display reduction,
  structured metrics and hash manifests; preserve source/time/evidence identity
  and enforce read/write roots without touching a target.
- Add per-core hardware breakpoints at functions, source lines and addresses,
  with managed listing/removal and physical-session-scoped IDs.
- Add source stepping into/over/out and bounded run-to-breakpoint capture of
  PC and selected variables, with explicit PC-match/unavailable attribution.
- Preserve Flash, lease, core-identity and post-power-cycle startup restrictions;
  never substitute software breakpoints or replay timed-out execution.
- Cover the new APIs with host/mock and simulated native DSS tests. Physical
  CCS/probe/device acceptance remains pending.

## 0.7.25 - 2026-11-29

- Prevent replaying DSS commands after a response is lost; report whether a
  command may have reached the target, and reconnect only for a later call.
- Serialize variable-stream exports and keep export bookkeeping separate
  from sampling progress and terminal state.
- Export a fixed sample checkpoint using paginated reads and bounded JSONL
  chunks, preserving atomic replacement and cleaning up failed writes.
- Cache prepared SQLite statements and reduce per-sample checkpoint writes
  while retaining one transaction per sample.
- Bound local RPC messages, connections and in-flight requests, expire idle
  connections, and retain capacity accounting for disconnected active work.
- Replace the synthetic performance loop with measured mock TCP requests,
  connection counts, latency percentiles and observed process RSS.

Hardware note: host/mock verification only; no new CCS/JTAG or target-timing
hardware acceptance is claimed.

## 0.7.24 - 2026-11-26

- Program a single CPU1 or CPU2 image on a dual-core F28P65x through
  `c2000_loadProgram`. Accept `.hex` and addressed raw `.bin` files alongside
  `.out` programs, and retain shared Flash preparation for CPU2.

## 0.7.23 - 2026-11-26

- Discover CCS and DSS without fixed installation versions. Report missing
  DSS for a configured CCS directory during startup.
- Use the installation workspace for CCS and firmware discovery, and update
  the example configurations and migration instructions for a new machine.
- Find PCAN-Basic under the Windows system directory configured on the host.

## 0.7.22 - 2026-11-26

- Combine conditional paired Flash programming with the post-write power
  cycle. Matching resident markers skip both the write and the power cycle.
- Treat build-family naming differences as warnings for explicitly selected
  CPU1/CPU2 artifacts. Keep bank and image verification in the programming
  flow and defer application startup checks until that stage is requested.
- Delay automatic power-switch confirmation until the requested workflow may
  use it.
- Bind readiness checks to the selected board and probe, require a unique
  compatible pair for automatic discovery, and report core connection
  failures before resetting or loading firmware.

## 0.7.21 - 2026-11-26

- Accept matching F28P650DK8 or F28P650DK9 CPU1/CPU2 images in F28P65x
  readiness checks, including paths with a `TMS320` prefix.
- Make single-core readiness accessible through `debug.manual` and guide
  clients to the program-loading capability or the available debug tools.

## 0.7.20 - 2026-11-26

- Add opt-in F28P65x paired Flash programming with `flashIfChanged`.
  Check CPU1 and CPU2 firmware markers before writing, skip matching images,
  and verify both markers after programming changed images.
- Report timings for artifact checks, connection, marker reads, and each core's Flash load.

## 0.7.19 - 2026-11-26

- Add `c2000_openCcsView` to open a desktop CCS window on an existing MCP
  debug session. Support Theia through Cloud Agent and legacy Eclipse-based
  CCS through DSS with a temporary Eclipse workspace.

## 0.7.18 - 2026-11-26

### DeepSeek Harness integration

- Install the built npm package into DSH Web as a bundle that starts the
  existing stdio MCP server, with support for the existing C2000 config file.

### Release packaging

- Move macOS arm64 CI and release builds to macOS 15 and restore Node ZIP
  extraction during Windows offline packaging.

### Target support and workflow reliability

- Add F28374S targets and XDS100 debug probe support.
- Harden board selection and RPC retries and close validation gaps.
- Narrow automatic MCP and debug skill invocation to explicit board and
  hardware debugging workflows.

### SysConfig editing without CCS

- Add `configuration.sysconfig` capability with configuration inspection and
  guarded updates through the installed official TI SysConfig CLI.
- Preview changes by default, require the inspected file SHA-256, validate
  settings and pin conflicts before saving, and preserve generated C/H files.
- Report rebuild requirements and official diagnostics. Support existing
  named instances, singleton settings, nested pins and instance references.

## 0.7.16 - 2026-09-29

### Resilient daemon startup for stale board configurations

- Keep the MCP daemon and healthy board workers available when a persisted
  board points to a missing or invalid serial-bound CCXML file.
- Mark the affected board `FAILED`, clear its stale worker route, and retain
  the configuration error for diagnosis. Direct operations on that board still
  fail until its CCXML registration is corrected.

## 0.7.15 - 2026-09-27

### CPU2-first debug and power-control onboarding

- Guide compatible controlled dual-core debug starts through
  `cpu2_pre_running`, verifying CPU2 is running before CPU1 starts.
- Ask once per new Codex conversation whether an automatic board power switch
  is installed; MCP health reports whether automatic control is configured.
- Document a single bounded recovery after CPU2 Bank3 Flash erase reports
  locked registers: confirm board ownership, cycle product power, and retry
  the complete image pair in a fresh session.

## 0.7.14 - 2026-09-27

### Owner-aware resident Flash verification

- Read F28P65x BANKMUXSEL through CPU1 and verify each Flash marker through
  the bank's current owner. A CPU2 image in Bank3 can therefore be verified
  through CPU1 after power cycling without changing bank ownership or running
  either core.
- Record the image core, reading core, Flash bank, and bank owner separately.
  Report unavailable ownership or invalid read values as access failures rather
  than treating them as resident-image mismatches.

## 0.7.13 - 2026-09-27

### One-call Flash session lifecycle

- Keep the paired Flash preparation session interactive through both resident
  marker checks, then require confirmed closure before board power cycling.
- Let one-call requests omit session lifecycle settings; reject conflicting
  settings before target access with field-specific guidance. Clean up failed
  preparations and preserve the existing power-cycle safety gates.

## 0.7.11 - 2026-09-27

### Expired lease recovery after board power cycling

- Release an expired, unowned board lease during the guarded power-cycle close
  and manual-confirmation paths. Active jobs, commands, sessions, and leases
  still block confirmation; target-image identity remains unknown afterward.
- Synchronize the Python SDK version with the package for release packaging.

## 0.7.10 - 2026-09-27

### Conversation-scoped Flash authorization

- Carry explicit user Flash authorization forward within the same conversation
  for ongoing work on the authorized board, including rebuilt images and
  intentional reloads. The agent no longer requests approval for each session,
  call, or CPU2 rewrite; the MCP destructive-reload flag and safety checks remain.

## 0.7.9 - 2026-09-27

### One-approval paired Flash and cold-start observation

- Add an optional `afterFlashPowerCycle` plan to the existing launch workflow.
  One MCP call writes the CPU1/CPU2 pair, verifies both resident markers,
  cycles the USB power for at least five seconds, and attaches in a fresh
  session for read-only observation. Failures stop before the next stage.
- Clarify that one explicit task-scoped authorization can cover the same-board,
  same-image reflash, power cycle, and read-only verification; the existing
  destructive-reload flag still records intentional CPU2 Flash reprogramming.

## 0.7.8 - 2026-09-27

### Stale-session reconciliation and optional IPC criteria

- Reconcile abandoned debug sessions only after fenced worker and board checks.
- Remove implicit firmware-specific IPC symbols; report `NOT_EVALUATED` when
  the caller omits IPC readiness expressions.

## 0.7.7 - 2026-09-26

### Paired Flash programming and dual-core debug

- Stop paired F28P65x Flash programming at `flash_prepared` by default, with
  IPC acceptance marked `NOT_RUN`; reject attempts to run directly after a real
  Flash load, including map-derived paired Flash requests and durable plans.
- Direct callers to verify both resident image markers, power off the USB board
  for at least five seconds, power on, and attach in a fresh session before
  drawing cold-start conclusions.
- For controlled CPU2-first debug, confirm CPU2 is `Running` before releasing
  CPU1; leave CPU1 halted and report the skipped release if CPU2 stops.

## 0.7.6 - 2026-09-26

### Optional board power cycling

- Add a guarded BLE lab power-cycle workflow with run and command checks,
  audit events, and fresh target-image verification requirements after a cycle.
- Preserve the board-registration error contract when a startup request names
  an unregistered board.

### MCP runtime handoff without client restart

- Let installed stdio supervisors watch the atomic `current.json` pointer,
  drain active requests, and switch to a new immutable runtime when the actual
  tool catalog is unchanged. Restore the old runtime when startup or catalog
  verification fails, without replaying an in-flight tool call.
- Include the supervisor in isolated source installation and register the
  pointer watcher for future installs.

### Verification coverage

- Type-check source, scripts, and tests together; update fixtures and direct
  handler calls to use current schemas and adapter contracts.
- Fix the analytics test clock and cover evidence leaving the recommendation
  window. Make revision validation assertions check the intended schema error.
- Run installed Python SDK tests in CI on Python 3.9/Linux and Python
  3.12/Windows/macOS, with package metadata smoke checks on Python 3.12.

### Board selection and RPC failure safety

- Fail Python HIL fixture setup when an explicit board ID is missing or
  ineligible, instead of falling back to another board.
- End incomplete daemon RPC responses with `DaemonRequestInterrupted` on
  disconnect and enforce an absolute request deadline, even while partial data
  arrives. A disconnect or response timeout leaves the execution outcome
  unknown; inspect session/job state before manually repeating an operation.
- Retry unavailable-daemon errors only when the client knows the request was
  not sent. Interrupted requests and response timeouts are not replayed;
  stale-authentication recovery remains available.

### Cross-platform PCAN hardware support

- Keep official PEAK PCAN-Basic support on Windows x64 and add macOS x64/ARM64
  support through the separately installed MacCAN libPCBUSB runtime for
  supported PCAN-USB devices on channels 1–8.
- Use the platform's native C calling convention when binding the PCAN API.

### macOS and Windows release bootstraps

- Resolve the latest release tag by default in both online installers while
  preserving `C2000_MCP_VERSION` overrides; choose the macOS native package
  from the selected Node.js architecture.
- Select Rosetta for Apple Silicon only when the installed CCS DSS runtime is
  x86_64 or its architecture cannot be detected; run ARM64 and universal DSS
  runtimes natively.

### Firmware-instrumented CLA task timing

- Add `c2000_readClaTaskTiming` for sequence-consistent reads of CLA timing
  records, including exact accumulated cycles, seconds, sample statistics, and
  completeness metadata; document the shared-memory firmware contract.

### MCP transport startup resilience

- Add a supervised MCP stdio entrypoint that retries child startup failures,
  replays the initialize handshake after an early restart, coalesces concurrent
  daemon startups, and preserves live daemon metadata across transient health
  check failures.
- Make offline acceptance follow the version-slot runtime recorded in
  `current.json`, keeping the release verification path aligned with atomic
  side-by-side installs.

### Read-only resident-image verification

- Add `c2000_verifyResidentImage`: under the current board lease it can attach
  disconnected cores and read a manifest-bound firmware identity marker through
  raw memory without programming Flash, loading symbols, resetting, running, or
  writing target memory. The daemon re-hashes the `.out` and manifest before
  promoting the requested cores from `UNKNOWN` to `KNOWN`; mismatches remain
  failed verification evidence.

### F28P65x dual-core Flash programming contract

- Add the `f28p65x-paired-flash` startup preset: both Flash images are
  programmed while every application core stays halted, and application startup
  begins only after the Flash programming boundary closes. The historical
  `hybrid30k-dk9-owner-first` preset remains available for CPU2 **RAM** images
  but is no longer usable for a CPU2 Flash image.
- Reject `loadSequence.mode=cpu1-run-before-cpu2` for a CPU2 Flash image before
  the first target access (`StartupContractInvalid` with
  `diagnosisCode=PAIRED_FLASH_REQUIRES_HALTED_OWNER`).
- Budget `prepareFlashLoad` with a dedicated `flashPrepareMs` DSS deadline
  (default 120000 ms) instead of the 5000 ms state-read deadline. ConfigureClock
  and ConfigureBanks are Flash operations, so a preparation deadline no longer
  reports as a bank or transport failure: it surfaces as
  `FlashPreparationTimeout` with `stage=prepare-flash`, owner/target core ids,
  the bank list and the expired budget.
- Apply the process-wide DSS script deadline as the longest budget currently in
  flight and retire each command's budget on completion, so a short state poll on
  one core can no longer shorten a long Flash preparation on another.
- Route `prepareFlashLoad` through the owner core with an explicit
  `targetCoreId`. ConfigureClock/ConfigureBanks execute in the CPU1 Flash Plugin
  context (the owner's DSS channel and thread), and the target core is never
  inferred from whichever channel carried the command.
- Fail closed with `FlashOwnerCoreNotHalted` when the CPU1 Flash Plugin owner is
  not connected and halted before CPU2 Flash preparation, and with
  `FlashProgrammingWindowActive` when any core is started inside the paired Flash
  boundary. Neither layer halts the owner implicitly, so a workflow that starts
  an application core too early is reported instead of hidden.
- Quarantine the session when CPU2 Flash preparation times out, and classify the
  preparation deadline as `flash_operation_timeout` in Flash evidence.
- Report the applied boundary in `flashProgramming` (`performed`, `preset`,
  `contractSource`, `ownerCoreId`, `targetCoreId`, `flashBanks`,
  `ownerStateAfterCpu1Load`, `applicationCoresStartedDuringFlash`) on every IPC
  acceptance result and in first-failure evidence.
- Preserve the reset contract: `system`/`cpu` resets still go through
  `ResetType.issueReset` with `requestedResetType == effectiveResetType` and no
  silent fallback; regression coverage was extended to the paired Flash flow.
- Document the contract, error catalog and DK9 first-bring-up validation steps in
  `docs/f28p65x-paired-flash-contract.md`.

## 0.7.1 - 2026-09-16

- Add deterministic Build, TI C2000 Map, declared host/Mock Regression, and
  diff/contract Review verifiers with one versioned Verification Result
  contract, atomic evidence manifests, freshness checks, and a high-level
  Engineering Verification Suite.
- Add additive verification configuration and six host-side MCP tools while
  preserving the stdio proxy → daemon → worker, durable job, board lease,
  fencing, safety, allowed-root, and Mock-versus-hardware boundaries.
- Add versioned Skill evolution data, bounded candidate edits, strict
  validation/promotion gates, and a durable rejected-edit buffer without any
  automatic production Skill rewrite or model API dependency.
- Make `skills/c2000-multicore-debug/SKILL.md` canonical, generate the `.skills`
  mirror, add progressive-disclosure references, and package/install the
  independent `c2000-skill-improver` Skill.
- Harden CPU2 boot handoff workflows by disconnecting CPU2 while CPU1 performs
  the firmware-owned release, reconnecting it before readiness/diagnosis, and
  recording the release evidence in workflow results.
- Fail closed before target programming when a session would repeat a CPU2
  Flash load that can erase a resident image; use `c2000_loadSymbols` for
  resident code or explicitly opt in with `allowDestructiveFlashReload`.
- Extend the supported Node.js runtime contract to Node 24.x, upgrade
  `better-sqlite3` to the Node 24-compatible 12.x line, and publish the Node
  24 Windows ABI 137 package alongside the existing Node 20/22 packages.
- Add strict fenced durable steps for expression assignment, fault injection,
  bounded expression capture, expression waits, and explicit reset/reconnect/
  reload/capture safety recovery. Non-idempotent steps are never blindly
  retried or restart-replayed.
- Atomically export custom expression snapshots with a SHA-256 manifest entry,
  and close every job-owned debug session before releasing its board lease.
- Make durable multicore launch honor `loadPrograms: false`, forward and apply
  the explicit CPU1-before-CPU2 `loadSequence`, and avoid resurrecting worker-
  cleaned failed sessions as `OPEN` daemon records.
- Preserve manifest-referenced snapshots across post-commit artifact-index
  failures, retry structured cleanup failures before lease release, and
  quarantine boards whose session ownership cannot be safely closed.
- Add a legacy persisted-v1 recovery migration without weakening strict new
  target-control steps, plus cardinality, string, expanded-evidence, and
  runtime output-size limits for durable plans.
- Add Round 8 F28P65x hardware-acceptance result/event/manifest schemas and
  atomic `HARDWARE_ACCEPTANCE_REPORT.md` generation.
- Add fail-closed general, PCAN, two-board, and supported-Node runtime gates
  before CCS/DSS/XDS110/PCAN access.
- Add standardized `acceptance:hardware:*` entry points with explicit
  evidence classifications and no Mock-to-hardware promotion.
- Move the `acceptance:ready` and `acceptance:ccs:mcp` opt-in gate before
  their build step.
- Add the pure-Python `c2000-hil` SDK and pytest fixture. The SDK speaks only
  authenticated daemon RPC, acquires/releases boards through explicit debug
  sessions, and never opens DSS, XDS110, SQLite, or PCAN directly.
- Add deterministic run metrics (`metrics.json`) with raw-source linkage,
  linear-R7 percentiles, population standard deviation, invalid/miss/overflow
  counters, and DLOG RMS derivation.
- Add `c2000_createRunBaseline` and `c2000_compareRunWithBaseline` with
  firmware, device, board-profile, test-plan, metric-schema, tool-version, and
  evidence-level identity binding. Incompatible comparisons fail closed unless
  the caller explicitly records an override.
- Package the Python SDK with the npm runtime, add an offline-safe Python
  packaging smoke check, and keep CycloneDX SBOM/SHA-256 generation in the
  release workflow.
- Fail fast on unsupported Node patch/minor versions and invalid private GitHub
  authentication before downloading release assets; verify downloaded archives
  against published SHA-256 metadata and clean temporary files.
- Add a Windows isolated source installer that reuses healthy dependencies,
  builds outside the repository `dist` directory to avoid live MCP file locks,
  installs through the bundled setup entrypoint, and always removes staging
  files.
- Add `c2000_registerBoard` for validated, persisted XDS110 registration and
  isolated worker startup without manual daemon config editing.
- Route safe/action launch wrappers through the same daemon worker and lease
  boundary as the base launch workflow.
- Preserve workflow handler context through the generic tool invoker.
- Replace the proxy's fixed five-second daemon response timeout with the
  configurable `C2000_MCP_REQUEST_TIMEOUT_MS` long-operation timeout.
- Enforce one daemon process per runtime directory and let proxies rediscover
  once after a stale endpoint or authentication token.
- Add fail-fast board-registration remediation, core ID conventions, and
  filesystem-root guidance to machine-readable tool surface metadata.
- Raise the worker command floor to 60 seconds and derive long workflow
  envelopes and lease TTLs from nested CCS startup, reset, connect, and
  program-load budgets.
- Add an explicit `cpu1-run-before-cpu2` IPC load sequence for RAM builds that
  require CPU1 ownership initialization before loading the CPU2 image.
- Clarify that `corePattern` should be an exact CCS target selector such as
  `C28xx_CPU1` or `C28xx_CPU2`, not a regular expression.
- Add `c2000_loadSymbols`, a symbol-only Flash debugging path backed by DSS
  `DebugSession.symbol.load` that does not erase, program, or write target
  memory and does not claim the image was loaded through this MCP.
- Make durable IPC jobs create one connect-only session, then perform the
  requested load policy and CPU1/CPU2 load sequence exactly once.
- Gate daemon-hosted acceptance readiness on an enumerated, registered,
  READY/unleased board, a healthy worker, and available board concurrency.
- Rename registry-only verification to `verify-mcp-registry`; retain
  `verify-only` as a deprecated alias and explicitly report that target Flash
  was not verified. Honor the policy consistently in single-core, batch, and
  reload workflow program loads.
- Skip disabled-core program/map path checks when `load: false`.
- Add an optional controlled post-load reset and CPU1-first boot stage to
  `c2000_runReloadAndDiagnose` without writing PC.
- Batch `c2000_waitForExpressionSet` reads per core and report poll iterations,
  expression batch calls, expression count, and measured poll duration.
- Resolve the real installer entrypoint before locating the packaged runtime,
  so `npm exec` works through its generated `.bin` symlink.
- Support npm-hoisted `better-sqlite3` layouts when adapting a Node 22 release
  bundle to another supported Node ABI.
- Let the macOS bootstrap automatically reuse a compatible Homebrew Node.js
  installation when the system-default Node release is unsupported.
- Exercise the packaged installer through its public `.bin` command during
  release verification.

## 0.6.1

- Add short authenticated one-command bootstrap scripts for Windows and macOS
  private-repository installations.
- Detect the host architecture and require a supported Node.js LTS release
  before downloading the platform-specific runtime.

## 0.6.0

- Add `c2000-multicore-setup`, a durable one-command installer for Windows and
  macOS that validates the platform runtime, installs the bundled Codex skill,
  registers the MCP server, and runs the installed-runtime doctor.
- Publish platform-specific Windows x64, macOS arm64, and macOS x64 release
  archives with package-install verification, checksums, and SBOMs.

## 0.5.0

- Added firmware-driven CAN evidence with explicit TX, independent bus capture, peer RX, application processing, and simulation-only evidence levels.
- Added passive PCAN capture statistics and corrected delivery progression; successful `CAN_Write` now means `QUEUED_TO_ADAPTER`, never delivered.
- Added evidence-driven firmware CAN readiness, atomic two-board leases, fair prioritized board scheduling, retry attempts, `step.on`, and abort-aware cancellation.
- Isolated PCAN/Koffi in `c2000-can-worker` and added persistent channel fencing leases.
- Added DSS process identity evidence, strict stale-process ownership decisions, and fresh-session read-only hardware reconciliation.
- Split Fast, Deep, and Packaging CI; added platform release artifacts, runtime manifests, SHA-256 metadata, and SBOM generation.

Hardware note: this release has automated Mock/Fake Driver coverage. Real XDS110 + two-board + PCAN hardware acceptance is not claimed unless the manual hardware workflow is run on the configured rig.
