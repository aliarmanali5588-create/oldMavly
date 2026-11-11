import { adminJson, requireAdmin } from "@/lib/admin/http";
import { runE2bConnectionCheck, type E2bConnectionCheckResult } from "@/lib/runtime-sandbox/connection-check";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 180;

function isFailureResult(result: E2bConnectionCheckResult): result is E2bConnectionCheckResult & { ok: false; code: string; message: string } {
  return result.ok === false;
}

export async function POST() {
  const auth = await requireAdmin();
  if ("response" in auth) return auth.response;

  const result = await runE2bConnectionCheck();
  if (result.ok) return adminJson({ ok: true, data: result });

  // TypeScript needs explicit narrowing for the failure branch
  if (isFailureResult(result)) {
    const status =
      result.code === "E2B_API_KEY_MISSING" ||
      result.code === "E2B_TEMPLATE_MISSING" ||
      result.code === "E2B_TEMPLATE_INVALID"
        ? 503
        : 502;

    return adminJson(
      { ok: false, code: result.code, error: result.message, data: result },
      status,
    );
  }

  // Unreachable - TypeScript exhaustiveness
  return adminJson({ ok: false, code: "E2B_CHECK_FAILED", error: "Unknown error" }, 502);
}
