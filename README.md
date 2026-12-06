# C2000 Multicore MCP

Independent MCP server for explicit TI C2000 multicore debug control. The first implementation targets F28P65x CPU1/CPU2 workflows and keeps all debug APIs scoped by `sessionId` and `coreId`.

## Capability status

| Capability | Status | Evidence |
|---|---|---|
| Daemon/job/lease/worker persistence | Mock verified; selected hardware manually verified | Automated SQLite/Mock tests plus prior explicit F28P65x acceptance |
| Variable stream | Implemented but not hardware verified | Deterministic Mock only; host polling, minimum configured period 10 ms |
| Read-only DLOG export (SoA) | Implemented but not hardware verified | Deterministic Mock only |
| F28P65x ERAD profiling | Implemented but not hardware verified | Structured Mock ERAD backend only |
| Perfetto trace/failure bundle | Mock verified | Offline SQLite/artifact regeneration tests |
| Python pytest HIL SDK | Mock verified | Fake daemon contract tests; hardware is explicit opt-in |
| Deterministic metrics/baselines | Mock verified | Raw-linked metric and compatibility/threshold tests |
| Hardware breakpoints and source stepping | Host/mock verified; hardware acceptance pending | Core/session isolation and simulated DSS API tests |
| DLOG arm/trigger writes | Unsupported | No write capability is exposed |
| Firmware-instrumented CLA task timing | Implemented but not hardware verified | Read-only record reader and mock response; firmware must publish the documented sequence-protected timing record |
| Cross-core ERAD synchronization | Planned | No completion claim |

Automated Mock results are never classified as real XDS110, PCAN, DLOG, ERAD,
or target-timing evidence.

## Pi Web / Pi Coding Agent

This package can be installed from Pi Web's **Settings → Pi packages** after it
is published to npm. Install `pi-mcp-adapter` once, then install
`npm:c2000-multicore-mcp`; the adapter reads the package's `pi/mcp.json` and
starts the MCP server when its tools are first used. The same package can be
installed from a Pi terminal with:

```text
pi install npm:pi-mcp-adapter
pi install npm:c2000-multicore-mcp
```

The host running Pi must have network access for `npx` to fetch the server
package, plus the CCS/DSS environment and C2000 hardware required by the
requested debug workflow. This npm package is not published yet; the commands
will work after its first npm release.

## DeepSeek Harness (DSH)

Build and install the local package on the machine that runs DSH Web. Run these
commands from the checkout with Node.js 24.9 or later in the 24.x series, the
DSH CLI, and pnpm on `PATH`.

```sh
npm ci
npm run build
npm pack
dsh web --dump-default-config
dsh plugin --profile web add ./c2000-multicore-mcp-0.7.19.tgz --ignore-scripts
dsh web
```

Use the filename printed by `npm pack` if the version differs. The built package
already includes the native bindings needed at runtime. DSH starts the installed
server over stdio. In a new DSH session, look for
`mcp__c2000__c2000_getServerHealth` to verify the connection.

The server uses the current working directory of `dsh web` and the existing
C2000 configuration. Set `C2000_MCP_CONFIG` to an absolute config path before
starting DSH to select a board setup. For a connection check without a board,
start DSH with `C2000_MCP_ADAPTER=mock` from a separate working directory.

## Tool Profiles

The MCP uses two independent profile dimensions. `ToolProfile` is the safety
boundary (`readonly`, `safe`, or `full`); `toolSurfaceProfile` controls default
exposure (`agent`, `advanced`, or `compatibility`). The normal Codex/Claude
configuration is `safe` + `agent`.

| Use case | Safety | Surface |
| --- | --- | --- |
| Normal Codex / Claude work | `safe` | `agent` |
| Advanced manual debugging | `safe` | `advanced` |
| Deliberately dangerous experiment | `full` | `advanced` |
| Legacy scripts / migration | `safe` or `full` | `compatibility` |
| Read-only audit | `readonly` | `agent` |

Safety is applied before surface exposure, so a surface can never restore a
tool blocked by the selected safety profile. The agent surface favors task
workflows; canonical low-level controls and DLOG/ERAD/Variable Stream
lifecycle tools remain available on `advanced`.

## Hardware breakpoints and source stepping

Open `debug.manual` on the `agent` surface, or use the `advanced` surface.
All calls require the exact `sessionId` and `coreId`. Mutations require a
connected, already halted core and are available in `safe` and `full` profiles;
`readonly` permits listing managed breakpoint definitions only.

| Tool | Purpose |
| --- | --- |
| `c2000_addBreakpoint` | Add a hardware breakpoint at a function, source line, or hexadecimal address |
| `c2000_listBreakpoints` | List this MCP's breakpoint definitions for the current physical core session |
| `c2000_removeBreakpoint` | Remove one managed breakpoint by its returned opaque ID |
| `c2000_stepCore` | Source-step `into`, `over`, or `out`, then capture PC and requested variables |
| `c2000_runToBreakpoint` | Run toward an owned breakpoint and capture PC and variables when a halt is observed |

After connecting and explicitly halting the requested core, add a breakpoint:

```json
{
  "sessionId": "<sessionId>",
  "coreId": 0,
  "location": { "kind": "function", "symbol": "controlISR" }
}
```

Alternative locations are `{ "kind": "source", "sourceFile": "/work/control.c", "line": 42 }`
and `{ "kind": "address", "address": "0x80000" }`. Source files must be inside
configured read roots; relative paths are resolved against the MCP process
working directory. Function and source locations require matching debug symbols.

Pass the returned `breakpoint.breakpointId` to `c2000_runToBreakpoint`:

```json
{
  "sessionId": "<sessionId>",
  "coreId": 0,
  "breakpointId": "<returned breakpoint ID>",
  "expressions": ["g_stCtrl.uiState", "g_stIpcDiag.ulRxCnt"],
  "timeoutMs": 10000
}
```

To step instead, call `c2000_stepCore` with `mode: "into"`, `"over"`, or `"out"`
and the same optional `expressions` and `timeoutMs`. Capture is limited to 32
expressions; the operation budget defaults to 10 seconds and cannot exceed 30
seconds. Results include per-variable success/error and `captureComplete`.

A halt alone is not proof that the requested breakpoint caused it.
`breakpointHit` is `true` or `false` when the halted PC can be compared with the
resolved function/address breakpoint, with `hitVerification: "pc-match"` or
`"pc-mismatch"`. A PC mismatch returns `success: false` with `BreakpointNotHit`
and preserves the captured values. Source-line attribution is currently unavailable and returns
`breakpointHit: null`, `hitVerification: "unavailable"`; optimized source lines
may move. Neither a PC match nor registration proves the hardware stop cause.
The tools do not resume another core, and a timeout does not automatically halt
or retry the target. Query target state before deciding the next operation.

Only hardware breakpoint types are accepted; unavailable/exhausted resources
fail without falling back to software breakpoints. The registry excludes CCS UI
breakpoints. Managed IDs are invalid after worker/session recreation, and owned
breakpoints are removed before program or symbol loading. The stateless DSS CLI
bridge does not support these operations. Flash programming/quarantine and
post-power-cycle image-verification restrictions continue to apply.

Host/mock tests cover the API and simulated native DSS behavior. Physical
breakpoint activation, source stepping, and stop-time capture still require
explicit hardware acceptance with the selected CCS/probe/device combination.
The implementation uses TI's [DSS Breakpoint API](https://software-dl.ti.com/ccs/esd/documents/scripting_api/ccs_12.8.0/dss/docs/DS_API/com/ti/debug/engine/scripting/Breakpoint.html)
and [SourceStep API](https://software-dl.ti.com/ccs/esd/documents/scripting_api/ccs_12.8.0/dss/docs/DS_API/com/ti/debug/engine/scripting/SourceStep.html).

## F28P65x ePWM trip capture

Open `debug.manual` and call `c2000_readEpwmTrip` for an already connected core. For example:

```json
{"sessionId":"<session>","boardId":"<registered board>","coreId":0,"epwm":1,
 "routes":[{"source":"DCAEVT1","cmpss":3,"comparator":"high"}]}
```

Use the route declared by your firmware or schematic. Omitting `routes` reads only the ePWM. The tool reads `TZFLG`, `TZOSTFLG`, `TZCBCFLG` and each requested `CMPSSx.COMPSTS` once, using 16-bit C28x word addresses. It returns raw words, named bits, and the matching high/low comparator latch for each supplied route. A failed read preserves successful words and returns `partial: true`. The reads are sequential, leave flags intact, and cannot establish which input tripped first. On the daemon, the session selects the board and an optional `boardId` must match. For a direct runtime omit `boardId` and configure the F28P65x target name.

## Breakpoint and wrapped DLOG hardware acceptance

The [RAM fixture and build instructions](examples/breakpoint-dlog/README.md) exercise an opt-in branch of `acceptance:ccs:mcp`. The CPU1 firmware writes six samples into two four-word channels and publishes a sentinel before entering a known function. The check compares the stopped PC with the independently linked address, verifies the sentinel and unchanged halted CPU2 snapshot, and checks both normalized sample arrays. The JSON report contains the observed stop, snapshots, indices, and values. Physical acceptance requires a connected F28P65x bench and the two dedicated RAM images.

## Offline waveform analysis and comparison

Open `observability.metrics` on the `agent` surface, or use the `advanced`
surface. These tools operate on saved files without a board, debug session,
lease, or target access:

| Tool | Behavior |
| --- | --- |
| `c2000_analyzeWaveform` | Read one capture and compute per-channel statistics and optional step metrics |
| `c2000_compareWaveforms` | Align two captures and return errors, metric deltas and explicit threshold verdicts |
| `c2000_exportWaveformReport` | Export a standalone HTML overlay, structured JSON and a last-written SHA-256 manifest |

Analysis and comparison are available in `readonly`. Report export writes files
and requires `safe` or `full`. All input files must be inside configured read
roots, and `outputDir` must be inside a write root. Each export creates its own
`waveform-<uuid>` directory and does not overwrite an existing report.

Use `dlog.json` produced by `c2000_exportDlog` directly. Complete, consistent
DLOG captures are required; dimensions, ring indices, channel metadata and time
spacing are checked. SHA-256 hashes identify the exact imported bytes. DLOG
times remain **configured relative times**, not newly measured MCU timing.
For other offline sources, save this explicit interchange format:

```json
{
  "format": "c2000-waveform",
  "schemaVersion": 1,
  "timeSeconds": [0, 0.001, 0.002],
  "triggerTimeSeconds": 0.001,
  "channels": [{ "name": "voltage", "unit": "V", "values": [0, 8, 10] }]
}
```

Interchange files are classified `USER_PROVIDED`; they cannot claim hardware
evidence. Times must be finite and strictly increasing, names unique, and every
channel must match the time-axis length. Limits are 64 MiB per file, 65536
samples and 32 channels. Three samples in the example are enough for statistics,
but do not establish settling with the default five-sample hold requirement.

Call `c2000_analyzeWaveform` with a `capturePath` and optional `channels` and
`window: {startSeconds,endSeconds}`. Statistics include minimum, maximum,
absolute peak, mean, RMS, peak-to-peak and AC RMS (population standard deviation).
They are sample-weighted over the selected window; choose a steady-state window
when measuring ripple rather than including the entire startup transition.
No steady-state target is inferred from the last sample.

For a before/after comparison, call `c2000_compareWaveforms`:

```json
{
  "baselinePath": "/work/before/dlog.json",
  "candidatePath": "/work/after/dlog.json",
  "alignment": "trigger",
  "channels": [{
    "name": "voltage",
    "step": {
      "initialValue": 0,
      "targetValue": 10,
      "stepTimeSeconds": 0,
      "settlingBandPercent": 2,
      "minSettledSamples": 5
    },
    "limits": { "maxOvershootIncreasePoints": 0, "maxSettlingTimeIncreaseSeconds": 0 }
  }]
}
```

`start` alignment (default) subtracts each capture's first time; `trigger`
subtracts its recorded trigger time, including DLOG ring normalization.
`candidateTimeOffsetSeconds` adds an explicit further shift to the candidate.
Comparison windows and step times use these aligned seconds; analysis-only
windows and step times use the original source seconds. Alignment origins are
recorded. There is no automatic phase fitting that could hide a timing change.

Error metrics use the union of both sample grids within their overlap, with
linear interpolation and **no extrapolation**. Maximum absolute error includes
candidate spikes between baseline samples. RMSE and mean error are time-weighted
integrals of the piecewise linear difference; ordinary channel statistics remain
sample-weighted. Measurement deltas use each source's selected observed window,
whose start/end are reported; use a common window for comparable durations.

Step overshoot is directional and expressed relative to `abs(target-initial)`,
so falling steps and a zero target are supported. The settling band is the chosen
percentage of this same step size. Settling is the first observed sample after
the last out-of-band sample, provided the remaining tail contains at least
`minSettledSamples` samples. A short tail, a step outside the window, or a response
that remains out of band returns a null settling time and an explicit status.
This is evidence only through the recorded end, not a claim about future samples.
See the [step-response metric definitions](https://www.mathworks.com/help/control/ref/dynamicsystem.stepinfo.html)
for the initial/final-value convention; this implementation does not depend on MATLAB.

Without limits, the result is `COMPARED`, not an acceptance pass. Optional limits
are `maxRmse`, `maxAbsoluteError`, `maxOvershootIncreasePoints` (percentage points),
and `maxSettlingTimeIncreaseSeconds`. Missing required metrics cannot pass;
a demonstrated threshold violation remains `FAILED` even if another metric is
missing. Otherwise insufficient evidence is `NOT_COMPARABLE`. Zero-baseline
relative changes are null. Different units/time bases are not compared; source
board/core/evidence differences require `allowIdentityMismatch: true` and are
recorded as overrides. Firmware hash changes are reported, allowing deliberate
before/after firmware experiments without claiming firmware equivalence.

To export, call `c2000_exportWaveformReport` with:

```json
{
  "outputDir": "/work/reports",
  "request": { "kind": "comparison", "options": {
    "baselinePath": "/work/before/dlog.json",
    "candidatePath": "/work/after/dlog.json"
  }}
}
```

Use `kind: "analysis"` with analysis options for a single capture. The HTML is
self-contained, provides per-channel trace toggles, and uses at most 1024 display
points per trace while retaining bucket extrema. Computations use the full
selected samples. JSON contains source hashes, units, timing/evidence provenance,
metric definitions and threshold results; manifest hashes cover JSON and HTML.
All verdicts concern offline data and do not establish hardware acceptance.

## SysConfig configuration editing

Use `c2000_inspectSysConfig` and `c2000_updateSysConfig` to change existing
`.syscfg` settings instead of patching generated `board.c` / `board.h` files.
Both tools use the installed **official TI SysConfig CLI** and work with CCS
open or closed. They do not need JTAG, a board lease, or a debug session.
On the default `agent` surface, first call `c2000_openCapabilitySession` with
`capability: "configuration.sysconfig"` and a task-specific `reason`.
The tools are also available on the `advanced` surface. `readonly` permits
inspection only; saving requires `safe` or `full` and an allowed write root.

The CLI is discovered under the resolved CCS `utils/sysconfig_*/dist/cli.js`.
For a standalone installation or a project requiring a specific version,
set the following in the server configuration (paths are examples):

```json
{
  "sysconfig": {
    "cliPath": "/opt/ti/sysconfig_1.28.0/dist/cli.js",
    "timeoutMs": 60000
  },
  "ccs": { "c2000WarePath": "/opt/ti/C2000Ware_26_01_00_00_STS" },
  "filesystem": {
    "allowedReadRoots": ["/work/project", "/opt/ti/C2000Ware_26_01_00_00_STS"],
    "allowedWriteRoots": ["/work/project"]
  }
}
```

`sysconfig.nodePath` optionally selects a trusted Node executable. Commands
and CLI paths cannot be submitted through tool arguments. The SDK product
defaults to C2000Ware's `.metadata/sdk.json`; `productPath` can select another
SDK product inside an allowed read root. Device/package/part/context arguments
can be supplied when the file has no embedded `@cliArgs`; use the values from
the project's actual SysConfig build settings. In particular, explicitly
select CPU1 or CPU2 when the project configuration requires it.

Inspect the file to discover module IDs and instance names. Pass `instances`
to read settings and static choices, and `configurableIds` to narrow the result:

```json
{
  "syscfgPath": "/work/project/app.syscfg",
  "context": "CPU1",
  "instances": [
    { "moduleId": "/driverlib/gpio.js", "moduleInstanceId": "LED1" }
  ]
}
```

Use `moduleInstanceId: "$static"` for singleton/static settings. Copy the
returned `sha256` into the update's `expectedSha256`:

```json
{
  "syscfgPath": "/work/project/app.syscfg",
  "context": "CPU1",
  "expectedSha256": "<sha256 returned by inspection>",
  "dryRun": true,
  "changes": [
    {
      "moduleId": "/driverlib/gpio.js",
      "moduleInstanceId": "LED1",
      "configurable": "direction",
      "value": "GPIO_DIR_MODE_OUT"
    }
  ]
}
```

Updates preview by default. Set `dryRun: false` to save. The server loads the
original file and applies typed changes as a dependent script inside TI's
engine, runs its callbacks, validation, pin solver and code generation in a
temporary directory, then appends the validated settings to `.syscfg` using
an atomic replacement. Invalid values, pin conflicts, timeouts and detected
file changes prevent saving. Returned diagnostics include official warnings;
temporary generated artifacts are deleted and `artifactsPublished` is false.

Only `.syscfg` is published. After saving, **reload any open SysConfig editor
from disk and rebuild the project** to regenerate artifacts before loading
firmware. `requiresRebuild: true` makes this explicit. The hash check and
process-local edit lock protect against stale callers and detected external
changes; they do not coordinate unsaved changes in a CCS editor. Prefer the
official CCS SysConfig MCP for an actively edited IDE configuration.

This first implementation modifies existing instances, nested settings and
instance references; it does not create/delete instances, migrate devices,
or create new projects. Static choices are included when provided by module
metadata; dynamic choices and UI help remain available in the official editor.
For IDE integration, TI also documents its
[official SysConfig MCP proxy](https://software-dl.ti.com/ccs/esd/documents/users_guide_ccs_21.0.0/ccs_ai.html#using-other-ai-assistants),
which requires a running, MCP-enabled CCS workspace.

Run the host-only tests with `npx vitest run tests/sysConfig.test.ts`. To also
run the real F28P65x engine test, set `C2000_SYSCONFIG_CLI` to `dist/cli.js`
and `C2000_SYSCONFIG_PRODUCT` to C2000Ware's `.metadata/sdk.json` before running
that command. The real test creates a temporary configuration and never
accesses hardware or changes SDK examples.

## pytest HIL SDK

The package contains a pure-Python SDK under `python/`. Install it from a
release/offline bundle without resolving network dependencies:

```text
python -m pip install --no-deps ./python
```

The SDK reads daemon discovery metadata and calls authenticated public RPC. It
does not import CCS libraries, access XDS110/PCAN, or read SQLite tables.
Creating `c2000_board` calls `c2000_createDebugSession` with an explicit
`boardId` and CPU1/CPU2 core map; the daemon owns and fences the lease.
Fixture teardown closes the session and releases that lease.

```python
def test_cpu2_boots(c2000_board):
    c2000_board.load_programs(cpu1="cpu1.out", cpu2="cpu2.out")
    c2000_board.run(core_id=0)
    result = c2000_board.wait_for_variable(
        core_id=2,
        symbol="g_stBoot.uiIpcReady",
        equals=1,
        timeout=5.0,
    )
    assert result.matched
```

Normal `pytest` does not contact a daemon or target. Use
`C2000_HIL_MODE=mock` for a registered Mock daemon. Real hardware additionally
requires `C2000_HARDWARE_TEST=1`; the fixture skips when CCS/XDS110, a matching
board, requested PCAN capability, or two-board capacity is unavailable.

## Deterministic metrics and baselines

`c2000_createRunBaseline` regenerates `metrics.json` from durable job events and
available variable, DLOG, ERAD, and CAN evidence, then creates an atomic
baseline under `artifacts/baselines/`. Metrics retain raw numeric samples and
source selectors; statistics use linear-R7 percentiles and population standard
deviation. A baseline stores statistics plus a SHA-256 link to the source
`metrics.json`, so it does not replace measurement evidence.

`c2000_compareRunWithBaseline` rejects firmware, CPU image, test plan/version,
device, board-profile, or metric-schema mismatches by default. An explicit
`allowCompatibleComparison` records an `OVERRIDDEN` compatibility status.
Supported first-version rules are upper/lower bound, absolute difference,
relative increase, and p95/p99 upper bounds. Comparisons are artifacts and
never modify the original job verdict.

## Engineering verification and Skill evolution

Code/project changes can use `c2000_runEngineeringVerification`, the preferred
high-level workflow for deterministic Build → Map → Regression → Review
verification. Focused tools are `c2000_verifyBuild`, `c2000_verifyMap`,
`c2000_verifyRegression`, and `c2000_verifyReview`; use
`c2000_getVerificationResult` to retrieve durable results by
`verificationId`. Results preserve structured checks, hard gates, map metrics,
complete logs/evidence, freshness metadata, evidence classification, and
artifact completeness. Build PASS alone is not task completion.

The verification layer is host-side and sits above the existing daemon,
durable-job, worker, board-lease, and safety boundaries. It does not invoke an
LLM or accept arbitrary shell commands. Host regression is the default;
hardware regression requires explicit hardware mode and the existing durable
boundary. Mock remains simulation evidence only. See
[docs/engineering-verification.md](docs/engineering-verification.md).

The base Skill is canonical at `skills/c2000-multicore-debug/`; `.skills/` is a
generated mirror checked by `npm run verify:skill-sync`. The independent
`c2000-ipc-debug` Skill adds IPC-specific startup/test-method diagnosis, while
the `c2000-skill-improver` Skill and `src/evolution/` data layer support bounded
ADD/DELETE/REPLACE candidate edits, separated validation sets, promotion gates,
and a rejected-edit buffer. No evolution run overwrites production
`SKILL.md`; see [docs/skill-evolution.md](docs/skill-evolution.md).
Project-specific verification thresholds may be supplied through the configured
`verification.rulesFile`, subject to the existing allowed read roots.

## Evidence-driven improvement proposals

Outcome Analytics can produce deterministic, evidence-bound improvement
proposals for repeated MCP-owned patterns. The governance tools are advanced
only: `c2000_generateImprovementProposals`,
`c2000_listImprovementProposals`, `c2000_getImprovementProposal`,
`c2000_reviewImprovementProposal`, and
`c2000_exportImprovementImplementationPrompt`. A Proposal remains `draft` or
`ready-for-review` until an explicit reviewer approves it; approval only
exports a baseline-bound implementation prompt and never edits source,
`SKILL.md`, commits, pushes, or merges.

The pipeline suppresses firmware/environment-owned and insufficient-evidence
patterns, preserves protected safety/debug invariants, and requires an
isolated worktree plus independent replay/regression validation. Proposal
validation records baseline/candidate SHAs, tests, regressions, safety checks,
metric deltas, and an `improved`/`neutral`/`regressed`/`inconclusive` verdict.
Only a complete, non-regressed, safety-clean candidate is a merge candidate;
an approved Proposal or engineering validation is never an automatic merge or
hardware acceptance result.

An approved, `auto-eligible` Proposal can be run through the advanced-only
`c2000_startImprovementImplementation` control. It creates a fresh worktree
and candidate branch outside the source checkout, invokes only the configured
shell-free coding-agent command, replays the same host/mock validation on the
baseline and candidate, and commits only a validated candidate branch. The
MCP never edits `master`, pushes, creates a PR, or merges during implementation;
Round7 publication remains a separate explicit review-gated step. The feature is disabled
by default; hardware-required validation remains `NOT_RUN_HARDWARE` and cannot
produce a candidate commit. Use the companion get/list/candidate/cleanup tools
for audit and review.

## Controlled PR Review Pipeline

Round7 keeps candidate publication behind the advanced-only
`c2000_publishImprovementCandidate` tool. A candidate must remain a clean,
single-commit, baseline-bound `candidate-ready` run before its controlled
branch can be pushed and turned into a Draft PR:

```text
Candidate → Draft PR → CI / Review / Hardware Evidence
          → Merge Recommendation → Human Merge
```

`c2000_getImprovementPullRequest` reads the recorded PR and evidence, while
`c2000_refreshImprovementReviewEvidence` refreshes candidate-bound checks,
reviews, base/head identity, mergeability, and optional hardware evidence.
`c2000_getMergeRecommendation` is deterministic and fail-closed: missing or
inconclusive gates block, failures reject, and a recommendation never merges,
approves, force-pushes, enables auto-merge, or executes instructions from PR
comments. GitHub credentials stay in the server process; the coding agent only
receives its isolated worktree.

Review evidence collection follows GitHub `Link: rel="next"` pagination for pull
request reviews, code comments, issue comments, and CI checks. It uses a bounded
page budget and fails closed when that budget is exceeded or a pagination link
leaves the configured API host. The feedback synchronizer also rejects a pull
request with more than 500 feedback records before changing any stored status;
an incomplete remote page can therefore never be learned as removed evidence.

### Controlled review revision loop

After a PR review, use the advanced-only flow
`c2000_refreshReviewFeedback` →
`c2000_listRevisionProposals({ generate: true })` to classify/list sanitized untrusted evidence →
obtain explicit approval for a bounded Revision Proposal → start a fresh
isolated revision run from the exact candidate SHA → validate → publish a
normal fast-forward update to the existing PR branch. The original Proposal
is immutable. Edited or removed feedback invalidates dependent approval, and
the system never executes comment text, applies suggestions, clears
`CHANGES_REQUESTED`, replies to reviewers, force-pushes, amends, rebases, or
merges automatically.

### Post-merge outcome evaluation

After a human merges a controlled PR, the daemon creates a deferred evaluation
record. The advanced-only `c2000_listPostMergeEvaluations`,
`c2000_getPostMergeEvaluation`, and `c2000_refreshPostMergeEvaluation` tools
wait for a runtime/release identity containing the merged SHA, then compare a
frozen baseline with comparable post-merge Outcome Events. Verdicts are
`improved`, `neutral`, `regressed`, or `inconclusive`; mixed firmware,
mock/hardware, runtime, or test-plan identities fail closed. A regression can
produce a human-only `c2000_getRollbackRecommendation` result and a reviewed
follow-up Proposal, but this MCP never reverts source, changes production,
restarts a daemon, pushes, or merges. Evaluation data is governance metadata
and does not change Debug, Job, lease, or safety semantics.

### Cross-improvement policy learning

Completed Improvement outcomes can be summarized across the retained Proposal,
implementation, review, and post-merge records. After a larger evidence floor,
the advanced-only meta tools may create an `EngineeringPolicyRecommendation`.
It is evidence and guidance, not a policy mutation: human review must convert
it into a normal ready-for-review Improvement Proposal before the existing
approval, implementation, PR, merge, and post-merge evaluation lifecycle runs.
Insufficient history is reported as `INSUFFICIENT_META_HISTORY`; legacy records
without a policy hash remain identifiable as legacy. The meta layer never
directly edits policy, source, Skills, ToolDefinitions, or Git state, and it
does not treat historical correlation as causal proof.

## 0.5 CAN evidence and job semantics

Physical two-board acceptance defaults to `trafficMode: "firmware-driven"`.
The board firmware transmits, PCAN passively observes the physical bus with
hardware and host timestamps, and the peer firmware counters/last-frame
variables plus optional application assertions close the evidence chain.
`FULL_HARDWARE_EVIDENCE` requires matching firmware TX, bus, and firmware RX
evidence; Mock always reports `SIMULATION_EVIDENCE`. A successful PCAN write is
only `QUEUED_TO_ADAPTER`, not delivered.

PCAN native access now runs in `c2000-can-worker`; daemon and board-worker
processes do not load Koffi or `PCANBasic.dll`. SQLite channel leases fence old
worker generations. Two-board permits and leases are acquired atomically.
Scheduler job capacity (`maxActiveJobs`) is independent of physical-board
capacity (`maxParallelBoards`) and includes priority, aging, and starvation
evidence. Retry policies, `step.on`, attempt persistence, and abort-aware
cancellation are enforced by the job engine.

Required branch protection checks are `Fast CI`, `Deep CI`, and `Packaging CI`.
Release artifacts contain a runtime manifest, SHA-256 metadata, and CycloneDX
SBOM. Automated CI does not claim real XDS110/PCAN/two-board hardware success;
that remains an explicit manual hardware workflow.

## Round 4 execution safety

`scheduler.maxParallelBoards` is now a daemon-wide physical-board limit.
Every board flow obtains a `BoardExecutionPermit`; two-board CAN flows obtain
both permits atomically and fail immediately with
`InsufficientBoardConcurrency` when the limit is below two. Daemon health
reports the limit, active holders, and waiting requests.

Board leases are fencing contracts. Every lease has a monotonically increasing
token/generation, and every board-bound command carries its complete lease
context through the Daemon to the Board Worker. Both layers reject expired,
invalidated, identity-mismatched, or stale-generation commands. Repeated
renewal failure records events, invalidates the lease, and stops further target
commands.

PCAN hardware uses the optional Koffi native binding. Windows x64 dynamically
loads the official PEAK `PCANBasic.dll`; install the official PEAK PCAN-Basic
package. macOS x64 and Apple Silicon can use the third-party
[MacCAN PCBUSB](https://mac-can.github.io/drivers/libPCBUSB.html) library
(version 0.13 or newer) with supported PCAN-USB/USB FD devices, for channels
1–8. PEAK does not provide an official macOS PCAN-Basic library, and MacCAN is
not compatible with every PEAK adapter. Neither vendor's binaries are
redistributed; set `C2000_PCAN_BASIC_LIBRARY` when automatic discovery fails.
Hardware mode never falls back to Mock CAN. The backend supports Classical CAN
with 11/29-bit IDs, DLC 0–8, and 125/250/500 kbit/s or 1 Mbit/s. Hardware
preflight is explicitly opt-in:

```powershell
$env:C2000_PCAN_HARDWARE_TEST = "1"
npm run verify:pcan:hardware
```

Without opt-in this prints `SKIPPED` and touches no hardware. Passing preflight
does not mean two-board CAN acceptance passed.

Detached daemon management:

```powershell
npm run build
npm run daemon:detached
npm run daemon:status
npm run daemon:stop
```

The launcher returns after health is ready, avoids duplicate daemons, and stop
uses authenticated local RPC rather than unconditional `taskkill`. For
production Windows deployment use a service manager such as NSSM; these npm
scripts are not a complete Windows Service manager.

Runtime artifacts are platform-, architecture-, and native-binding-specific.
Each build clears `dist/src`, writes the native bindings and
`runtime-manifest.json`, and doctor verifies platform, architecture, ABI, and
binding SHA-256. The Windows x64 release is a standalone offline bundle with
the fixed Node.js `22.12.0` runtime (modules ABI `127`) inside the package; its
users do not install Node or choose an ABI. Other platforms continue to use
developer-built component artifacts.

### Developer runtime versus installed runtime

`package.json` engines describe the Node versions supported by the developer
toolchain (`npm ci`, build, test, and packaging). They are not a prerequisite
for installing the Windows offline release. The installed Windows MCP is
launched by its private `runtime/node.exe`; `process.execPath` is intentionally
that private executable for the proxy, daemon, board worker, CAN worker,
supervisor, and doctor. Building from source requires Node.js and npm;
installing the Windows offline bundle does not.

## What It Solves

This server avoids controlling "whatever target CCS UI has focused". Every tool call takes a logical `sessionId`; every core operation takes an explicit `coreId`.

- `coreId = 0`: `C28xx_CPU1`
- `coreId = 2`: `C28xx_CPU2`
- Mock adapter is complete enough for development and smoke tests.
- CCS adapter has an experimental persistent DSS bridge that calls CCS Scripting / Debug Server APIs directly. Physical-board acceptance has passed for connect/load/snapshot, launch, and CPU1/CPU2 run-pause isolation.
- Debug control tools are all registered with a `c2000_` prefix to avoid collisions with TI official MCP tools.

## Boundary With TI Official MCP

TI official MCP debug control tools such as `continue`, `pause`, `reset`, `connectTarget`, `disconnectTarget`, and `getTargetState` are not used as the F28P65x dual-core automation path. Those tools may depend on the active target selected inside CCS or CCS Theia.

This MCP must not wrap those TI official debug control tools for dual-core control. F28P65x debug automation uses this server's own tools, backed by `DebugAdapter` implementations:

- `c2000_continue`
- `c2000_pause`
- `c2000_reset`
- `c2000_connectTarget`
- `c2000_disconnectTarget`
- `c2000_getTargetState` (connection/run state only; it does not read PC)
- `c2000_loadProgram`
- `c2000_loadPrograms`
- `c2000_getMulticoreSnapshot`
- `c2000_analyzeRamOwnership`
- `c2000_diagnoseBootHandoff`
- `c2000_waitForIpcReady`
- `c2000_reloadResetRunToMain`
- `c2000_launchAndRunIpcAcceptance`
- `c2000_runResidentIpcDebug`
- `c2000_launchResidentIpcDebug`
- `c2000_runIpcAcceptance`
- `c2000_runBootHandoffDiagnosis`
- `c2000_runReloadAndDiagnose`
- `c2000_runFullDebugBundle`

Build, project, or SysConfig discovery may still be handled outside this server, but per-core debug control must go through `c2000-multicore-mcp` and its adapter layer. The real CCS path must call the specific core's CCS Scripting / Debug Server `DebugSession`, for example `session.target.run()` or `session.memory.loadProgram()`, after resolving that session by `corePattern`.

MCP clients can call `c2000_getDebugBoundary` before touching the target. It returns machine-readable guarantees including `officialTiMcpDebugControlsUsed: false`, `activeTargetAllowed: false`, `uiFocusRequired: false`, `requiredPerCoreInputs: ["sessionId", "coreId"]`, the CPU1/CPU2 `coreId` convention, the forbidden TI official debug tool names, the `c2000_` debug tools that must be used instead, and the CCS DebugSession methods used by the real adapter. `c2000_continue` is intentionally reported as non-blocking and maps to `session.target.runAsynch()` so the MCP call can return after issuing the per-core continue command.

The same boundary report also states that the real adapter is `CcsScriptingAdapter` with `PersistentDssBridge` as its default bridge, and that `DssCliBridge` is not used for F28P65x debug automation. This matters because the persistent bridge keeps per-core DebugSession objects alive and addressable by `adapterSessionId + coreId`.

`CcsScriptingAdapter` and `PersistentDssBridge` both fail closed when a successful CCS response omits or mismatches the requested `coreId` and `coreName`. The returned `coreId` must be a number equal to the requested core ID, and the returned `coreName` must be a string equal to the requested core name; malformed identity values are rejected rather than treated as active-target evidence. A response without explicit core identity is treated as `CoreIdentityMissing`, not as an acceptable active-target result.

For F28P65x CPU2 RAM builds that place sections in `RAMGSx`, `c2000_loadProgram` and `c2000_loadPrograms` prepare GS RAM ownership before loading CPU2. When a `.map` file is supplied through `mapUri`, or can be derived next to the `.out`, the manager parses the map (only the `MEMORY CONFIGURATION` section) and computes the required GS owner bits for CPU1. **Multiple used `RAMGSx` regions are OR-combined into a single `MEMCFG_GSXMSEL` write** so later bits do not overwrite earlier ones (for example RAMGS4+RAMGS5 → value `0x30`). When `readMemory` is available, that write is applied as **RMW** (`current | requiredMask`) so unrelated GS owner bits already set on CPU1 are preserved. If no usable map is available, it keeps the previous RAMGS4-only fallback (`value: 0x10`) for compatibility, logs a warning, and appends the fallback reason to `LoadedProgramInfo.warning`. Program/map paths accept `file://` URLs, surrounding quotes, `~`, and relative paths via `normalizeProgramUri`. The write uses an explicit CPU1 DebugSession memory write to `MEMCFG_GSXMSEL` at `0x0005F444` on the DATA page through `DebugAdapter.writeMemory`. This mirrors TI's dual-core RAM ownership requirement and still uses the self-managed `sessionId -> coreId -> DebugSession` path; it does not call TI official MCP debug controls and does not depend on CCS UI focus.

## Install

### Moving to another machine

Run the installer on the destination machine so Codex registration uses the
local Node executable, MCP entrypoint, and config file. Pass
`--workspace <absolute firmware directory>` to set the default CCS workspace
and the firmware search and read roots. For a custom `--config` file, update the
workspace, read and write roots, and runtime, SQLite, and probe queue paths for
the destination before installing.

For physical debugging, set `adapter` to `ccs` and configure the local
`ccs.installPath`, `ccs.c2000WarePath`, and `ccs.ccxmlPath` as needed. Supply a
target configuration that matches the actual device and probe serial.
Run doctor, then use `c2000_getServerHealth`, `c2000_getEnvironment`, and
`c2000_getHardwarePreflight` to check the adapter mode, resolved TI paths, and
detected probes. The paths in `examples/launch-f28p65x-ram-debug.json` are
relative to `ccs.workspacePath` and use the configured default `.ccxml`.

### Standalone offline install (Windows x64)

Download the single release asset
`c2000-multicore-mcp-x.y.z-offline-win32-x64.zip`, extract it on the target
machine, and double-click `install.cmd` (or run the launcher from PowerShell):

```powershell
.\install.cmd
```

No Node.js, npm, npx, Git, GitHub CLI, Python, Visual Studio Build Tools, or
Internet connection is required. The ZIP contains the fixed private Node
runtime, MCP bundle, native bindings, installer, manifest, checksums, and
skill. The installer verifies all of them and then uses only the included
`runtime\\node.exe`. The default per-user install is
`%USERPROFILE%\\.c2000-multicore-mcp`; no system `PATH`, HKLM, or Program Files
entry is modified.

If Codex is not installed, keep the MCP runtime installation and skip
registration:

```powershell
.\install.cmd --no-register
```

Without the Codex CLI, a normal install falls back to an idempotent managed
block in `%USERPROFILE%\\.codex\\config.toml` and preserves unrelated settings
and MCP servers. See [README-OFFLINE.md](README-OFFLINE.md) for upgrade,
uninstall, external CCS/PCAN prerequisites, and the internal runtime metadata.

### Online bootstrap

The Windows online bootstrap still requires an authenticated GitHub CLI only to
download the offline ZIP. It then invokes the same bundle installer, so online
and USB/internal-network installation share one installation path:

```powershell
gh release download -R gjjisadog/C2000_Multicore_Debug_MCP -p install-release.ps1 -O - |
  powershell -NoProfile -ExecutionPolicy Bypass -Command -
```

macOS continues to use the existing authenticated release bootstrap:

```bash
gh release download -R gjjisadog/C2000_Multicore_Debug_MCP -p install-release.sh -O - | bash
```

The macOS bootstrap accepts Node.js 20.19+, 22.12+, or 24.x and can reuse a
compatible Homebrew `node@20`, `node@22`, or `node@24` installation when the
system-default Node.js release is unsupported. It selects the native package
architecture from the selected Node.js executable, so an x64 Node running under
Rosetta receives the x64 package and an ARM64 Node receives the ARM64 package.
Both online bootstrap scripts use the latest GitHub release by default; set
`C2000_MCP_VERSION` to pin the package version.

The release tag and assets must exist before these download commands can be
used. Windows end users do not need the GitHub CLI when they already have the
offline ZIP.

Useful options:

- `--config /absolute/path/config.json` preserves an existing hardware config.
- `--workspace /absolute/path` sets the default allowed program/read root.
- `--scope project` writes project-scoped Codex MCP configuration.
- `--no-register`, `--no-skill`, and `--no-doctor` opt out of individual steps.
- `--json` emits a machine-readable installation result.

The installer prefers the official `codex mcp add` command. If the Codex CLI
cannot be launched, it writes a clearly marked, replaceable block to
`~/.codex/config.toml` (or `.codex/config.toml` with `--scope project`) without
rewriting unrelated configuration.

### Install from source

Windows x64 should use the isolated source installer:

```powershell
npm run install:source:windows
```

Pass installer options after `--`, for example:

```powershell
npm run install:source:windows -- --config C:\absolute\c2000.json --force
```

This developer-only path validates the complete developer Node version and
builds from a disposable source tree under a unique temporary directory. If
the checkout dependencies are healthy, the build reads them through a temporary
junction; otherwise `npm ci` runs only in the disposable tree. The repository's
`node_modules`, `dist`, and active Codex runtime are never cleaned or replaced,
so an existing Codex MCP connection does not have to be disconnected before an
upgrade. The temporary staging directory is removed on success or failure.
When the source/build identity changes, the installer automatically activates
an immutable build-fingerprinted sibling slot and leaves the old slot intact;
`--force` is only needed when an intentionally identical artifact must be
installed again.

Installed Codex registrations now pass `current.json` to the MCP supervisor.
After a later install passes its doctor check, each connected supervisor waits
for a running daemon to report the installed runtime identity and for its
current requests to finish, then starts the new immutable runtime and
checks its actual `tools/list` response against the previous runtime. If the
catalog is unchanged, existing Codex and other MCP clients can continue using
the new implementation on the same stdio connection. A startup failure
restores the old runtime and is retried when the daemon instance changes. A
changed catalog restores the old runtime and requires a fresh client session.
Both reasons are reported on stderr. In-flight tool
requests are never replayed. An MCP client that was connected before this
supervisor option was installed needs one reconnect to acquire it. Codex does
not guarantee that a running agent will discover new tool names or schemas
without a new session.

The lower-level cross-platform development sequence remains:

```bash
npm ci
npm run build
npm run doctor
```

`npm run build` first type-checks production sources with the pinned TypeScript CLI (`lib/_tsc.js`), then invokes esbuild for the proxy, daemon, board-worker, CAN-worker, and installer entrypoints. It emits CommonJS self-contained bundles under `dist/src/` plus the required `better_sqlite3.node` and Koffi binding. `npm run typecheck` is also available as a standalone quality gate. If build fails after a partial `node_modules`, reinstall with `npm ci`. The exact Node `22.12.0` runtime is required only for the Windows release build (`C2000_FIXED_RUNTIME_BUILD=1`); source developers may use the supported developer engine range.

## Host performance and transport behavior

`npm run benchmark:debug` measures real loopback TCP requests against a mock
server, using the same read command with a fresh connection or a persistent
DSS channel. It reports measured connection/command counts, latency p50/p95/p99,
and observed process RSS. Set `C2000_BENCHMARK_ITERATIONS` (10–100000; default
200) to change the run length. Results are host/mock evidence; they include the
mock server and are not measurements of CCS, JTAG, or MCU timing.

If a DSS connection fails after a command was sent, its hardware outcome is
unknown. The channel reports the failure with `requestSent: true` and does not
replay the command. A later explicit call opens a new connection; inspect target
state before deciding whether to repeat an operation. Connection failures before
sending are marked `requestSent: false`.

The local daemon RPC accepts requests up to 4 MiB, 64 open connections, 64 active
requests globally, and 8 per connection. Idle connections expire after 30 seconds;
active operations are allowed to finish. Requests remain counted while their
handlers run even if their clients disconnect. Oversized frames and excess
connections/requests close the affected connection. Responses are limited to
128 MiB. Request, connection, concurrency, and idle limits can be overridden
through `LocalRpcServerOptions.limits` when embedding the server; they are not
configuration-file settings.

Variable-stream export takes a fixed sample checkpoint, reads pages of up to 256
samples, and writes JSONL in approximately 64 KiB chunks to an atomic temporary
file. Exports of the same stream are serialized. Sampling checkpoints still
commit each sample and its statistics in one transaction; export bookkeeping
cannot overwrite sampling progress or terminal state.

## Start

Mock mode:

```bash
C2000_MCP_CONFIG=./examples/f28p65x.config.json npm run dev
```

Built server:

```bash
C2000_MCP_CONFIG=./examples/f28p65x.config.json npm start
```

## F28374S and XDS100v2

Use `examples/f28374s-xds100v2.config.json` for the single-CPU F28374S target.
Set the CCS install/workspace paths and replace `REPLACE_WITH_XDS100_SERIAL`
in both the JSON and `examples/targetConfigs/F28374S_XDS100v2.ccxml` with the
actual probe serial. Run `ccs_base/common/uscif/xds100serial` (`.exe` on Windows)
inside your CCS installation to enumerate XDS100 probes. The target configuration
is based on TI's F2837xS XDS100v2 configuration and selects `tms320f28374s.xml`.

```bash
C2000_MCP_CONFIG=./examples/f28374s-xds100v2.config.json npm run dev
```

Register the board with `device: "F28374S"` and the same serial/ccxml, then create
a session with only `{ "coreId": 0, "coreName": "C28xx_CPU1", "corePattern": "C28xx_CPU1" }`.
Connect, load, run, pause, reset and read variables through the existing explicit
`sessionId`/`coreId` tools. In a mixed-device installation, supply this `coreMap`
explicitly when creating the F28374S session. Host readiness uses the selected
board's registered F28374S or F28P65x device, with the configured topology as
the fallback for other devices and standalone checks.

Host preflight now includes XDS100 enumeration alongside XDS110 and XDS2xx.
XDS100 v1/v2 and v3 identities use the same serial routing; select the actual
probe driver in CCS when using a version other than v2. A missing enumeration
utility or driver is reported as a structured preflight failure, never as a
connected probe. The example serial placeholder must be replaced before board
registration.

For a configured single-CPU target, program discovery/readiness checks require
only its CPU1 image, including ordinary `.out` names without a CPU1 suffix.
On the `agent` surface, open `debug.manual` with `c2000_openCapabilitySession`
to call `c2000_getAcceptanceReadiness`. For a debug session that loads a program,
use the initially visible program-loading tools directly; then use the tools listed
by readiness. With the `safe` profile, `advanced` exposes these tools directly.
Dual-CPU isolation, CPU2 boot/IPC workflows and F28P65x-specific Flash bank/ERAD
features remain device-specific; do not use them for F28374S. Existing F28P65x
paired workflows retain their CPU1/CPU2 artifact checks. F28374S/XDS100v2
support has host/mock regression coverage; physical connection and Flash/RAM
programming still need validation with that board and probe.

## Persistent daemon, jobs, and board ownership

The stdio executable is a short-lived MCP proxy. It discovers or starts a
loopback-only `c2000-debugd`, then forwards calls with a per-daemon local token.
Closing a stdio client therefore does **not** dispose board workers, debug
sessions, DSS children, leases, or queued jobs. The daemon keeps SQLite state
in `storage.sqlitePath` (WAL enabled by default) and starts one worker per
registered `boards[]` entry. A non-mock worker checks that its `.ccxml` binds
the expected debug-probe serial before it starts. An atomic runtime lock prevents
concurrent proxies from starting two daemons against the same database. If a
daemon is restarted, the MCP proxy safely rediscovers its endpoint and token
once after a connection or authentication failure; it never retries a request
that merely timed out after dispatch.

Use the daemon/job surface for multi-board work:

- `c2000_getDaemonHealth` reports daemon, worker, job, and read-only database-consistency state.
- `c2000_listBoards` reports persisted registrations, leases, workers, and quarantine state.
- On `BoardLeased`, call `c2000_releaseBoardLease` with `boardId` to inspect
  the holder. Show `confirmationPrompt` to the user and, after explicit
  approval, call again with the preview's `leaseState.leaseId` as
  `confirmedLeaseId`. The daemon rechecks the current lease, closes an idle
  interactive session, or requests cancellation of the entire owning job at a
  safe step boundary. Check job completion and board availability before
  retrying the blocked operation.
- `c2000_registerBoard` validates a serial-bound `.ccxml`, persists the board,
  and starts its isolated worker. Use it when health reports
  `boards.registrationRequired: true`; no daemon restart is required.
- `c2000_recoverBoard` defaults to a dry run and can restart only the daemon-owned
  worker for one board. It deliberately never terminates an external CCS/DSS owner.
  For an `OPEN` session left by an earlier stopped worker, dry-run with
  `reconcileStaleSessions: true`. After verifying that no external CCS/DSS
  process owns the probe, repeat with `dryRun: false`,
  `reconcileStaleSessions: true`, and `confirmNoExternalDebugOwner: true`.
  The old row becomes `ABANDONED` with an audit record; only worker-confirmed
  adapter and probe cleanup becomes `CLOSED`.
- `c2000_submitTestPlan` returns a stable `jobId` immediately; use
  `c2000_getTestRun`, `c2000_listTestRuns`, `c2000_cancelTestRun`, and
  `c2000_getTestArtifacts` afterwards.
- `c2000_getTestRun` accepts `waitForTerminalMs` from `0` to `30000`; use it
  after submission when the caller needs the terminal result instead of
  issuing repeated client-side status polls.
- A daemon stop marks in-flight runs `RECOVERING`. Startup makes a
  **persisted-metadata-only** decision: it creates fresh worker/session state
  and may restart an authorized RAM plan from its declared whole-board safe
  boundary. It does not restore a former DSS `DebugSession`, nor read/reconcile
  XDS110 ownership, CPU state/PC, loaded ELF hashes, fault-hook readback, or a
  CAN adapter session. Non-idempotent interruptions become
  `NEEDS_MANUAL_INTERVENTION` instead of being replayed. Reconcile events carry
  these explicit capability flags as evidence.

Durable safety regression plans use a strict discriminated step schema. An
unknown field, a missing `coreId`, or a core other than F28P65x CPU1 `0` and
CPU2 `2` is rejected before the job is persisted. Session-scoped steps must
follow `launchMulticore` in the same board flow; they never attach to a session
left by an earlier daemon generation.

Recovery has a separate compatibility parser for plans already persisted by
the former permissive v1 schema. It accepts only the nine original step types,
normalizes a missing legacy `delayMs` to zero, and discards old passthrough
noise before strict validation. New target-control steps and plans containing
`safetyGuards` never use that compatibility path, so migration cannot silently
remove a guard or make a non-replayable step replayable.

Supported target-oriented durable steps are:

- `launchMulticore`: `loadPrograms` is explicit and defaults to `true`.
  `false` creates a connect-only session and never supplies a program path or
  sets a core's `load` flag. `loadSequence` accepts `cpu1-then-cpu2` or the
  explicit `cpu1-run-before-cpu2` RAM-ownership sequence. A second launch is
  rejected when loading is requested without a complete CPU1/CPU2 artifact
  pair; CAN-only plans explicitly use connect-only launch when no artifacts
  are declared. Artifact assignments may include optional `cpu1OutSha256`,
  `cpu2OutSha256`, `cpu1MapSha256`, and `cpu2MapSha256`; declared hashes are
  checked against the host files before a target session is created and are
  returned as `artifactPreflight`. CPU1/CPU2 companion images may use different
  profile-qualified names such as `DK9_RUNTIME_ACCEPTANCE` and
  `DK9_CE_PRELOADED_VALIDATION` when their normalized build family, device, and
  RAM/Flash configuration agree. A second launch is rejected while the board flow still owns
  an active session; a default or
  `on: always` cleanup must return the same session identity with `closed: true`
  before another launch. Missing or non-true success, missing closure, or an
  identity mismatch leaves the daemon session OPEN for recovery and makes
  durable finalization quarantine the ownership-uncertain board before
  releasing its lease.
- `assignExpressions`: `{ assignments: [{ coreId, expression, value, verify }] }`.
- `injectFaults`: `{ faults: [{ label?, coreId, expression, value, verify }] }`.
- `captureExpressions`: `{ label?, reads: [{ label?, coreId, expressions }],
  sampleCount, intervalMs }` for a bounded evaluation window.
- `waitForExpressions`: `{ conditions: [{ label?, coreId, expression,
  expected }], timeoutMs, intervalMs }`.
- `runCores`: `{ coreIds, monitorMs, intervalMs }`. It is non-idempotent:
  interruption is never retried or replayed. `monitorMs` provides a bounded
  window for plan safety guards while the selected cores run, and must be
  positive whenever the plan declares guards.
- `haltCores`: `{ coreIds }`. Repeating a halt is safe, so this step is the
  only new execution-control step classified `SAFE_RETRY`.
- `reconnectAfterTargetReset`: records a connected baseline, then waits for an
  adapter-observed `Disconnected` requested core, an explicit target-read
  inaccessibility transition, or fresh firmware `resetEvidence`. Evidence must
  declare `freshness` as `transition-to-expected`, `monotonic-increase`, or
  `value-change`; an already-set latch is not accepted. Safety guards continue
  at their configured cadence while the target remains readable, pause only
  across the observed disconnect, and resume immediately after reconnect. The
  step can load symbols only, requires all reset evidence and cause reads to
  stay within `coreIds`, requires every `resetCauseReads` result to be readable,
  and optionally runs CPU1 before CPU2. Guarded post-reconnect runs check the
  guard immediately after each run and throughout CPU1 settle. It never calls
  reset, program load, or a PC write. Timeout fails closed as
  `TargetResetNotObserved`.
- `restorePrograms`: an `on: always` isolation step with explicit CPU1/CPU2
  `{ coreId, outPath, mapPath, outSha256, mapSha256 }`. Before target access it
  validates every path against `allowedReadRoots` and every SHA-256. It then
  performs halt → `loadPrograms` with map-required GS ownership → halt, and
  never runs a core or writes PC. Any failure, including path/hash preflight,
  triggers a fenced halt attempt; an unconfirmed halt quarantines the board.
- `resetReconnectCapture`: `{ coreIds, resetType, settleMs, reload,
  loadPolicy, reads }`, where `reload` is `none`, `symbols`, or `programs`.
  It performs one explicit reset → reconnect → optional reload → capture
  sequence; symbol reload uses `c2000_loadSymbols` and never programs Flash.

Expression assignment, fault injection, run, externally observed reset
reconnect, program restore, and reset/reconnect are non-idempotent checkpoints.
An interruption is routed to manual intervention, not retried or restarted
from the beginning. Every sub-operation carries the
job's current lease secret, fencing token/generation, worker identity,
`sessionId`, and explicit `coreId`. Job finalization closes the current session
before releasing the lease even when a plan omits `cleanup` or fails midway.

Passed capture outputs are persisted in SQLite step results. Terminal export
atomically publishes `expression-snapshots.json`; its SHA-256 and size are
committed in `manifest.json` as `evidence:expression-snapshots`, with the
manifest written last as the artifact commit marker. Assignment, injection,
wait, capture-summary, and reset/reconnect results are embedded in the same
manifest under `durableStepResults` (capture arrays remain only in the hashed
snapshot file to avoid duplicating large windows). The shared portable-evidence
sanitizer recursively removes sensitive keys from objects and arbitrarily
nested arrays, including evaluator error details, without changing the SQLite
run record.

Optional plan-level `safetyGuards` declare bounded `eq` conditions with an
explicit `coreId`, expression, and expected value, plus the cores to halt.
Guards start only after `launchMulticore` establishes the current session. The
engine checks them before and after target steps; guarded wait, delay, and run
monitor windows poll them serially through the board worker. No guard read runs
concurrently with another target command. The first mismatch issues a fenced
`haltCores` using the job's current lease, records the evaluation and halt
evidence, and fails the job without retry; an unreadable guard is treated the
same way. If the halt cannot be confirmed, the board is quarantined before its
lease is released. `restorePrograms` and `cleanup` remain executable as
`always` isolation paths after that failure. Guard evaluation is deliberately
skipped before `reconnectAfterTargetReset`, when disconnection is expected,
and resumes immediately after reconnect/capture completes.

Resource limits are fail-closed: at most 128 steps, 256 assignments or faults,
64 read groups, 128 expressions per read, 256 wait or IPC-ready conditions,
1,000 samples,
10,000 expanded evidence values per step, and 20,000 per plan. Labels are at
most 128 characters and expressions/string values at most 512. Durable
timeouts and delays are capped at 24 hours; polling intervals and load/reset
settles are capped at 60 seconds. Runtime output is capped at 2 MiB per step
and 8 MiB across all boards in one job. Terminal export applies the same
8 MiB portable-evidence ceiling, so a multi-board run cannot obtain a separate
budget for each board and then exceed the artifact budget.

Retry policies accept only declared durable step-type keys, with at most one
entry per step type (18 entries total). `maxAttempts` is the total attempt
count, including the first execution, and is capped at 10 in both numeric and
structured forms. Structured `maxAttempts: 1` means no retry. For compatibility,
the legacy numeric shorthand `0` also means one total attempt; it never creates
an unbounded or zero-execution loop. NON_IDEMPOTENT steps still never retry,
regardless of their configured policy, while RECONCILABLE steps must reconcile
before each retry and cannot exceed the same attempt cap.

For the A sequence that needs CPU1 initialized before a CPU2 RAM image is
loaded, `launchMulticore.loadSequence.mode: cpu1-run-before-cpu2` already has
the precise server-side ordering CPU1 load/halt → CPU1 run/settle → CPU2
load/halt → CPU1 halt. It leaves both cores halted and does not rely on CCS UI
focus or an active-target selection.

The manifest is the publication transaction boundary. Failures before it is
written restore the previous manifest/snapshot pair. Artifact indexing or
hash/stat registration failures after publication retain the committed files
and their valid references while marking the export index `FAILED` for later
recovery. If explicit cleanup and the engine's fenced final cleanup both fail,
the job fails and the board is quarantined before its lease is released.

To use real multiple boards, add unique `boardId`, `probeSerial`, `ccxmlPath`,
and tags in `boards[]`, or register them through `c2000_registerBoard`; do not
leave probe allocation to CCS UI focus. Board-bound launch tools fail fast with
`ProbeBindingMissing`, `nextTool: "c2000_registerBoard"`, registered board IDs,
and the standard `{ cpu1: 0, cpu2: 2 }` core convention instead of falling
through to an unfenced local launch.

Example runtime registration:

```json
{
  "boardId": "dk9-cl650001",
  "probeSerial": "CL650001",
  "device": "F28P65x",
  "ccxmlPath": "/allowed/path/TMS320F28P650DK9-CL650001.ccxml",
  "tags": ["dk9"]
}
```

### F28P650DK8 + X200/XDS2xx

For the DK8 board with an X200 (XDS2xx) USB debug probe, start from
[`examples/f28p650dk8-x200.config.json`](examples/f28p650dk8-x200.config.json).
The example binds device `F28P650DK8` and CPU1/CPU2 as cores `0`/`2`. Enter
your probe serial and the absolute path of your `.ccxml` in the configuration.
The `.ccxml` serial binding and the registered `serialNumber` must match. A
reference file is available at
`examples/targetConfigs/F28P650DK8_XDS2XX_S200-1A2F00022635.ccxml`.

```json
{
  "boardId": "dk8-x200",
  "probeSerial": "REPLACE_WITH_XDS2XX_SERIAL",
  "device": "F28P650DK8",
  "ccxmlPath": "/absolute/path/to/serial-bound-dk8.ccxml",
  "tags": ["dk8", "x200", "xds2xx"]
}
```

## Two-board CAN acceptance

`c2000_submitMultiBoardCanAcceptance` creates a durable `CAN_PAIR` group,
allocates both board leases, launches isolated sessions, synchronizes the pair
at a timeout-bounded barrier, starts the chosen cores, and records each
direction, frame capture, optional expression observation, and failure in
SQLite. It returns a `jobId` immediately. Querying the job exposes `can.group`
and `can.results` in addition to ordinary step history.

Start with
[`examples/two-board-can.mock.config.json`](examples/two-board-can.mock.config.json)
and
[`examples/two-board-can.mock.request.json`](examples/two-board-can.mock.request.json).
The profile must contain both `board-a → board-b` and `board-b → board-a`
directions. It can declare `drop`, `delay`, or `bus_off` fault scenarios and
cross-board `c2000_evaluateMany` observations.

`profile.adapter: "mock"` is a deterministic simulation only. It validates
pair lifecycle, barriers, matching, injected faults, proxy independence, and
persisted evidence; it does **not** prove real wiring, bit timing, transceiver
state, firmware ISR behavior, or physical frame delivery. The safe default is
`"hardware"`, which fails with `CanAdapterUnavailable` until an application
supplies a real `CanBusAdapter` (USB/CAN, PCAN, Vector, or firmware-backed).
Never report a Mock result as hardware CAN acceptance.

The repository includes no operational SocketCAN, PCAN, Kvaser, or Vector
backend, and the default hardware adapter intentionally fails closed. Firmware
expression observations are debug-side evidence, not independent bus-frame
capture. `acceptance:can:hardware` is configuration preflight only; it sends no
CAN traffic and controls no target.

### Persistent P1 CAN orchestration

Board groups now persist member lease/worker/session evidence, named barriers,
profile hash/version, and conservative reconciliation decisions. Use
`c2000_getBoardGroupSnapshot` for this durable evidence and
`c2000_listCanProfiles` for registered profiles. Profile version 2+ declares
role mappings, read-only safety expressions, and cross-board comparisons; the
daemon evaluates those internally as `group → board → worker/session → core`
and exposes no atomic cross-board CAN I/O MCP tools.

`c2000_submitCanFaultCampaign` and `c2000_submitCanSoakTest` submit finite,
checkpointed jobs. A generic test plan can declare a bounded deterministic
matrix. Interrupted fault/reset/rejoin work is never blindly replayed. Each
successful job registers JSON, Markdown, and JUnit report artifacts. When the
adapter lacks independent bus verification, reports omit a fake CAN trace and
say so explicitly.

Campaign health limits are opt-in. With `failFast: false` and no `health`
limits, every finite case executes and failures are recorded as a `PARTIAL`
campaign. An explicit `maxConsecutiveFailures: 0` or `maxFailureRate: 0`
means the first failure stops the campaign; a successful case is the only event
that resets the consecutive-failure counter.

CAN jobs can use a shared `artifacts` object for compatibility, or choose
distinct firmware with `artifactsByBoard` and/or `artifactsByRole`. Resolution
is `artifactsByBoard[boardId]` → `artifactsByRole[role]` → shared `artifacts`.
The scheduler materializes role assignments to board IDs before persistence, so
restart behavior remains deterministic.

Useful local verification commands:

```bash
npm run verify:daemon-proxy
npm run verify:can:mock
npm run acceptance:can:hardware
```

`acceptance:can:hardware` is a configuration-only preflight: it checks two
distinct F28P65x board/probe bindings and performs no target control, CAN
traffic, power enable, PWM-trip modification, or contactor action.
Read-only startup diagnosis:

```bash
npm run doctor
```

The doctor itself has no npm or network step. It starts the built MCP without
touching the target, verifies the declared native binding hashes and SQLite
`:memory:` load, completes the MCP initialize handshake, lists tools, and calls
`c2000_getServerHealth`. For an installed offline artifact it also requires
`process.execPath` to be the private `runtime\\node.exe`. On failure it prints
structured JSON with a failure code, remediation, and captured server stderr.

Use `npm run doctor:isolated` to copy the full proxy/daemon/worker runtime into a temporary directory with no adjacent `node_modules` and perform the same handshake. `npm run verify:runtime-cwd` goes further: it starts the stdio proxy from an unrelated temporary working directory, auto-starts a detached daemon, and verifies a Mock worker reaches `READY`. These are the release checks that the configured artifact is genuinely self-contained and independent of the MCP host's cwd.

## Startup Resilience

The configured entrypoint remains `dist/src/index.js`, but it is now a self-contained bundle rather than a thin file that imports runtime packages from `node_modules`. This prevents a damaged transitive package from silently removing every `c2000_*` tool on the next Codex session startup.

Startup events are written as one-line JSON to stderr, never stdout. A successful process emits `c2000_mcp_ready`; failures identify `load-config`, `create-server`, or `connect-transport` and include a repair action. Set `C2000_MCP_STARTUP_DIAGNOSTICS=quiet` to suppress only the ready event; errors remain visible.

If a client reports an empty tool list:

1. For an offline installation, run the installed slot's `c2000-mcp-doctor.mjs` with its private runtime; for a source checkout, run `npm run doctor`.
2. If a source runtime artifact is missing, run `npm ci && npm run build`; for an offline artifact, reinstall the ZIP.
3. Re-run `npm run doctor` and confirm `runtime.bundled === true`.
4. Restart or reload the MCP client so it performs a fresh `initialize` and `tools/list` handshake.

These checks do not connect the debug probe, create a debug session, load programs, reset cores, or run the target.

## Debug Workflow Performance

High-level one-shot workflows use `sessionMode: "ephemeral"` by default and close the logical DebugSession, Persistent DSS process, and probe lease in a unified `finally` cleanup. Use `interactive` only for consecutive read/run/halt operations, then explicitly close the session.

The CCS adapter uses operation-specific timeouts under `ccs.timeouts`: short state/expression/address/shutdown deadlines remain independent from the long program-load deadline. `C2000_MCP_DSS_TIMEOUT_MS` remains a compatibility fallback. The board worker command floor is 60 seconds, and load/launch workflows automatically receive an outer timeout envelope large enough for their nested CCS startup, connect, reset, and per-program load budgets.

Persistent DSS keeps one request-correlated TCP channel per explicit core. Commands on one core are serialized and responses are matched by `requestId`. A later command can reconnect to the same `coreId`/`coreName`. Symbol expressions use one `evaluateMany` DSS command per core. Raw-address expressions use one DSS request per group of up to 32 reads with independent per-address results. Adaptive IPC polling groups and deduplicates conditions, using 50 ms through 500 ms, 100 ms through 2 seconds, then 250 ms unless a schedule is supplied.

`c2000_waitForExpressionSet` also groups all conditions by core for each poll
and returns `pollIterations`, `expressionBatchCalls`, `expressionCount`,
`pollDurationMs`, and `matchedAtMs` when matched. Use these fields for bounded
latency/WCET evidence before increasing the timeout.

For firmware iteration, keep the CCS build workspace and configuration so
incremental builds can reuse object files. Use **Build Project(s)** or
`-application com.ti.ccs.apps.projectBuild -ccs.projects <project> -ccs.buildType incremental`
for the project you changed. If a linked library changed, rebuild the library
before relinking the application.

Use `loadPolicy: "if-changed"` to skip a write when this MCP session last
programmed the same path, size, SHA-256 and load options. A timestamp-only change
does not trigger programming. Use `always` to force a write. Successful loads
report `loadTimingMs.preparation` for DSS refresh and target preparation and
`loadTimingMs.adapterLoad` for the adapter call, including the TI loader.

`verify-mcp-registry` compares canonical path, size, mtime and SHA-256 against
the same session's registry and returns `targetFlashVerified: false`.
`verify-only` remains a deprecated alias.

For firmware that is already resident in Flash, use the resident workflow
(`c2000_launchResidentIpcDebug` without a session, or
`c2000_runResidentIpcDebug` with one). It loads matching symbols only and
returns `targetMemoryWritten: false`; it does not erase or program Flash.
With an existing MCP session, the CPU1/CPU2 `.out` paths can be omitted after
both images have been loaded through MCP. The workflow reuses that loaded-image
record and infers adjacent `.map` files when present. A no-session launch still
requires the two `.out` paths.

If the current daemon lease reports target identity `UNKNOWN`, either call
`c2000_verifyResidentImage` explicitly, or pass `residentImageManifests` to a
resident workflow. The workflow performs this manifest check automatically
before loading symbols, so there is no separate verify call in the common path.
The build manifest has this form:

```json
{
  "format": "c2000-resident-image-manifest",
  "version": 1,
  "programSha256": "<64-hex-character SHA-256 of the .out>",
  "identity": {
    "address": "0x1000",
    "page": "DATA",
    "typeSize": 32,
    "expectedValue": "0xA5A5A5A5"
  }
}
```

The identity may use one exact map symbol instead of `address`; supply its
`mapUri` in the check. The tool may connect a requested core, then performs
only a raw-memory read. It never programs Flash, loads symbols, resets, runs,
or writes target memory. A complete marker match plus daemon-side re-hashing
changes the board identity to `KNOWN`; a mismatch remains a failed
verification and does not authorize old symbols.

The manager also fails closed on a repeated CPU2 Flash load in the same MCP
session. `DestructiveFlashReloadBlocked` is raised before CCS can select or
erase a bank, and batch loads are preflighted so CPU1 is not partially loaded.
Use `c2000_loadSymbols` for a manual resident-image symbol load. Set
`allowDestructiveFlashReload: true` only after confirming target ownership and
an intentional erase/reprogram operation.

Full Debug Bundle captures a `DebugEvidence` object once; diagnosis and bundle writing consume that evidence rather than reading snapshot, PC, and expressions again. Workflow results expose polling and total-duration metrics. Inspect `performance` before increasing timeouts.

`c2000_runIpcAcceptance` also reuses a successful final readiness-poll expression
batch when building its boot diagnosis, so the same IPC symbols are not read a
second time (or once per condition). Snapshot, loaded-program, and PC evidence
remain fresh; timeout paths deliberately re-read after halt recovery. The
result reports this as `performance.diagnosisExpressionReadsReused` and
`diagnosis.performance.expressionReadsReused`.

Run the deterministic mock comparison with `npm run benchmark:debug`. `npm run benchmark:hardware` is explicitly opt-in and reports a skip unless the CCS/XDS110 environment is supplied; it never fabricates board timings.

## Client Config

Codex, Claude Desktop, ChatGPT MCP clients, or other stdio MCP hosts can spawn
the installed Windows offline server with an absolute private runtime path:

```json
{
  "mcpServers": {
    "c2000-multicore": {
      "command": "C:/Users/<user>/.c2000-multicore-mcp/versions/<slot>/runtime/node.exe",
      "args": [
        "C:/Users/<user>/.c2000-multicore-mcp/versions/<slot>/scripts/mcp-supervisor.mjs",
        "--initial-delay-ms", "1000",
        "--max-delay-ms", "10000",
        "--max-restarts", "5",
        "--",
        "C:/Users/<user>/.c2000-multicore-mcp/versions/<slot>/runtime/node.exe",
        "C:/Users/<user>/.c2000-multicore-mcp/versions/<slot>/dist/src/index.js"
      ],
      "env": {
        "C2000_MCP_CONFIG": "C:/Users/<user>/.c2000-multicore-mcp/config/c2000-multicore.json"
      }
    }
  }
}
```

For local development, use the fixed checkout launcher instead of registering a
versioned `dist` entrypoint:

```powershell
npm ci
$env:C2000_MCP_CONFIG = "C:\absolute\path\to\c2000-multicore-mcp\examples\f28p65x.config.json"
npm run register:dev
```

`register:dev` is a one-time, idempotent registration. It points Codex at the
MCP supervisor wrapping `node.exe scripts/codex-dev-launcher.mjs`; the launcher resolves the checkout
from its own path, fingerprints the current source, sets `C2000_MCP_DEV_MODE=1`,
and starts `src/index.ts` through the repository's `tsx`. If
`C2000_MCP_CONFIG` is omitted, the example mock configuration is used.

After that, daily development is only:

```text
edit src/**/*.ts
→ reconnect MCP in Codex
```

The launcher does not build `dist`, run the installer, create an immutable
runtime slot, or rewrite Codex configuration. When the source fingerprint or
frontend/daemon contract changes, development mode authenticates the owned
daemon, sends the existing `shutdown` RPC, waits for its PID, instance file,
and singleton lock to clear, launches the current source daemon, and reconnects.
If that safe boundary cannot be completed, it reports `DaemonMaintenanceRequired`
with the old PID, instance ID, runtime directory, and mismatch reason; it never
force-kills an external process. Release/offline runtimes retain the strict
immutable-slot and manual-maintenance behavior.

### Automatic recovery for Codex

For a manually managed developer build, point Codex at
`scripts/mcp-supervisor.mjs` instead of starting `dist/src/index.js` directly.
The supervisor is an MCP-aware stdio proxy: after an unexpected server exit it starts a fresh server, replays the
MCP initialization handshake, then resumes forwarding new requests. Its own
diagnostics go to stderr, so stdout remains a JSON-RPC-only MCP channel.

Add the following to the Codex `config.toml`, replacing both absolute paths:

```toml
[mcp_servers.c2000-multicore-dev-supervised]
command = "C:/absolute/path/to/developer/node.exe"
args = [
  "C:/absolute/path/to/c2000-multicore-mcp/scripts/mcp-supervisor.mjs",
  "--initial-delay-ms", "1000",
  "--max-delay-ms", "10000",
  "--max-restarts", "5",
  "--",
  "C:/absolute/path/to/developer/node.exe",
  "C:/absolute/path/to/c2000-multicore-mcp/dist/src/index.js"
]

[mcp_servers.c2000-multicore-dev-supervised.env]
C2000_MCP_CONFIG = "C:/absolute/path/to/c2000-multicore-mcp/examples/f28p65x.config.json"
```

The restart limit applies within a 60-second window. Options `--restart-window-ms`,
`--initial-delay-ms`, `--max-delay-ms`, and `--max-restarts` tune that policy.
`npm run start:supervised` offers the same wrapper for a manually launched
server when `C2000_MCP_CONFIG` is already set.

An interrupted MCP call is intentionally **not replayed** after a restart:
repeating a load, reset, run, or memory-write command could alter the board a
second time. Once the channel has recovered, inspect the target and explicitly
retry only the operation that is still appropriate. If recovery reaches its
restart limit, the supervisor exits so Codex can surface the failure instead
of hiding a crash loop.

## Codex Skill

This repository includes a lightweight Codex Skill at:

```text
.skills/c2000-multicore-debug/SKILL.md
```

Invocation is limited to explicitly requested C2000 board operations or explicit
use of `c2000-multicore-mcp`, including follow-up calls within that authorized
task. C2000/CCS/CPU1/CPU2/IPC/RAMGS/CAN keywords alone do not trigger tools.
General questions, source/log analysis, source edits, local builds/tests, and
MCP/skill maintenance do not trigger environment, health, or board preflight.
Explicit host-only MCP diagnostics do not authorize board access. This routing
guidance is included in MCP initialization and tool descriptions; existing
safety profiles, capabilities, and leases still apply.

The MCP package bundles the skills and `c2000-multicore-setup install` installs
them for Codex by default. The [quick workflow](skills/c2000-multicore-debug/SKILL.md#quick-workflow)
maps common requests to a single snapshot, batched read, or server-side workflow.
It reuses current checks for an active task and uses `waitForTerminalMs` for
durable jobs when the caller needs a terminal result.

For IPC-ready failures and acceptance-test diagnosis, the focused skill is:

```text
.skills/c2000-ipc-debug/SKILL.md
```

It separates target-side boot/IPC timeouts from artifact, debugger-session, and
test-sequencing false negatives, and keeps RAM owner-first loading distinct
from Flash firmware-owned CPU2 handoff. Invoke it explicitly when needed:

```text
Use $c2000-ipc-debug to diagnose why F28P65x CPU1/CPU2 did not reach IPC-ready.
```

For a development checkout, copy or symlink the folder into your Codex skills directory:

```bash
mkdir -p ~/.codex/skills
ln -s "$(pwd)/.skills/c2000-multicore-debug" ~/.codex/skills/c2000-multicore-debug
```

Then invoke it explicitly when needed:

```text
Use $c2000-multicore-debug to run IPC acceptance on this F28P65x dual-core session.
```

The skill is only guidance for Codex. The actual target control still comes from the MCP tools exposed by this server.

## Configuration

Example:

```json
{
  "adapter": "mock",
  "ccs": {
    "installPath": "C:/ti/ccs",
    "workspacePath": "D:/workspace",
    "ccxmlPath": "D:/workspace/targetConfigs/TMS320F28P650DK9.ccxml",
    "scriptingMode": "mock"
  },
  "target": {
    "name": "F28P65x",
    "coreMap": [
      { "coreId": 0, "coreName": "C28xx_CPU1", "corePattern": "C28xx_CPU1" },
      { "coreId": 2, "coreName": "C28xx_CPU2", "corePattern": "C28xx_CPU2" }
    ]
  },
  "logging": {
    "level": "info",
    "logFile": "./logs/c2000-multicore-mcp.log"
  }
}
```

`target.coreMap` must use unique `coreId` values and unique target selectors. The target selector is `corePattern` when present, otherwise `coreName`. Use the exact CCS selectors `C28xx_CPU1` and `C28xx_CPU2`; do not wrap them in regular expressions such as `.*C28xx_CPU1.*`. Duplicate IDs are rejected with `DuplicateCoreId`; duplicate target selectors are rejected with `DuplicateCoreTarget`. Both checks protect the internal `sessionId -> coreId -> DebugSession` mapping from becoming ambiguous.

### Adapter selection (`adapter` / `ccs.scriptingMode`)

| Value | Behavior |
| --- | --- |
| `mock` | Always use `MockDebugAdapter` (no CCS/DSS). |
| `ccs` | Always use `CcsScriptingAdapter` + persistent DSS bridge. |
| `auto` | Prefer `ccs.scriptingMode` when set. Otherwise, use DSS from the configured CCS directory or discover an installation with DSS. An invalid configured CCS directory fails startup. If no CCS directory is configured and discovery finds no DSS, use Mock. |

On startup the server logs `debug adapter selected` with `mode`, `requested`, `reason`, and when available `ccsInstallPath` / `ccsInstallSource`. Prefer explicit `mock` or `ccs` in committed configs so environments do not silently change when CCS is installed or removed.

Notes:

- `ccs.installPath` pins DSS discovery and launch when set; otherwise multi-version CCS discovery runs.
- `ccs.workspacePath` / `C2000_MCP_WORKSPACE_PATH` is used as: (1) base directory for relative `programUri` / `mapUri` resolution, (2) DSS process `cwd`, (3) env hints `C2000_MCP_WORKSPACE_PATH`, `WORKSPACE`, `CCS_WORKSPACE`. Exposed on `c2000_getSessionTopology.workspacePath`.
- `ccs.ccxmlPath` / `C2000_MCP_CCXML_PATH` are auto-injected when a tool omits `ccxmlPath` on `c2000_createDebugSession` / launch workflows (explicit tool args still win).
- `target.coreMap` from config is used as the default core map when create/launch omit `coreMap`.
- Optional `diagnostics.cpu1BootExpressions` / `diagnostics.cpu2BootExpressions` override the default Hybrid30k boot symbol lists used by diagnosis tools.
- Per-session operations are serialized with an internal queue so concurrent MCP tool calls on the same `sessionId` do not interleave connect/load/run sequences.
- Persistent DSS sessions are disposed on `SIGINT` / `SIGTERM` / `beforeExit`, and base ports are probed before bind with retry on conflict.

### Tool surface (prefer workflows / primary atomics)

There are many tools by design (host gates, atomics, batches, workflows). Semantic overlap is intentional for TI MCP naming; **aliases are marked, not duplicated logic**:

| Prefer | Avoid (alias) |
| --- | --- |
| `c2000_runCore` | `c2000_continue` |
| `c2000_haltCore` | `c2000_pause` |

Prefer one workflow (`c2000_launchResidentIpcDebug`, `c2000_launchAndRunIpcAcceptance`, `c2000_runResidentIpcDebug`, `c2000_runIpcAcceptance`, `c2000_runBootHandoffDiagnosis`, `c2000_runReloadAndDiagnose`, `c2000_runFullDebugBundle`) over long atomic chains. For an already-programmed Flash image, use `c2000_launchResidentIpcDebug` when no session exists; it selects the board, acquires the lease, creates/connects CPU1/CPU2, and loads both symbol tables without programming Flash. Use `c2000_runResidentIpcDebug` when a session is already connected. Both default to the CPU1-owned CPU2 handoff and capture bounded evidence without programming Flash. Call `c2000_getToolContracts` once when contract discovery is actually needed; do not poll it to infer profile reload. `c2000_getServerHealth.configuration.profile` and `configuration.surfaceProfile` report the effective frontend profiles, source, config path, and application time, while `configuration.reload` reports whether a frontend reconnect is required. Reconnect only that frontend after a profile edit; the daemon and board workers do not require restart.

Hybrid30K DK9 **RAM** acceptance can use `startupPreset: "hybrid30k-dk9-owner-first"`. The validated preset is `resetType=cpu`, CPU1-run-before-CPU2 load with `cpu1SettleMs=250`, then debugger-runs-both with CPU1 first and `settleMs=500`. It is not a paired Flash programming preset: a CPU2 Flash image combined with CPU1-run-before-CPU2 is rejected before target access, so use `startupPreset: "f28p65x-paired-flash"` when both images are programmed into Flash.

`startupPreset: "f28p65x-paired-flash"` is the F28P65x dual-core Flash programming contract: `resetType=cpu`, CPU1-then-CPU2 load while both application cores stay halted. A real program load stops at `flash_prepared` with IPC marked `NOT_RUN`; it does not release either core. Supply `afterFlashPowerCycle` with both image manifests to perform marker checks, at least five seconds power OFF, and a new read-only attach inside the same MCP call; otherwise call `c2000_cycleBoardPower` after verifying both markers, then attach separately. For controlled debugger startup after that observation, select `runMode="cpu2_pre_running"` to run CPU2 and confirm it is `Running` before releasing CPU1. Firmware-owned CPU2 release may instead use `cpu1_boots_cpu2`. Durable plans cannot treat the Flash preparation stage as IPC acceptance. Conflicting preset parameters and waits exceeding 10,000 polling iterations fail before target access; workflow failures include the actual `effectiveStartup` and `workflowStage`.

For the post-Flash power boundary and its identity checks, see
[Board power cycle](docs/optional-board-power-cycle.md). It calls the configured
`ble-lab-power` MCP `powercycle` tool or pauses for manual power removal, then
requires a fresh debug session and target-image check.

Environment overrides:

- `C2000_MCP_CONFIG`
- `C2000_MCP_TOOL_PROFILE=readonly|safe|full`
- `C2000_MCP_TOOL_SURFACE=agent|advanced|compatibility`
- `C2000_MCP_BASELINE_SHA` (optional baseline binding for approved improvement prompts)
- `C2000_MCP_IMPROVEMENT_ENABLED=true|false` (disabled by default)
- `C2000_MCP_IMPROVEMENT_REPOSITORY_ROOT`, `C2000_MCP_IMPROVEMENT_WORKTREE_ROOT`, and `C2000_MCP_IMPROVEMENT_ARTIFACT_ROOT`
- `C2000_MCP_IMPROVEMENT_AGENT_COMMAND` and `C2000_MCP_IMPROVEMENT_AGENT_ARGS_JSON` (configured shell-free coding-agent entry point)
- `C2000_MCP_IMPROVEMENT_GITHUB_REPOSITORY`, `C2000_MCP_IMPROVEMENT_GITHUB_REMOTE`, `C2000_MCP_IMPROVEMENT_BASE_BRANCH`
- `C2000_MCP_IMPROVEMENT_REQUIRED_CHECKS_JSON`, `C2000_MCP_IMPROVEMENT_OPTIONAL_CHECKS_JSON`, `C2000_MCP_IMPROVEMENT_REQUIRED_APPROVING_REVIEWS`, and `C2000_MCP_IMPROVEMENT_REQUIRE_HUMAN_REVIEW`
- `C2000_MCP_IMPROVEMENT_TRUSTED_REVIEWERS_JSON`, `C2000_MCP_IMPROVEMENT_REVALIDATION_POLICY`, `C2000_MCP_IMPROVEMENT_GITHUB_API_BASE_URL`, and `C2000_MCP_IMPROVEMENT_GITHUB_TOKEN_ENV` (the token value stays server-side)
- `C2000_MCP_ADAPTER=mock|ccs|auto`
- `C2000_MCP_CCS_INSTALL_PATH`
- `C2000_MCP_C2000WARE_PATH`
- `C2000_MCP_WORKSPACE_PATH`
- `C2000_MCP_CCXML_PATH`
- `C2000_MCP_DSS_TIMEOUT_MS` (default hardware acceptance value: `300000`)
- `C2000_MCP_REQUEST_TIMEOUT_MS` (end-to-end MCP/daemon long-operation response timeout; default: `600000`)
- `C2000_MCP_PROBE_QUEUE_DIR` (shared FIFO lease directory; every MCP instance must use the same absolute path)
- `C2000_MCP_PROBE_QUEUE_TIMEOUT_MS` (default: `30000`; a resident launch can use its per-request `probeQueueTimeoutMs`, default `15000`)
- `C2000_MCP_PROBE_STARTUP_PREPARATION_MS` (default: `90000`; CCS host-side XDS110 preflight/recovery envelope included in the outer worker command timeout)
- `C2000_MCP_PROBE_RECOVERY_POLICY=block|owned-and-stale|terminate-external` (default: `owned-and-stale`)
- `C2000_MCP_PROBES_JSON` (optional JSON array defining the multi-board pool)
- `C2000_MCP_MULTI_BOARD_ENABLED=true` (explicit multi-board opt-in; default is false)
- `C2000_PROGRAM_SEARCH_ROOTS`
- `C2000_MCP_LOG_LEVEL=debug|info|warn|error`
- `C2000_MCP_LOG_FILE`

Windows paths are plain JSON strings. Escape backslashes or use forward slashes.

CCS and C2000Ware paths use environment or config values first, then validated automatic discovery. On macOS the resolver checks `$HOME/ti/ccs*/ccs`, `$HOME/ti/c2000/C2000Ware_*`, and `/Applications/ti`. It validates CCS with the `DSLite` executable and C2000Ware with `.metadata/sdk.json`. `c2000_getEnvironment` reports the resolved paths, versions, sources, and rejected candidates. The global `.ccxml` stays unresolved until configured. Daemon-routed workflows use the registered board's `.ccxml`. SDK example configurations never select a board automatically.

## Tools

Phase 0 read-only host checks:

- `c2000_getServerHealth`
- `c2000_getEnvironment`
- `c2000_getToolContracts`
- `c2000_getDebugBoundary`
- `c2000_getAcceptanceEvidence`
- `c2000_getHardwarePreflight`
- `c2000_discoverAcceptancePrograms`
- `c2000_getAcceptanceReadiness`

Phase 1:

- `c2000_createDebugSession`
- `c2000_closeDebugSession`
- `c2000_listCores`
- `c2000_getSessionTopology`
- `c2000_connectTarget`
- `c2000_disconnectTarget`
- `c2000_runCore`, `c2000_continue`
- `c2000_haltCore`, `c2000_pause`
- `c2000_reset`
- `c2000_getTargetState` (connection/run state only; it does not read PC)
- `c2000_loadProgram`
- `c2000_loadPrograms`
- `c2000_connectCores`
- `c2000_haltCores`
- `c2000_resetCores`
- `c2000_runCores`
- `c2000_getMulticoreSnapshot`

Phase 2:

- `c2000_evaluateMany`
- `c2000_getLoadedProgramInfo`
- `c2000_resolvePc` (explicit PC read; it succeeds even when symbol mapping is partial)
- `c2000_resolveAddress` (honest: no fake symbol/source map; often `success: false`, `partial: true`)
- `c2000_waitUntilExpression`
- `c2000_waitForExpressionSet`
- `c2000_diagnoseCpu2Boot`
- `c2000_verifyRunPauseIsolation`
- `c2000_assignExpression` (default `verify: true`; fails on readback mismatch)
- `c2000_assignExpressions`
- `c2000_injectFaults`
- `c2000_compareExpressions`
- `c2000_analyzeRamOwnership`
- `c2000_diagnoseBootHandoff`
- `c2000_waitForIpcReady`
- `c2000_reloadResetRunToMain`

Phase 3:

- `c2000_launchMultiBoardDebug`
- `c2000_launchMulticoreDebug`
- `c2000_launchAndRunIpcAcceptance`
- `c2000_runResidentIpcDebug`
- `c2000_launchResidentIpcDebug`
- `c2000_runIpcAcceptance`
- `c2000_runBootHandoffDiagnosis`
- `c2000_runReloadAndDiagnose`
- `c2000_runFullDebugBundle`

All tool responses include `success`, `timestamp`, and scoped fields such as `sessionId`, `coreId`, `coreName`.

`c2000_getServerHealth` is available in every safety/surface combination. It reports server/runtime version, whether the active artifact is bundled, process uptime, selected adapter, active safety/surface profiles, configured TI path presence, and the exact registered tool names. It is host-read only and never enumerates or controls the target.

Each registered tool definition also declares `inputScope` and `targetEffect` contracts. Core-scoped debug tools use `inputScope: "core"` and must expose both `sessionId` and `coreId`; host-only tools such as `c2000_getDebugBoundary`, `c2000_getHardwarePreflight`, `c2000_discoverAcceptancePrograms`, `c2000_getAcceptanceReadiness`, and `c2000_analyzeRamOwnership` use `inputScope: "host"` and do not connect to the target. MCP clients can call `c2000_getToolContracts` to inspect each tool's `inputScope`, `targetEffect`, `inputFields`, `requiredInputFields`, `coreIdentityFields`, and `responseCoreIdentityFields`. Single-core debug controls declare response identity fields `["coreId", "coreName"]`; batch tools declare per-result identity fields; multicore snapshots declare `["cores[].coreId", "cores[].coreName"]`; and `c2000_verifyRunPauseIsolation` declares `["acceptanceSummary.steps[].commandCoreId", "acceptanceSummary.steps[].commandCoreName"]`. Advanced IPC, MSGRAM, parameter-sync, CPU2 bring-up, and fault-injection tools also declare response identity paths, for example `c2000_assignExpressions` and `c2000_injectFaults` use `["results[].coreId", "results[].coreName"]`, `c2000_compareExpressions` uses `["comparisons[].left.coreId", "comparisons[].right.coreId"]`, `c2000_waitForExpressionSet` and `c2000_waitForIpcReady` use `["conditions[].coreId"]`, `c2000_analyzeRamOwnership` uses `["maps[].coreId", "ownershipActions[].targetCoreId"]`, `c2000_diagnoseCpu2Boot` uses `["cpu1.coreId", "cpu2.coreId", "snapshot.cores[].coreId"]`, and `c2000_diagnoseBootHandoff` also includes `["ramOwnership.maps[].coreId"]` when map evidence is supplied. `c2000_reloadResetRunToMain` declares `["coreId", "coreName"]` and reports the current adapter limitation for true breakpoint/run-to-symbol behavior. Workflow tools such as `c2000_launchResidentIpcDebug`, `c2000_runResidentIpcDebug`, `c2000_runIpcAcceptance`, `c2000_runBootHandoffDiagnosis`, `c2000_runReloadAndDiagnose`, and `c2000_runFullDebugBundle` declare `targetEffect: "launch-workflow"` because they perform multi-step orchestration inside the MCP server. `c2000_launchMulticoreDebug` declares response identity paths for its snapshot, post-launch actions, post-launch checks, and nested run/pause isolation summary. The readiness and hardware acceptance scripts assert these response identity contracts before any target connection or launch step, so weak contracts fail fast before touching the board.

For automated boundary checks, call `c2000_getDebugBoundary` and assert:

- `officialTiMcpDebugControlsUsed === false`
- `activeTargetAllowed === false`
- `uiFocusRequired === false`
- `requiredPerCoreInputs` contains only `sessionId` and `coreId`
- `coreIdConvention["0"] === "C28xx_CPU1"` and `coreIdConvention["2"] === "C28xx_CPU2"`
- `forbiddenOfficialDebugTools` includes `continue`, `pause`, `reset`, `connectTarget`, `disconnectTarget`, and `getTargetState`
- `c2000DebugTools` includes the `c2000_` tools used for per-core target control
- `perCoreDebugSessionMethods.c2000_runCore === "session.target.runAsynch()"`
- `perCoreDebugSessionMethods.c2000_continue === "session.target.runAsynch()"`
- `perCoreDebugSessionMethods.c2000_haltCore === "session.target.halt()"`
- `perCoreDebugSessionMethods.c2000_pause === "session.target.halt()"`
- `perCoreDebugSessionMethods.c2000_loadProgram === "session.memory.loadProgram(programUri)"`
- `realAdapter.defaultBridge === "PersistentDssBridge"`
- `realAdapter.statelessDssCliBridgeUsedForDebugAutomation === false`

Call `c2000_getAcceptanceEvidence` when a client needs a machine-readable map from final acceptance requirements to proof sources before running target-touching acceptance. It returns `evidence: "c2000_multicore_acceptance_evidence_plan"`, `hostReadinessTool: "c2000_getAcceptanceReadiness"`, `hardwareAcceptanceTool: "c2000_verifyRunPauseIsolation"`, and a `requirements` array covering the four CPU1/CPU2 run/pause isolation criteria, `c2000_getMulticoreSnapshot` fields, explicit `debug_tool_contracts`, explicit `multicore_tool_contracts`, explicit `core_read_tool_contracts`, explicit `advanced_automation_contracts`, and the UI-independence evidence. Each run/pause requirement also records `checkedCommandFields: ["coreId", "coreName"]` and `checkedPeerFields: ["connected", "state", "pc", "loadedProgram", "loadedProgramInfo"]`, matching the fields enforced by `acceptanceSummary`. The `debug_tool_contracts` requirement points at `c2000_getToolContracts` and records the core debug tools, including `c2000_runCore`/`c2000_haltCore` aliases and `c2000_continue`/`c2000_pause`, that must require `sessionId` plus `coreId` and return `["coreId", "coreName"]`. The `multicore_tool_contracts` requirement records `c2000_loadPrograms`, batch core controls, and `c2000_getMulticoreSnapshot` with their explicit core identity input paths and response identity fields. The `core_read_tool_contracts` requirement records `c2000_evaluateMany`, `c2000_getLoadedProgramInfo`, `c2000_resolvePc`, `c2000_resolveAddress`, and `c2000_waitUntilExpression`; each must require explicit `sessionId` plus `coreId`, expose `coreIdentityFields: ["coreId"]`, and return `["coreId", "coreName"]`. The `advanced_automation_contracts` requirement records RAM ownership analysis, IPC/MSGRAM, parameter synchronization, fault injection, CPU2 bring-up, reload/reset/run, and launch workflow tools with their explicit per-core identity input and response paths. This tool is host-read only; it does not create a session, connect, load, run, pause, or reset the target.

`c2000_getSessionTopology` is a read-only session tool for auditing the logical mapping before target control. It returns `adapterName`, `adapterSessionId`, `debugSessionRoute: "sessionId -> adapterSessionId -> coreId -> DebugSession"`, and each core's `coreId`, `coreName`, optional `corePattern`, resolved `targetSelector`, and `debugSessionKey`. It does this without connecting, halting, running, loading, or reading target state.

`targetEffect` is machine-readable side-effect metadata for clients that need to avoid changing a connected board accidentally:

- `host-read`: read-only host checks, no target connection.
- `session-read`: read-only logical session metadata.
- `session-lifecycle`: create or dispose the logical debug session.
- `target-read`: read target state, symbols, PC, loaded-program registry, or poll expressions.
- `connectivity-control`: connect or disconnect explicit cores.
- `execution-control`: run, halt, pause, or perform run/pause isolation checks.
- `reset-control`: reset explicit cores.
- `program-load`: load `.out` images to explicit cores.
- `memory-write`: write target expressions for fault injection or synchronization tests.
- `launch-workflow`: perform a composed launch flow that may connect, load, halt, poll, diagnose, or run/pause depending on request options.

Failures return:

```json
{
  "success": false,
  "error": {
    "code": "CoreNotFound",
    "message": "Core 9 was not found",
    "details": {}
  }
}
```

Batch tools such as `c2000_connectCores`, `c2000_loadPrograms`, `c2000_haltCores`, `c2000_resetCores`, and `c2000_runCores` return `success: false` with `error.code: "BatchOperationFailed"` if any per-core item in `results` fails. Core-control batch results retain the returned `connected` and `state`; `c2000_runCores` only accepts `state: "Running"`, so a command that completes while the core is `Halted` is reported as a failed item. Clients should still inspect `results` for per-core diagnostics. Before a real program load, `c2000_loadPrograms` also fails closed with `error.code: "CoreNotConnected"`, `targetMemoryWritten: false`, and `nextAction: "c2000_connectCores"` when a known target core is disconnected; no item is programmed in that case.

## Typical RAM Debug Flow

1. `c2000_createDebugSession`
2. `c2000_connectCores({ "sessionId": "dbg-...", "coreIds": [0, 2] })`
3. `c2000_resetCores({ "sessionId": "dbg-...", "coreIds": [0, 2], "resetType": "cpu" })`
4. `c2000_loadPrograms({ "sessionId": "dbg-...", "programs": [{ "coreId": 0, "programUri": "cpu1.out" }, { "coreId": 2, "programUri": "cpu2.out" }] })`
5. `c2000_getMulticoreSnapshot({ "sessionId": "dbg-..." })`
6. `c2000_continue({ "sessionId": "dbg-...", "coreId": 0 })`
7. Run CPU2 only when CPU1 boot/release and IPC/MSGRAM initialization make that valid.
8. `c2000_evaluateMany` for IPC variables:
   - `g_stCoreCommCpu1Watch.emStage`
   - `g_stCoreCommCpu1Watch.uiCpu2Ready`
   - `g_stCoreCommCpu1Watch.ulCpu2BootLastError`
   - `g_stCoreCommCpu2Watch.emStage`
   - `g_stCoreCommCpu2Watch.uiInitParamApplied`
9. If stuck, `c2000_haltCores`, then `c2000_resolvePc` (for PC) or `c2000_resolveAddress` (address only; symbol mapping may be `partial` / not implemented).
10. `c2000_diagnoseCpu2Boot` to collect CPU1/CPU2 PC, snapshot, CPU1 IPC stage/ready/error fields, and CPU2 stage.
11. `c2000_analyzeRamOwnership` for host-side `.map` RAMGS ownership evidence.
12. `c2000_diagnoseBootHandoff` to combine CPU2 boot diagnosis with RAM ownership evidence.
13. `c2000_waitForIpcReady` with explicit CPU1/CPU2 conditions matching this firmware's symbols.
14. `c2000_assignExpression`, `c2000_assignExpressions`, or `c2000_injectFaults` for explicit-core fault injection.
15. `c2000_compareExpressions` for IPC, MSGRAM, and parameter synchronization checks.
16. `c2000_waitForExpressionSet` to wait for CPU1/CPU2 bring-up conditions.
17. `c2000_reloadResetRunToMain` for a single explicit core reload + reset + run sequence.
18. `c2000_getMulticoreSnapshot` for issue capture.

## Workflow Tools And MCP Approvals

Many MCP clients show a user approval dialog for every tool call. If an AI agent chains atomic tools externally, for example `c2000_getMulticoreSnapshot`, `c2000_evaluateMany`, `c2000_analyzeRamOwnership`, and `c2000_waitForIpcReady`, the user may see one approval popup per step. That is useful for manual debugging, but it is not a real hierarchical automation path.

The automation main path should use workflow tools. A workflow tool is still one MCP tool call from the client's point of view, so the client only needs one approval. The workflow then performs halt/reset/load/snapshot/map analysis/expression polling/diagnosis/bundle collection inside the MCP server process by directly reusing `DebugSessionManager`, expression evaluation, RAM ownership analyzer, loaded-program registry, and adapter functions. Workflow tools do not call other MCP tools through the MCP client. For paired Flash, `c2000_launchAndRunIpcAcceptance` can also accept `afterFlashPowerCycle` with both resident-image manifests to perform the verified five-second power cycle and fresh read-only attach within that same client-visible call. Explicit user authorization persists in the current conversation for ongoing Flash work on the authorized board, including updated builds and intentional repeated loads; the caller sets `allowDestructiveFlashReload=true` for such a CPU2 load. The server still enforces board ownership, image checks, and fail-closed recovery. The MCP client may independently prompt for a tool call.

`c2000_launchAndRunIpcAcceptance` additionally creates the logical session and connects CPU1/CPU2 before running acceptance, so an unconnected target still requires only one client-visible MCP call.

RAM builds that initialize GS ownership or CPU2 release from CPU1 can set
`"loadSequence": {"mode": "cpu1-run-before-cpu2", "cpu1SettleMs": 250}`.
This explicitly loads and runs CPU1 before the CPU2 image is loaded. The
default remains `"cpu1-then-cpu2"` and introduces no extra pre-load run.

This historical mode is restricted to CPU2 **RAM** images. When the CPU2 linker
map contains Flash banks the request is rejected before target access, because
the CPU1 Flash Plugin must own the shared Flash clock and bank mapping while CPU1
is halted. Use `startupPreset: "f28p65x-paired-flash"` for dual-core Flash
programming; see [F28P65x Dual-Core Flash Programming Contract](#f28p65x-dual-core-flash-programming-contract).

If CPU1 firmware owns the boot handoff after both images are loaded, set
`runSequence.runMode` to `cpu1_boots_cpu2`. The server disconnects CPU2 while
CPU1 runs, reconnects CPU2 before readiness polling/diagnosis, and records the
sequence in `cpu2Release`. Workflow results also expose
`startupContract.cpu2StartAuthority` and `runPlan.cpu2StartAuthority` as
`firmware-owned`, `debugger-owned`, `pre-running`, or `unspecified`. The last
value is intentional: legacy `runCpu1First`/`runCpu2` flags do not prove who
releases CPU2. `c2000_runReloadAndDiagnose` exposes the equivalent
`postLoadBoot.releaseCpu2BeforeCpu1` switch.

Target reads are not timing-neutral on CCS. `c2000_evaluateMany`, snapshots,
and expression waits may pause or perturb a live target, so avoid high-rate
polling while judging UART/IPC timing. Prefer the workflow's bounded polling
and preserve its first-failure evidence.

Use atomic tools for manual inspection and bottom-layer validation:

- `c2000_getMulticoreSnapshot`
- `c2000_evaluateMany`
- `c2000_analyzeRamOwnership`
- `c2000_diagnoseBootHandoff`
- `c2000_waitForIpcReady`
- `c2000_reloadResetRunToMain`

Use workflow tools for AI-driven automation:

- `c2000_launchAndRunIpcAcceptance`: preferred default when no debug session exists; it creates the logical session, connects CPU1/CPU2, then runs IPC acceptance in one client-visible call.
- `c2000_runIpcAcceptance`: use when a session already exists and both cores are connected.
- `c2000_runResidentIpcDebug`: use for an already-programmed Flash image. It loads symbols only, never programs Flash, defaults to the CPU1-owned CPU2 handoff, and keeps evidence-bundle output disabled unless requested. It can reuse the session's MCP-loaded `.out` pair, infer sibling maps, and verify optional `residentImageManifests` before symbols are loaded. If a bundle is requested without `outputDir`, the MCP selects an allowed write root automatically.
- `c2000_launchResidentIpcDebug`: use for an already-programmed Flash image when no session exists. Omit `sessionId`; the daemon selects the only registered board (or use `boardId`), acquires its lease, creates/connects CPU1/CPU2, and then performs the same symbols-only diagnosis. It defaults to `residentIdentityPolicy: "require-known"`; when the image was programmed outside MCP, set `residentIdentityPolicy: "operator-confirmed"` only after explicitly confirming that Flash was not changed. It defaults to `sessionMode: "interactive"` and preserves a failed session for inspection; use `sessionMode: "ephemeral"` for cleanup.
- `c2000_runBootHandoffDiagnosis`: one-shot CPU2 boot handoff diagnosis.
- `c2000_runReloadAndDiagnose`: reload/reset/prepare, optionally perform a
  controlled post-load reset and CPU1-first boot, then wait/diagnose. Set
  `postLoadBoot` for freshly programmed Flash; it does not write PC or verify
  resident Flash contents.
- `c2000_runFullDebugBundle`: collect snapshot, loaded-program info, expressions, PC, `.map` evidence, ELF freshness, boot diagnosis, and `summary.md`.

Do not use `c2000_launchMulticoreDebug` followed by generic `c2000_runCores` when the goal is IPC readiness: that sequence does not perform the CPU1/CPU2 boot-handoff contract. Use one of the IPC workflows so load/run ordering, map symbols, first-failure evidence, and diagnosis are captured together.

Recommended one-approval call from an unconnected target through `c2000_launchAndRunIpcAcceptance`:

```json
{
  "sessionName": "f28p65x-ipc-acceptance",
  "ccxmlPath": "/path/to/target.ccxml",
  "device": "F28P65x",
  "cpu1CoreId": 0,
  "cpu2CoreId": 2,
  "cpu1OutPath": "/path/to/cpu1.out",
  "cpu2OutPath": "/path/to/cpu2.out",
  "cpu1MapPath": "/path/to/cpu1.map",
  "cpu2MapPath": "/path/to/cpu2.map",
  "resetType": "cpu",
  "runSequence": {
    "runMode": "debugger_runs_both",
    "runCpu1First": true,
    "runCpu2": true,
    "settleMs": 0
  },
  "timeoutMs": 5000,
  "intervalMs": 100,
  "autoCloseOnComplete": true,
  "autoCloseIdleTimeoutMs": 60000,
  "collectDebugBundle": true,
  "outputDir": "/tmp/c2000-ipc-acceptance"
}
```

`runMode` makes the startup contract explicit: `cpu1_boots_cpu2` disconnects CPU2,
runs only CPU1 for the firmware boot handoff, then reconnects CPU2 before
diagnosis; `debugger_runs_both` runs CPU1 then CPU2, and `cpu2_pre_running`
starts CPU2 before CPU1. The legacy `runCpu1First`/`runCpu2` fields remain
supported when `runMode` is omitted; when a mode is supplied, omitted legacy
fields are derived from it and contradictory values are rejected. The server
rejects incompatible load/run combinations before halting or loading the
target. With real linker maps, the workflow checks that requested IPC condition
root symbols exist before target mutation; minimal maps without a recognizable
symbol table are retained as an explicit `checked=false` preflight result. The
result includes the resolved `runPlan`, `loadSequence`, `startupContract`,
created `sessionId`, launch connection evidence, `workflow`, `orchestration:
"server-internal"`, `mcpToolCalls: []`, explicit CPU IDs, snapshot evidence,
artifact preflight, RAM ownership analysis, ELF freshness, IPC-ready
conditions, boot handoff diagnosis, an auditable optimization feedback record,
and optional bundle files. For firmware-owned startup, it also includes a
`cpu2Release` record. Bundles include `artifact-preflight.json`, the detailed
JSON files, and a compact `evidence.json`. On launch failure the server closes
the newly created logical session before returning a structured error.

Durable step failures also include an `optimization` record. It distinguishes
transient probe loss (`PROBE_TRANSIENT_UNAVAILABLE`), synchronization-sensitive
preload failures (`PRELOADED_LOAD_SEMANTICS`), host artifact problems,
safety-fence failures, and IPC handshake timeouts. The record is diagnostic
only (`automaticRetry: "never"`); it points the next action to readiness
recheck, artifact repair, read-only diagnosis, or manual intervention without
hiding the original error.

## RAM Ownership Analysis

`c2000_analyzeRamOwnership` is a host-read helper. It parses TI linker `.map` files, reports used `RAMGSx` regions, associates allocated sections with those regions when section addresses are present, and emits CPU1 `MEMCFG_GSXMSEL` write actions needed before loading CPU2 RAM builds. It does not create a debug session, connect, load, run, pause, reset, or read target state.

Example:

```json
{
  "maps": [
    { "coreId": 2, "coreName": "C28xx_CPU2", "mapPath": "/path/to/cpu2.map" }
  ]
}
```

For CPU2 sections in `RAMGS4`, the analysis emits an ownership action with `ownerCoreId: 0`, `targetCoreId: 2`, `address: 0x0005F444`, `value: 0x10`, and `page: "DATA"`. If the map shows multiple used GS blocks (for example RAMGS4 and RAMGS5), analysis still lists per-region actions; **before load**, `DebugSessionManager` merges same-register actions with bitwise OR into **one** write (for example `0x10 | 0x20 = 0x30`). `c2000_loadProgram` and `c2000_loadPrograms` use the same parser when `mapUri` is supplied, or when a sibling `.map` can be derived from the `.out`.

## Single-image Flash programming

Without a session, use the default-visible `c2000_launchMulticoreDebugSafe`;
it requires no capability session or dynamic tool-list refresh. With a
connected session, use the default-visible `c2000_loadProgram` directly with one
`programUri` and one `coreId`, including on a dual-core F28P65x.
`c2000_loadProgram`, `c2000_loadPrograms`, and `c2000_loadSymbols` are in the
initial `agent` tool list, without a capability session or dynamic list refresh.
Safety profiles and target checks still apply. Single-core programming should
not use the paired `c2000_runReloadAndDiagnose` workflow, which normally resets
before loading. Paired reload rejects duplicate CPU1/CPU2 core IDs.

For CPU1-only `.out` programming, call the launch tool with
the registered `boardId` and only CPU1 in `cores`:

```json
{
  "boardId": "my-board",
  "cores": [{
    "coreId": 0,
    "coreName": "C28xx_CPU1",
    "corePattern": "C28xx_CPU1",
    "programUri": "/path/to/cpu1.out",
    "mapUri": "/path/to/cpu1.map"
  }]
}
```

Leave startup presets, reset/load/run sequences and checks omitted for this
programming-only path. It creates a CPU1-only session, connects, loads, halts
and snapshots CPU1; CPU2 needs no image and is not connected or programmed.
Idle cleanup is armed by default. Set `autoCloseOnComplete: false` for continued
interactive work, and open `debug.manual` if reset/run is requested.
Capability exposure changes visibility; an already-authorized operation does
not need a second user approval solely to open it. Explicit project restrictions
still apply.
Do not use a resident-image attach workflow merely to obtain a programming
session: it correctly rejects a new `.out` whose hash differs from resident
Flash. Use the launch tool above to program the new image.

For firmware that links both virtual CPU modules into one CPU1 image, create
the session with CPU1 only, program that image once on core 0, and reset/run
core 0. Use the dual-core IPC workflows for builds with a physical CPU2
application. If MCP reports `CPU2_HELD_IN_RESET`, check the firmware's startup
contract before choosing a physical CPU2 run mode.

- CPU1 (`coreId: 0`) accepts a single `.out`, `.hex`, or raw `.bin`.
- CPU2 (`coreId: 2`) uses linker-map evidence for `.out`. For `.hex` or
  `.bin`, supply `flashBanks` with the complete set of Flash banks assigned to
  CPU2. Include both cores in the session and connect and halt CPU1 so it can
  configure the shared Flash controller. The only image loaded is CPU2's.
- A raw `.bin` requires `binaryLoadAddress` in C28x **16-bit word addresses**.
  A `.hex` uses addresses stored in the file. Both formats report
  `symbolsLoaded: false`.

Program-load preflight rejects CPU1/CPU2 Flash bank overlap when it can
establish the conflict from map or bank evidence in the current session.

For repeated loads within the same MCP session, set `loadPolicy: "if-changed"`.
MCP compares the current file's SHA-256 and load parameters with the last
successful program load. A match returns `loaded: false, skipped: true`
without calling CCS. This is session registry evidence. For paired Flash
across sessions or when the board may have changed externally, use the
manifest-backed `flashIfChanged` workflow.

To reduce the host image size while retaining the C28x executable format, use
the TI compiler's `strip2000` on a separate copy:

```sh
strip2000 -p -o=cpu1.flash.out cpu1.out
```

Pass `cpu1.flash.out` as `programUri` and the original linker map as `mapUri`
when using the stripped image. For source debugging, call `c2000_loadSymbols`
with the original `cpu1.out` from the same build. If a workflow uses a
resident-image manifest or an expected SHA-256, generate its evidence for
the image passed to the programmer. Use `loadTimingMs.preparation` and
`loadTimingMs.adapterLoad` to compare the original and stripped images on the
same board and CCS configuration. The preparation timer covers session
refresh and ownership setup. The adapter load timer covers the DSS call to
CCS, including programming and any verification performed within that call.

For XDS2xx timing comparisons, save a separate `.ccxml` in CCS and change
**The JTAG TCLK Frequency (MHz)** in its Advanced tab. Run **Test Connection**
with each setting, then compare programming times with the same image and
verification settings. A frequency offered by the connection editor is not
a measurement of the active probe clock.

For clients that request MCP progress, load and launch calls emit a notification
every five seconds while waiting for a result. The progress value is elapsed
milliseconds. With the TypeScript MCP SDK, pass `onprogress`,
`resetTimeoutOnProgress: true`, and a `maxTotalTimeout` that covers the
configured programming workflow. Clients with a fixed deadline need a longer
request timeout or a supported durable test plan via `c2000_submitTestPlan`.
The bundled DSH configuration sets `toolCallTimeoutMs: 600000`.
After a client deadline, wait for board or job status before retrying a write.

For example, program one CPU1 binary starting at word address `0x80000`
by calling `c2000_loadProgram`:

```json
{
  "sessionId": "dbg-...",
  "coreId": 0,
  "programUri": "/path/to/cpu1.bin",
  "binaryLoadAddress": 524288
}
```

The bundled [MCP command cookbook](skills/c2000-multicore-debug/references/commands.md)
provides task routing and JSON arguments for loading, resident attach/restart,
connection recovery, static clients and lease handling. Current-session
`c2000_runResidentIpcDebug` checks connection state and reconnects only
disconnected cores before loading symbols. Reconnect failure stops before
symbols/reset/run. `residentConnection` reports checked and reconnected core IDs.
A released lease or closed session requires a fresh launch, not the old session ID.

## F28P65x Dual-Core Flash Programming Contract

Programming both F28P65x Flash images is a separate stage from starting the applications. The contract is:

> CPU1 and CPU2 applications remain halted until both Flash images have been programmed. The CPU1 on-chip Flash Plugin prepares the shared Flash clock and bank mapping while CPU1 holds the target; the CPU1 application is never started just to burn CPU2.

The run stage (`runSequence`) and the boot/IPC stage that follows it begin only after the Flash programming boundary closes. The boundary is enforced by the server, not by convention:

- `c2000_runIpcAcceptance` (and `c2000_launchAndRunIpcAcceptance`) opens a paired Flash programming boundary before the first Flash load and closes it after the last one. While it is open, `runCore`/`runCores` fail closed with `FlashProgrammingWindowActive` for every core, so no application core can be started in the middle of Flash programming.
- `prepareFlashLoad` is routed through the **owner** core (CPU1) with an explicit `targetCoreId` (CPU2). ConfigureClock and ConfigureBanks execute in the owner's DSS context, and the owner is never started, halted, or otherwise modified implicitly.
- CPU2 Flash preparation fails closed with `FlashOwnerCoreNotHalted` (`ownerCoreId`, `targetCoreId`, `ownerState`, `targetState`, `flashBanks`) when the owner is not connected **and halted**. A running CPU1 application owns the shared clock and bank mapping, so the server reports it instead of halting CPU1 behind the workflow's back.
- `prepareFlashLoad` is budgeted by the Flash-operation timeout `flashPrepareMs` (default 120000 ms), not by the 5000 ms state-read timeout. ConfigureClock/ConfigureBanks are Flash operations; a DSS deadline during preparation surfaces as `FlashPreparationTimeout` with `stage=prepare-flash`, the owner/target core ids, the bank list, and the budget that expired.
- A preparation arms exactly one target load. The next CPU2 load consumes it; a further CPU2 load requires a fresh preparation. A CPU2 Flash load failure (or a preparation timeout) quarantines the session with `FlashLoadSessionQuarantined`; the same session is never retried in place.

Select the pair contract explicitly:

```json
{
  "startupPreset": "f28p65x-paired-flash",
  "sessionId": "dbg-...",
  "cpu1CoreId": 0,
  "cpu2CoreId": 2,
  "cpu1OutPath": "/path/Hybrid30K_CPU1_DK9_LAUNCHXL.out",
  "cpu2OutPath": "/path/Hybrid30K_CPU2_DK9_LAUNCHXL.out",
  "cpu1MapPath": "/path/Hybrid30K_CPU1_DK9_LAUNCHXL.map",
  "cpu2MapPath": "/path/Hybrid30K_CPU2_DK9_LAUNCHXL.map",
  "ipcReadyExpressions": [{ "coreId": 0, "expression": "g_ulHybrid30kIpcPass", "expected": 1 }],
  "timeoutMs": 10000,
  "intervalMs": 100
}
```

`f28p65x-paired-flash` resolves to `resetType=cpu` and `loadSequence.mode=cpu1-then-cpu2`. A real Flash load defaults to `stopAfterFlashPreparation=true` and `sessionMode=interactive`; `stopAfterFlashPreparation=false` is rejected before programming. Without `afterFlashPowerCycle`, the result is `flash_prepared`, with `ipcAcceptance=NOT_RUN`, and the caller verifies both resident markers, performs the five-second power cycle, then attaches in a fresh session. With `afterFlashPowerCycle`, those steps run inside the same MCP call and return separate `flash`, `powerCycle`, and `resident` evidence. Omit `sessionMode`, `autoCloseOnComplete`, and `cleanupOnFailure` from the one-call request; the daemon owns that session until marker verification and confirmed close before power control. An explicit conflicting lifecycle setting fails before target access. A separate controlled-debug run can use `cpu2_pre_running` (CPU2 must be confirmed `Running` before CPU1 runs) or `cpu1_boots_cpu2` when firmware owns CPU2 release; explicit contradictory reset/load parameters are rejected before any target access.

For a faster development loop, call `c2000_launchAndRunIpcAcceptance` with `flashIfChanged`:

```json
{
  "startupPreset": "f28p65x-paired-flash",
  "cpu1CoreId": 0,
  "cpu2CoreId": 2,
  "cpu1OutPath": "/path/cpu1.out",
  "cpu2OutPath": "/path/cpu2.out",
  "cpu1MapPath": "/path/cpu1.map",
  "cpu2MapPath": "/path/cpu2.map",
  "timeoutMs": 10000,
  "flashIfChanged": {
    "cpu1ManifestUri": "/path/cpu1.manifest.json",
    "cpu2ManifestUri": "/path/cpu2.manifest.json"
  }
}
```

Each [resident-image manifest](#debug-workflow-performance) must bind to the exact
`.out` and identify a firmware marker in a Flash bank used by that core's map.
Give each firmware version a distinct marker value and keep the build artifacts
stable while the tool runs. The workflow holds the same board session through
readback and the programming decision:

- Both markers match: return `flash_skipped`, load debug symbols, and leave the
  board attached without resetting, starting either core, or writing Flash.
- Either marker returns a different value: write CPU1 then CPU2, read both
  markers again, and return `flash_prepared` only after both checks pass.
- An invalid artifact or an unreadable marker blocks programming. A failed
  check after programming reports the failed readback and that Flash was written.

The result includes `performance` with artifact preflight, session connection,
marker readback, and attach or programming timings in milliseconds. A write also
reports Flash preparation and per-core load timings under `flashProgramming.performance`.
Both successful outcomes keep an interactive session. Close it when finished, or use
the `flash_prepared` session for `c2000_cycleBoardPower` to verify product startup.
Add `afterFlashPowerCycle` with the same manifests to power cycle and reconnect
in the same call after a write. A `flash_skipped` result keeps the read-only
attach and skips power control. Use `afterFlashPowerCycle` on its own to always
program, power cycle, and reconnect.

IPC readiness expressions are firmware-specific and optional. When omitted,
the workflow can load and start the target but reports `ipcAcceptance:
"NOT_EVALUATED"`; it does not silently assume that IPC passed. The `.map`
preflight checks only symbols the caller supplied. For example, an application using
`stCoreCommCpu1Watch` should name that root in its expressions rather than
relying on Hybrid30K diagnostic defaults.

If the CPU2 linker map contains Flash banks, `loadSequence.mode = cpu1-run-before-cpu2` is rejected before the first target access with `StartupContractInvalid` / `diagnosisCode=PAIRED_FLASH_REQUIRES_HALTED_OWNER`. The historical `hybrid30k-dk9-owner-first` preset still exists and is still valid for CPU2 **RAM** images (owner-side initialization, old bring-up), but it is not a paired Flash programming preset: it starts CPU1 before the CPU2 image is loaded.

The workflow reports the boundary it actually applied in `flashProgramming` (`performed`, `preset`, `contractSource`, `ownerCoreId`, `targetCoreId`, `flashBanks`, `ownerStateAfterCpu1Load`, `applicationCoresStartedDuringFlash`). See [docs/f28p65x-paired-flash-contract.md](docs/f28p65x-paired-flash-contract.md) for the invariants, error catalog, and the DK9 first-bring-up validation steps.

## CPU2 Boot Diagnosis

`c2000_diagnoseCpu2Boot` is a read-only bring-up helper. It does not run, halt, reset, connect, or disconnect targets. It collects:

- `c2000_getMulticoreSnapshot`
- CPU1 PC via `c2000_resolvePc`
- CPU2 PC via `c2000_resolvePc`
- CPU1 expressions:
  - `g_stCoreCommCpu1Watch.emStage`
  - `g_stCoreCommCpu1Watch.uiCpu2Ready`
  - `g_stCoreCommCpu1Watch.ulCpu2BootLastError`
- CPU2 expressions:
  - `g_stCoreCommCpu2Watch.emStage`
  - `g_stCoreCommCpu2Watch.uiInitParamApplied`
- CPU2 fault evidence in `cpu2.faultEvidence`:
  - CPU2 `SP`, `IER`, and `IFR` expression results
  - CPU2 PC plus CPU1-side `SysCtl_getCPU2ResetStatus()` and `SysCtl_getResetCause()` results by default; `resetReasonCoreId` and expressions are overrideable
  - a bounded `DATA` window around `SP`
  - a bounded `PROGRAM` window around the CPU2 PC for illegal-instruction/entry inspection
  - `collection.failures` for individual read failures, while preserving all successful evidence

The fault snapshot is best-effort and read-only: it does not run, halt, reset,
connect, disconnect, or write target memory. Direct diagnosis collects it by
default. Higher-level run workflows collect it automatically when the handoff
verdict is not ready, or when `cpu2FaultEvidence: {}` is explicitly supplied.
Window sizes, memory pages, type width, and all expressions can be overridden
through the optional `cpu2FaultEvidence` object.

Example:

```json
{
  "sessionId": "dbg-...",
  "cpu1CoreId": 0,
  "cpu2CoreId": 2
}
```

This is intended for cases where CPU1 reaches a CPU2 boot/release wait path and CPU2 does not enter its application.

`c2000_diagnoseBootHandoff` wraps the same read-only CPU1/CPU2 boot diagnosis and can add RAM ownership evidence from `.map` files. It returns a compact `verdict` showing whether CPU1 IPC stage/ready/error fields, CPU2 stage evidence, and RAM ownership evidence look ready.

Example:

```json
{
  "sessionId": "dbg-...",
  "cpu1CoreId": 0,
  "cpu2CoreId": 2,
  "maps": [
    { "coreId": 2, "coreName": "C28xx_CPU2", "mapPath": "/path/to/cpu2.map" }
  ]
}
```

`c2000_waitForIpcReady` waits for CPU1/CPU2 IPC-ready conditions. If no custom
`conditions` array is supplied, it polls the current five-condition Hybrid30K
product gate: both stages are running, CPU1 reports CPU2 ready, CPU1 boot error
is clear, and CPU2 has applied the initial parameter snapshot. The monotonically
increasing snapshot sequence is diagnostic evidence rather than an exact-value
gate. Historical `ulMsgRamPass` and `ulParamPass` self-test flags
are intentionally excluded from the default gate. Every condition is evaluated
through the requested `sessionId` and explicit `coreId`.

Example:

```json
{
  "sessionId": "dbg-...",
  "cpu1CoreId": 0,
  "cpu2CoreId": 2,
  "timeoutMs": 5000,
  "intervalMs": 100
}
```

`c2000_reloadResetRunToMain` reloads one explicit core, resets it, runs it, and returns the final explicit-core target state. The current adapter layer has no stable breakpoint or run-to-symbol primitive, so the tool reports `runToMainSupported: false` and `runToMainAchieved: false`; it does not claim that execution stopped at `main`.

Example:

```json
{
  "sessionId": "dbg-...",
  "coreId": 0,
  "programUri": "/path/to/cpu1.out",
  "mapUri": "/path/to/cpu1.map",
  "resetType": "cpu",
  "settleMs": 250
}
```

## Fault Injection

`c2000_assignExpression` assigns one expression on one explicit core. It requires `sessionId`, `coreId`, `expression`, and `value`. By default `verify` is `true`: after the write, the same core re-reads the expression and **fails the tool** if the write reported failure or the readback does not match the assigned value (numeric strings such as `"0"` and `0` compare equal). For a firmware hook that is intentionally consumed immediately, set `verification: "write-only"`; the server maps that semantic mode to `verify: false` and records a successful write without a misleading readback check.

| Outcome | Error code |
| --- | --- |
| Adapter write returned `success: false` | `ExpressionAssignFailed` |
| Readback missing, failed, or mismatched (when `verify: true`) | `ExpressionVerifyFailed` |
| Write + matching readback | success with `write` and `readback` fields |

Set `"verification": "write-only"` for a one-shot hook. `verify: false` remains supported for compatibility; ordinary variables should keep the default readback verification.

Example:

```json
{
  "sessionId": "dbg-...",
  "coreId": 0,
  "expression": "g_stCoreCommCpu1Watch.uiCpu2Ready",
  "value": 0,
  "verify": true
}
```

String values are treated as CCS/C expression fragments, so values such as `"0x1"` or `"MY_ENUM_VALUE"` can be used for target-side assignments. Use `c2000_evaluateMany` on the peer core to confirm the injection did not change unrelated CPU1/CPU2 state.

`c2000_assignExpressions` applies multiple explicit per-core assignments in one request. Every item carries its own `coreId`, `expression`, `value`, and optional `verify` flag (default `true`) or `verification` mode (`readback`/`write-only`); the response returns independent per-item results and a top-level failure if any item fails.

Example:

```json
{
  "sessionId": "dbg-...",
  "assignments": [
    { "coreId": 0, "expression": "g_ulHybrid30kBatchFault", "value": 1 },
    { "coreId": 2, "expression": "g_ulHybrid30kBatchFault", "value": 2 }
  ]
}
```

`c2000_injectFaults` is a semantic wrapper for fault campaigns. It uses the same per-core assignment path as `c2000_assignExpression` (including default verify/readback), but each item is named as a fault with an optional `label`. The response includes `summary.total`, `summary.succeeded`, `summary.failed`, and independent per-fault results. This is useful when an acceptance log needs to say which fault case was injected, while still proving every write used an explicit `coreId`.

Example:

```json
{
  "sessionId": "dbg-...",
  "faults": [
    { "label": "cpu1-ipc-drop", "coreId": 0, "expression": "g_ulHybrid30kInjectedFault", "value": 11 },
    { "label": "cpu2-msgram-drop", "coreId": 2, "expression": "g_ulHybrid30kInjectedFault", "value": 22 }
  ]
}
```

## Parameter Synchronization

`c2000_compareExpressions` compares explicit per-core expression pairs. Each side of a comparison must include its own `coreId` and `expression`, so CPU1/CPU2 checks do not depend on CCS UI focus.

Example:

```json
{
  "sessionId": "dbg-...",
  "comparisons": [
    {
      "label": "param-crc",
      "left": { "coreId": 0, "expression": "g_ulHybrid30kCpu1ParamCrc" },
      "right": { "coreId": 2, "expression": "g_ulHybrid30kCpu2ParamCrc" }
    }
  ]
}
```

The result includes a top-level `matched` flag and a per-comparison `matched` flag with both evaluated endpoint values.

## Multicore Wait Conditions

`c2000_waitForExpressionSet` polls explicit per-core conditions until every condition matches or the timeout expires. It is intended for boot, IPC, MSGRAM, and parameter synchronization gates that span CPU1 and CPU2.

Example:

```json
{
  "sessionId": "dbg-...",
  "conditions": [
    { "label": "cpu1-cpu2-ready", "coreId": 0, "expression": "g_stCoreCommCpu1Watch.uiCpu2Ready", "expected": 1 },
    { "label": "cpu2-stage", "coreId": 2, "expression": "g_stCoreCommCpu2Watch.emStage", "expected": 5 }
  ],
  "timeoutMs": 5000,
  "intervalMs": 100
}
```

The result includes `matched`, `timedOut`, and the latest per-condition evaluation result.

For `c2000_startVariableStream`, prefer each variable as `{ "symbol": "...", "typeName": "uint16_t" }` (and provide `enumSignedness` for simple enums). Bare symbol strings remain supported when the adapter reports a reliable C type; otherwise the server fails before polling with `VariableTypeRequired` and returns the exact symbol that needs an explicit type. This avoids repeated target reads caused by guessing C28x width or address units.

## Advanced Launch Flow

### Multi-board allocation

`c2000_launchMultiBoardDebug` dispatches one MCP request across multiple physically connected boards. Each entry must provide a unique debug-probe `probeSerial` and a `.ccxml` that contains that serial-number binding. The tool performs one host preflight, rejects missing or duplicate probes, creates isolated sessions in sequence, and rolls back already-created sessions if a later board fails. Sessions remain simultaneously usable after allocation; sequential setup avoids overlapping operations in the current CCS adapter.

```json
{
  "ccsInstallPath": "D:/ccs21.0/ccs",
  "boards": [
    {
      "boardId": "board-a",
      "probeSerial": "CL650001",
      "ccxmlPath": "D:/workspace/targetConfigs/F28P650DK9_XDS110_CL650001.ccxml",
      "cores": [
        { "coreId": 0, "coreName": "C28xx_CPU1", "connect": true, "load": false, "haltAtEntry": false },
        { "coreId": 2, "coreName": "C28xx_CPU2", "connect": true, "load": false, "haltAtEntry": false }
      ]
    },
    {
      "boardId": "board-b",
      "probeSerial": "CL650002",
      "ccxmlPath": "D:/workspace/targetConfigs/F28P650DK9_XDS110_CL650002.ccxml",
      "cores": [
        { "coreId": 0, "coreName": "C28xx_CPU1", "connect": true, "load": false, "haltAtEntry": false },
        { "coreId": 2, "coreName": "C28xx_CPU2", "connect": true, "load": false, "haltAtEntry": false }
      ]
    }
  ]
}
```

The response returns `results[]` with `boardId`, `probeSerial`, `sessionId`, and the per-board multicore snapshot. Use the returned `sessionId` with the existing explicit `coreId` tools for subsequent per-board work.

`c2000_launchMulticoreDebug` creates the logical session, connects/loads/halts the requested cores, captures an initial snapshot, and can optionally run post-launch checks.

Example:

```json
{
  "sessionName": "f28p65x-ram-debug",
  "programDiscovery": {
    "enabled": true,
    "searchRoots": ["/absolute/path/to/firmware-workspace"]
  },
  "cores": [
    { "coreId": 0, "coreName": "C28xx_CPU1" },
    { "coreId": 2, "coreName": "C28xx_CPU2" }
  ],
  "postLaunchActions": {
    "assignExpressions": [
      { "coreId": 0, "expression": "g_ulHybrid30kLaunchBatchFault", "value": 7 },
      { "coreId": 2, "expression": "g_ulHybrid30kLaunchBatchFault", "value": 7 }
    ],
    "injectFaults": [
      { "label": "launch-cpu1-fault", "coreId": 0, "expression": "g_ulHybrid30kLaunchInjectedFault", "value": 9 },
      { "label": "launch-cpu2-fault", "coreId": 2, "expression": "g_ulHybrid30kLaunchInjectedFault", "value": 9 }
    ]
  },
  "postLaunchChecks": {
    "waitForExpressionSet": {
      "conditions": [
        { "label": "cpu1-cpu2-ready", "coreId": 0, "expression": "g_stCoreCommCpu1Watch.uiCpu2Ready", "expected": 1 },
        { "label": "cpu2-stage", "coreId": 2, "expression": "g_stCoreCommCpu2Watch.emStage", "expected": 5 }
      ],
      "timeoutMs": 5000,
      "intervalMs": 100
    },
    "compareExpressions": [
      {
        "label": "launch-batch-fault-sync",
        "left": { "coreId": 0, "expression": "g_ulHybrid30kLaunchBatchFault" },
        "right": { "coreId": 2, "expression": "g_ulHybrid30kLaunchBatchFault" }
      },
      {
        "label": "launch-injected-fault-sync",
        "left": { "coreId": 0, "expression": "g_ulHybrid30kLaunchInjectedFault" },
        "right": { "coreId": 2, "expression": "g_ulHybrid30kLaunchInjectedFault" }
      }
    ],
    "diagnoseCpu2Boot": { "cpu1CoreId": 0, "cpu2CoreId": 2 },
    "verifyRunPauseIsolation": { "cpu1CoreId": 0, "cpu2CoreId": 2, "settleMs": 250 }
  }
}
```

When `programDiscovery.enabled` is true, `c2000_launchMulticoreDebug` runs the same CPU1/CPU2 `.out` discovery used by `c2000_discoverAcceptancePrograms` before creating the debug session. Explicit per-core `programUri` values still win; missing `programUri` values for `coreId: 0` and `coreId: 2` are filled from the discovered CPU1/CPU2 programs. The launch response includes `programDiscovery` so the acceptance log records exactly which `.out` files were loaded. If a core has `load: true` and no explicit or discovered `programUri`, launch fails with `error.code: "LaunchProgramMissing"` and cleans up any created session.

`c2000_launchAndRunIpcAcceptance` checks the connection result for both cores before halting, resetting, or loading either core. A connection failure reports `workflowStage: "connect-cores"`, the failed core's error, and cleanup evidence.

`postLaunchActions.assignExpressions` and `postLaunchActions.injectFaults` run after connect/load/halt and the initial snapshot, and before post-launch checks. They use the same explicit per-item `coreId` contract as `c2000_assignExpressions` and `c2000_injectFaults`; any failed item makes the launch fail and triggers cleanup. `postLaunchChecks.compareExpressions` requires all comparisons to match, otherwise the launch fails and is cleaned up.

`verifyRunPauseIsolation` is opt-in because it runs and pauses targets. It is intended for explicit acceptance, not routine non-invasive snapshots. The tool response includes `acceptanceSummary`, a compact machine-readable verdict for `c2000_continue(cpu1)`, `c2000_pause(cpu1)`, `c2000_continue(cpu2)`, and `c2000_pause(cpu2)`.

When post-launch actions or checks are requested, they are part of the launch verdict. `assignExpressions` and `injectFaults` must return successful per-item results, `waitForExpressionSet` must return `matched: true`, `compareExpressions` must return `matched: true`, and `verifyRunPauseIsolation` must return `acceptanceSummary.success: true`. A failed action returns `success: false` with `error.code: "PostLaunchActionFailed"`. A timeout, failed comparison, failed isolation step, or malformed isolation summary returns `success: false` with `error.code: "PostLaunchCheckFailed"` plus the captured `snapshot`, `postLaunchActions`, and/or `postLaunchChecks` evidence.

If `c2000_launchMulticoreDebug` fails after creating a logical session, it calls `c2000_closeDebugSession` internally and returns the failed `sessionId` with `cleanedUp: true` when cleanup succeeds. This avoids leaving persistent DSS sessions alive after a partial connect/load/check failure. Successful launches auto-close by default after `autoCloseIdleTimeoutMs` (60 seconds) with no in-flight or recent session-scoped MCP call, so the launch tool can open and finish a debug flow without a manual CCS close. Set `autoCloseOnComplete: false` when the session must remain interactive. The idle grace period prevents a long-running load, expression wait, snapshot, or diagnosis from being terminated by automatic cleanup.

## Mock Verification

```bash
npm test
npm run build
npm run verify:debug-boundary
npm run verify:debug:focused
npm run verify:host
npm run smoke
npm run smoke:mcp
```

The smoke test creates a mock F28P65x session, connects CPU1/CPU2, resets, loads two temporary `.out` files, runs CPU1, evaluates IPC symbols, and prints a final snapshot.

`npm run verify:debug-boundary` is a host-only source guard. It scans `src` and `scripts` for forbidden active-target/current-target, CCS UI focus/selected CPU, and TI official MCP debug fallback patterns. It exits with code `1` and prints `debugBoundarySourceScan.offenders` if a forbidden pattern is introduced.

`npm run verify:debug:focused` is the bounded regression profile for session
startup, probe preflight/recovery, worker timeout budgeting, connectivity
preflight, startup-mode evidence, and tool-surface guidance. Use it while
iterating on debug/MCP behavior before the broader host gate.

The MCP stdio smoke test starts the built server through `StdioClientTransport`, lists registered tools, calls `c2000_getDebugBoundary`, `c2000_getAcceptanceEvidence`, `c2000_getHardwarePreflight`, `c2000_discoverAcceptancePrograms`, and `c2000_getAcceptanceReadiness`, creates a mock debug session, connects/loads CPU1 and CPU2, reloads CPU1 through single-core `c2000_loadProgram`, runs/pauses CPU1 and CPU2 by explicit `coreId`, reads `c2000_getTargetState`, exercises `c2000_reset` and `c2000_disconnectTarget`, verifies `c2000_assignExpressions` and `c2000_injectFaults` write distinct values per core, verifies the four-step `c2000_verifyRunPauseIsolation` `acceptanceSummary`, reads `c2000_getMulticoreSnapshot`, verifies each loaded core reports both `loadedProgram` and trusted `loadedProgramInfo` metadata, and closes the session through MCP `tools/call`.

`npm run verify:host` is the single host-side gate to run before target-touching hardware acceptance. It runs `verify:debug-boundary`, TypeScript build, unit/contract tests, MCP stdio smoke, and the read-only `acceptance:ready` check, then prints one JSON report with `hostChecksPassed`, `readyForHardwareAcceptance`, `readinessBlocked`, per-step exit codes, `debugProcessDetails`, `uiIndependenceEvidence`, `acceptanceEvidence`, and `nextCommand`. It never runs `acceptance:ccs`, `acceptance:ccs:mcp`, `C2000_RUN_LAUNCH`, or `C2000_RUN_ISOLATION`. Exit code `0` means host checks passed and hardware acceptance is ready; exit code `2` means host checks passed but readiness blockers remain, such as an existing `DSLite` owner; exit code `1` means a host-side code, boundary, build, test, smoke, or readiness execution failed.

## Hardware Acceptance

The hardware acceptance scripts use `CcsScriptingAdapter` and the persistent DSS bridge. They do not call TI official MCP debug control tools. Both the direct handler path and the MCP stdio path validate `c2000_getDebugBoundary` before target control, including `officialTiMcpDebugControlsUsed: false`, `activeTargetAllowed: false`, and the per-core DebugSession method mapping.

On physical F28P65x boards, CPU2 program loading can take several minutes depending on the current target state. The target-touching acceptance scripts default `C2000_MCP_DSS_TIMEOUT_MS` to `300000` ms and pass it into the MCP server / `CcsScriptingAdapter`; the MCP stdio hardware acceptance client defaults `C2000_MCP_REQUEST_TIMEOUT_MS` to `600000` ms so long CCS/DSS operations do not lose their tool response at the SDK layer. Set both explicitly when diagnosing slower CCS/DSS sessions. Timeout errors include the requested `adapterSessionId`, `operation`, `dssCommandName`, `coreId`, `coreName`, DSS process `pid`, exit state, and stdout/stderr tails, including `C2000_DSS_SERVER_EVENT` command lifecycle records.

Read-only preflight checks debug-probe enumeration (XDS100/XDS110/XDS2xx) and possible debug-process owners. It does not connect to the target, load programs, or run CPU1/CPU2. MCP clients can call `c2000_getHardwarePreflight` before creating a debug session:

```json
{
  "ccsInstallPath": "/absolute/path/to/ccs"
}
```

`ccsInstallPath` and `C2000_MCP_CCS_INSTALL_PATH` take precedence on every platform. Preflight searches the installed CCS layouts when neither is set and reports an unresolved path when discovery comes up empty. It resolves `xdsdfu` on macOS and `xdsdfu.exe` on Windows. Set `C2000_MCP_CCXML_PATH` to use your board configuration in the acceptance scripts.

Preflight keeps the legacy `debugProcesses` string array and also returns `debugProcessDetails`, with `pid`, optional `ppid`, optional `elapsed`, `kind`, `command`, and `rawLine` for each possible probe owner. Readiness and hardware acceptance use this structured detail to report blockers such as `93717 DSLite: ./DSLite` without terminating anything automatically.

For one-shot host-side acceptance gating, call
`c2000_getAcceptanceReadiness`. It combines `.ccxml` checks, CPU1/CPU2 `.out`
discovery, XDS110 preflight, debug-process ownership, the debug boundary
contract, UI-independence proof, and the acceptance evidence plan in one
read-only report. In daemon mode it additionally requires a registered board
whose `probeSerial` is currently enumerated, whose route is READY and
unleased, a healthy worker, and available `boardConcurrency`; otherwise
`checks.daemonRoute` names the blocker and directs an empty registry to
`c2000_registerBoard`. Set `waitForProbeMs` plus `probePollIntervalMs` to wait
for an existing debug process to release the probe without killing it; the
response reports `probeWait.requestedMs`, `elapsedMs`, `attempts`, and
`released`. The tool returns `readyForHardwareAcceptance`, `blockers`,
`warnings`, `checks`, `programDiscovery`, `preflight`, `probeWait`,
`debugBoundary`, `uiIndependenceEvidence`, `acceptanceEvidence`, and
`nextCommand`; it does not create a debug session or call any target-control
method. Transient XDS110 launch failures such as Error -260 are retried with
capped exponential backoff.

The same check is also available from the CLI:

```bash
C2000_MCP_CCS_INSTALL_PATH="/absolute/path/to/ccs" \
npm run acceptance:preflight
```

Before running target-touching acceptance, use the MCP stdio readiness check. It is read-only: it starts the built MCP server, checks `c2000_getToolContracts`, calls `c2000_getAcceptanceReadiness`, and prints `readyForHardwareAcceptance`, `blockers`, and the exact next command. The script verifies that `nextCommand` includes `C2000_HARDWARE_TEST=1`, `C2000_RUN_LAUNCH=1`, and `C2000_RUN_ISOLATION=1` and runs `npm run acceptance:ccs:mcp`. It does not create a debug session, connect cores, load programs, run, pause, or reset:

```bash
C2000_HARDWARE_TEST=1 npm run acceptance:ready
```

`acceptance:ready` exits with code `0` only when the host-side checks pass and no existing debug-related process appears to own the XDS probe. It exits with code `2` when the report was produced but blockers remain, such as an existing `DSLite` process. To intentionally accept that risk, set `C2000_ALLOW_EXISTING_DEBUG_PROCESSES=1`; readiness then records the existing owner under `warnings`, marks `debugProcessOwnership.overrideAccepted: true`, and includes the same override in `nextCommand`.

With a daemon, pass `boardId` to `c2000_getAcceptanceReadiness` or set `C2000_BOARD_ID` for the acceptance scripts when multiple boards are registered. Readiness checks the selected board's probe serial, registered `.ccxml`, worker route, and lease. It reports the board and `.ccxml` in `nextLaunchArguments` and passes the board ID to the generated `acceptance:ccs:mcp` command. A single registered board is selected automatically.

If `C2000_CPU1_OUT` or `C2000_CPU2_OUT` is not set, `acceptance:ready`, `acceptance:ccs`, and `acceptance:ccs:mcp` look for `.out` files before touching the target. They use `C2000_PROGRAM_SEARCH_ROOTS` first, then `programSearchRoots`, then `ccs.workspacePath`, then the working directory. Environment search roots are separated by `:` on macOS/Linux and `;` on Windows. The installer saves `--workspace` as both the CCS workspace and a program search root. Explicit CPU image paths take precedence over discovery. The JSON report lists candidates and selected images in `programDiscovery`. The readiness `nextCommand` uses the selected paths.

Dual-core discovery selects a unique compatible pair from a shared build directory, including sibling CCS core projects. If several pairs match or the images are in different build directories, `programDiscovery.selectionIssue` explains the blocker and the per-core candidate lists show the available paths. Supply both paths explicitly to resolve it. For reproducible IPC acceptance, pass both `.out` and `.map` paths and their SHA-256 values from the intended build.

Safe default mode connects both cores, loads CPU1/CPU2 programs, and reads a multicore snapshot. Direct CCS acceptance uses `ccs.ccxmlPath` from the MCP config or `C2000_MCP_CCXML_PATH`. For example, with discoverable CCS and CPU images:

```bash
C2000_HARDWARE_TEST=1 \
C2000_MCP_CCXML_PATH="/absolute/path/to/board.ccxml" \
npm run acceptance:ccs
```

MCP stdio acceptance checks the same readiness report before the connect/load/snapshot flow and uses the selected board's registered `.ccxml`. With one registered board and discoverable CPU images:

```bash
C2000_HARDWARE_TEST=1 npm run acceptance:ccs:mcp
```

Run/pause isolation mode is opt-in because it changes target execution state:

```bash
C2000_RUN_ISOLATION=1 \
C2000_MCP_CCS_INSTALL_PATH="/absolute/path/to/ccs" \
C2000_MCP_CCXML_PATH="/absolute/path/to/board.ccxml" \
C2000_CPU1_OUT="/absolute/path/to/cpu1.out" \
C2000_CPU2_OUT="/absolute/path/to/cpu2.out" \
npm run acceptance:ccs
```

For the MCP stdio acceptance path, use the same environment and replace the final command with `npm run acceptance:ccs:mcp`.

The direct and MCP stdio acceptance scripts can also exercise the high-level launch workflow after the basic connect/load/snapshot pass. Set `C2000_RUN_LAUNCH=1` to close the basic acceptance session, call `c2000_launchMulticoreDebug` with `programDiscovery.enabled: true`, and verify the launch response records the discovered CPU1/CPU2 `.out` paths and the launch snapshot has both cores connected, halted, and loaded with those expected programs:

```bash
C2000_RUN_LAUNCH=1 \
C2000_MCP_CCS_INSTALL_PATH="/absolute/path/to/ccs" \
C2000_MCP_CCXML_PATH="/absolute/path/to/board.ccxml" \
C2000_CPU1_OUT="/absolute/path/to/cpu1.out" \
C2000_CPU2_OUT="/absolute/path/to/cpu2.out" \
npm run acceptance:ccs:mcp
```

Use `npm run acceptance:ccs` instead of `npm run acceptance:ccs:mcp` for the direct adapter path with the same environment.

Combine `C2000_RUN_LAUNCH=1` with `C2000_RUN_ISOLATION=1` to require `c2000_launchMulticoreDebug` to run its own post-launch `c2000_verifyRunPauseIsolation` check and emit a launch `acceptanceSummary`.

In isolation mode the script calls `c2000_verifyRunPauseIsolation`, which runs CPU1/CPU2 one at a time, captures a multicore snapshot after each single-core command, and fails if:

- the requested core does not reach the expected state (`Running` after `c2000_continue`, `Halted` after `c2000_pause`);
- any peer core changes connection state, run state, PC, or loaded program metadata during that single-core command.

Before isolation mode starts, the MCP stdio hardware acceptance script also checks the initial `c2000_getMulticoreSnapshot` result after `c2000_loadPrograms`. Core `0` and core `2` must both report `connected: true`, a non-empty `state`, a non-empty `pc`, and the expected `.out` path in `loadedProgram`. The snapshot also includes `loadedProgramInfo` when the program was loaded through this MCP, including file size, modification time, SHA-256, and symbol-load metadata from the internal registry.

The `c2000_verifyRunPauseIsolation` result must include `acceptanceSummary` in isolation mode. It lists the required labels `c2000_continue(cpu1)`, `c2000_pause(cpu1)`, `c2000_continue(cpu2)`, and `c2000_pause(cpu2)` with per-step `success`, command-returned `commandCoreId` and `commandCoreName`, `targetCoreId`, `expectedTargetState`, peer core IDs, `checkedPeerFields`, and failures. The tool contract exposes those command-returned identity fields as `responseCoreIdentityFields: ["acceptanceSummary.steps[].commandCoreId", "acceptanceSummary.steps[].commandCoreName"]`, and readiness/hardware acceptance scripts assert that contract before touching the target. `acceptanceSummary.success` requires every step to include a command result with explicit core identity, a numeric `commandCoreId` equal to the target core, and a `commandCoreName` equal to the target core name from the logical session core map; missing, malformed, or mismatched command identity makes the summary fail. `checkedPeerFields` must be `["connected", "state", "pc", "loadedProgram", "loadedProgramInfo"]`, making the peer-core invariants audited by the hardware log explicit. If a per-core command or isolation assertion fails, the failed step is still returned with its `beforeSnapshot`, `afterSnapshot`, checked peer fields, structured command error when available, and failure message, and `acceptanceSummary.success` is `false`; the compact `acceptanceSummary.steps[]` entry also exposes the structured command error as `commandError`. It also includes `acceptanceCriteria`, which maps the four user-facing acceptance requirements directly to the tool labels: `c2000_continue({ sessionId, coreId: 0 }) only runs CPU1`, `c2000_continue({ sessionId, coreId: 2 }) only runs CPU2`, `c2000_pause({ sessionId, coreId: 0 }) only pauses CPU1`, and `c2000_pause({ sessionId, coreId: 2 }) only pauses CPU2`. The direct, MCP stdio hardware acceptance, and MCP stdio smoke scripts require the explicit tool-provided `acceptanceSummary.success === true`, `evidence === "c2000_verifyRunPauseIsolation"`, exact `requiredLabels`, exact `acceptanceCriteria`, each step's `commandCoreId` matching the expected target core, and each step's `commandCoreName` matching the expected target core name; they fail if the summary is missing, any required step is missing, unsuccessful, mapped to the wrong `targetCoreId`, mapped to the wrong command core ID, mapped to the wrong command core name, or mapped to the wrong `expectedTargetState`. When direct or MCP stdio hardware acceptance fails either the isolation or launch tool success check, or fails the summary assertion, the script first writes a JSON object to stdout containing `success: false`, the error, the full captured evidence object, and `failedToolResult` when the tool returned `success: false`.

The direct and MCP stdio hardware acceptance reports also include `uiIndependenceEvidence` and `acceptanceEvidence`. `uiIndependenceEvidence` is derived from `c2000_getDebugBoundary` and is asserted before target control starts. It records `debugControlPath: "c2000-multicore-mcp -> CCS Scripting DebugServer -> DebugSession(coreId)"`, `officialTiMcpDebugControlsUsed: false`, `activeTargetAllowed: false`, `uiFocusRequired: false`, `selectedCpuRequired: false`, `requiredPerCoreInputs: ["sessionId", "coreId"]`, and the `{ "0": "C28xx_CPU1", "2": "C28xx_CPU2" }` core convention. `acceptanceEvidence` comes from `c2000_getAcceptanceEvidence` and is asserted before target control starts; it records the proof tools for `continue_cpu1_only`, `continue_cpu2_only`, `pause_cpu1_only`, `pause_cpu2_only`, `multicore_snapshot`, `debug_tool_contracts`, `multicore_tool_contracts`, `core_read_tool_contracts`, `advanced_automation_contracts`, and UI-independence requirements. The run/pause requirements include the same `checkedCommandFields` and `checkedPeerFields` enforced by `c2000_verifyRunPauseIsolation`, `multicore_snapshot.expectedCoreFields` includes `coreName`, `connected`, `state`, `pc`, `loadedProgram`, and `loadedProgramInfo`, `debug_tool_contracts` records the core debug tools, including `c2000_runCore`/`c2000_haltCore` aliases, that must require `sessionId` plus `coreId` and return `coreId` plus `coreName`, and `multicore_tool_contracts` records `programs[].coreId`, `coreIds[]`, and `cores[].coreId`/`cores[].coreName` identity paths for batch and snapshot tools. `core_read_tool_contracts` records the target-read tools `c2000_evaluateMany`, `c2000_getLoadedProgramInfo`, `c2000_resolvePc`, `c2000_resolveAddress`, and `c2000_waitUntilExpression`, including their `coreIdentityFields: ["coreId"]` and `responseCoreIdentityFields: ["coreId", "coreName"]`. `advanced_automation_contracts` records `assignments[].coreId`, `faults[].coreId`, `comparisons[].left.coreId`, `comparisons[].right.coreId`, `conditions[].coreId`, `cpu1CoreId`, `cpu2CoreId`, `cores[].coreId`, and post-launch identity paths for IPC/MSGRAM checks, parameter synchronization, fault injection, CPU2 bring-up diagnosis, and launch automation. `c2000_getDebugBoundary.realAdapter.requiresResponseCoreIdentity: true` records that the persistent DSS bridge rejects successful per-core responses unless they include the requested `coreId` and `coreName`. These fields are the machine-readable proof that acceptance does not require clicking CPU1/CPU2 in the CCS Debug window and does not depend on CCS UI focus.

Before hardware acceptance, close or terminate any existing CCS debug session that already owns the XDS110 probe. Do not use TI official MCP `continue`, `pause`, or `reset` as part of this acceptance.

The script calls `c2000_closeDebugSession` in a `finally` block when a session was created, so the persistent DSS server is disposed even when a later connect/load/snapshot step fails. If cleanup fails after an earlier hardware acceptance failure, the original failure is preserved and the cleanup failure is written to stderr; if cleanup is the only failure, the script fails on that cleanup error.

The script first checks MCP tool contracts for the critical debug path:

- Core debug controls such as `c2000_connectTarget`, `c2000_disconnectTarget`, `c2000_continue`, `c2000_pause`, `c2000_reset`, `c2000_getTargetState`, and `c2000_loadProgram` must be `inputScope: "core"` and require `sessionId` plus `coreId`.
- Batch controls such as `c2000_connectCores`, `c2000_haltCores`, `c2000_resetCores`, `c2000_runCores`, and `c2000_loadPrograms` must declare batch/session inputs explicitly and the expected target side effect.
- `c2000_getMulticoreSnapshot`, `c2000_verifyRunPauseIsolation`, and `c2000_closeDebugSession` must declare session-scoped contracts before the script touches the target.
- `c2000_launchMulticoreDebug` must declare `inputScope: "launch"` and `targetEffect: "launch-workflow"` before optional launch acceptance starts.

For batch operations, the script checks every expected per-core result. `c2000_connectCores` and `c2000_loadPrograms` must both report successful results for core `0` and core `2`; a top-level `success: true` response is not enough for hardware acceptance.

The script then runs a preflight check:

- `xdsdfu -e` must enumerate the XDS110.
- Existing `DSLite`, `ccstudio`, `DebugServer`, or `dss.sh` processes are treated as possible XDS owners.

If an existing debug process is expected and you still want to try the acceptance script, set:

```bash
C2000_ALLOW_EXISTING_DEBUG_PROCESSES=1
```

## Open a CCS view for an MCP debug session

### Watch registers and variables in the Codex or DSH sidebar

In an interactive session, open the `debug.manual` capability and call
`c2000_openWatchView` with the existing `sessionId` and up to 32 exact
expressions. For example, pass `expressions: ["speedFeedback"]` for a firmware
that defines that symbol. The program counter (PC) is included for every core.

Open the returned **complete URL** in the Codex in-app browser. In DSH Web,
open **Browser** in the right sidebar and paste the same URL, or select
**In-App Sidebar** as the chat link preference and click the link. The DSH
bundle enables the shipped sidebar browser when its Web profile patch is applied.
Both browsers must be on the board worker's machine to reach its loopback URL.

Open the watch before capturing. Ask the agent to read the selected variables
or register expressions with `c2000_evaluateMany` on the intended core, or
read PC with `c2000_resolvePc`. Step and breakpoint captures also update the
view. For periodic variable readings, start a bounded
`c2000_startVariableStream` for the same symbols and core. Each row shows the
last observed value or error and its sample time. Refreshing the page only
reads the session cache. Both clients can view the same link concurrently.
Calling the tool again with a new list updates both views. Closing the debug
session stops the viewer and invalidates its link.

### Open the native CCS window

MCP can open a desktop CCS window on its existing DSS session on the board
worker's host. Configure `ccs.installPath` for the installed CCS version. Theia
uses TI's Cloud Agent attach interface. Eclipse-based CCS, such as CCS 12.x, uses
TI's DSS `CCSServer.1` interface and a temporary Eclipse workspace. The regular
CCS editor can stay open. End any standalone CCS debug session using that probe
before MCP connects.

1. Start an interactive MCP debug session and connect the desired cores. Load
   the program or matching symbols before opening the view. For launch tools
   that offer idle cleanup, use `autoCloseOnComplete: false` for GUI use.
2. On the default `agent` surface, open `c2000_openCapabilitySession` with
   `capability: "debug.manual"` and a reason. The `advanced` surface exposes
   the view tool directly.
3. Call `c2000_openCcsView({ sessionId })`. Theia returns `attached: true` after
   attachment. Eclipse returns `backend: "eclipse", attached: null` after DSS
   accepts the launch. Wait for the Eclipse window and switch to the **CCS
   Debug** perspective if needed. The shared view can display the target state,
   registers, and loaded symbols. A repeated call reuses the existing view.
4. Call `c2000_closeDebugSession({ sessionId })` to close the shared window and
   release the probe. Closing the window yourself leaves the MCP session open.

The window follows the current DSS process. If a CPU1 program load replaces that
process, open the view again after loading. Keep GUI actions to observation
during MCP workflows that change target state.

## Switching To Real CCS

Explicit CCS mode (recommended for hardware):

```json
{
  "adapter": "ccs",
  "ccs": {
    "installPath": "C:/ti/ccs",
    "workspacePath": "D:/workspace",
    "ccxmlPath": "D:/workspace/targetConfigs/TMS320F28P650DK9.ccxml",
    "scriptingMode": "ccs"
  }
}
```

Or use `"adapter": "auto"` / `"scriptingMode": "auto"` so the server selects `ccs` only when the DSS launcher exists under `installPath` (see [Adapter selection](#adapter-selection-adapter--ccsscriptingmode)). Check the startup log line `debug adapter selected` before assuming you are on hardware.

Current limitation: `CcsScriptingAdapter` uses an experimental persistent DSS bridge by default. It launches `dss.sh`, opens the configured `.ccxml`, resolves CPU1/CPU2 by `corePattern`, and keeps one socket endpoint per core DebugSession. Commands are routed by `adapterSessionId + coreId`, not by CCS UI focus. Each socket endpoint is also bound to its expected `coreId`; if an internal bridge bug sends a command whose `coreId` does not match that endpoint, the DSS server rejects it before resolving a DebugSession. Persistent DSS responses include the requested `coreId` and `coreName`, and the Node bridge rejects a successful DSS response if that identity does not match the requested core. The stateless compatibility bridge emits the same `coreId` and `coreName` response fields, but it is not the F28P65x automation path because it does not preserve per-core DebugSession objects across commands. Hardware acceptance logs can tie each `run`, `halt`, `reset`, `load`, GS ownership `writeData`, state, expression, and address response back to the logical core that handled it. This is the correct architectural direction because it does not call TI official MCP debug controls. Physical-board acceptance has passed with `C2000_RUN_LAUNCH=1` and `C2000_RUN_ISOLATION=1` on the attached F28P65x/XDS110 setup.

The adapter currently implements the integration boundary in:

- `src/adapters/CcsScriptingAdapter.ts`
- `src/adapters/CcsScriptingBridge.ts`
- `src/adapters/PersistentDssBridge.ts`
- `src/adapters/adapterResolution.ts` (`auto` / `mock` / `ccs` selection)

The DSS script uses the CCS Scripting APIs shown in TI's installed examples:

- `ScriptingEnvironment.instance()`
- `script.getServer("DebugServer.1")`
- `debugServer.setConfig(ccxmlPath)`
- `debugServer.openSession("*", corePattern)`
- `debugSession.target.connect()`
- `debugSession.target.disconnect()`
- `debugSession.target.runAsynch()`
- `debugSession.target.halt()`
- `debugSession.target.reset()` (default / `cpu`)
- `debugSession.target.systemReset()` or `GEL_SystemReset()` when `resetType` is `system` (falls back to `reset()` if unsupported)
- `debugSession.target.restart()` when `resetType` is `restart` (falls back to `reset()` if unsupported)
- `debugSession.memory.loadProgram(programUri)`
- `debugSession.memory.writeData(Memory.Page.DATA, address, value, typeSize)`
- `debugSession.expression.evaluate(expression)`

### Address resolution and firmware identity

`c2000_resolvePc` reads the requested core's PC. `c2000_resolveAddress` takes an explicit C28x word address (prefer `0x...`). With a per-core symbol-bearing `.out` and the C2000 compiler bundled under the configured CCS installation, the server uses TI `ofd2000` to resolve function ranges and DWARF lines. It checks the image SHA-256 before indexing and retains the index for the loaded image's lifetime. Successful stops from stepping or running to a breakpoint also include `sourceLocation` when an image is registered.

Results identify the image path, hash, binding (`program-load` or `symbol-load`), function, word offset, and available file/line. Paths refer to the original build tree. A symbol-only load identifies the operator-selected symbols. Verifying the resident image requires separate target evidence. Conflicting registered program/symbol hashes from symbol-bearing images return `TargetImageMismatch`. Missing tools or debug information allow the existing adapter and linker-map fallbacks. A successful PC read retains the raw PC when source resolution is partial.

### Reset types

Tool APIs accept `resetType`: `cpu` | `system` | `restart` | `default`. The DSS scripts map these as above. On the mock adapter, all four types are accepted; unsupported values throw `UnsupportedResetType`.

The older `DssCliBridge` remains in `CcsScriptingBridge.ts` as a stateless diagnostic fallback. It must still return explicit `coreId` and `coreName` in successful responses so the adapter can fail closed on identity mismatches, but it is not the preferred path for F28P65x dual-core automation because it does not preserve `coreId -> DebugSession` across commands.

Implemented robustness notes:

- CPU2 GS ownership writes require CPU1 to already be connected (`OwnerCoreNotConnected` otherwise).
- GS ownership multi-bit OR merge plus RMW when `readMemory` is available; missing-map fallback is logged and surfaced on `LoadedProgramInfo.warning`.
- `c2000_launchMulticoreDebug` always processes CPU1 before other cores and accepts per-core `mapUri`.
- `c2000_verifyRunPauseIsolation` halts both cores first; peer cores that are `Running` are not compared on `pc` (only `connected` / `state` / loaded program fields).
- `listCores` refreshes each core through adapter `getState` instead of returning static disconnected flags.
- `readMemory` is available on mock and CCS adapters; workflow `verifyRuntimeRamOwnership: true` reads `MEMCFG_GSXMSEL` and checks the expected GS bit mask.
- Boot handoff verdict treats zero/false expression values as not ready, and requires non-empty ownership actions when CPU2 maps use GS RAM.
- Program/map URIs normalize `file://`, quotes, `~`, and relative paths.
- DSS failures use specific codes: `DssNotFound`, `DssLaunchFailed`, `DssCommandFailed`, `DssTimeout`, `DssTransportFailed` (adapter wiring still uses `AdapterNotAvailable`).
- CCS install multi-version discovery under common TI roots; `ccs.workspacePath` drives relative loads and DSS cwd/env.
- Tool contracts expose `role` / `family` / `aliasOf` and a `toolSurface` guide so clients prefer workflows and primary atomics.

The real adapter must not call TI official MCP `continue`, `pause`, `reset`, `connectTarget`, `disconnectTarget`, or `getTargetState`. Doing so would reintroduce active-target behavior and fail the purpose of this project.

Unsupported reset modes must throw `UnsupportedResetType`; unavailable symbols must throw `SymbolNotFound`; failed assignment or verify readback must throw `ExpressionAssignFailed` / `ExpressionVerifyFailed`; missing owner core before GS handoff must throw `OwnerCoreNotConnected`; runtime GS verify failures throw `RamOwnershipVerifyFailed`; DSS transport/launch/command failures throw the `Dss*` codes above; remaining adapter wiring failures throw `AdapterNotAvailable`.

## Acceptance Checks

The real CCS adapter is accepted only when these checks pass without clicking the CCS Debug window:

- `c2000_continue({ "sessionId": "...", "coreId": 0 })` only runs CPU1.
- `c2000_continue({ "sessionId": "...", "coreId": 2 })` only runs CPU2.
- `c2000_pause({ "sessionId": "...", "coreId": 0 })` only pauses CPU1.
- `c2000_pause({ "sessionId": "...", "coreId": 2 })` only pauses CPU2.
- `c2000_reset({ "sessionId": "...", "coreId": 0 })` and `c2000_reset({ "sessionId": "...", "coreId": 2 })` address separate core DebugSessions.
- No test step depends on CCS UI focus or manual CPU selection.

## File Layout

```text
c2000-multicore-mcp/
  src/
    adapters/          # Mock, CcsScripting, PersistentDss, adapterResolution
    config/
    debug/             # DebugSessionManager, isolation, program registry
    hardware/          # map ownership, preflight, program discovery
    mcp/
    utils/
    workflows/
  scripts/             # smoke, acceptance, optional p0-smoke.mjs
  examples/
  scripts/
  tests/
```

## Security Model

Every registered tool publishes standard MCP annotations plus precise `effects`. Read-only annotations are derived from effects and never hide connect, run, halt, reset, load, memory-write, RAM-ownership, fault-injection, or host-write behavior. The explicit route remains `sessionId -> adapterSessionId -> coreId -> DebugSession`.

The MCP Server can reduce approval frequency by using accurate annotations and server-internal workflows, but the MCP client remains the final approval authority.

Recommended approval policy:

- read-only tools: auto approve
- safe high-level workflow: approve once
- target mutation tools: always prompt

## Tool Profiles

Tool exposure is two-dimensional:

| Dimension | Values | Meaning |
| --- | --- | --- |
| Safety Profile | `readonly` / `safe` / `full` | Which side effects are allowed |
| Surface Profile | `agent` / `advanced` / `compatibility` | Which registered tools are shown |

The default is `safe` + `agent`. The agent surface is intentionally task-oriented (currently 31 base tools): it keeps runtime, board/job entry points, focused read evidence, capability controls, and the recommended workflows, while hiding raw core control, program/load primitives, generic waits, and DLOG/ERAD/Variable Stream lifecycle tools. Every definition declares an exposure tier; omitted exposure fails closed to `advanced`, so new backend capability cannot silently enlarge the default surface. Safety filtering always runs before surface filtering, so a surface profile cannot grant a forbidden effect. Configure `toolProfile` and `toolSurfaceProfile` in the JSON config, or use `C2000_MCP_TOOL_PROFILE` and `C2000_MCP_TOOL_SURFACE`.

Recommended Agent Workflows:

- `c2000_launchAndRunIpcAcceptance` — launch CPU1/CPU2 and run IPC acceptance.
- `c2000_launchResidentIpcDebug` — attach to an already-programmed Flash image without a session and preserve an interactive diagnosis session by default.
- `c2000_runIpcAcceptance` — run IPC acceptance with an existing session.
- `c2000_runBootHandoffDiagnosis` — diagnose CPU2 boot handoff.
- `c2000_runReloadAndDiagnose` — reload safely, wait, and diagnose.
- `c2000_runFullDebugBundle` — collect a complete debug evidence bundle.
- `c2000_submitTestPlan` — submit a durable long-running HIL/test job.

Advanced Debug Tools add canonical session/core control, load/reset, generic diagnostics and waits, specialized CAN campaigns, and Variable Stream/DLOG/ERAD lifecycle. Compatibility Tools additionally expose historical aliases such as `c2000_continue` and `c2000_pause`; they remain aliases of the canonical `runCore`/`haltCore` semantics and are not part of the default or advanced surface.

When the default surface needs a specialized operation, use `c2000_listCapabilities`, then open only the required short-lived, reason-bound capability with `c2000_openCapabilitySession`. Capability groups cover manual debug, program loading, waits, Variables, DLOG, ERAD, metrics, and advanced CAN. Sessions default to 15 minutes and are capped at 30 minutes; they expire automatically and can be closed explicitly. They only add tools allowed by the active Safety Profile, and the MCP server rejects cached calls after expiry. `advanced` exposes canonical engineering tools directly, while `compatibility` remains the complete historical surface. Capability state is frontend-process-local and is lost when the MCP frontend restarts; a reconnect is required only when the MCP client does not support the standard `tools/list_changed` refresh.

### Analytics and capability escalation

The daemon records bounded, redacted outcome events in the existing SQLite
database (separate from formal acceptance evidence) and retains them for a
limited horizon. Advanced users can query workflow, tool, and capability
summaries with `c2000_getWorkflowAnalytics`, `c2000_getToolAnalytics`, and
`c2000_getCapabilityAnalytics`. The default surface adds only the read-only
`c2000_getEscalationRecommendations` guide: after a structured workflow
failure, ask for the smallest safety-allowed capability or, for a board-lease
or worker failure, follow the daemon-owned worker recovery sequence. Pass
`boardId` when known to receive concrete `c2000_recoverBoard` arguments.
Recommendations are deterministic guidance only; they never open a
capability, restart a worker, select `full`, mutate the Tool Surface, or
replace approval/effects/lease checks. A worker recovery always starts with
`dryRun=true`; invalidated, expired, fenced, and worker-mismatched lease or
session contexts must not be reused.

| Use case | Safety | Surface |
| --- | --- | --- |
| Ordinary Codex / Claude | `safe` | `agent` |
| Advanced manual debugging | `safe` | `advanced` |
| Dangerous experiments | `full` | `advanced` |
| Legacy scripts / migration | `full` or `safe` | `compatibility` |
| Read-only audit | `readonly` | `agent` |

`c2000_getToolContracts` reports the active profiles, exposure metadata for registered tools, registered count, safety/surface hidden counts, advanced/compatibility-only counts, and compact alias visibility. Guarded target writes remain available through `c2000_submitTestPlan`; use one fenced durable flow with `safetyGuards`, `launchMulticore`, and strict `assignExpressions` / `captureExpressions` / `waitForExpressions` steps.

For Hybrid30K runtime acceptance, the OFF-state startup baseline must not require `g_stCpu1RuntimeAcceptWatch.uiRuntimeValid == 1`; its expected OFF-state value is `0`. Wait for `uiRuntimeValid == 1` only after the formal control mode and mailbox command have been accepted.

## Filesystem Policy

`C2000_MCP_ALLOWED_READ_ROOTS` and `C2000_MCP_ALLOWED_WRITE_ROOTS` use the platform path delimiter. Paths are resolved through real filesystem parents before containment checks, including missing write targets, so traversal and symlink escapes fail closed. Default read access is the configured repository/workspace and default writes are limited to `runtime`; an empty write-root list rejects bundle output. When `outputDir` is omitted, workflow bundles use a timestamped directory under the first configured write root. Tool errors return the canonical rejected path and configured roots. Keep `.ccxml`, `.out`, and `.map` inputs under a read root, and `outputDir` under a write root. The runtime also adds configured TI paths (`ccs.installPath`, `ccs.c2000WarePath`, the configured ccxml directory), board ccxml directories, and `programSearchRoots` to the read policy. This allows CCS to live outside the firmware checkout without allowing arbitrary per-call paths; an explicitly supplied firmware `searchRoots` must still be configured in `programSearchRoots` or `C2000_MCP_ALLOWED_READ_ROOTS`.

## RAM Ownership Policy

CPU2 loads no longer assume RAMGS4. Use `ramOwnershipPolicy: "require-map"` (default) with a readable linker map, `"explicit-fallback"` with explicit `fallbackGsRegions`, or `"skip"`. CPU1 loading is unchanged. Results record policy, fallback use, ownership writes, and whether ownership was prepared or skipped.

For normal Flash/RAM programming workflows, map evidence is still validated when
ownership preparation is required. For symbols-only resident debugging, maps
are optional when runtime RAM ownership verification is disabled; provide them
only when entry-range or static ownership evidence is needed.

## Safe Workflow vs Mutation Workflow

`c2000_launchMulticoreDebugSafe` permits session creation, connect/load/halt, snapshot, polling, comparisons, and diagnosis. It excludes assignments, fault injection, reset, automatic run, and run/pause isolation. `c2000_launchMulticoreDebugWithActions` is the explicit destructive alternative. The old `c2000_launchMulticoreDebug` remains a deprecated compatibility alias and identifies its replacement in the response.

High-level workflows execute their steps inside the server; they do not recursively issue MCP tool calls. This keeps one client-visible `tools/call` while preserving truthful annotations and evidence.

Use a dedicated temporary CCS workspace for projects imported only for a one-off workflow. These projects stay available until the workflow completes. Final cleanup closes the logical DebugSession and the temporary workspace while preserving source projects and generated `.out`/`.map` evidence. For repeated incremental builds, use a dedicated build workspace that persists across iterations.

CCS can remain open for source browsing while MCP uses the probe. Readiness checks retain the CCS editor in diagnostics but do not treat the editor process alone as probe ownership. DSLite, DebugServer, DSS, and unknown process evidence still block readiness. End any CCS debug session before using MCP on the same probe; opening the editor does not share the MCP debug session. Process inspection cannot prove that an in-process debugger is disconnected, so a connection failure still requires checking the CCS debug session.

Persistent DSS children also register a parent-process exit fallback. Every DSS launch is placed in a session-owned process group on POSIX (and uses `taskkill /T` on Windows), so normal cleanup first sends the structured shutdown command and then removes only that session's DSS/Java/DSLite descendants. If the MCP process is terminated unexpectedly, the same ownership-scoped fallback prevents an orphan process without killing an external CCS GUI or another conversation's debug session.

All CCS-backed MCP instances coordinate through a filesystem FIFO lease. The lease is acquired before probe recovery/session creation and held until the logical debug session closes, so multiple Agents or conversations cannot interleave operations on one debug probe. Dead active owners and dead waiting tickets are reclaimed automatically. Configure every instance with the same absolute `C2000_MCP_PROBE_QUEUE_DIR`.

For multiple boards, configure `debugProbe.probes` in the config file (or `C2000_MCP_PROBES_JSON`). Every entry must use a unique `probeId`, unique debug-probe `serialNumber` (XDS100, XDS110 or XDS2xx), and a separate `.ccxml` already bound to that serial number:

```json
{
  "debugProbe": {
    "multiBoardEnabled": true,
    "queueDir": "/shared/c2000-probe-queue",
    "queueTimeoutMs": 30000,
    "startupPreparationMs": 90000,
    "recoveryPolicy": "terminate-external",
    "probes": [
      { "probeId": "board-01", "serialNumber": "XDS110-A", "ccxmlPath": "/targets/board-01.ccxml", "enabled": true },
      { "probeId": "board-02", "serialNumber": "XDS110-B", "ccxmlPath": "/targets/board-02.ccxml", "enabled": true }
    ]
  }
}
```

Multi-board mode is fail-closed. It activates only when `multiBoardEnabled: true` and at least two enabled, uniquely identified probes are configured. At Session creation the MCP verifies that the selected debug-probe serial is currently enumerated and that its dedicated `.ccxml` contains that serial binding. A mismatch aborts before DSS creation or target access.

Launch tools accept optional `probeId`, `preferredProbeIds`, and `allowAutoProbeAllocation`. The default requires an explicit `probeId`. Automatic least-loaded selection occurs only when `allowAutoProbeAllocation: true`; preferences do not implicitly enable it. Sessions on different boards use separate DSS processes and can execute concurrently. Calls targeting the same board remain FIFO-serialized. The creation response records `probeId`, `serialNumber`, selected `ccxmlPath`, queue position, wait time, and `startupDiagnostics.stages` for probe lease, host preflight/recovery, DSS startup, and initial core-state discovery. If explicit multi-board activation is absent, the original single-board queue remains active even if probe entries exist.

The default `owned-and-stale` recovery policy blocks on a live external DSLite owner. For a dedicated unattended test machine, set `C2000_MCP_PROBE_RECOVERY_POLICY=terminate-external`; only the FIFO lease holder may then send TERM/KILL to detected DSLite, DebugServer, or dss.sh processes before starting the test. The CCS application itself is not terminated. `c2000_createDebugSession` returns `probeQueue` and `probeRecovery` evidence so callers can see queue position, wait time, and recovered PIDs.

## F28P65x hardware acceptance

Hardware acceptance is fail-closed. Without `C2000_HARDWARE_TEST=1`, every
hardware entry prints `SKIPPED_NO_HARDWARE` and exits before CCS discovery,
DSS startup, debug-probe access, program load, reset, or PCAN initialization.
PCAN additionally requires `C2000_PCAN_HARDWARE_TEST=1`; two-board tests also
require `C2000_TWO_BOARD_TEST=1`.

The standardized source-checkout entry points are:

```text
npm run acceptance:hardware:single-board
npm run acceptance:hardware:multicore
npm run acceptance:hardware:variables
npm run acceptance:hardware:dlog
npm run acceptance:hardware:erad
npm run acceptance:hardware:trace
npm run acceptance:hardware:can
npm run acceptance:hardware:two-board
npm run acceptance:hardware:soak
npm run acceptance:hardware:all
```

Each entry writes `HARDWARE_ACCEPTANCE_REPORT.md`,
`hardware-acceptance-result.json`, `hardware-acceptance-events.jsonl`, and
`hardware-acceptance-manifest.json`. Results use only
`PASS_HARDWARE`, `FAIL_HARDWARE`, `SKIPPED_NO_HARDWARE`,
`SKIPPED_UNSUPPORTED`, `INCONCLUSIVE`, or `PASS_MOCK`.

The report orchestrator currently provides complete opt-in gating and
machine-readable evidence aggregation. It deliberately reports
`SKIPPED_UNSUPPORTED` after opt-in for scopes that do not yet have a dedicated
automated target-side executor; it never turns an existing CCS/PCAN preflight
or Mock result into `PASS_HARDWARE`.
