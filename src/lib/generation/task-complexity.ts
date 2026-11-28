/**
 * Adaptive task complexity routing.
 *
 * This is a deterministic PRE-ROUTING signal for the existing generation
 * strategy router. It does not decide whether a task is allowed to generate
 * (that remains the intelligence action router's job), does not call a model,
 * and does not change the durable pipeline. It only tells the existing
 * pipeline how much work a request plausibly contains so a small change is
 * not treated like a full rebuild.
 *
 * Classes A-F mirror the platform's task taxonomy. A class is advisory: a
 * complex prompt is never compressed into an inadequate request budget.
 *
 * ═══ MULTILINGUAL BY CONSTRUCTION ═══
 *
 * The original implementation matched English regular expressions only, so a
 * Hindi, Hinglish, Spanish, French or German prompt produced no signal at all
 * and fell through to the "unclassified" default. The vocabulary below is
 * token/phrase based, folded for Latin diacritics (NFKC → NFD, combining Latin
 * marks stripped) and also carries Devanagari and CJK forms. Tokenization uses
 * Unicode letter/number classes, so Devanagari words are tokens of their own
 * rather than one opaque run.
 *
 * ⚠️ TWO DELIBERATE SAFETY RULES:
 *
 *   1. Signals are combined by SEVERITY, not by first match. "change the button
 *      colour and add a database" matches both a small edit (B) and a backend
 *      requirement (E); it is E. The previous first-match ordering silently
 *      under-scoped that request to four files.
 *   2. A greeting is conversational ONLY when the prompt contains no work
 *      signal and is short. "Hi, build me a full-stack app" must not be told
 *      "this request does not need a code plan".
 *
 * An unrecognised language still classifies conservatively (a new project gets
 * class D, an existing project class B) with LOW confidence, and the guidance
 * renderer tells the planner that the language was not recognised.
 *
 * 📌 The planner/model already understands every language. This module is a
 * deterministic *size hint* for the existing single planner call, not a second
 * intent model and not a new pipeline stage.
 */

export type TaskComplexityClass = "A" | "B" | "C" | "D" | "E" | "F";

export interface TaskComplexityInput {
  prompt: string;
  /** True when the target project already has persisted source. */
  hasProject: boolean;
  /** Existing source paths, when available. */
  paths?: readonly string[];
  /** Model intent action, when the intelligence layer has already classified it. */
  action?: string | null;
}

export interface TaskComplexity {
  class: TaskComplexityClass;
  /** 0-1 confidence in the deterministic signal. */
  confidence: number;
  reasons: string[];
  /** Advisory limits; the pipeline may still spend more when evidence requires it. */
  guidance: {
    planningPass: boolean;
    maxFocusFiles: number;
    preferTargetedDiff: boolean;
    allowParallelBatches: boolean;
  };
}

/**
 * Structured, server-derived intent.
 *
 * This is a PROJECTION of the single `classifyTaskComplexity` result plus the
 * capability terms the same classifier already scanned, not a second
 * classifier and not a duplicate task type. It never comes from the browser or
 * the model, so no untrusted parse is involved; if a model-produced intent is
 * ever added it must be schema-validated at that boundary before it can reach
 * this shape.
 */
export interface GenerationIntent {
  projectType: "website" | "webapp" | "android";
  complexity: "simple" | "standard" | "complex";
  /** The existing A-F task class, so the two vocabularies cannot drift. */
  taskClass: TaskComplexityClass;
  mode: "create" | "modify" | "conversation";
  capabilities: GenerationCapability[];
  requiresDatabase: boolean;
  requiresAuth: boolean;
  requiresPayments: boolean;
  requiresExternalIntegrations: boolean;
  /** 0-1; below 0.5 means the deterministic classifier found no usable signal. */
  confidence: number;
  reasons: string[];
}

export type GenerationCapability =
  | "database"
  | "authentication"
  | "payments"
  | "external_integrations"
  | "imagery"
  | "three_d"
  | "multi_page"
  | "debugging";

export interface GenerationIntentInput extends TaskComplexityInput {
  /** Resolved project target, when the caller already knows it. */
  projectType?: "website" | "android" | null;
  /** Resolved generation mode, when the caller already knows it. */
  mode?: "standard" | "3d" | null;
}

const CLASS_GUIDANCE: Record<TaskComplexityClass, TaskComplexity["guidance"]> = {
  A: { planningPass: false, maxFocusFiles: 0, preferTargetedDiff: false, allowParallelBatches: false },
  B: { planningPass: false, maxFocusFiles: 4, preferTargetedDiff: true, allowParallelBatches: false },
  C: { planningPass: true, maxFocusFiles: 8, preferTargetedDiff: false, allowParallelBatches: false },
  D: { planningPass: true, maxFocusFiles: 16, preferTargetedDiff: false, allowParallelBatches: true },
  E: { planningPass: true, maxFocusFiles: 24, preferTargetedDiff: false, allowParallelBatches: true },
  F: { planningPass: false, maxFocusFiles: 8, preferTargetedDiff: true, allowParallelBatches: false },
};

/**
 * Severity order used to combine matched signals. F (repair) is deliberately
 * above C: a debugging request that names a page is still a debugging request.
 * E (backend) is above everything because it requires a plan.
 */
const CLASS_RANK: Record<TaskComplexityClass, number> = {
  A: 0,
  B: 1,
  C: 2,
  F: 2.5,
  D: 3,
  E: 4,
};

interface SignalLexicon {
  /** Whole-token matches (tokenized with Unicode letter/number classes). */
  readonly tokens?: readonly string[];
  /** Consecutive-token sequences, in any language with word spacing. */
  readonly phrases?: readonly string[];
  /** Raw substring matches for scripts written without spaces (CJK). */
  readonly substrings?: readonly string[];
}

/**
 * Latin diacritics only. Devanagari vowel signs live outside U+0300–U+036F and
 * must be preserved, otherwise Hindi words would be corrupted.
 */
const LATIN_COMBINING_MARKS = /[\u0300-\u036F]/g;
/**
 * ⚠️ Combining marks (\p{M}) must be kept INSIDE a token: Devanagari vowel
 * signs are marks, not letters, so splitting on letters+numbers alone would
 * tear "लॉगिन" into "ल", "ग", "न" and no Hindi lexicon entry could match.
 */
const TOKEN_SEPARATOR = /[^\p{L}\p{M}\p{N}]+/u;

function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(LATIN_COMBINING_MARKS, "")
    .normalize("NFC");
}

function tokenize(normalized: string): string[] {
  return normalized.split(TOKEN_SEPARATOR).filter(Boolean);
}

function containsSequence(tokens: readonly string[], parts: readonly string[]): boolean {
  if (parts.length === 0 || parts.length > tokens.length) return false;
  outer: for (let i = 0; i <= tokens.length - parts.length; i += 1) {
    for (let j = 0; j < parts.length; j += 1) {
      if (tokens[i + j] !== parts[j]) continue outer;
    }
    return true;
  }
  return false;
}

function matchLexicon(
  tokens: readonly string[],
  normalized: string,
  lexicon: SignalLexicon,
): string | null {
  for (const phrase of lexicon.phrases ?? []) {
    const parts = normalizeText(phrase).split(/\s+/).filter(Boolean);
    if (containsSequence(tokens, parts)) return phrase;
  }
  for (const token of lexicon.tokens ?? []) {
    if (tokens.includes(normalizeText(token))) return token;
  }
  for (const substring of lexicon.substrings ?? []) {
    if (normalized.includes(normalizeText(substring))) return substring;
  }
  return null;
}

const CONVERSATIONAL: SignalLexicon = {
  tokens: [
    "hi", "hii", "hello", "helo", "hey", "yo", "thanks", "thx",
    "namaste", "namaskar", "hola", "gracias", "bonjour", "merci", "salut",
    "hallo", "danke", "ciao", "grazie",
    "नमस्ते", "नमस्कार", "धन्यवाद", "शुक्रिया",
  ],
  phrases: [
    "thank you", "what is mavly", "who are you", "what can you do",
    "que es mavly", "quien eres", "qu est ce que mavly", "was ist mavly",
    "mavly kya hai",
  ],
  substrings: ["你好", "谢谢", "こんにちは", "ありがとう"],
};

/**
 * A greeting is only conversational when the prompt carries no work signal AND
 * is short. This bound is what stops "thanks — now make the hero bigger" from
 * being treated as chat.
 */
const MAX_CONVERSATIONAL_TOKENS = 8;

const DEBUG: SignalLexicon = {
  tokens: [
    "debug", "debugging", "error", "errors", "bug", "bugs", "broken", "crash",
    "crashes", "crashed", "regression", "failure", "failures",
    "errores", "falla", "fallas", "roto", "rota",
    "erreur", "erreurs", "fehler", "kaputt",
    "एरर", "त्रुटि", "गड़बड़", "बग", "क्रैश",
  ],
  phrases: [
    "not working", "does not work", "doesn t work", "stopped working",
    "fix the build", "build failed", "build fail", "build error", "build errors",
    "type error", "typescript error", "runtime error",
    "no funciona", "deja de funcionar", "no fonctionne pas", "ne fonctionne pas",
    "funktioniert nicht",
    "काम नहीं कर", "काम नहीं कर रहा", "बिल्ड फेल", "एरर आ",
    "error aa raha", "kaam nahi kar", "kaam nahi kar raha", "crash ho raha",
    "fail ho raha", "fail ho gaya",
  ],
  substrings: ["错误", "錯誤", "报错", "崩了"],
};

const SMALL_EDIT_VERBS: SignalLexicon = {
  tokens: [
    "change", "changes", "fix", "fixes", "tweak", "tweaks", "update", "updates",
    "make", "set", "adjust", "adjusts", "replace", "replaces", "remove", "removes",
    "rename", "renames",
    "cambiar", "cambia", "arreglar", "arregla", "actualizar", "actualiza",
    "modificar", "modifica", "reemplazar", "reemplaza", "eliminar", "elimina",
    "renombrar", "renombra",
    "modifier", "changer", "corriger", "remplacer", "supprimer", "renommer",
    "andern", "aendern",
    "badlo", "badal", "badalna", "badaldo", "karo", "kar", "theek", "hatao", "hata",
    "बदलो", "बदल", "बदलें", "करो", "कर", "ठीक", "अपडेट", "हटाओ",
  ],
};

const SMALL_EDIT_PROPERTIES: SignalLexicon = {
  tokens: [
    "color", "colors", "colour", "colours", "button", "buttons",
    "heading", "headings", "title", "titles", "text", "label", "labels",
    "font", "fonts", "padding", "margin", "margins", "spacing", "border", "borders",
    "icon", "icons", "link", "links", "copy", "word", "wording", "background",
    "hover", "shadow", "radius", "size", "alignment", "align", "stylesheet", "css",
    "logo", "logos", "hero", "header", "footer", "nav", "navbar", "navigation",
    "sidebar", "menu", "banner", "card", "cards", "section", "sections",
    "rang", "rangeen",
    "रंग", "रंगों", "बटन", "शीर्षक", "टेक्स्ट", "फॉन्ट", "फ़ॉन्ट", "मार्जिन",
    "स्पेसिंग", "बॉर्डर", "आइकन", "लिंक", "नाम",
    "boton", "botones", "titulo", "titulos", "texto", "etiqueta", "fuente",
    "margen", "espaciado", "borde", "icono", "enlace", "nombre",
    "couleur", "couleurs", "bouton", "boutons", "titre", "texte", "police",
    "marge", "bordure", "icone", "lien",
    "farbe", "farben", "knopf", "schaltflache", "titel", "schrift", "rand", "symbol",
  ],
};

const FULL_STACK: SignalLexicon = {
  tokens: [
    "fullstack", "backend", "database", "databases", "db", "sql", "postgres",
    "postgresql", "mysql", "supabase", "authentication", "auth", "signup",
    "session", "sessions", "api", "apis", "payment", "payments", "persist",
    "persistence", "sqlite", "mongodb",
    "autenticacion", "sesion", "sesiones", "persistencia",
    "pago", "pagos", "registro",
    "donnees", "authentification", "paiement", "paiements", "inscription",
    "datenbank", "daten", "authentifizierung", "benutzerkonten", "zahlung", "zahlungen",
    "डेटाबेस", "डेटा", "ऑथेंटिकेशन", "साइनअप", "बैकएंड", "एपीआई", "भुगतान", "पेमेंट",
  ],
  phrases: [
    "full stack", "user accounts", "user account", "data model", "data models",
    "sign up", "sign in", "log in",
    "base de datos", "modelo de datos", "iniciar sesion", "cuenta de usuario",
    "cuentas de usuario", "base de donnees", "modele de donnees", "compte utilisateur",
    "डेटा मॉडल", "उपयोगकर्ता खाता", "साइन अप", "database chahiye",
  ],
  substrings: ["数据库", "資料庫", "后端", "後端", "登录", "登入", "支付"],
};

const MULTI_PAGE: SignalLexicon = {
  tokens: [
    "website", "websites", "site", "sites", "storefront", "portfolio",
    "restaurant", "blog", "blogs", "multipage",
    "sitio", "sitios", "portafolio", "restaurante", "tienda",
    "portefeuille", "mehrseitig", "webseite",
    "साइट", "वेबसाइट", "पोर्टफोलियो", "रेस्टोरेंट", "ब्लॉग",
  ],
  phrases: [
    "multi page", "multiple pages", "multi pagina", "plusieurs pages",
    "mehrere seiten", "बहु पृष्ठ", "एक से अधिक पेज", "साइट बनाओ", "वेबसाइट बनाओ",
    "website banao", "site banao", "sitio web", "pagina web",
  ],
  substrings: ["网站", "網站", "網頁", "商店", "博客"],
};

/**
 * A single page/route needs an introduction verb near the surface noun. The
 * proximity window (instead of a fixed English word order) is what makes
 * "लॉगिन पेज बनाओ" and "crear una página de inicio" work.
 */
const SINGLE_PAGE_VERBS: SignalLexicon = {
  tokens: [
    "add", "create", "build", "make", "design", "generate", "implement",
    "crear", "crea", "hacer", "haz", "construir", "disenar", "generar",
    "creer", "faire", "construire", "erzeugen", "erstellen", "bauen",
    "banao", "bana", "banado", "banaye", "banaen", "jodo", "jod",
    "बनाओ", "बनाएं", "बनाए", "बना", "डिज़ाइन", "जोड़ो", "जोड़ें",
  ],
};

const SINGLE_PAGE_SURFACES: SignalLexicon = {
  tokens: [
    "page", "pages", "form", "forms", "login", "signin", "contact", "pricing",
    "about", "landing", "dashboard", "profile", "settings", "route", "screen",
    "pagina", "paginas", "contacto", "precios", "acerca", "panel", "perfil",
    "configuracion", "formulario", "accueil", "tarifs", "seite", "kontakt",
    "पेज", "पृष्ठ", "लॉगिन", "संपर्क", "कीमत", "डैशबोर्ड", "प्रोफ़ाइल", "सेटिंग्स", "फ़ॉर्म", "फॉर्म",
  ],
};

const SURFACE_PROXIMITY_TOKENS = 8;

const CAPABILITY_DATABASE: SignalLexicon = {
  tokens: [
    "database", "databases", "db", "sql", "postgres", "postgresql", "mysql",
    "supabase", "sqlite", "mongodb", "schema",
    "datenbank", "donnees", "डेटाबेस", "डेटा",
  ],
  phrases: [
    "base de datos", "base de donnees", "banco de dados", "data model",
    "data storage", "डेटा मॉडल", "database chahiye",
  ],
  substrings: ["数据库", "資料庫"],
};

const CAPABILITY_AUTH: SignalLexicon = {
  tokens: [
    "auth", "authentication", "login", "logout", "signin", "signup", "register",
    "session", "sessions", "oauth", "autenticacion", "authentification",
    "authentifizierung", "connexion", "anmeldung", "ऑथेंटिकेशन", "लॉगिन",
  ],
  phrases: [
    "sign in", "sign up", "log in", "user account", "user accounts",
    "iniciar sesion", "cuenta de usuario", "compte utilisateur", "benutzerkonto",
    "साइन अप", "उपयोगकर्ता खाता",
  ],
  substrings: ["登录", "登入", "注册", "註冊"],
};

const CAPABILITY_PAYMENTS: SignalLexicon = {
  tokens: [
    "payment", "payments", "checkout", "stripe", "razorpay", "paypal", "billing",
    "pago", "pagos", "paiement", "paiements", "zahlung", "zahlungen",
    "भुगतान", "पेमेंट", "चेकआउट",
  ],
  substrings: ["支付", "付款"],
  phrases: [
    "credit card", "tarjeta de credito", "carte de credit", "kreditkarte",
    "checkout flow", "payment gateway",
  ],
};

const CAPABILITY_EXTERNAL: SignalLexicon = {
  tokens: [
    "figma", "github", "gitlab", "slack", "whatsapp", "twilio", "sendgrid",
    "resend", "webhook", "webhooks", "zapier", "airtable", "notion", "openai",
    "anthropic", "integration", "integrations", "integracion",
  ],
  phrases: ["api integration", "third party", "external api"],
};

const CAPABILITY_IMAGERY: SignalLexicon = {
  tokens: [
    "image", "images", "photo", "photos", "logo", "logos", "gallery", "galleries",
    "illustration", "illustrations",
    "imagen", "imagenes", "foto", "fotos", "galeria", "galerie", "bild", "bilder",
    "चित्र", "फोटो", "छवि",
  ],
  phrases: ["hero image", "hero images", "product photos"],
};

const CAPABILITY_THREE_D: SignalLexicon = {
  tokens: ["3d", "webgl", "threejs", "immersive", "vr"],
  phrases: ["three js", "3 d", "virtual reality", "augmented reality"],
};

/**
 * A surface noun near an introduction verb. Both directions are searched, so
 * verb-final languages (Hindi/Hinglish) and verb-initial languages (English/
 * Spanish) classify the same way.
 */
function matchSurfaceNearVerb(tokens: readonly string[]): string | null {
  const verbs = new Set((SINGLE_PAGE_VERBS.tokens ?? []).map(normalizeText));
  const surfaces = new Set((SINGLE_PAGE_SURFACES.tokens ?? []).map(normalizeText));
  for (let i = 0; i < tokens.length; i += 1) {
    if (!verbs.has(tokens[i])) continue;
    const from = Math.max(0, i - SURFACE_PROXIMITY_TOKENS);
    const to = Math.min(tokens.length - 1, i + SURFACE_PROXIMITY_TOKENS);
    for (let j = from; j <= to; j += 1) {
      if (surfaces.has(tokens[j])) return `${tokens[i]} ${tokens[j]}`;
    }
  }
  return null;
}

interface MatchedSignal {
  class: TaskComplexityClass;
  reason: string;
}

function buildTaskComplexity(
  classification: TaskComplexityClass,
  reasons: string[],
  confidence: number,
): TaskComplexity {
  return {
    class: classification,
    confidence,
    reasons,
    guidance: { ...CLASS_GUIDANCE[classification] },
  };
}

export function classifyTaskComplexity(input: TaskComplexityInput): TaskComplexity {
  const prompt = input.prompt.trim();
  const normalized = normalizeText(prompt);
  const tokens = tokenize(normalized);

  /** An explicit action already decided by the intelligence layer wins. */
  if (input.action === "CHAT" || input.action === "CLARIFY") {
    return buildTaskComplexity("A", ["conversational action"], 0.8);
  }

  const matches: MatchedSignal[] = [];

  const debug = matchLexicon(tokens, normalized, DEBUG);
  if (debug) {
    matches.push({ class: "F", reason: `debugging signal (${debug})` });
  }

  /**
   * A small edit is only a signal on an existing project: there is nothing
   * "targeted" to edit in a brand-new project.
   */
  if (input.hasProject) {
    const verb = matchLexicon(tokens, normalized, SMALL_EDIT_VERBS);
    const property = matchLexicon(tokens, normalized, SMALL_EDIT_PROPERTIES);
    if (verb && property) {
      matches.push({
        class: "B",
        reason: `small targeted modification (${verb} ${property})`,
      });
    }
  }

  const fullStack = matchLexicon(tokens, normalized, FULL_STACK);
  if (fullStack) {
    matches.push({
      class: "E",
      reason: `backend/auth/data requirement (${fullStack})`,
    });
  }

  const multiPage = matchLexicon(tokens, normalized, MULTI_PAGE);
  if (multiPage) {
    matches.push({
      class: "D",
      reason: `multi-page or multi-feature requirement (${multiPage})`,
    });
  }

  const singlePage = matchSurfaceNearVerb(tokens);
  if (singlePage) {
    matches.push({ class: "C", reason: `single-page implementation (${singlePage})` });
  }

  if (matches.length > 0) {
    /**
     * ⚠️ Combine by SEVERITY. A backend requirement widens a small edit; a
     * debugging signal outranks a page mention; a multi-page site outranks a
     * single page. First-match ordering was the under-scoping defect.
     */
    const ordered = [...matches].sort(
      (a, b) => CLASS_RANK[b.class] - CLASS_RANK[a.class],
    );
    const winner = ordered[0];
    return buildTaskComplexity(
      winner.class,
      ordered.map((match) => match.reason),
      0.8,
    );
  }

  const conversational = matchLexicon(tokens, normalized, CONVERSATIONAL);
  if (conversational && tokens.length <= MAX_CONVERSATIONAL_TOKENS) {
    return buildTaskComplexity("A", ["conversational prompt"], 0.7);
  }

  /**
   * No signal in any supported language. Stay conservative: a new project is
   * planned at multi-page depth, an existing one at targeted-edit depth, and the
   * LOW confidence is what makes the guidance tell the planner the language was
   * not recognised. Never silently shrink an unknown request.
   */
  return buildTaskComplexity(
    input.hasProject ? "B" : "D",
    [input.hasProject ? "unclassified existing-project request" : "unclassified new project"],
    0.45,
  );
}

function intentComplexity(taskClass: TaskComplexityClass): GenerationIntent["complexity"] {
  if (taskClass === "A" || taskClass === "B") return "simple";
  if (taskClass === "C" || taskClass === "F") return "standard";
  return "complex";
}

/**
 * Project the single classification into the structured intent the rest of the
 * platform can record and reason about. Additive metadata only: no prompt,
 * pipeline, credit, provider or scope decision changes here.
 */
export function deriveGenerationIntent(
  input: GenerationIntentInput,
  complexity: TaskComplexity,
): GenerationIntent {
  const normalized = normalizeText(input.prompt.trim());
  const tokens = tokenize(normalized);

  const database = Boolean(matchLexicon(tokens, normalized, CAPABILITY_DATABASE));
  const auth = Boolean(matchLexicon(tokens, normalized, CAPABILITY_AUTH));
  const payments = Boolean(matchLexicon(tokens, normalized, CAPABILITY_PAYMENTS));
  const external = Boolean(matchLexicon(tokens, normalized, CAPABILITY_EXTERNAL));
  const imagery = Boolean(matchLexicon(tokens, normalized, CAPABILITY_IMAGERY));
  const threeD =
    input.mode === "3d" || Boolean(matchLexicon(tokens, normalized, CAPABILITY_THREE_D));
  const multiPage = Boolean(matchLexicon(tokens, normalized, MULTI_PAGE));

  const capabilities: GenerationCapability[] = [];
  if (database) capabilities.push("database");
  if (auth) capabilities.push("authentication");
  if (payments) capabilities.push("payments");
  if (external) capabilities.push("external_integrations");
  if (imagery) capabilities.push("imagery");
  if (threeD) capabilities.push("three_d");
  if (multiPage) capabilities.push("multi_page");
  if (complexity.class === "F") capabilities.push("debugging");

  const projectType: GenerationIntent["projectType"] =
    input.projectType === "android"
      ? "android"
      : database || auth || payments || external
        ? "webapp"
        : "website";

  const mode: GenerationIntent["mode"] =
    complexity.class === "A" ? "conversation" : input.hasProject ? "modify" : "create";

  return {
    projectType,
    complexity: intentComplexity(complexity.class),
    taskClass: complexity.class,
    mode,
    capabilities,
    requiresDatabase: database,
    requiresAuth: auth,
    requiresPayments: payments,
    requiresExternalIntegrations: external,
    confidence: complexity.confidence,
    reasons: [...complexity.reasons],
  };
}
