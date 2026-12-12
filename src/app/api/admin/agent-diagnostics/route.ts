import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { diagnosticsRequestId } from "@/lib/agent-auth/diagnostics-schema";
import { ForbiddenError, UnauthorizedError, requireApiUser } from "@/lib/auth/rbac";
import {
  agentDiagnosticsEnabled, DiagnosticsError, readDiagnostics, requestDiagnostics,
} from "@/lib/services/agent-diagnostics";
import { DIAGNOSTICS_MAX_BYTES, isDiagnosticsLineLimit } from "@/lib/shared/agent-diagnostics";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const agentIdSchema = z.string().regex(/^[a-z0-9-]{1,30}$/i);
const createSchema = z.object({
  agentId: agentIdSchema,
  lines: z.custom<100 | 300 | 500>(isDiagnosticsLineLimit),
}).strict();

function json(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function authorizedUser() {
  const user = await requireApiUser();
  if (user.role !== "SUPER_ADMIN") throw new ForbiddenError();
  if (!agentDiagnosticsEnabled()) throw new DiagnosticsError(503, "DISABLED");
  return user;
}

function failure(error: unknown) {
  if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
    return json({ code: "FORBIDDEN" }, error.status);
  }
  if (error instanceof DiagnosticsError) return json({ code: error.code }, error.status);
  console.warn("[agent-diagnostics] operator request unavailable");
  return json({ code: "UNAVAILABLE" }, 503);
}

export async function POST(req: NextRequest) {
  try {
    const user = await authorizedUser();
    // Next can reconstruct nextUrl with the listener name (localhost) rather
    // than the browser's loopback address. Compare the actual request host.
    const host = req.headers.get("host") ?? req.nextUrl.host;
    const fetchSite = req.headers.get("sec-fetch-site");
    if (req.headers.get("origin") !== `${req.nextUrl.protocol}//${host}` ||
        (fetchSite && fetchSite !== "same-origin") ||
        !/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? "")) {
      return json({ code: "INVALID_ORIGIN" }, 403);
    }
    const input = createSchema.safeParse(await req.json().catch(() => null));
    if (!input.success) return json({ code: "INVALID_REQUEST" }, 400);
    return json(await requestDiagnostics(input.data.agentId, user.userId, input.data.lines), 201);
  } catch (error) {
    return failure(error);
  }
}

export async function GET(req: NextRequest) {
  try {
    const user = await authorizedUser();
    const agentId = agentIdSchema.safeParse(req.nextUrl.searchParams.get("agentId"));
    const requestId = diagnosticsRequestId.safeParse(req.nextUrl.searchParams.get("requestId"));
    if (!agentId.success || !requestId.success) return json({ code: "INVALID_REQUEST" }, 400);
    const result = await readDiagnostics(agentId.data, requestId.data, user.userId);
    if (Buffer.byteLength(JSON.stringify(result)) > DIAGNOSTICS_MAX_BYTES) {
      return json({ code: "UNAVAILABLE" }, 503);
    }
    return json(result);
  } catch (error) {
    return failure(error);
  }
}
