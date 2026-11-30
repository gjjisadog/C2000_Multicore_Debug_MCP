---
name: c2000-ipc-debug
description: Use when the user explicitly requests C2000 board IPC acceptance or target startup diagnosis through c2000-multicore-mcp. Do not trigger for IPC concepts, source/log analysis, RAMGS discussion, local builds/tests, or MCP/skill maintenance.
---

# C2000 IPC Debug

Use this focused skill for explicitly requested C2000 board IPC acceptance or
target startup diagnosis through `c2000-multicore-mcp`, including necessary
follow-up calls within the ongoing authorized task. It adds IPC-specific
test-method discipline to the general `c2000-multicore-debug` rules.

IPC-ready failures, CPU2 boot handoff, RAMGS, parameter synchronization, or
Flash startup mentioned in a question, source file, or log do not alone trigger
this skill or MCP preflight. Analyze supplied files locally unless actual
board work or use of this MCP was requested. Invoking this skill for advice
does not authorize board access. Do not use it for unrelated single-core debug.

## The invariant that defines a valid attempt

An IPC acceptance attempt is one server-owned workflow or durable job with:

- explicit `sessionId`, `boardId`/worker context when applicable, `cpu1CoreId`,
  and `cpu2CoreId`;
- one immutable CPU1/CPU2 image pair and matching `.map` files;
- one declared reset, `loadSequence`, and `runSequence.runMode`; and
- bounded readiness polling plus preserved first-failure evidence; and
- a current board target identity marked `KNOWN`, with per-core SHA-256 values
  matching the pair used by the workflow. A new lease or worker restart makes
  this identity `UNKNOWN` until the pair is loaded again under that lease.

For F28P65x, use `coreId: 0` / `C28xx_CPU1` and `coreId: 2` /
`C28xx_CPU2`. A `corePattern` is an exact CCS selector, not a regular
expression. Never call a run, load, reconnect, or expression operation against
an implicit CCS-focused core.

Do not turn a sequence of manual calls into an IPC verdict. In particular,
`launchMulticoreDebug` followed by generic `runCores` does not implement the
CPU1/CPU2 handoff contract. Prefer one of the IPC workflows so ordering,
artifact preflight, readiness evidence, and diagnosis are recorded together.

## Standard routing

1. Follow the [multicore quick workflow](../c2000-multicore-debug/SKILL.md#quick-workflow)
   for readiness. Reuse current checks for the same task and valid session.
   A missing or unready board/worker blocks the IPC attempt. Treat an `UNKNOWN`
   target identity as a blocked IPC acceptance attempt; do not reuse a previous
   Scope/session. A single bounded
   read-only triage snapshot is allowed under the current lease for explicit
   core state, PC, reset/boot state, and image-identity evidence, but it is
   `blocked/not-run` evidence only. It must not use old symbols or establish
   stack/CPU-utilization, IPC-readiness, or firmware conclusions. Load the exact
   pair through the current lease before any resident-symbol observation.
   When the firmware supplies a `c2000-resident-image-manifest`,
   `c2000_verifyResidentImage` may establish the current image identity
   through raw memory without program load, reset, run, or target write; the
   daemon re-hashes the `.out` and manifest before recording `KNOWN`.
2. Validate the image pair and maps in the configured read roots. Confirm
   device/build compatibility, freshness or declared hashes, and that every
   requested IPC symbol exists in the real map/symbol table. A missing symbol,
   stale `.out`/`.map`, or invalid artifact pair must fail before target
   mutation.
3. With no connected session, use `c2000_launchAndRunIpcAcceptance`. With an
   existing connected session, use `c2000_runIpcAcceptance`. Supply `0` and `2`
   explicitly and set the startup mode explicitly; do not rely on legacy
   boolean flags to imply who starts CPU2.
4. If CPU2 does not enter its application or the handoff times out, preserve
   the workflow result first, then use the read-only
   `c2000_runBootHandoffDiagnosis`. Use `c2000_runFullDebugBundle` when the
   failure needs a complete evidence package. Do not blindly rerun before
   capturing the first failure.
5. Use `c2000_submitTestPlan` for long-running or multi-board acceptance and
   retain its `jobId`. Use `c2000_getTestRun` with `waitForTerminalMs: 30000`
   when a terminal result is needed. Use the returned artifact list and fetch
   `c2000_getTestArtifacts` if more evidence is needed.

If an operation returns a lease, worker, session, or target-access mismatch,
fail closed. Do not reuse an expired/fenced session or alternate between manual
CCS actions and the workflow. Do not bypass hidden MCP tools with CCS GUI, TI
active-target commands, shell, or private daemon RPC.

## Keep loading semantics separate from run authority

`loadSequence` answers “how are images loaded and RAM ownership prepared?”;
`runSequence` answers “who starts CPU2?” They are independent contracts and
must not be substituted for one another.

### RAM/debugger-owned startup

- If CPU1 must establish GS ownership before a CPU2 RAM image can be loaded,
  use `loadSequence.mode: "cpu1-run-before-cpu2"` with the declared bounded
  settle time. The workflow performs that sequence; do not reproduce it with
  separate client calls.
- After both images are loaded, for a compatible controlled dual-core debug
  start, run CPU2 before CPU1 with `runSequence.runMode: "cpu2_pre_running"`,
  `runCpu1First=false`, `runCpu2=true`, and `releaseCpu2BeforeCpu1=false`.
  The workflow checks that CPU2 remains `Running` before it starts CPU1.
  `debugger_runs_both` is CPU1-first in the current MCP and must not be used
  to request CPU2-first order. Keep CPU1 first only when the declared firmware
  startup contract requires it.
- Use `c2000_analyzeRamOwnership` as host-side map evidence when needed. It
  does not itself connect, load, run, reset, or prove target state.
- The repository's `hybrid30k-dk9-owner-first` preset is valid only when the
  image pair and firmware contract are the matching Hybrid30K/DK9 case. Do not
  apply that name to an unrelated firmware family. It loads and runs CPU1 before
  the CPU2 image, so it is not usable for a CPU2 Flash image: that request is
  rejected before target access.

### Flash programming the pair

- Use `startupPreset: "f28p65x-paired-flash"` when both images are programmed
  into Flash. Both images are programmed while every application core stays
  halted. The preset stops with `status=flash_prepared`; do not run either core
  from the just-programmed session. Verify both resident markers, call
  `c2000_cycleBoardPower` with `reason=after_flash` and `offSeconds>=5`, then
  open a new session for resident-image verification and cold-start observation.
- The CPU1 on-chip Flash Plugin prepares the shared Flash clock and bank mapping
  with CPU1 held. Do not start CPU1 to give the Flash Plugin a clock, and do not
  expect the server to halt a running CPU1 for you: it reports
  `FlashOwnerCoreNotHalted` instead.
- Do not retry a failed CPU2 Flash preparation or load in the same session. The
  session is quarantined after the first failure; preserve that failure evidence
  and open a fresh session before any intentional destructive re-program.
- For `Flash registers are locked` during CPU2 Bank3 erase/load after CPU1 was
  written, treat the pair as incomplete and follow the bounded recovery in
  `c2000-multicore-debug`: close the failed session, check lease/jobs and later
  exact-pair marker evidence, power OFF for at least five seconds and ON through
  supported control when the board is free, then reprogram the complete pair in
  a fresh lease/session. Do not disturb an active owner or repeat a pair already
  verified by another flow. Allow one recovery attempt; on another lock or
  uncertain state, stop with the first failure evidence.

### Flash/firmware-owned startup

- When CPU1 owns the CPU2 handoff, use
  `runSequence.runMode: "cpu1_boots_cpu2"` only when the CPU2 image is already
  resident and the product firmware is supposed to release it. The server
  disconnects CPU2 during the CPU1 handoff and reconnects it before readiness
  polling/diagnosis.
- Never start CPU1 so that it releases CPU2 and then load the CPU2 image. That
  creates a release/alive timeout by construction for a Flash-owned handoff.
- For a freshly programmed Flash image, program the complete pair before the
  product boot. Flash programming completion is not itself a cold-start
  validation. Before making a Flash-boot or IPC conclusion, perform and record
  one product-level startup boundary: (a) power off and power on the board,
  (b) use the product-level restart path, or (c) trigger the board's hardware
  reset circuit (for example XRSn). Then stop debugger control during the boot
  window and reconnect only for read-only evidence. A debugger-only reconnect,
  reset, or run is controlled-debugger evidence and does not substitute for the
  power/restart/hardware-reset boundary. If that boundary was not performed,
  classify startup/IPC as `blocked/not-run`, not as a pass or target-side
  failure.
- For an image already resident in Flash, use `c2000_loadSymbols` for matching
  `.out` symbols. Do not repeatedly call program-load as a symbol-only action,
  but only after the target-identity guard confirms that the current resident
  image matches the requested `.out`. `symbols-only` does not independently
  prove Flash contents. If identity is unknown or mismatched, stop and perform
  a controlled exact-pair load or `c2000_verifyResidentImage` with a valid
  resident-image manifest. An explicit Flash authorization persists within the
  current conversation for the ongoing work on the authorized board, including
  updated CPU1/CPU2 builds, an intentional repeat after a marker mismatch, the
  five-second product power cycle, and read-only verification. Do not request
  approval again for each write, session, or MCP call. Pass
  `allowDestructiveFlashReload=true` for a repeated CPU2 write, and record the
  current artifact hashes. Never retry a failed load in its quarantined session.
  Respect a narrower user limit and ask only when the planned operation is
  outside the authorization already given.

### CPU2-pre-running mode

Use `runSequence.runMode: "cpu2_pre_running"` for a controlled debugger start
when the firmware supports CPU2 running before CPU1. It is not a generic
recovery tactic and must not be combined with the CPU1 owner-first RAM load
sequence. The workflow confirms CPU2 is still `Running` before releasing CPU1;
otherwise it skips CPU1. If CPU1 firmware must release CPU2, use the declared
`cpu1_boots_cpu2` contract instead. For freshly programmed Flash, first perform
the five-second product power cycle and attach read-only to observe cold start.
A later CPU2-first debug run is separate controlled-debugger evidence.

## What counts as ready

Readiness is firmware-specific. Use explicit conditions from the actual image
and map, not a guessed field name. For the Hybrid30K watch contract described
by this project, the normal gate is:

- CPU1 and CPU2 stages are running;
- CPU1 reports CPU2 ready;
- CPU1's CPU2-boot error is clear; and
- CPU2 has applied the initial parameter snapshot.

The commonly used watch symbols are:

- CPU1: `g_stCoreCommCpu1Watch.emStage`,
  `g_stCoreCommCpu1Watch.uiCpu2Ready`,
  `g_stCoreCommCpu1Watch.ulCpu2BootLastError`;
- CPU2: `g_stCoreCommCpu2Watch.emStage`,
  `g_stCoreCommCpu2Watch.uiInitParamApplied`.

In the Hybrid30K incident that motivated this skill, raw stage `5` meant
`RUNNING` and raw stage `6` meant `ERROR`; verify the enum in the active
firmware before interpreting numeric stages. Likewise, the error mappings
`0x31010503` (CPU1 CPU2-release timeout) and `0x31010604` (CPU1 waiting for
CPU2-alive timeout) are contract-specific evidence, not universal C2000 codes.

Never add a watch expression merely because it sounds plausible. For example,
`g_stCpu2RtosWatch.uiCommTaskAlive` was absent from the firmware in the source
incident; its failure was an expression/test-script problem, not IPC evidence.

Do not conclude from the top-level tool-call `success` alone. Inspect at least
`ipcReady.matched`, `diagnosisCode`, `runPlan`, `startupContract`,
`artifactPreflight`, the per-core snapshot/PC evidence, and the completeness of
the returned bundle.

## Failure classification

Classify each attempt by the first failing boundary. Do not count every result
that says “not ready” as the same IPC failure.

| Observation | Classification | Correct next action |
| --- | --- | --- |
| Daemon/worker/board/lease unavailable, or no valid target access | Infrastructure / not attempted | Repair readiness or lease state; do not report IPC failure. |
| CPU2 program-load failure/timeout, pair mismatch, stale artifact, missing map symbol, or unknown expression | Artifact / harness | Fix the image, map, or test request; rerun as a fresh declared attempt. |
| CPU2 is in Boot ROM/halted/disconnected, PC read fails, or the session was manually reconnected during startup | Session / sequencing | Capture read-only diagnosis and correct the start contract; this is not yet firmware IPC evidence. |
| `emStage=ERROR` and a valid boot/release timeout is observed after a clean contract-compliant run | Target-side startup evidence | Preserve error code, PCs, stages, retry count, and handoff evidence; then investigate firmware, ownership, or target timing. |
| Ready conditions match on both cores with complete artifact and timing evidence | Acceptance pass | Record the exact image, mode, core identities, and durable evidence. |

A target-side timeout still does not automatically prove a firmware defect. If
CPU2 was held in Boot ROM, not resident, loaded after CPU1 released it, or the
run order contradicted the product contract, classify the root cause as a test
method/sequence failure and repeat with a clean contract.

## Anti-patterns learned from the incident

- Do not mix `COMM_VALIDATION_RAM`, `SAFE_VALIDATION_RAM`, formal Flash, or
  other image families in one acceptance claim.
- Do not mix `cpu1_boots_cpu2`, `debugger_runs_both`, and CPU2-pre-running
  experiments across retries and call the aggregate “IPC repeatedly failed.”
- Do not treat a load failure, expression-not-found error, PC read failure, or
  stale symbol table as an IPC-ready failure.
- Do not keep an old session alive while alternating CPU1 reload, CPU2 Resume,
  reconnect, and expression reads. That is one contaminated debug sequence,
  not independent startup attempts.
- Do not let two sessions share one DK9/XDS probe, and do not recover a board
  while another lease is active. A session close, worker restart, or external
  debugger access ends the current attempt; start a fresh lease/session and
  re-establish the image identity before observing again.
- Do not poll at a rate that perturbs CCS target timing. Prefer the workflow's
  bounded polling and retain its first-failure read set.

## Completion record

For every conclusion, retain:

- `sessionId`, board/probe/worker and lease identity when applicable;
- CPU1/CPU2 core IDs and names;
- `.out`/`.map` paths plus freshness/hash identity;
- target identity generation plus the per-core resident `.out` hashes;
- reset type, load mode, run mode, settle/poll settings;
- requested ready expressions and map-preflight result;
- first failing workflow stage, per-core state/PC, stage/error/retry fields;
- `ipcReady`, diagnosis, artifact/bundle completeness, and `jobId` if durable;
- evidence classification: real hardware, Mock, host-only, blocked,
  unsupported, or not-run.

Only call the run an IPC acceptance pass when the explicit ready conditions,
startup contract, artifact checks, and required evidence all agree. A later
successful rerun does not erase an earlier failure; it shows that the attempts
must be classified separately.
