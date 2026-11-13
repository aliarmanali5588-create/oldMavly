// Full record + endpoint/pricing probe for the locked image model.
const fs = require("fs");
const path = require("path");
const env = {};
for (const line of fs.readFileSync(path.join(process.cwd(), ".env.local"), "utf8").split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}
const key = env.OPENROUTER_API_KEY;
const IMAGE = "black-forest-labs/flux.2-klein-4b";

(async () => {
  const res = await fetch("https://openrouter.ai/api/v1/images/models", {
    headers: { Authorization: `Bearer ${key}` },
  });
  const body = await res.json();
  const hit = (body.data || []).find((m) => m.id === IMAGE);
  console.log("FULL RECORD:");
  console.log(JSON.stringify(hit, null, 2));

  for (const url of [
    `https://openrouter.ai/api/v1/images/models/${IMAGE}/endpoints`,
    `https://openrouter.ai/api/v1/models/${IMAGE}/endpoints`,
  ]) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
    const t = await r.text();
    console.log("\n", url, "->", r.status);
    console.log(t.slice(0, 1200));
  }
})();
