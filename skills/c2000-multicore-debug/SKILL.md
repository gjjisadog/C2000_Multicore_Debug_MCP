---
name: c2000-multicore-debug
description: Use when the user explicitly requests TI C2000 board operations or a debug workflow through c2000-multicore-mcp. Do not trigger for general C2000/CCS/IPC questions, source analysis or edits, local builds/tests, or MCP/skill maintenance.
---

# C2000 Multicore Debug

## Invocation scope

Use this skill when the user explicitly requests actual TI C2000 board work
(connect, read target state, load, run, reset, capture, or acceptance), explicitly
requests a workflow through `c2000-multicore-mcp`, or invokes this skill for
that work. Necessary follow-up calls remain covered by the ongoing task's
authorization; keep its board and operation scope.

Mentions of C2000, F28P65x, CPU1/CPU2, CCS, IPC, RAMGS, CAN, debugging, stale
maps, or verification alone do not trigger this skill. General explanations,
source analysis/edits, local builds/tests, and changes to this MCP or its skills
use ordinary development tools. Do not run environment/health/board preflight
for those tasks unless the user explicitly requests this MCP. An explicit
host-only MCP request does not authorize board access.

## Quick workflow

For programming, resident attach/restart, disconnected cores, or `unknown tool`,
read the [MCP command cookbook](references/commands.md) and use its routing table
and argument examples. Reuse the selected recipe within the current task; do
not rediscover every tool on every call.

1. For a host-only request, call the specific tool that answers it. For the
   first daemon-routed target operation, check `c2000_getDaemonHealth` and
   `c2000_listBoards` for registration, readiness, and ownership. Reuse current
   results within the same task and valid session; refresh after a board,
   session, lease, or worker change, or on conflicting evidence. A missing or
   unready board calls for registration or readiness diagnosis.
2. Use the current project's build configuration and the registered board's
   `.ccxml` for daemon-routed target work. Leave CCS and C2000Ware versions to
   the existing configuration or host discovery. Do not infer the board from
   an SDK example or select a version from an example. Use
   `c2000_getServerHealth` when runtime, adapter, or profile is uncertain,
   `c2000_getEnvironment` only when missing host paths prevent the next step, and
   `c2000_getToolContracts` only when the selected tool's exposed schema and
   description leave its contract unclear. Read only the relevant reference.
   Keep any acceptance-specific readiness and artifact checks. For automatic
   power control, verify `powerSwitchSetup.automaticControlConfigured` in
   server health and which board the switch powers. Use the supported manual
   path when automatic control is unavailable.
3. Choose the narrowest operation that answers the request. Reuse or supply an
   explicit `boardId`, `sessionId`, and `coreId` as required by the tool.

   | Request | First tool |
   | --- | --- |
   | State or PC for selected cores in a current session | `c2000_getMulticoreSnapshot` with explicit `coreIds` |
   | Several expressions on one core with verified image identity | `c2000_evaluateMany` with one `expressions` array |
   | CPU1-only `.out` programming | Without a session, use default-visible `c2000_launchMulticoreDebugSafe` with only CPU1 in `cores`; with connected core 0, call default-visible `c2000_loadProgram` directly |
   | IPC acceptance | `c2000_runIpcAcceptance` with a current connected session, or `c2000_launchAndRunIpcAcceptance` when a launch is needed |
   | Attach to already-programmed Flash | `c2000_runResidentIpcDebug` with a current connected session, or `c2000_launchResidentIpcDebug` to attach; follow the identity check below |
   | CPU2 startup, illegal PC, or boot handoff diagnosis | `c2000_runBootHandoffDiagnosis` with a current session and verified image identity |
   | Requested paired CPU1/CPU2 reload and diagnosis | `c2000_runReloadAndDiagnose`; requires two distinct cores and both images, never a CPU1-only fallback |
   | Complete failure evidence | `c2000_runFullDebugBundle` when the task or failure needs it |
   | Long-running HIL/acceptance or a multi-step test plan | `c2000_submitTestPlan`; for multi-board CAN use `c2000_submitMultiBoardCanAcceptance` |

4. For a job, retain its `jobId`. When the task requires completion, call
   `c2000_getTestRun` with `waitForTerminalMs: 30000` and `includeSteps: false`
   while waiting. If it returns nonterminal, wait again with the same ID.
   Use the returned summary and artifact list first. Fetch step details, events,
   or `c2000_getTestArtifacts` when more evidence is needed. On a workflow
   timeout, inspect its state or durable evidence before a retry; a target
   operation may already have started.

Keep the first structured failure. Report the result, relevant core/session or
job ID, and any required evidence path. Skip additional reads once the request
is answered. Batch reads by core and avoid high-rate target reads during live
UART/IPC timing checks because CCS reads can perturb execution.

## SysConfig changes

For settings already managed by `.syscfg`, use the configuration tools before
editing generated C/H. Open `configuration.sysconfig` with a task-specific
reason, then use `c2000_inspectSysConfig` to discover module IDs and instance
names. Read the selected instances and use the returned `sha256` as
`expectedSha256` for `c2000_updateSysConfig`. Preview with `dryRun: true`
(the default); set false to save after official validation succeeds.
Use `$static` for singleton settings and the project's actual CPU context.

These tools run the official TI SysConfig CLI and work with CCS closed.
They update existing instances; they cannot create/delete instances or migrate
devices. Do not substitute text patches to generated C/H if validation fails.
Read the returned official diagnostics and fix the configuration first.
After saving, reload any open SysConfig editor from disk and rebuild before
loading firmware; `requiresRebuild` does not prove that a build has run.
For unsaved IDE edits, use the official CCS SysConfig MCP instead of changing
the same file concurrently. See the README's SysConfig configuration editing
section for CLI discovery, filesystem roots and the real-engine test command.

## Core principles

- During on-target debug sessions, temporarily disable the watchdog to prevent watchdog resets from affecting debug results.
- Use server-side workflow tools and preserve explicit `sessionId`, `boardId`,
  and `coreId`; never depend on CCS focus or TI active-target controls.
- F28P65x uses `coreId: 0` / `C28xx_CPU1` and `coreId: 2` / `C28xx_CPU2`.
  `corePattern` is an exact CCS selector, not a regular expression.
- Keep `.ccxml`, `.out`, and `.map` inputs inside `allowedReadRoots`; keep
  evidence and build output inside `allowedWriteRoots`.
- Mock is simulation evidence only. It never proves XDS110, PCAN, firmware,
  target timing, or physical wiring.
- Preserve daemon ownership, worker identity, board permits, lease/fencing
  context, safety guards, and durable `jobId` semantics. Never add a second
  target job engine or a general shell tool.
- A board lease proves probe ownership, not the identity of the firmware
  resident on the target. A new lease or worker generation invalidates the
  target identity; a controlled MCP program load or a manifest-bound resident
  image verification under the current lease may establish it again. Record
  the per-core `.out` SHA-256 and target generation with every resident-symbol
  or observation conclusion.
- Treat `UNKNOWN` or hash-mismatched target identity as a hard stop for
  resident-image-dependent observation, acceptance, and firmware conclusions.
  Do not load old Scope symbols, reconnect an old observation session, or infer
  that Flash is unchanged from a lease alone.
- `UNKNOWN` does not block one bounded, current-lease, read-only triage pass
  that does not dereference firmware symbols. It may collect explicit per-core
  connection/run state, PC, reset/boot state, and available image-identity
  evidence. Label that evidence `blocked/not-run`; it cannot establish stack or
  CPU-utilization metrics, IPC readiness, or a firmware verdict. A raw address
  read is allowed only when its address and semantics come from a documented
  image-independent contract, and remains untrusted until identity is known.
- When a firmware build provides a `c2000-resident-image-manifest`, use
  `c2000_verifyResidentImage` to attach disconnected cores if needed and read
  the declared marker through raw memory. The manifest must bind to the exact
  `.out` SHA-256; the daemon re-hashes both artifacts before changing the
  board identity to `KNOWN`. A marker mismatch leaves identity `UNKNOWN` and
  is evidence of a verification failure, not permission to use old symbols.

## Workflow prerequisites

Register a serial-bound board and wait for its worker before target access.
Never continue an old session after lease release, worker restart, or external
debugger access. Load the exact CPU1/CPU2 pair or complete the manifest-bound
resident image check before symbol-based observation, Scope, DLOG, ERAD,
Variable Stream, or acceptance. `c2000_verifyResidentImage` connects only
when requested and performs no program load, reset, run, or target write.
For manual symbol loading, use default-visible `c2000_loadSymbols` after image
verification. Specialized CAN fault/soak campaigns also use `advanced`; hardware
mode is explicit.

For engineering verification, select `advanced` and use
`c2000_runEngineeringVerification`; read `c2000_getVerificationResult` or the
job artifact manifest before concluding.

The default MCP connection uses `safe` + `agent`. It intentionally exposes a
small task-level API plus default-visible `c2000_loadProgram`,
`c2000_loadPrograms`, and `c2000_loadSymbols`. These three loading tools require
no capability session or dynamic tool-list refresh; safety/identity/lease and
Flash checks still apply. Raw `runCore`, generic waits, DLOG, ERAD, and Variable
Stream lifecycle tools are advanced-only; their backend capability remains
available to workflows.
When a task genuinely needs one of these groups, call
`c2000_listCapabilities`, then open only the required short-lived capability
with a specific reason. Use `c2000_closeCapabilitySession` when finished; the
15-minute default TTL and 30-minute maximum also expire sessions automatically.
Use `advanced` when a complete canonical engineering toolbox is needed, and
`compatibility` only for legacy scripts, migration, or acceptance compatibility.
If a tool is not visible on the current surface, do not bypass MCP or call TI
active-target controls; choose the appropriate workflow or capability instead.

When a workflow failure needs specialized tools, use its failure evidence with
`c2000_getEscalationRecommendations`, then open the smallest recommended
capability with `openedFrom`/`recommendationId`. Close it with a resolution
outcome after the specialized work. Recommendations are bounded
and safety-aware; they never open a capability, select `full`, or change the
surface automatically. Do not call a hidden atomic through shell, CCS GUI,
TI official active-target commands, or private daemon RPC.

## Safety hard rules

- Do not use TI official `continue`, `pause`, `reset`, `connectTarget`,
  `disconnectTarget`, or active-target tools for dual-core automation.
- Do not retry an expired, invalidated, worker-mismatched, or fenced lease;
  stop and inspect durable evidence.
- Do not automatically kill external CCS/DebugServer processes. Recovery is
  limited to daemon-owned identities and remains dry-run by default.
- Treat each board as a single-writer target. Do not run two debug/Scope tasks
  against one probe, and do not call `c2000_recoverBoard` while an active lease
  exists. Use its dry-run first; after a session or worker handoff, require a
  fresh lease, fresh session, and fresh target-image identity.
- Once the user explicitly authorizes Flash programming in the current
  conversation, carry that authorization forward for the ongoing work on the
  authorized board. It covers updated builds of the CPU1/CPU2 pair, intentional
  reprogramming after a marker mismatch, the product-level power cycle, and
  read-only verification. Do not ask again because a build hash changed, CPU2
  needs another intentional load, a session/worker was renewed, or another MCP
  call is needed. Record the current artifact hashes for each attempt and pass
  `allowDestructiveFlashReload=true` for an authorized repeated CPU2 load; the
  flag does not create authorization by itself. Respect any narrower limit the
  user gave, and ask only for an operation outside the prior authorization,
  such as a different board or a new class of target mutation. A failed or
  uncertain CPU2 Flash load is never retried in its quarantined session;
  inspect evidence and use a fresh session for an intentional retry.
- If TI Flash Programmer rejects CPU2 Bank3 erase/load with `Flash registers
  are locked` after CPU1 was written, record an incomplete paired-programming
  attempt and preserve the first failure. Confirm the failed session is closed,
  then inspect the board lease/jobs and any later exact-pair programming and
  marker evidence. If another flow has already programmed and verified the
  requested pair, do not power-cycle or reflash again. Do not disturb an active
  board owner. Otherwise perform a recorded product-level power OFF for at least
  five seconds and ON through the supported power-control path; if it reports
  `manual_required`, wait for the operator. Acquire a fresh lease and session,
  then reprogram the complete CPU1/CPU2 pair with the current artifact hashes
  and `allowDestructiveFlashReload=true`, followed by the normal resident-marker
  verification. Allow only one such recovery attempt for this failure; if the
  lock recurs or the power/lease state is uncertain, stop and retain the
  evidence rather than looping or retrying CPU2 alone.
- Prefer `c2000_launchAndRunIpcAcceptance` with the paired Flash preset and
  `afterFlashPowerCycle` containing both image manifests for one client-visible
  call that writes, verifies markers, cycles power for at least five seconds,
  and attaches in a fresh session for read-only verification. If power control
  returns `manual_required`, pause for the physical operator step. Omit
  `sessionMode`, `autoCloseOnComplete`, and `cleanupOnFailure` for this one-call
  plan; the daemon owns the preparation session through verification and closes
  it before operating the plug.
- Add `flashIfChanged` with the same manifests to skip the write and power cycle
  when both resident markers already match. The result is `flash_skipped` with
  a read-only attach in the current session.
- Flash programming completion is not a cold-start result. Before making a
  Flash-boot or IPC conclusion, perform and record one product-level startup
  boundary after programming: (a) power off and power on the board, (b) use
  the product-level restart path, or (c) trigger the board's hardware reset
  circuit (for example XRSn). A debugger-only reconnect, reset, or run is
  controlled-debugger evidence and does not substitute for that boundary.
  The `f28p65x-paired-flash` preset stops at `flash_prepared`; the optional
  `afterFlashPowerCycle` plan runs marker checks, `c2000_cycleBoardPower` with
  at least five seconds OFF, and a fresh read-only attach inside one MCP call.
  For programming only, stop at `flash_prepared`. For product startup
  validation outside that plan, verify both images and record the chosen
  product-level startup boundary before drawing startup or IPC conclusions.
- Do not assign PWM, contactor, power-stage, or HV control variables as part of
  generic verification. Target writes and fault injection remain in existing
  safe/full and durable-job boundaries.
- A parser failure, missing required evidence, stale `.out`/`.map`, unsupported
  required verifier, or incomplete artifact must not be reported as PASS.

## Controlled dual-core debug run order

When the debugger starts both loaded or verified resident images and the
firmware supports CPU2 running before CPU1, run CPU2 first and CPU1 second.
Use `runSequence.runMode="cpu2_pre_running"` with `runCpu1First=false`,
`runCpu2=true`, and `releaseCpu2BeforeCpu1=false`; use a load sequence that
loads CPU2 before either application core runs. The workflow confirms CPU2
remains `Running` before it releases CPU1. If CPU2 cannot run before CPU1 or
CPU1 firmware owns CPU2 release, report the incompatible startup contract and
use `cpu1_boots_cpu2` only for that declared firmware-owned path. A controlled
debug run is separate from a product cold-start observation and must not
replace the required power boundary after Flash programming.

## On-demand capabilities

Route specialized work through a capability session instead of switching to
`full` compatibility:

- Manual per-core connect/run/halt/reset → `debug.manual`.
- For a Codex or DSH sidebar watch, open `debug.manual`, call `c2000_openWatchView` on the interactive session with the requested expressions, and open the complete URL in Codex's in-app browser or present it for DSH's right-sidebar Browser. Read the requested values on the intended core; the page only displays observations. Use `observability.variables` for bounded periodic sampling.
- Program or resident-image symbol loading → default-visible `c2000_loadProgram`,
  `c2000_loadPrograms`, or `c2000_loadSymbols`; `debug.program` remains compatible
  metadata and is not needed to expose them.
- CPU1-only programming needs no paired IPC workflow or CPU2 image. For a new
  session, use default-visible `c2000_launchMulticoreDebugSafe` directly: supply
  only CPU1 (`coreId: 0`, `coreName`/`corePattern: C28xx_CPU1`), its `programUri`
  and matching `mapUri`. Leave startup presets, load/run sequences and checks
  omitted; this path loads and leaves CPU1 halted. For requested reset/run,
  open `debug.manual` separately. Preserve explicit project restrictions.
  This launch needs no capability or tool-list refresh. Do not use resident
  attach to obtain a programming session; `TargetImageMismatch` for a new
  `.out` is expected there and must not be bypassed.
- Generic expression waits → `debug.wait`.
- Bounded variable monitoring → `observability.variables`.
- Existing target-side DLOG capture → `observability.dlog`.
- ERAD profiling → `observability.erad`.
- Baseline/closure/metrics evidence → `observability.metrics`.
- Specialized CAN profiles, fault campaigns, and soak jobs → `can.advanced`.

For example, ISR cycle analysis is:
`c2000_getServerHealth` → `c2000_listCapabilities` → open
`observability.erad` with a reason → inspect/configure/start/read/stop/export
the ERAD profile → close the capability session. The capability only changes
MCP tool visibility; the configured Safety Profile and every tool's effects,
approval class, lease fencing, and core identity checks remain in force.
Opening a capability is not a separate user-approval gate. When the user has
already authorized the board operation, open the smallest required capability
with a task reason and continue; ask only for missing authorization or a real
conflict with an explicit project restriction.

Use the same smallest-capability route for DLOG (`observability.dlog`), bounded
variable monitoring (`observability.variables`), manual per-core control
(`debug.manual`). Use the initial-list tools directly for program/symbol loading. Prefer
the task workflow first; a recommendation is guidance, not authorization.

Do not use shell, CCS GUI, TI active-target commands, or internal daemon RPCs
when an atomic is hidden. If the default workflow is insufficient, request the
smallest matching capability through `c2000_openCapabilitySession`; never open a broad capability merely
because a workflow is available.

## Completion contract

For engineering changes, follow:

`Inspect → Modify → Build → Map → Regression → Review → runtime verification when required → Conclude`

Record the `jobId`/`verificationId`, status, evidence classification,
completeness, hard-gate failures, and paths to durable artifacts. Distinguish
real hardware, Mock, host-only, blocked, unsupported, and not-run results.

Do not declare completion solely because compilation succeeds. Respect the
configured map hard gates and review requirements; thresholds belong in
verification configuration, not in this Skill.

## References

- [MCP command cookbook](references/commands.md): task-to-tool routing, JSON
  examples, disconnected cores, static clients, and failure handling.
- [Debugging workflows](references/debugging.md)
- [Durable jobs and leases](references/durable-jobs.md)
- [Hardware safety and evidence](references/hardware-safety.md)
- [Engineering verification](references/verification.md)
- [Artifacts and metrics](references/artifacts.md)
- [Skill evolution and Improvement governance](references/evolution.md) for
  proposals, implementation, PR review, revisions, and post-merge evaluation.
