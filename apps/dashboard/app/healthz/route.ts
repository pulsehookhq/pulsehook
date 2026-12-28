export const dynamic = "force-dynamic";

/** Container liveness probe for the dashboard process itself. */
export function GET() {
  return Response.json({ status: "ok" });
}
