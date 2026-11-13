// Does OpenRouter serve the image model at all? Check the images model catalog.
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
  for (const url of [
    "https://openrouter.ai/api/v1/images/models",
    "https://openrouter.ai/api/v1/images/models?limit=500",
  ]) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
    const body = await res.json().catch(() => null);
    const list = body && Array.isArray(body.data) ? body.data : [];
    console.log(url, "->", res.status, "count:", list.length);
    if (list.length) {
      const ids = list.map((m) => m.id);
      console.log("  flux ids:", ids.filter((i) => /flux/i.test(i)).slice(0, 20));
      console.log("  target present:", ids.includes(IMAGE));
      const hit = list.find((m) => m.id === IMAGE);
      if (hit) console.log("  target record:", JSON.stringify(hit).slice(0, 600));
      console.log("  first 5 ids:", ids.slice(0, 5));
    } else {
      console.log("  body:", JSON.stringify(body).slice(0, 400));
    }
  }
})();
