// Non-billable provider verification: key auth + model availability.
// Never prints the key. Uses only GET endpoints (no completions, no charge).
const fs = require("fs");
const path = require("path");

const env = {};
for (const line of fs.readFileSync(path.join(process.cwd(), ".env.local"), "utf8").split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}

const key = env.OPENROUTER_API_KEY;
if (!key) {
  console.log("OPENROUTER_API_KEY is empty");
  process.exit(0);
}

const ENGINEERING = "anthropic/claude-opus-5.5";
const IMAGE = "black-forest-labs/flux.2-klein-4b";

(async () => {
  // 1. Key authentication (no completion, no tokens billed).
  const keyRes = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { Authorization: `Bearer ${key}` },
  });
  const keyBody = await keyRes.json().catch(() => null);
  const d = keyBody && keyBody.data ? keyBody.data : {};
  console.log("KEY CHECK http:", keyRes.status);
  console.log("  label:", d.label ?? null);
  console.log("  is_free_tier:", d.is_free_tier ?? null);
  console.log("  usage_usd:", d.usage ?? null);
  console.log("  limit_usd:", d.limit ?? null);
  console.log("  limit_remaining:", d.limit_remaining ?? null);
  if (keyRes.status !== 200) {
    console.log("  error:", JSON.stringify(keyBody).slice(0, 300));
  }

  // 2. Model availability in the public catalog.
  const modelsRes = await fetch("https://openrouter.ai/api/v1/models");
  const modelsBody = await modelsRes.json().catch(() => null);
  const list = modelsBody && Array.isArray(modelsBody.data) ? modelsBody.data : [];
  console.log("MODELS LIST http:", modelsRes.status, "count:", list.length);
  for (const id of [ENGINEERING, IMAGE]) {
    const hit = list.find((m) => m.id === id);
    console.log(`  ${id}: ${hit ? "PRESENT" : "ABSENT"}`);
    if (hit) {
      const p = hit.pricing || {};
      console.log("    name:", hit.name);
      console.log("    context_length:", hit.context_length ?? null);
      console.log("    pricing:", JSON.stringify(p));
      const arch = hit.architecture || {};
      console.log("    output_modalities:", JSON.stringify(arch.output_modalities ?? null));
    }
  }

  // 3. Image endpoint record for the image model (confirms params + price).
  const epRes = await fetch(`https://openrouter.ai/api/v1/images/models/${IMAGE}/endpoints`);
  const epBody = await epRes.json().catch(() => null);
  console.log("IMAGE ENDPOINTS http:", epRes.status);
  if (epBody) {
    const eps = epBody.data && Array.isArray(epBody.data.endpoints) ? epBody.data.endpoints : [];
    console.log("  endpoint count:", eps.length);
    for (const e of eps.slice(0, 3)) {
      console.log("   ", e.name, "| pricing:", JSON.stringify(e.pricing ?? null));
      console.log("    supported_parameters:", JSON.stringify(e.supported_parameters ?? null));
    }
  }
})();
