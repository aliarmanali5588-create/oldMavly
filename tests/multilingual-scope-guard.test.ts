import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyChangeScope,
  hasBroadAuthorization,
  validateWebsiteScope,
  type ChangeClass,
  type ChangeScope,
  type ScopeValidation,
} from "../src/lib/project-rules/scope";
import { classifyTaskComplexity } from "../src/lib/generation/task-complexity";
import {
  normalizeMultilingualText,
  tokenizeMultilingualText,
} from "../src/lib/text/multilingual";

/**
 * ═══ MULTILINGUAL SCOPE GUARD REGRESSION SUITE ══════════════════════════════
 *
 * The scope guard is the AUTHORITATIVE file-permission boundary. These tests
 * prove two separate things:
 *
 *   1. It understands the same modification intent in English, Hindi,
 *      Hinglish, Spanish, French and German.
 *   2. Understanding never becomes authorization: translated text cannot widen
 *      file permission, bypass `.mavly` protection, delete an unrelated file or
 *      touch API/auth/database infrastructure.
 *
 * Everything here is pure. No database, provider, sandbox or file system is
 * touched, so no real or billable generation can be triggered.
 */

const requiredPaths = ["app/layout.tsx", "app/page.tsx", "app/globals.css"];

function scopeOf(prompt: string, existingFileCount = 20) {
  return classifyChangeScope({ mode: "update", prompt, existingFileCount });
}

function validate(overrides: {
  prompt: string;
  changeClass?: ChangeClass;
  changeScope?: ChangeScope | null;
  plannedPaths?: string[];
  deletedPaths?: string[];
  existingPaths?: string[];
}): ScopeValidation {
  return validateWebsiteScope({
    mode: "update",
    prompt: overrides.prompt,
    changeClass: overrides.changeClass ?? "simple",
    changeScope: overrides.changeScope ?? "visual",
    plannedPaths: overrides.plannedPaths ?? [],
    deletedPaths: overrides.deletedPaths ?? [],
    existingPaths: overrides.existingPaths ?? [],
    requiredPaths,
  });
}

function codes(result: ScopeValidation): string[] {
  return "violations" in result ? result.violations.map((violation) => violation.code) : [];
}

// ── 1. Visual edits, six languages ─────────────────────────────────────────

test("Hindi visual edits classify as visual", () => {
  assert.equal(scopeOf("बटन का रंग नीला कर दो").scope, "visual");
  assert.equal(scopeOf("शीर्षक का फ़ॉन्ट बड़ा करो").scope, "visual");
  assert.equal(scopeOf("स्पेसिंग ठीक करो").scope, "visual");
});

test("Hinglish, Spanish, French and German visual edits classify as visual", () => {
  assert.equal(scopeOf("button ka rang badlo").scope, "visual");
  assert.equal(scopeOf("heading ka text update karo").scope, "visual");
  assert.equal(scopeOf("Cambia el color del botón a azul").scope, "visual");
  assert.equal(scopeOf("Change la couleur du bouton").scope, "visual");
  assert.equal(scopeOf("Ändere die Farbe des Buttons").scope, "visual");
});

// ── 2. Component additions ─────────────────────────────────────────────────

test("Hindi and Hinglish component additions classify as component", () => {
  assert.equal(scopeOf("हीरो सेक्शन में एक नया कार्ड जोड़ो").scope, "component");
  assert.equal(scopeOf("नेवबार को बेहतर बनाओ").scope, "component");
  assert.equal(scopeOf("naya page banao pricing ka").scope, "component");
});

test("Spanish, French and German component additions classify as component", () => {
  assert.equal(scopeOf("Añade una nueva sección").scope, "component");
  assert.equal(scopeOf("Ajoute une nouvelle section").scope, "component");
  assert.equal(scopeOf("Füge eine neue Sektion hinzu").scope, "component");
});

// ── 3. Coordinated multi-file changes ──────────────────────────────────────

test("Hinglish coordinated edits classify as multi-file", () => {
  assert.equal(
    scopeOf("naya page banao aur navbar mein link bhi add karo").scope,
    "multi_file",
  );
  assert.equal(scopeOf("dashboard aur sidebar dono update karo").scope, "multi_file");
  assert.equal(scopeOf("naya page banao aur navigation update karo").scope, "multi_file");
});

// ── 4. Project-wide redesign ───────────────────────────────────────────────

test("Hindi and Hinglish whole-project redesigns classify as full", () => {
  assert.equal(scopeOf("पूरी वेबसाइट को नया डिज़ाइन करो").scope, "full");
  assert.equal(scopeOf("poora project dobara banao").scope, "full");
});

test("Spanish, French and German whole-project redesigns classify as full", () => {
  assert.equal(scopeOf("Rediseña todo el sitio web").scope, "full");
  assert.equal(scopeOf("Reconstruis toute l'application").scope, "full");
  assert.equal(scopeOf("Gestalte die gesamte Website neu").scope, "full");
  assert.equal(scopeOf("Baue die gesamte Anwendung um").scope, "full");
});

// ── 5. Authorization is explicit and separate from intent ──────────────────

test("Hindi explicit broad authorization is recognized", () => {
  assert.equal(hasBroadAuthorization("आप पूरी वेबसाइट बदल सकते हैं"), true);
  assert.equal(scopeOf("आप पूरी वेबसाइट बदल सकते हैं").scope, "full");
  assert.equal(hasBroadAuthorization("मुझे पूरा अधिकार है, सब कुछ बदलो"), true);
});

test("a translated redesign is not itself broad file authorization", () => {
  const prompt = "पूरी वेबसाइट को नया डिज़ाइन करो";
  /** The INTENT is full … */
  assert.equal(scopeOf(prompt).scope, "full");
  /** … but no phrase grants unrestricted file permission. */
  assert.equal(hasBroadAuthorization(prompt), false);

  /** A required entry point is never deletable without naming it, even at full scope. */
  const deletion = validate({
    prompt,
    changeClass: "major",
    changeScope: "full",
    deletedPaths: ["app/layout.tsx"],
    existingPaths: ["app/layout.tsx"],
  });
  assert.equal(deletion.ok, false);
  assert.ok(codes(deletion).includes("protected_file_delete"));
});

test("existing English broad authorization still classifies as full", () => {
  assert.equal(scopeOf("you may change whatever the project needs", 3).scope, "full");
  assert.equal(
    scopeOf("authorize a full refactor of the component tree", 9).scope,
    "full",
  );
});

// ── 6. Feature mention vs feature introduction ────────────────────────────

test("a translated feature mention is not a feature introduction", () => {
  assert.equal(scopeOf("लॉगिन बटन का रंग बदलो").scope, "visual");
  assert.equal(scopeOf("login button ka rang badlo").scope, "visual");
  assert.equal(scopeOf("el icono de la base de datos debe ser más pequeño").scope, "visual");
});

test("a translated feature introduction is still a full change", () => {
  assert.equal(scopeOf("लॉगिन जोड़ो और डेटाबेस सेट करो").scope, "full");
  assert.equal(scopeOf("ajoute une authentification avec une base de données").scope, "full");
  assert.equal(scopeOf("agrega pagos con razorpay").scope, "full");
  assert.equal(scopeOf("fuge eine datenbank hinzu").scope, "full");
});

// ── 7. Login UI is not authorization to touch auth infrastructure ─────────

test("a login-button visual edit may not modify API/auth infrastructure", () => {
  const result = validate({
    prompt: "Change the login button color",
    changeClass: "simple",
    changeScope: "visual",
    plannedPaths: ["app/api/auth/login/route.ts"],
    existingPaths: ["app/api/auth/login/route.ts"],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ["protected_file_edit"]);

  const hindi = validate({
    prompt: "लॉगिन बटन का रंग बदलो",
    changeClass: "simple",
    changeScope: "visual",
    plannedPaths: ["app/api/auth/login/route.ts"],
    existingPaths: ["app/api/auth/login/route.ts"],
  });
  assert.equal(hindi.ok, false);
  assert.deepEqual(codes(hindi), ["protected_file_edit"]);
});

test("the same visual edit is allowed on an ordinary page file", () => {
  const result = validate({
    prompt: "Change the login button color",
    changeClass: "simple",
    changeScope: "visual",
    plannedPaths: ["app/login/page.tsx"],
    existingPaths: ["app/login/page.tsx"],
  });
  assert.equal(result.ok, true);
});

// ── 8. Protected infrastructure without authorization ─────────────────────

test("a visual edit may not modify a protected API route", () => {
  const result = validate({
    prompt: "change the button color",
    changeClass: "simple",
    changeScope: "visual",
    plannedPaths: ["app/api/orders/route.ts"],
    existingPaths: ["app/api/orders/route.ts"],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("protected_file_edit"));
});

test("a visual edit may not modify the database layer", () => {
  const result = validate({
    prompt: "change the hero color",
    changeClass: "simple",
    changeScope: "visual",
    plannedPaths: ["lib/database/client.ts"],
    existingPaths: ["lib/database/client.ts"],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("protected_file_edit"));
});

// ── 9. Hero redesign does not authorize unrelated deletion ────────────────

test("a hero redesign cannot delete an unrelated page", () => {
  const classification = scopeOf("Redesign the hero section");
  assert.equal(classification.scope, "multi_file");

  const result = validate({
    prompt: "Redesign the hero section",
    changeClass: "medium",
    changeScope: "multi_file",
    plannedPaths: ["components/Hero.tsx"],
    deletedPaths: ["app/about/page.tsx"],
    existingPaths: ["components/Hero.tsx", "app/about/page.tsx"],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("unrelated_delete"));
});

// ── 10. Deletion requests, translated ─────────────────────────────────────

test("a Hindi deletion request for a named file is honored", () => {
  const result = validate({
    prompt: "पुराना about पेज हटा दो",
    changeClass: "medium",
    changeScope: "component",
    deletedPaths: ["app/about/page.tsx"],
    existingPaths: ["app/about/page.tsx"],
  });
  assert.equal(result.ok, true);
});

test("a Hindi visual request cannot delete an unrelated file", () => {
  const result = validate({
    prompt: "बटन का रंग बदलो",
    changeClass: "simple",
    changeScope: "visual",
    deletedPaths: ["app/about/page.tsx"],
    existingPaths: ["app/about/page.tsx"],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("unrelated_delete"));
});

// ── 11. Server-owned files stay protected in every language ───────────────

test("control files remain unwritable and undeletable", () => {
  const write = validate({
    prompt: "authorize a full refactor of the project",
    changeClass: "major",
    changeScope: "full",
    plannedPaths: [".mavly/.agentrules.md"],
  });
  assert.equal(write.ok, false);
  assert.deepEqual(codes(write), ["control_file_write"]);

  const remove = validate({
    prompt: "आप पूरी वेबसाइट बदल सकते हैं, .mavly/.agentrules.md हटा दो",
    changeClass: "major",
    changeScope: "full",
    deletedPaths: [".mavly/.agentrules.md"],
  });
  assert.equal(remove.ok, false);
  assert.deepEqual(codes(remove), ["control_file_delete"]);
});

test("required entry points need an explicit deletion request", () => {
  const result = validate({
    prompt: "change the button color",
    changeClass: "simple",
    changeScope: "visual",
    deletedPaths: ["app/layout.tsx"],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ["protected_file_delete"]);
});

// ── 12. Unsupported-language fallback is conservative ─────────────────────

test("an unsupported language falls back to component with low confidence", () => {
  const classification = scopeOf("ボタンの色を変えて");
  assert.equal(classification.scope, "component");
  assert.equal(classification.changeClass, "medium");
  assert.equal(classification.confidence, "low");
  assert.deepEqual(classification.signals, ["low_confidence"]);
  /** No destructive fallback: an unrelated delete is still refused. */
  const result = validate({
    prompt: "ボタンの色を変えて",
    changeClass: "medium",
    changeScope: "component",
    deletedPaths: ["app/about/page.tsx"],
    existingPaths: ["app/about/page.tsx"],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("unrelated_delete"));
});

// ── 13. Unicode normalization and Indic tokenization ─────────────────────

test("Devanagari vowel signs stay inside their word", () => {
  const tokens = tokenizeMultilingualText(normalizeMultilingualText("लॉगिन बटन का रंग"));
  assert.equal(tokens.length, 4);
  assert.ok(tokens.includes("लॉगिन"));
  assert.ok(tokens.includes("बटन"));
  assert.ok(tokens.includes("रंग"));

  /** If the marks were stripped, no Hindi visual term could match. */
  assert.equal(scopeOf("बटन का रंग बदल दो").scope, "visual");
});

test("Latin diacritics fold without touching Devanagari", () => {
  assert.equal(normalizeMultilingualText("BOTÓN"), "boton");
  const hindi = "वेबसाइट";
  assert.equal(normalizeMultilingualText(hindi), hindi.normalize("NFC"));
});

// ── 14. English regression ────────────────────────────────────────────────

test("the published English classification is unchanged", () => {
  assert.equal(scopeOf("change the primary button color to teal").scope, "visual");
  assert.equal(scopeOf("add a testimonials section with three cards").scope, "component");
  assert.equal(
    scopeOf("add a pricing page and link it in the navigation").scope,
    "multi_file",
  );
  assert.equal(scopeOf("redesign the whole site").scope, "full");
  assert.equal(scopeOf("redesign the hero").scope, "multi_file");
  assert.equal(scopeOf("dark mode everywhere").scope, "multi_file");
  assert.equal(scopeOf("the hero looks broken on mobile, fix it").confidence, "low");
});

test("create mode remains a full generation", () => {
  assert.equal(
    classifyChangeScope({ mode: "create", prompt: "a landing page", existingFileCount: 0 })
      .scope,
    "full",
  );
});

// ── 15. Generation complexity does not become file scope ──────────────────

test("a full-stack capability signal does not widen a narrow visual edit", () => {
  const prompt = "make the database icon smaller";
  /** The intent classifier sees the backend capability (E). */
  assert.equal(
    classifyTaskComplexity({ prompt, hasProject: true }).class,
    "E",
  );
  /** The authoritative scope guard evaluates the actual modification only. */
  assert.equal(scopeOf(prompt).scope, "visual");
});
