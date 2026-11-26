/**
 * Thin adapter over Mavly's existing image-asset system. It does not generate
 * images itself, does not invent URLs, and does not store binary model files in
 * `project_files` (which is text-only).
 */

import type { AssetPlan } from "./asset-planner";

export interface AssetServiceResult {
  ok: boolean;
  references: { path: string; url: string; alt: string }[];
  unavailable: string[];
  reason?: string;
}

/** Validate that every persisted URL in the plan is an https URL from the image stage. */
export function resolveAssetReferences(plan: AssetPlan): AssetServiceResult {
  const references: { path: string; url: string; alt: string }[] = [];
  const unavailable: string[] = [];
  for (const entry of plan.entries) {
    if (entry.source !== "persisted-image") continue;
    if (!entry.url || !/^https:\/\//.test(entry.url)) {
      unavailable.push(entry.path);
      continue;
    }
    references.push({ path: entry.path, url: entry.url, alt: entry.alt });
  }
  return { ok: unavailable.length === 0, references, unavailable };
}
