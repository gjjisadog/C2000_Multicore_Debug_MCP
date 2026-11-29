import { z } from "zod";

export const breakpointLocationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("function"), symbol: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$:.]*$/).max(256) }).strict(),
  z.object({ kind: z.literal("source"), sourceFile: z.string().min(1).max(1024), line: z.number().int().positive().max(10_000_000) }).strict(),
  z.object({ kind: z.literal("address"), address: z.string().regex(/^0x[0-9a-fA-F]{1,8}$/) }).strict()
]);
const breakpointIdSchema = z.string().regex(/^bp-[A-Za-z0-9-]+$/).max(160);
const identity = { sessionId: z.string().min(1), coreId: z.number().int().nonnegative() };
const capture = {
  expressions: z.array(z.string().min(1).max(512)).max(32).default([]),
  timeoutMs: z.number().int().min(50).max(30_000).default(10_000)
};
export const addBreakpointSchema = z.object({ ...identity, location: breakpointLocationSchema }).strict();
export const listBreakpointsSchema = z.object(identity).strict();
export const removeBreakpointSchema = z.object({ ...identity, breakpointId: breakpointIdSchema }).strict();
export const stepCoreSchema = z.object({ ...identity, mode: z.enum(["into", "over", "out"]), ...capture }).strict();
export const runToBreakpointSchema = z.object({ ...identity, breakpointId: breakpointIdSchema, ...capture }).strict();

export const debugControlRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("addBreakpoint"), location: breakpointLocationSchema }),
  z.object({ operation: z.literal("listBreakpoints") }),
  z.object({ operation: z.literal("removeBreakpoint"), breakpointId: breakpointIdSchema }),
  z.object({ operation: z.literal("stepCore"), mode: z.enum(["into", "over", "out"]), ...capture }),
  z.object({ operation: z.literal("runToBreakpoint"), breakpointId: breakpointIdSchema, ...capture })
]);
export type DebugControlRequest = z.infer<typeof debugControlRequestSchema>;
export const managedBreakpointSchema = z.object({
  breakpointId: breakpointIdSchema,
  location: breakpointLocationSchema,
  address: z.string().regex(/^0x[0-9a-fA-F]+$/).nullable(),
  hardware: z.literal(true)
});
export type ManagedBreakpoint = z.infer<typeof managedBreakpointSchema>;
const evaluationSchema = z.object({
  expression: z.string(), success: z.boolean(), value: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional()
});
const stopped = {
  state: z.literal("Halted"), pc: z.string().regex(/^0x[0-9a-fA-F]+$/),
  results: z.array(evaluationSchema).max(32), captureComplete: z.boolean()
};
export const debugControlResultSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("addBreakpoint"), breakpoint: managedBreakpointSchema }),
  z.object({ operation: z.literal("listBreakpoints"), breakpoints: z.array(managedBreakpointSchema).max(64), scope: z.literal("managed") }),
  z.object({ operation: z.literal("removeBreakpoint"), breakpointId: breakpointIdSchema, removed: z.literal(true) }),
  z.object({ operation: z.literal("stepCore"), mode: z.enum(["into", "over", "out"]), ...stopped }),
  z.object({ operation: z.literal("runToBreakpoint"), expectedBreakpointId: breakpointIdSchema,
    breakpointHit: z.boolean().nullable(), hitVerification: z.enum(["pc-match", "pc-mismatch", "unavailable"]), ...stopped })
]);
export type DebugControlResult = z.infer<typeof debugControlResultSchema>;
