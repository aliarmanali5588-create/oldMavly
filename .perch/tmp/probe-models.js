// Read-only probe: what model ids actually exist on project_runs / image assets.
// Loads .env.local itself; never prints any secret.
const fs = require("fs");
const path = require("path");

const envPath = path.join(process.cwd(), ".env.local");
const env = {};
for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}

const url = env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.log("missing supabase url or service role key");
  process.exit(0);
}

async function get(pathname) {
  const res = await fetch(`${url}/rest/v1/${pathname}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text.slice(0, 300);
  }
  return { status: res.status, body };
}

(async () => {
  const runs = await get("project_runs?select=model,model_used,stage,cost_known,reported_cost_usd&limit=2000");
  console.log("project_runs status:", runs.status);
  if (Array.isArray(runs.body)) {
    const counts = new Map();
    for (const r of runs.body) {
      const k = `${r.model ?? "null"} | ${r.model_used ?? "null"}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    console.log("project_runs rows:", runs.body.length);
    for (const [k, v] of [...counts].sort((a, b) => b[1] - a[1])) console.log("  ", v, k);
  } else {
    console.log("  body:", JSON.stringify(runs.body).slice(0, 300));
  }

  const assets = await get("project_image_assets?select=model,status,cost_known,actual_cost_usd&limit=2000");
  console.log("project_image_assets status:", assets.status);
  if (Array.isArray(assets.body)) {
    const counts = new Map();
    for (const r of assets.body) {
      const k = `${r.model ?? "null"} | ${r.status}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    console.log("image asset rows:", assets.body.length);
    for (const [k, v] of [...counts].sort((a, b) => b[1] - a[1])) console.log("  ", v, k);
  } else {
    console.log("  body:", JSON.stringify(assets.body).slice(0, 300));
  }
})();
