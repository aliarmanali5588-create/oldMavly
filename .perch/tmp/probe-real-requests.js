// REAL provider verification for both approved models. Minimal spend.
// 1) FLUX.2 Klein 4B via POST /api/v1/images  (one 1:1 image)
// 2) Claude Opus 5.5 via POST /api/v1/chat/completions (max_tokens 16, non-stream)
// Never prints the API key.
const fs = require("fs");
const path = require("path");

const env = {};
for (const line of fs.readFileSync(path.join(process.cwd(), ".env.local"), "utf8").split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}
const key = env.OPENROUTER_API_KEY;
const headers = {
  Authorization: `Bearer ${key}`,
  "Content-Type": "application/json",
  "X-Title": "Mavly",
};

const ENGINEERING = "anthropic/claude-opus-5.5";
const IMAGE = "black-forest-labs/flux.2-klein-4b";

(async () => {
  console.log("=== 1. IMAGE: FLUX.2 Klein 4B ===");
  const imgRes = await fetch("https://openrouter.ai/api/v1/images", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: IMAGE,
      prompt: "A single flat grey circle centered on a plain white background.",
      aspect_ratio: "1:1",
      n: 1,
    }),
    signal: AbortSignal.timeout(120000),
  });
  const imgText = await imgRes.text();
  let imgBody = null;
  try {
    imgBody = JSON.parse(imgText);
  } catch {}
  console.log("http:", imgRes.status);
  if (imgBody) {
    const d = Array.isArray(imgBody.data) ? imgBody.data : [];
    console.log("images returned:", d.length);
    console.log("first image keys:", d[0] ? Object.keys(d[0]) : null);
    console.log("media_type:", d[0]?.media_type ?? null);
    console.log("b64 length:", d[0]?.b64_json ? d[0].b64_json.length : null);
    console.log("usage:", JSON.stringify(imgBody.usage ?? null));
    console.log("model echoed:", imgBody.model ?? null);
    console.log("id:", imgBody.id ?? null);
    if (d[0]?.url) console.log("url:", String(d[0].url).slice(0, 120));
  } else {
    console.log("body:", imgText.slice(0, 600));
  }

  console.log("\n=== 2. ENGINEERING: Claude Opus 5.5 (non-stream) ===");
  const chatRes = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: ENGINEERING,
      messages: [{ role: "user", content: "Reply with exactly: OK" }],
      max_tokens: 16,
      stream: false,
    }),
    signal: AbortSignal.timeout(120000),
  });
  const chatText = await chatRes.text();
  let chatBody = null;
  try {
    chatBody = JSON.parse(chatText);
  } catch {}
  console.log("http:", chatRes.status);
  if (chatBody) {
    console.log("id:", chatBody.id ?? null);
    console.log("model echoed:", chatBody.model ?? null);
    console.log("content:", JSON.stringify(chatBody.choices?.[0]?.message?.content ?? null));
    console.log("finish_reason:", chatBody.choices?.[0]?.finish_reason ?? null);
    console.log("usage:", JSON.stringify(chatBody.usage ?? null));
    if (chatBody.error) console.log("error:", JSON.stringify(chatBody.error).slice(0, 400));
  } else {
    console.log("body:", chatText.slice(0, 600));
  }
})();
