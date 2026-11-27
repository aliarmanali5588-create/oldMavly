import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ACTIVITY_MESSAGE_KEYS,
  activityDirection,
  activityMessage,
  hasActivityTemplates,
  missingActivityKeys,
  type ActivityMessageKey,
} from "../src/lib/agent-activity/messages";
import { SUPPORTED_LANGUAGES } from "../src/lib/intelligence/languages";

const PLACEHOLDERS = ["target", "count", "path", "attempt", "batch", "total", "reason"] as const;
type Placeholder = (typeof PLACEHOLDERS)[number];

/** Unique sentinel per placeholder so a rendered text reveals exactly which slots it used. */
const PARAMS: Record<Placeholder, string> = {
  target: "TARGET_SENTINEL",
  count: "COUNT_SENTINEL",
  path: "PATH_SENTINEL",
  attempt: "ATTEMPT_SENTINEL",
  batch: "BATCH_SENTINEL",
  total: "TOTAL_SENTINEL",
  reason: "REASON_SENTINEL",
};

function placeholdersIn(text: string): string[] {
  return (text.match(/\{[a-zA-Z]+\}/g) ?? []).sort();
}

/** Render with named sentinels, then recover the original placeholder set. */
function templateFor(key: ActivityMessageKey, code: string): string {
  const rendered = activityMessage(key, code, PARAMS).text;
  let template = rendered;
  for (const [name, value] of Object.entries(PARAMS)) {
    template = template.replaceAll(value, `{${name}}`);
  }
  return template;
}

test("all 114 supported languages have templates for all 26 activity keys", () => {
  assert.equal(SUPPORTED_LANGUAGES.length, 114);
  assert.equal(ACTIVITY_MESSAGE_KEYS.length, 26);
  assert.deepEqual(missingActivityKeys(), []);
  for (const language of SUPPORTED_LANGUAGES) {
    assert.equal(hasActivityTemplates(language.code), true, `${language.code} has templates`);
    for (const key of ACTIVITY_MESSAGE_KEYS) {
      const template = templateFor(key, language.code);
      assert.ok(template.length > 0, `${language.code}/${key} is non-empty`);
      for (const placeholder of placeholdersIn(template)) {
        assert.ok(
          (PLACEHOLDERS as readonly string[]).includes(placeholder.slice(1, -1)),
          `${language.code}/${key} has no unknown placeholder ${placeholder}`,
        );
      }
    }
  }
});

test("placeholder sets match English for every key in every language", () => {
  for (const key of ACTIVITY_MESSAGE_KEYS) {
    const english = templateFor(key, "en");
    const expected = placeholdersIn(english).join(",");
    for (const language of SUPPORTED_LANGUAGES) {
      const actual = placeholdersIn(templateFor(key, language.code)).join(",");
      assert.equal(actual, expected, `${language.code}/${key} placeholder parity`);
    }
  }
});

test("every supported code reports localized=true and its normalized code", () => {
  for (const language of SUPPORTED_LANGUAGES) {
    const message = activityMessage("execution_completed", language.code);
    assert.equal(message.localized, true, `${language.code} is localized`);
    assert.equal(message.usedLanguage, language.code);
  }
  for (const locale of ["es-ES", "hi_IN", "pt-BR", "zh-Hans-CN"]) {
    const message = activityMessage("execution_completed", locale);
    assert.equal(message.localized, true, `${locale} normalizes to a supported language`);
    assert.equal(message.usedLanguage, locale.toLowerCase().split(/[-_]/)[0]);
  }
});

test("an unsupported code reports localized=false and English fallback", () => {
  const message = activityMessage("execution_completed", "xx");
  assert.equal(message.localized, false);
  assert.equal(message.usedLanguage, "en");
  assert.equal(hasActivityTemplates("xx"), false);
  assert.equal(message.text, activityMessage("execution_completed", "en").text);
});

test("representative rendering: Hindi, Spanish and Arabic with verbatim params", () => {
  const path = "src/app/login/page.tsx";
  const reason = "ERR_TIMEOUT(502)";

  const hi = activityMessage("file_write_completed", "hi", { path });
  assert.equal(hi.localized, true);
  assert.equal(hi.usedLanguage, "hi");
  assert.match(hi.text, /update ho gaya/);
  assert.ok(hi.text.includes(path));
  assert.equal(activityDirection(hi.usedLanguage), "ltr");

  const es = activityMessage("file_write_completed", "es-ES", { path });
  assert.equal(es.localized, true);
  assert.equal(es.usedLanguage, "es");
  assert.equal(es.text, `${path} actualizado.`);
  assert.equal(activityDirection(es.usedLanguage), "ltr");

  const ar = activityMessage("validation_failed", "ar", { reason });
  assert.equal(ar.localized, true);
  assert.equal(ar.usedLanguage, "ar");
  assert.ok(ar.text.includes(reason));
  assert.ok(ar.text.includes("فشل التحقق"));
  assert.equal(activityDirection(ar.usedLanguage), "rtl");
});

test("representative rendering: Chinese, Russian and Tamil non-Latin scripts", () => {
  const path = "lib/ai/provider.ts";
  const count = 7;

  const zh = activityMessage("context_retrieval_completed", "zh", { count });
  assert.equal(zh.localized, true);
  assert.ok(zh.text.includes("7"));
  assert.match(zh.text, /相关文件/);
  assert.equal(activityDirection(zh.usedLanguage), "ltr");

  const ru = activityMessage("file_write_started", "ru", { path });
  assert.equal(ru.localized, true);
  assert.ok(ru.text.includes(path));
  assert.match(ru.text, /Обновляю/);
  assert.equal(activityDirection(ru.usedLanguage), "ltr");

  const ta = activityMessage("generation_batch_started", "ta", { batch: 2, total: 5 });
  assert.equal(ta.localized, true);
  assert.ok(ta.text.includes("2"));
  assert.ok(ta.text.includes("5"));
  assert.match(ta.text, /தொகுதி/);
  assert.equal(activityDirection(ta.usedLanguage), "ltr");
});

test("RTL direction derives from the language catalogue", () => {
  for (const code of ["ar", "he", "fa", "ur", "ku", "ug", "ks", "yi"]) {
    assert.equal(activityDirection(code), "rtl", `${code} is RTL`);
  }
  assert.equal(activityDirection("hi"), "ltr");
  assert.equal(activityDirection("es-ES"), "ltr");
  assert.equal(activityDirection(null), "ltr");
});

test("technical params are substituted verbatim and never translated", () => {
  const path = "src/lib/agent-activity/messages.ts";
  const reason = "ENOENT: missing file";
  for (const code of ["en", "hi", "ar", "zh", "ru"]) {
    const written = activityMessage("file_write_started", code, { path });
    assert.ok(written.text.includes(path), `${code} preserves path verbatim`);
    const failed = activityMessage("execution_failed", code, { reason });
    assert.ok(failed.text.includes(reason), `${code} preserves reason verbatim`);
  }
});
