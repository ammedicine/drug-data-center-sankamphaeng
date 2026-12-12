import { z } from "zod";

import { DIAGNOSTICS_LEVELS, DIAGNOSTICS_MAX_BYTES, DIAGNOSTICS_MESSAGES } from "@/lib/shared/agent-diagnostics";

export const diagnosticsRequestId = z.string().regex(/^[0-9a-f]{32}$/);
const diagnosticsEvent = z.custom<keyof typeof DIAGNOSTICS_MESSAGES>(
  (value) => typeof value === "string" && Object.hasOwn(DIAGNOSTICS_MESSAGES, value),
);
export const diagnosticsEntries = z.array(z.object({
  timestamp: z.union([z.literal(""), z.string().datetime({ precision: 3 })]),
  level: z.enum(DIAGNOSTICS_LEVELS),
  event: diagnosticsEvent,
}).strict()).max(500);

export const diagnosticsReportSchema = z.discriminatedUnion("status", [
  z.object({ requestId: diagnosticsRequestId, status: z.literal("READY"), entries: diagnosticsEntries }).strict(),
  z.object({ requestId: diagnosticsRequestId, status: z.literal("UNAVAILABLE") }).strict(),
]).refine((report) => Buffer.byteLength(JSON.stringify(report)) <= DIAGNOSTICS_MAX_BYTES);
