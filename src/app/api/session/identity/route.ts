import { jsonError } from "@/server/api/handler";
import { requireFreshSession, UnauthorizedError } from "@/server/auth/session";

/** Revalidate a rendered shell without renewing its session or returning credentials. */
export async function GET() {
  try {
    const active = await requireFreshSession({ disableRefresh: true });
    return Response.json({ sessionId: active.session.id }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof UnauthorizedError) return jsonError(401, "unauthorized");
    throw error;
  }
}
