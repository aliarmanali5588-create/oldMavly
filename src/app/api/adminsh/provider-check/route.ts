import { adminJson, requireAdmin } from "@/lib/admin/http";
import { checkOpenRouterKey } from "@/lib/ai/provider-key-check";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * ═══ "IS THE CONFIGURED PROVIDER KEY ACCEPTED?" ══════════════════════════════
 *
 * The exact production failure that motivated this route was an OpenRouter
 * `401 {"error":{"message":"User not found"}}` discovered only after a user's
 * generation had already started. This route answers that question directly and
 * cheaply: `GET /api/v1/key` authenticates the key without creating a completion
 * or charging tokens.
 *
 * ⚠️ ADMIN ONLY, EXPLICIT POST. It is a network call to a third party, so it is
 * never run by rendering the admin page. `requireAdmin()` is the authority.
 *
 * ⚠️ IT DOES NOT RETURN THE KEY. Only a short SHA-256 fingerprint and
 * provider-reported, non-secret metadata. The detail sentence never echoes the
 * credential.
 *
 * ⚠️ VALID AUTHENTICATION IS NOT GENERATION HEALTH. A key can authenticate and
 * still be rate-limited, restricted to other models or out of balance; those are
 * reported by real generation runs and are not invented here.
 */
export async function POST() {
  const auth = await requireAdmin();
  if ("response" in auth) return auth.response;

  const result = await checkOpenRouterKey();

  if (result.status === "valid") {
    return adminJson({ ok: true, data: result });
  }

  /**
   * A rejected credential is a server misconfiguration, not a transient admin
   * console failure. It is reported with the actionable detail so an operator can
   * rotate the Vercel and Railway worker copies of `OPENROUTER_API_KEY`.
   */
  const status = result.status === "not_configured" || result.status === "malformed" ? 503 : 502;
  return adminJson({ ok: false, code: `PROVIDER_KEY_${result.status.toUpperCase()}`, error: result.detail, data: result }, status);
}
