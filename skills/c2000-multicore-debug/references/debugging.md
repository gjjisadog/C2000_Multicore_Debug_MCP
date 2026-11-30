# Debugging reference

Use the [quick workflow](../SKILL.md#quick-workflow) for readiness and routing.
An empty or unready board list calls for registration or readiness diagnosis.

Prefer one workflow call: IPC acceptance uses
`c2000_launchAndRunIpcAcceptance` or `c2000_runIpcAcceptance`; boot handoff
uses `c2000_runBootHandoffDiagnosis`; reload diagnosis uses
`c2000_runReloadAndDiagnose`; a complete evidence capture uses
`c2000_runFullDebugBundle`.

Keep an interactive session alive only when follow-up calls are necessary. For
long or multi-board work, submit one durable plan and use `c2000_getTestRun` with
`waitForTerminalMs` when the task requires a terminal result.

CPU2 RAM loading may require the declared `cpu1-run-before-cpu2` sequence.
CPU1-owned boot handoff uses `runSequence.runMode=cpu1_boots_cpu2`; keep both
inside the server workflow. Treat a changed PC or Halted state alone as
insufficient reset evidence.

When a symbol is missing, preserve the exact core, stage, and target-access
status. A known PC with no source mapping is not a successful symbol resolve.
