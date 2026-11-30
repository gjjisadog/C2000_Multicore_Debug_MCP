/** Legacy Rhino DSS APIs bound to explicit core sessions; hardware breakpoints only. */
export const dssDebugControlSource = String.raw`
var managedBreakpointsByCore = {};
function debugControlError(code, message) {
  var error = new Error(message);
  error.debugControlCode = code;
  throw error;
}
function managedBreakpoints(coreId) {
  var key = String(coreId);
  if (!managedBreakpointsByCore[key]) managedBreakpointsByCore[key] = {};
  return managedBreakpointsByCore[key];
}
function publicBreakpoint(entry) {
  return { breakpointId: entry.breakpointId, location: entry.location, address: entry.address, hardware: true };
}
function clearManagedBreakpoints(session, coreId) {
  var entries = managedBreakpoints(coreId);
  for (var key in entries) {
    if (entries.hasOwnProperty(key)) {
      session.breakpoint.remove(entries[key].nativeId);
      delete entries[key];
    }
  }
}
function debugPc(session) {
  var value = Number(session.expression.evaluate("PC"));
  if (!isFinite(value) || value < 0 || Math.floor(value) !== value)
    debugControlError("DebugControlIncomplete", "DSS did not return a valid PC");
  return "0x" + value.toString(16);
}
function debugCapture(session, request) {
  if (!session.target.isConnected() || !session.target.isHalted())
    debugControlError("DebugControlIncomplete", "Target is not halted; variable capture was not attempted");
  var pc = debugPc(session);
  var results = [];
  var complete = true;
  for (var index = 0; index < request.expressions.length; index++) {
    var expression = String(request.expressions[index]);
    try { results.push({ expression: expression, success: true, value: String(session.expression.evaluate(expression)) }); }
    catch (error) {
      complete = false;
      results.push({ expression: expression, success: false, error: { code: "ExpressionEvalFailed", message: String(error).slice(0, 512) } });
    }
  }
  if (!session.target.isHalted()) debugControlError("DebugControlIncomplete", "Target resumed during capture");
  return { state: "Halted", pc: pc, results: results, captureComplete: complete };
}
function handleDebugControl(session, command) {
  var request = command.debugRequest;
  var entries = managedBreakpoints(command.coreId);
  if (request.operation === "listBreakpoints") {
    var list = [];
    for (var key in entries) if (entries.hasOwnProperty(key)) list.push(publicBreakpoint(entries[key]));
    return { operation: request.operation, scope: "managed", breakpoints: list };
  }
  if (!session.target.isConnected()) debugControlError("CoreNotConnected", "Requested core is disconnected");
  if (!session.target.isHalted()) debugControlError("CoreNotHalted", "Requested core must already be halted");
  if (request.operation === "addBreakpoint") {
    var count = 0;
    for (var key in entries) if (entries.hasOwnProperty(key)) count++;
    if (count >= 64) debugControlError("DebugControlIncomplete", "Managed breakpoint limit reached");
    var types = session.breakpoint.getTypes();
    var hardwareType = -1;
    for (var index = 0; index < types.length; index++) {
      if (/^hardware breakpoint$/i.test(String(types[index]))) { hardwareType = index; break; }
    }
    if (hardwareType < 0) debugControlError("DebugControlUnsupported", "DSS exposes no hardware breakpoint type; software fallback is disabled");
    var properties = session.breakpoint.createProperties(hardwareType);
    properties.setString("Miscellaneous.Name", String(types[hardwareType]));
    var location = request.location;
    var address = null;
    if (location.kind === "source") {
      properties.setSourceLocation("Hardware Configuration.Location", String(location.sourceFile), location.line);
    } else if (location.kind === "function") {
      address = Number(session.symbol.getAddress(String(location.symbol)));
      properties.setNumeric("Hardware Configuration.Location", address);
    } else {
      address = parseInt(String(location.address).slice(2), 16);
      properties.setNumeric("Hardware Configuration.Location", address);
    }
    if (address !== null && (!isFinite(address) || address < 0 || Math.floor(address) !== address))
      debugControlError("DebugControlIncomplete", "Breakpoint location did not resolve to an address");
    var nativeId = Number(session.breakpoint.add(properties));
    if (!isFinite(nativeId) || nativeId < 0 || Math.floor(nativeId) !== nativeId)
      debugControlError("DebugControlIncomplete", "DSS did not confirm breakpoint creation");
    var entry = { breakpointId: request.token, nativeId: nativeId, location: location,
      address: address === null ? null : "0x" + address.toString(16) };
    entries[entry.breakpointId] = entry;
    return { operation: request.operation, breakpoint: publicBreakpoint(entry) };
  }
  if (request.operation === "removeBreakpoint") {
    var entry = entries[request.breakpointId];
    if (!entry) debugControlError("BreakpointNotFound", "Breakpoint does not belong to this core and physical session");
    session.breakpoint.remove(entry.nativeId);
    delete entries[request.breakpointId];
    return { operation: request.operation, breakpointId: request.breakpointId, removed: true };
  }
  if (request.operation === "stepCore") {
    if (request.mode === "into") session.target.sourceStep.into();
    else if (request.mode === "over") session.target.sourceStep.over();
    else if (request.mode === "out") session.target.sourceStep.out();
    else debugControlError("DebugControlUnsupported", "Unknown step mode");
    var snapshot = debugCapture(session, request);
    snapshot.operation = request.operation;
    snapshot.mode = request.mode;
    return snapshot;
  }
  if (request.operation === "runToBreakpoint") {
    var entry = entries[request.breakpointId];
    if (!entry) debugControlError("BreakpointNotFound", "Breakpoint does not belong to this core and physical session");
    var started = java.lang.System.nanoTime();
    session.target.runAsynch();
    while (!session.target.isHalted()) {
      if (Number(java.lang.System.nanoTime() - started) / 1000000 >= request.timeoutMs)
        debugControlError("DebugControlIncomplete", "Timed out waiting for halt; target may still be running and was not automatically halted");
      java.lang.Thread.sleep(10);
    }
    var snapshot = debugCapture(session, request);
    snapshot.operation = request.operation;
    snapshot.expectedBreakpointId = request.breakpointId;
    snapshot.breakpointHit = entry.address === null ? null : Number(entry.address) === Number(snapshot.pc);
    snapshot.hitVerification = snapshot.breakpointHit === null ? "unavailable" : snapshot.breakpointHit ? "pc-match" : "pc-mismatch";
    return snapshot;
  }
  debugControlError("DebugControlUnsupported", "Unknown debug operation");
}
`;
