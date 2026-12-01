import { z } from "zod";
import type { MemoryReadResult } from "../adapters/types.js";

const tripSources = ["OST1", "OST2", "OST3", "OST4", "OST5", "OST6", "CBC1", "CBC2", "CBC3", "CBC4",
  "CBC5", "CBC6", "DCAEVT1", "DCAEVT2", "DCBEVT1", "DCBEVT2", "CAPEVT"] as const;

export const epwmTripSchema = z.object({
  sessionId: z.string().min(1),
  coreId: z.number().int().nonnegative(),
  boardId: z.string().min(1).optional(),
  epwm: z.number().int().min(1).max(18),
  routes: z.array(z.object({
    source: z.enum(tripSources),
    cmpss: z.number().int().min(1).max(11),
    comparator: z.enum(["high", "low"])
  }).strict()).max(32).default([])
}).strict();

export type EpwmTripRequest = z.infer<typeof epwmTripSchema>;
type Register = { name: string; address: number; bits: readonly (string | null)[] };

// F28P65x C2000Ware hw_memmap.h, hw_epwm.h, hw_cmpss.h. Addresses are C28x words.
export function tripRegisters({ epwm, routes }: EpwmTripRequest): Register[] {
  const base = epwm <= 16 ? 0x3000 + (epwm - 1) * 0x200 : 0x2c00 + (epwm - 17) * 0x200;
  return [
    { name: "TZFLG", address: base + 0x93, bits: ["INT", "CBC", "OST", "DCAEVT1", "DCAEVT2", "DCBEVT1", "DCBEVT2", "CAPEVT"] },
    { name: "TZOSTFLG", address: base + 0x95, bits: ["OST1", "OST2", "OST3", "OST4", "OST5", "OST6", "DCAEVT1", "DCBEVT1", "CAPEVT"] },
    { name: "TZCBCFLG", address: base + 0x94, bits: ["CBC1", "CBC2", "CBC3", "CBC4", "CBC5", "CBC6", "DCAEVT2", "DCBEVT2", "CAPEVT"] },
    ...[...new Set(routes.map(route => route.cmpss))].map(instance => ({
      name: `CMPSS${instance}.COMPSTS`, address: 0x5902 + (instance - 1) * 0x40,
      bits: ["COMPHSTS", "COMPHLATCH", null, null, null, null, null, null, "COMPLSTS", "COMPLLATCH"]
    }))
  ];
}

export function decodeTripRegister(register: Register, result: MemoryReadResult) {
  const { name, address, bits } = register;
  if ("error" in result) return { name, address, raw: null, fields: null, error: result.error };
  if (!Number.isInteger(result.value) || result.value < -32768 || result.value > 65535) {
    return { name, address, raw: null, fields: null, error: { code: "MemoryReadFailed", message: "Expected one 16-bit status word" } };
  }
  const raw = result.value & 0xffff;
  const fields = Object.fromEntries(bits.flatMap((field, i) => field ? [[field, Boolean(raw & (1 << i))]] : [])) as Record<string, boolean>;
  return { name, address, raw, fields };
}
