/**
 * ═══ WEBSITE CHANGE CLASSIFICATION AND SCOPE ENFORCEMENT ════════════════════
 *
 * The model chooses WHAT to build. This module decides whether the plan is
 * allowed to leave the project's approved scope. It is the backend-level guard,
 * not a prompt suggestion:
 *
 *   · `.mavly/**` is server-owned and can never be written or deleted by a model;
 *   · a simple edit cannot rewrite half the project;
 *   · a deletion must be requested, not incidental;
 *   · core entry points, API routes and auth/session code are protected from a
 *     silent removal;
 *   · a genuinely broad change needs the user to ask for it.
 *
 * It is PURE and has no Supabase/provider import, so it can run before anything
 * is persisted and a unit test can prove it without a database.
 *
 * ⚠️ Android generation does not use this module. Its source contract and path
 * policy are separate and must stay unchanged.
 *
 * ═══ MULTILINGUAL, WITHOUT WEAKENING AUTHORIZATION ═════════════════════════
 *
 * Vocabulary is token/phrase based and shared with the generation intent
 * classifier's normalization policy (`src/lib/text/multilingual.ts`): Unicode
 * NFKC, Latin-diacritic folding only, and Indic marks kept inside a token.
 * English, Hindi, Hinglish, Spanish, French and German scope vocabulary is
 * recognized; an unsupported language still falls back to a conservative
 * component/low-confidence decision, never to `visual` and never to an
 * authorization.
 *
 * ⚠️ UNDERSTANDING A REQUEST IS NOT AUTHORIZING IT. A translated "redesign"
 * classifies a broad *intent*, but broad FILE permission still comes only from
 * an explicit authorization phrase (in any supported language). A feature noun
 * is still a size only when the request introduces it.
 */

import { isAgentControlPath } from "./rules";
import {
  containsTerm,
  normalizeMultilingualText,
  tokenizeMultilingualText,
} from "@/lib/text/multilingual";

export type ChangeClass = "simple" | "medium" | "major";

/**
 * ═══ WHAT KIND OF CHANGE WAS ASKED FOR ═════════════════════════════════════
 *
 * `ChangeClass` is the coarse vocabulary the prompts, the work log and the scope
 * caps already share. `ChangeScope` is the smaller-grained answer the editing
 * engine needs:
 *
 *   visual     — copy, colour, spacing, typography, one small style fix;
 *   component  — one component or section added or reworked;
 *   multi_file — a change that only works if several files move together
 *                (a page plus its navigation, an API contract plus its caller,
 *                a shared component plus its dependent pages);
 *   full       — a new project, or a genuinely broad restructure.
 *
 * ⚠️ IT IS DERIVED FROM THE REQUEST, NOT FROM THE PROJECT'S SIZE. A mature
 * 40-file project must still be able to change one button; file count alone used
 * to force every edit of a large project into a full-project change.
 *
 * ⚠️ GENERATION COMPLEXITY IS NOT FILE SCOPE. A full-stack capability request
 * can still be a narrow UI edit; `classifyChangeScope` therefore keeps evaluating
 * the requested modification and is never derived from the A–F task class.
 */
export type ChangeScope = "visual" | "component" | "multi_file" | "full";

export interface ChangeClassificationInput {
  mode: "create" | "update";
  prompt: string;
  /**
   * Files outside `.mavly` that the project already has. It is reported for
   * diagnostics and is deliberately NOT a classification input: it cannot make a
   * small edit large.
   */
  existingFileCount: number;
}

export interface ChangeScopeClassification {
  scope: ChangeScope;
  changeClass: ChangeClass;
  /**
   * How sure the deterministic classifier is. `low` means the request named no
   * recognisable target at all, so the caller must BROADEN its file selection
   * rather than act on a narrow guess.
   */
  confidence: "high" | "low";
  /** One human-readable sentence: why this scope was chosen. */
  reason: string;
  /** Deterministic reasons, so a classification can be explained and tested. */
  signals: string[];
}

/**
 * ═══ SCOPE VOCABULARY ════════════════════════════════════════════════════════
 *
 * ⚠️ A FEATURE WORD IS NOT A SIZE. "change the login button color" used to match
 * `login` in the old MAJOR_TERMS list and become a FULL PROJECT generation: one
 * button, eighty files of scope. Feature nouns are now their own list and only
 * mean "large" when the request INTRODUCES them ("add login"), which is when the
 * work really is broad (routes, session handling, a data model).
 *
 * Terms are whole-word or consecutive-word matches, so "auth" never matches
 * "author" and a translated term never matches a substring of an unrelated word.
 */

/** Replacing the project's structure, when it targets the project rather than one element. */
const RESTRUCTURE_TERMS = [
  "redesign",
  "rebrand",
  "overhaul",
  "rewrite",
  "re-architect",
  "rearchitect",
  "restructure",
  "migrate",
  "migration",
  "new architecture",
  "from scratch",
  "start over",
  "rebuild",
  // Hinglish / Romanized Hindi
  "naya design",
  "naya structure",
  "naya architecture",
  "phir se banao",
  "dobara banao",
  "poora badal",
  "puri tarah badal",
  "redesign karo",
  // Hindi (Devanagari)
  "नया डिज़ाइन",
  "नया स्ट्रक्चर",
  "नया ढांचा",
  "नया आर्किटेक्चर",
  "फिर से बनाओ",
  "दोबारा बनाओ",
  "पूरा बदल",
  "पूरी तरह बदल",
  "रेडिज़ाइन",
  "माइग्रेट",
  // Spanish
  "rediseñar",
  "rediseño",
  "rediseña",
  "reconstruir",
  "reconstruye",
  "rehacer",
  "rehaz",
  "desde cero",
  "nueva arquitectura",
  "migrar",
  "migracion",
  "reestructurar",
  "renovar por completo",
  // French (infinitives and the common imperative forms)
  "refonte",
  "refaire",
  "refais",
  "refaites",
  "reconstruire",
  "reconstruis",
  "reconstruisez",
  "repenser",
  "repense",
  "repensez",
  "depuis zero",
  "nouvelle architecture",
  "migrer",
  "migration",
  "restructurer",
  // German
  "neugestalten",
  "neu gestalten",
  "neu bauen",
  "umbauen",
  "umbau",
  "von grund auf",
  "neue architektur",
  "migrieren",
  "umstrukturieren",
  "uberarbeiten",
  "website neu",
  "anwendung um",
] as const;

/** Feature nouns: broad only when introduced, never as a passing mention. */
const FEATURE_TERMS = [
  "authentication",
  "auth",
  "login",
  "log in",
  "signup",
  "sign up",
  "register",
  "oauth",
  "database",
  "postgres",
  "supabase",
  "payment",
  "razorpay",
  "stripe",
  "checkout",
  "admin dashboard",
  "roles",
  "permissions",
  "multi-tenant",
  "multi tenant",
  // Hindi (Devanagari)
  "ऑथेंटिकेशन",
  "लॉगिन",
  "साइन अप",
  "डेटाबेस",
  "भुगतान",
  "पेमेंट",
  "एडमिन डैशबोर्ड",
  "रोल्स",
  "अनुमतियाँ",
  // Spanish
  "autenticacion",
  "inicio de sesion",
  "base de datos",
  "registro",
  "pago",
  "pagos",
  "panel de administracion",
  "roles",
  "permisos",
  // French
  "authentification",
  "connexion",
  "base de donnees",
  "inscription",
  "paiement",
  "paiements",
  "panneau d administration",
  "roles",
  "permissions",
  // German
  "authentifizierung",
  "anmeldung",
  "datenbank",
  "registrierung",
  "zahlung",
  "zahlungen",
  "rollen",
  "berechtigungen",
] as const;

/** Verbs that turn a feature noun into a feature-sized change. */
const INTRODUCTION_TERMS = [
  "add",
  "adds",
  "adding",
  "create",
  "creates",
  "creating",
  "introduce",
  "introducing",
  "implement",
  "implementing",
  "integrate",
  "integrating",
  "set up",
  "setup",
  "enable",
  "enabling",
  "connect",
  "connecting",
  "wire",
  "wiring",
  "hook up",
  "support",
  "build",
  "building",
  "jodo",
  "jod",
  "banao",
  "bana do",
  "lagao",
  // Hindi (Devanagari)
  "बनाओ",
  "बनाएं",
  "जोड़ो",
  "जोड़ें",
  "लगाओ",
  "सेट करो",
  "इंप्लीमेंट",
  "इंटीग्रेट",
  "चालू करो",
  // Spanish
  "agrega",
  "agregar",
  "anade",
  "anadir",
  "crea",
  "crear",
  "configura",
  "configurar",
  "implementa",
  "implementar",
  "integra",
  "integrar",
  "conecta",
  "conectar",
  "habilita",
  "habilitar",
  // French
  "ajoute",
  "ajouter",
  "cree",
  "creer",
  "configure",
  "configurer",
  "mets en place",
  "implemente",
  "implementer",
  "integre",
  "integrer",
  "connecte",
  "connecter",
  "activez",
  "activer",
  // German ("füge … hinzu" is split by the object, so the verb token matters)
  "fuge",
  "fugen",
  "hinzufugen",
  "erstelle",
  "erstellen",
  "konfiguriere",
  "konfigurieren",
  "implementiere",
  "implementieren",
  "integriere",
  "integrieren",
  "verbinde",
  "verbinden",
  "aktiviere",
  "aktivieren",
] as const;

/** A restructure of the whole product rather than of one element. */
const BROAD_TARGET_TERMS = [
  "site",
  "website",
  "app",
  "application",
  "project",
  "everything",
  "codebase",
  "product",
  "entire",
  "whole",
  "poora",
  "poori",
  "sabhi",
  // Hindi (Devanagari)
  "साइट",
  "वेबसाइट",
  "ऐप",
  "एप्लिकेशन",
  "प्रोजेक्ट",
  "सब कुछ",
  "पूरा",
  "पूरी",
  "सभी",
  // Spanish
  "sitio",
  "sitio web",
  "aplicacion",
  "proyecto",
  "entero",
  "entera",
  /**
   * ⚠️ "todo"/"todos" are ordinary English words in this product (a to-do app),
   * so they are deliberately NOT broad-target terms. Spanish "todo el sitio" is
   * still broad through "sitio".
   */
  // French
  "site",
  "site web",
  "application",
  "projet",
  "tout",
  "toute",
  "tous",
  "toutes",
  "entier",
  "entiere",
  // German
  "webseite",
  "anwendung",
  "projekt",
  "alles",
  "ganze",
  "ganzen",
  "gesamte",
  "gesamten",
] as const;

/** A restructure aimed at a named element is not a project restructure. */
const NARROW_TARGET_TERMS = [
  "hero",
  "header",
  "footer",
  "button",
  "card",
  "nav",
  "navbar",
  "navigation",
  "sidebar",
  "menu",
  "section",
  "page",
  "form",
  "modal",
  "banner",
  "table",
  "list",
  "pricing",
  // Hinglish uses the English element nouns above.
  // Hindi (Devanagari)
  "हीरो",
  "हेडर",
  "फुटर",
  "बटन",
  "कार्ड",
  "नेवबार",
  "नेविगेशन",
  "साइडबार",
  "मेनू",
  "सेक्शन",
  "पेज",
  "पृष्ठ",
  "फ़ॉर्म",
  "फॉर्म",
  "बैनर",
  "टेबल",
  "सूची",
  // Spanish
  "seccion",
  "encabezado",
  "pie de pagina",
  "boton",
  "tarjeta",
  "navegacion",
  "barra lateral",
  "menu",
  "pagina",
  "formulario",
  "modal",
  "banner",
  "tabla",
  "lista",
  "precios",
  // French
  "section",
  "en-tete",
  "pied de page",
  "bouton",
  "carte",
  "navigation",
  "barre laterale",
  "menu",
  "page",
  "formulaire",
  "banniere",
  "tableau",
  "liste",
  "tarifs",
  // German
  "sektion",
  "bereich",
  "kopfbereich",
  "fussbereich",
  "schaltflache",
  "karte",
  "navigation",
  "navigationsleiste",
  "seitenleiste",
  "menu",
  "seite",
  "formular",
  "banner",
  "tabelle",
  "liste",
  "preise",
] as const;

const VISUAL_TERMS = [
  "color",
  "colors",
  "colours",
  "colour",
  "font",
  "fonts",
  "typography",
  "spacing",
  "margin",
  "padding",
  "radius",
  "border",
  "shadow",
  "background",
  "heading",
  "headline",
  "title text",
  "wording",
  "copy",
  "text",
  "label",
  "hover",
  "opacity",
  "alignment",
  "align",
  "stylesheet",
  "css",
  "icon",
  "size",
  "smaller",
  "larger",
  "bigger",
  "rang",
  "rangeen",
  "chhota",
  "chhoti",
  "bada",
  "badi",
  // Hindi (Devanagari)
  "रंग",
  "रंगों",
  "बटन",
  "शीर्षक",
  "फ़ॉन्ट",
  "फॉन्ट",
  "टेक्स्ट",
  "स्पेसिंग",
  "मार्जिन",
  "पैडिंग",
  "बॉर्डर",
  "शैडो",
  "बैकग्राउंड",
  "आइकन",
  "आकार",
  "छोटा",
  "छोटी",
  "बड़ा",
  "बड़ी",
  "संरेखण",
  "लेबल",
  "कॉपी",
  // Spanish
  "color",
  "colores",
  "fuente",
  "tipografia",
  "espacio",
  "espaciado",
  "margen",
  "relleno",
  "borde",
  "sombra",
  "fondo",
  "encabezado",
  "titulo",
  "texto",
  "etiqueta",
  "icono",
  "tamano",
  "mas grande",
  "mas pequeno",
  "alineacion",
  "estilo",
  // French
  "couleur",
  "couleurs",
  "typographie",
  "espacement",
  "marge",
  "remplissage",
  "bordure",
  "ombre",
  "fond",
  "en-tete",
  "titre",
  "texte",
  "etiquette",
  "icone",
  "taille",
  "plus grand",
  "plus petit",
  "alignement",
  // German
  "farbe",
  "farben",
  "schrift",
  "schriftart",
  "typografie",
  "abstand",
  "rand",
  "fullung",
  "rahmen",
  "schatten",
  "hintergrund",
  "uberschrift",
  "titel",
  "beschriftung",
  "grosse",
  "grosser",
  "groesser",
  "kleiner",
  "ausrichtung",
  "stil",
] as const;

/**
 * Whole-surface language: a real change, but not a restructure. "make everything
 * dark mode" is several files, never one component and never a rebuild.
 */
const GLOBAL_SCOPE_TERMS = [
  "everywhere",
  "every page",
  "all pages",
  "all of the pages",
  "whole site",
  "whole app",
  "whole application",
  "whole project",
  "entire site",
  "entire app",
  "entire application",
  "entire project",
  "site wide",
  "sitewide",
  "across the site",
  "across the app",
  "globally",
  "global theme",
  "global style",
  "global styles",
  "global design",
  "global color",
  "global colours",
  "dark mode",
  "light mode",
  "theme",
  "poora",
  "poore",
  "poori",
  "sab kuch",
  "sabhi",
  "har page",
  "sab pages",
  // Hindi (Devanagari)
  "हर पेज",
  "सभी पेज",
  "पूरी साइट",
  "पूरा ऐप",
  "पूरा प्रोजेक्ट",
  "पूरी वेबसाइट",
  "साइटभर",
  "ग्लोबल",
  "डार्क मोड",
  "लाइट मोड",
  "थीम",
  "सब कुछ",
  "सभी",
  // Spanish
  "en todas partes",
  "todas las paginas",
  "todo el sitio",
  "toda la aplicacion",
  "todo el proyecto",
  "tema global",
  "modo oscuro",
  "modo claro",
  "tema",
  // French
  "partout",
  "toutes les pages",
  "tout le site",
  "toute l application",
  "tout le projet",
  "theme global",
  "mode sombre",
  "mode clair",
  "theme",
  // German
  "uberall",
  "alle seiten",
  "jede seite",
  "gesamte website",
  "gesamte anwendung",
  "gesamtes projekt",
  "globales theme",
  "dunkelmodus",
  "hellmodus",
  "theme",
] as const;

/** Hindi/Hinglish equivalents of the same structural signals, matched as whole phrases. */
const STRUCTURAL_TERMS = [
  "section",
  "sections",
  "navigation",
  "navbar",
  "new page",
  "add a page",
  "add page",
  "new section",
  "add a section",
  "add section",
  "new route",
  "add a route",
  "new api",
  "endpoint",
  "backend",
  "component",
  "dashboard",
  "filter",
  "search",
  "cart",
  "upload",
  "integration",
  "localization",
  "internationalization",
  "animation",
  "responsive",
  // Hinglish / Romanized Hindi. The generic "section"/"component"/"endpoint"
  // terms above already match these sentences; only phrases without a generic
  // equivalent are listed again, so one occurrence cannot count twice.
  "naya page",
  "nayi page",
  "naya hissa",
  "naya panna",
  // Hindi (Devanagari)
  "सेक्शन",
  "नेविगेशन",
  "नेवबार",
  "नया पेज",
  "नई पेज",
  "नया हिस्सा",
  "नया पन्ना",
  "कंपोनेंट",
  "डैशबोर्ड",
  "एंडपॉइंट",
  "बैकएंड",
  "एपीआई",
  "रिस्पॉन्सिव",
  "एनिमेशन",
  "अपलोड",
  "सर्च",
  "फ़िल्टर",
  "कार्ट",
  "इंटीग्रेशन",
  // Spanish
  "seccion",
  "componente",
  "navegacion",
  "barra de navegacion",
  "punto de acceso",
  "responsivo",
  "animacion",
  "subir",
  "buscar",
  "filtro",
  "carrito",
  "integracion",
  "nueva pagina",
  "ruta nueva",
  // French
  "section",
  "composant",
  "navigation",
  "barre de navigation",
  "tableau de bord",
  "point de terminaison",
  "responsive",
  "animation",
  "televerser",
  "rechercher",
  "filtre",
  "panier",
  "integration",
  "nouvelle page",
  "nouvelle route",
  // German. "menu" is intentionally not duplicated here: it is already a narrow
  // English term, and adding a localized duplicate would change English results.
  "sektion",
  "komponente",
  "navigation",
  "navigationsleiste",
  "dashboard",
  "endpunkt",
  "backend",
  "responsiv",
  "animation",
  "hochladen",
  "suche",
  "filter",
  "warenkorb",
  "integration",
  "neue seite",
  "neue route",
] as const;

/**
 * ⚠️ AUTHORIZATION IS EXPLICIT PERMISSION, NOT AN ACTION WORD AND NOT A
 * TRANSLATION OF ONE. "Redesign the hero" is a real request (and classifies as a
 * major change), but it does not authorize deleting unrelated files. Only
 * sentences that grant broad latitude ("authorize", "full refactor", "across the
 * whole project", or an explicit equivalent in a supported language) do.
 *
 * Patterns run against normalized text, so Latin accents are already folded.
 */
const AUTHORIZATION_PATTERNS: readonly RegExp[] = [
  /(?:^|[^a-z])(?:i\s+)?authori[sz]e/,
  /approved\s+to/,
  /you\s+may\s+(?:change|edit|modify|refactor|replace)/,
  /feel\s+free\s+to/,
  /across\s+the\s+(?:whole|entire)\s+project/,
  /full\s+refactor/,
  /refactor\s+the\s+(?:project|codebase)/,
  /go\s+ahead\s+and\s+(?:change|refactor|rewrite)/,
  // Spanish
  /(?:puedes|puede|podemos)\s+(?:cambiar|modificar|editar|rehacer)\s+(?:lo\s+)?todo/,
  /tienes\s+permiso|tiene\s+permiso/,
  /autorizo|autorizado\s+para/,
  /cambia\s+lo\s+que\s+(?:sea|haga\s+falta)/,
  /(?:todo\s+el\s+proyecto|toda\s+la\s+aplicacion)\s+esta\s+autorizad/,
  // French
  /(?:tu|vous)\s+(?:peux|pouvez)\s+tout\s+(?:changer|modifier|refaire)/,
  /j\s+autorise|autorise\s+pour/,
  /(?:tu\s+as|vous\s+avez)\s+la\s+permission/,
  /change\s+ce\s+qui\s+est\s+necessaire/,
  /refonte\s+complete\s+autorisee/,
  // German
  /(?:du|sie)\s+(?:darfst|durfen)\s+alles\s+(?:andern|umbauen|umandern)/,
  /ich\s+autorisiere/,
  /(?:du\s+hast|sie\s+haben)\s+die\s+erlaubnis/,
  /andere\s+was\s+notig\s+ist/,
  // Hindi (Devanagari)
  /बदल\s+सकते\s+हैं|बदल\s+सकते\s+हो/,
  /अनुमति\s+है|छूट\s+है|पूरा\s+अधिकार/,
  /सब\s+कुछ\s+बदल/,
  // Hinglish
  /(?:aap|tum)\s+sab\s+kuch\s+badal\s+sakte/,
  /(?:aapko|tumhe|mujhe)\s+(?:poori\s+chhoot|permission|ijazat)\s+hai/,
  /(?:sab\s+kuch|poora\s+project)\s+badal\s+(?:do|sakte)/,
  /authori[sz]e\s+karta\s+hoon/,
];

/**
 * A request that joins two edits ("add a page and update the navigation") can only
 * be satisfied by several coordinated files. Paired with a structural term it is
 * the difference between a component change and a multi-file change.
 */
const COORDINATED_EDIT_TERMS = [
  "and",
  "also",
  "plus",
  "then",
  "as well",
  "together",
  "aur",
  "bhi",
  "y",
  "tambien",
  "et",
  "aussi",
  "und",
  "auch",
  "sowie",
  "और",
  "भी",
] as const;

const DELETION_TERMS = [
  "delete",
  "remove",
  "drop",
  "rename",
  "replace",
  "clean up",
  "cleanup",
  "no longer need",
  "no longer want",
  "no longer use",
  "get rid of",
  // Hinglish / Romanized Hindi
  "hatao",
  "hata",
  "hata do",
  "mitao",
  "naam badlo",
  // Hindi (Devanagari)
  "हटाओ",
  "हटाएं",
  "हटा",
  "हटाना",
  "मिटाओ",
  "मिटाएं",
  "मिटाना",
  "नाम बदलो",
  "रिप्लेस",
  // Spanish
  "borrar",
  "borra",
  "eliminar",
  "elimina",
  "quitar",
  "quita",
  "renombrar",
  "renombra",
  "reemplazar",
  "reemplaza",
  "sustituir",
  // French
  "supprimer",
  "supprime",
  "retirer",
  "retire",
  "renommer",
  "renomme",
  "remplacer",
  "remplace",
  // German
  "loschen",
  "losche",
  "entfernen",
  "entferne",
  "umbenennen",
  "ersetzen",
  "ersetze",
] as const;

/**
 * Infrastructure terms that make a protected file a legitimate target of a
 * simple edit. ⚠️ These do NOT grant permission by themselves: a `visual` change
 * is refused a protected file regardless of this list, and `.mavly/**` is never
 * writable. They are translations of the same technical concepts the English
 * list already covered, not new permissions.
 */
const API_TERMS = [
  "api",
  "route",
  "endpoint",
  "server",
  "backend",
  "auth",
  "login",
  "logout",
  "session",
  "database",
  "data",
  "save",
  "saved",
  "submit",
  "form",
  "email",
  "payment",
  "checkout",
  "order",
  "upload",
  // Spanish
  "servidor",
  "autenticacion",
  "inicio de sesion",
  "sesion",
  "base de datos",
  "datos",
  "guardar",
  "enviar",
  "formulario",
  "correo",
  "pago",
  "pedido",
  "subir",
  "ruta",
  "punto de acceso",
  // French
  "serveur",
  "authentification",
  "connexion",
  "base de donnees",
  "donnees",
  "enregistrer",
  "envoyer",
  "formulaire",
  "courriel",
  "paiement",
  "commande",
  "televerser",
  "point de terminaison",
  // German
  "server",
  "authentifizierung",
  "anmeldung",
  "sitzung",
  "datenbank",
  "daten",
  "speichern",
  "senden",
  "formular",
  "zahlung",
  "bestellung",
  "hochladen",
  "endpunkt",
  // Hindi (Devanagari)
  "एपीआई",
  "रूट",
  "एंडपॉइंट",
  "सर्वर",
  "ऑथेंटिकेशन",
  "लॉगिन",
  "सत्र",
  "डेटाबेस",
  "डेटा",
  "सहेजें",
  "सबमिट",
  "फ़ॉर्म",
  "ईमेल",
  "भुगतान",
  "ऑर्डर",
  "अपलोड",
] as const;

const ENGINE_TERMS = [
  "package",
  "dependency",
  "dependencies",
  "install",
  "library",
  "npm",
  "font",
  "animation",
  "chart",
  "icon",
  // Spanish
  "paquete",
  "dependencia",
  "dependencias",
  "instalar",
  "biblioteca",
  "fuente",
  "animacion",
  "grafico",
  "icono",
  // French
  "paquet",
  "dependance",
  "dependances",
  "bibliotheque",
  "graphique",
  "icone",
  // German
  "paket",
  "abhangigkeit",
  "abhangigkeiten",
  "installieren",
  "bibliothek",
  "schrift",
  "diagramm",
  // Hindi (Devanagari)
  "पैकेज",
  "निर्भरता",
  "निर्भरताएँ",
  "इंस्टॉल",
  "लाइब्रेरी",
  "फ़ॉन्ट",
  "एनिमेशन",
  "चार्ट",
  "आइकन",
] as const;

/** The user explicitly asked for a broad change. */
export function hasBroadAuthorization(prompt: string): boolean {
  const normalized = normalizeMultilingualText(prompt);
  return AUTHORIZATION_PATTERNS.some((pattern) => pattern.test(normalized));
}

interface PromptSignals {
  normalized: string;
  tokens: readonly string[];
}

function readPromptSignals(prompt: string): PromptSignals {
  const normalized = normalizeMultilingualText(prompt);
  return { normalized, tokens: tokenizeMultilingualText(normalized) };
}

/**
 * Whole-token/phrase matches from a fixed vocabulary, in list order.
 *
 * ⚠️ DE-DUPLICATED BY TERM STRING. The same word can legitimately appear in more
 * than one language block ("section" is English and French), and a duplicate
 * list entry must never count as two independent structural signals.
 */
function matchedTerms(tokens: readonly string[], list: readonly string[]): string[] {
  return [...new Set(list.filter((term) => containsTerm(tokens, term)))];
}

/**
 * Classify the requested change into a scope, its coarse class and the reasons.
 *
 * ⚠️ CONSERVATIVE IN ONE DIRECTION ONLY. An ambiguous update is never `visual`;
 * it becomes `component` (medium). What was removed is the opposite mistake: a
 * short, clearly narrow request in a large project used to become `full` purely
 * because the project had 35 files.
 */
export function classifyChangeScope(
  input: ChangeClassificationInput,
): ChangeScopeClassification {
  if (input.mode === "create") {
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: "A new project is a full generation.",
      signals: ["create"],
    };
  }

  const prompt = input.prompt.trim();

  if (hasBroadAuthorization(prompt)) {
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: "The request explicitly grants broad latitude over the project.",
      signals: ["broad_authorization"],
    };
  }

  const { tokens } = readPromptSignals(prompt);

  /** ① A restructure — but of WHAT? "Redesign the hero" is not a project rebuild. */
  const restructure = matchedTerms(tokens, RESTRUCTURE_TERMS);
  if (restructure.length > 0) {
    const broadTarget = matchedTerms(tokens, BROAD_TARGET_TERMS).length > 0;
    const narrowTarget = matchedTerms(tokens, NARROW_TARGET_TERMS).length > 0;
    if (narrowTarget && !broadTarget) {
      return {
        scope: "multi_file",
        changeClass: "medium",
        confidence: "high",
        reason: `The request reworks a named element ("${restructure[0]}"), which is a coordinated edit rather than a project restructure.`,
        signals: [
          ...restructure.slice(0, 4).map((term) => `restructure_term:${term}`),
          "narrow_target",
        ],
      };
    }
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: `The request restructures the project ("${restructure[0]}").`,
      signals: restructure.slice(0, 4).map((term) => `restructure_term:${term}`),
    };
  }

  /**
   * ② A FEATURE NOUN IS A SIZE ONLY WHEN IT IS INTRODUCED. "Change the login
   * button color" mentions a feature; "add login" builds one. This is also what
   * stops a translated feature mention from escalating into a full change.
   */
  const feature = matchedTerms(tokens, FEATURE_TERMS);
  if (feature.length > 0 && matchedTerms(tokens, INTRODUCTION_TERMS).length > 0) {
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: `The request introduces ${feature[0]}, which needs routes, state and a data contract.`,
      signals: [
        ...feature.slice(0, 3).map((term) => `feature_term:${term}`),
        "feature_introduced",
      ],
    };
  }

  const structural = matchedTerms(tokens, STRUCTURAL_TERMS);
  const visual = matchedTerms(tokens, VISUAL_TERMS);
  const coordinated = matchedTerms(tokens, COORDINATED_EDIT_TERMS).length > 0;
  const wholeSurface = matchedTerms(tokens, GLOBAL_SCOPE_TERMS).length > 0;

  if (structural.length >= 3) {
    return {
      scope: "full",
      changeClass: "major",
      confidence: "high",
      reason: "Several structural parts of the product are involved at once.",
      signals: structural.slice(0, 4).map((term) => `structural_term:${term}`),
    };
  }

  if (structural.length >= 2) {
    return {
      scope: "multi_file",
      changeClass: "medium",
      confidence: "high",
      reason: "Two structural parts move together.",
      signals: structural.slice(0, 4).map((term) => `structural_term:${term}`),
    };
  }

  if (structural.length === 1) {
    return coordinated
      ? {
          scope: "multi_file",
          changeClass: "medium",
          confidence: "high",
          reason: `"${structural[0]}" plus a joined edit needs several coordinated files.`,
          signals: [`structural_term:${structural[0]}`, "coordinated_edit"],
        }
      : {
          scope: "component",
          changeClass: "medium",
          confidence: "high",
          reason: `The request names one structural element ("${structural[0]}").`,
          signals: [`structural_term:${structural[0]}`],
        };
  }

  if (wholeSurface) {
    return {
      scope: "multi_file",
      changeClass: "medium",
      confidence: "high",
      reason: "The request applies the change across the whole surface, which is more than one component but not a restructure.",
      signals: ["whole_surface"],
    };
  }

  if (visual.length > 0) {
    return {
      scope: "visual",
      changeClass: "simple",
      confidence: "high",
      reason: `The request names a visual or content property ("${visual[0]}").`,
      signals: visual.slice(0, 4).map((term) => `visual_term:${term}`),
    };
  }

  /**
   * ⚠️ NO PROMPT-LENGTH RULE, IN EITHER DIRECTION. A long request is not a bigger
   * change and a short one is not necessarily a small one. A request with no
   * recognisable target is COMPONENT with LOW confidence, which the caller
   * answers by broadening its file selection instead of guessing narrowly.
   *
   * This is also the unsupported-language fallback: unknown vocabulary can never
   * become `visual` (no destructive narrowing) and can never become `full`
   * (no accidental broad permission).
   */
  return {
    scope: "component",
    changeClass: "medium",
    confidence: "low",
    reason: "The request names no recognisable visual, structural or whole-surface target, so it is treated as a component-level edit with a deliberately broadened file selection.",
    signals: ["low_confidence"],
  };
}

/**
 * A deterministic classification used by the prompts, the work log and the
 * scope caps. It is conservative: an ambiguous update is `medium`, never
 * `simple`.
 */
export function classifyChange(input: ChangeClassificationInput): ChangeClass {
  return classifyChangeScope(input).changeClass;
}

export interface ScopeViolation {
  code: string;
  path?: string;
  message: string;
}

export interface ScopeValidationInput {
  mode: "create" | "update";
  prompt: string;
  changeClass: ChangeClass;
  /**
   * Optional finer-grained scope. When present it replaces the class-based file
   * ceiling, so a component change in a large project is bounded by the CHANGE
   * rather than by the project's size.
   */
  changeScope?: ChangeScope | null;
  plannedPaths: readonly string[];
  deletedPaths: readonly string[];
  existingPaths: readonly string[];
  /** Entry points that keep the website runnable and previewable. */
  requiredPaths: readonly string[];
}

export type ScopeValidation =
  | { ok: true }
  | { ok: false; violations: ScopeViolation[]; summary: string };

const SIMPLE_MAX_FILES = 8;
const MEDIUM_MAX_FILES = 24;
const BROAD_MAX_FILES = 60;

/** How many paths one change of each scope may touch. */
export const CHANGE_SCOPE_FILE_LIMITS: Record<ChangeScope, number> = {
  visual: SIMPLE_MAX_FILES,
  component: 12,
  multi_file: MEDIUM_MAX_FILES,
  full: 80,
};

function limitsFor(changeClass: ChangeClass, broad: boolean): number {
  if (broad) return BROAD_MAX_FILES;
  if (changeClass === "simple") return SIMPLE_MAX_FILES;
  if (changeClass === "medium") return MEDIUM_MAX_FILES;
  return 80;
}

/** Path segments that identify a file only together with its full path. */
const GENERIC_SEGMENTS = new Set([
  "app",
  "src",
  "lib",
  "pages",
  "page",
  "index",
  "layout",
  "components",
  "component",
  "public",
  "styles",
  "style",
  "api",
  "route",
  "tsx",
  "ts",
  "js",
  "jsx",
  "css",
  "md",
  "html",
]);

/** The prompt names this file specifically enough to authorize deleting it. */
function mentionsPath(prompt: string, path: string): boolean {
  const lower = prompt.toLowerCase();
  const full = path.toLowerCase();
  if (lower.includes(full)) return true;
  const { tokens } = readPromptSignals(prompt);
  const distinctive = path
    .toLowerCase()
    .split("/")
    .map((segment) => segment.replace(/\.[^.]+$/, ""))
    .filter((segment) => segment.length >= 3 && !GENERIC_SEGMENTS.has(segment));
  /**
   * ⚠️ A GENERIC BASENAME IS NOT AUTHORIZATION. "Delete the page" must not
   * authorize removing `app/page.tsx` or every `page.tsx`; a distinctive
   * directory ("about" in app/about/page.tsx, "hero" in components/Hero.tsx) is
   * what identifies one file.
   */
  return distinctive.some((segment) => containsTerm(tokens, segment));
}

function isProtectedFromSilentEdit(path: string): boolean {
  return (
    path === "package.json" ||
    path.startsWith("app/api/") ||
    path.startsWith("src/app/api/") ||
    /(?:^|\/)middleware\.(?:ts|js|tsx|jsx)$/.test(path) ||
    /(?:^|\/)next\.config\.(?:js|cjs|mjs|ts)$/.test(path) ||
    /(?:^|\/)(?:lib|src\/lib)\/(?:auth|supabase|db|database|managed-backend)\//.test(path) ||
    path.startsWith("supabase/")
  );
}

function editAllowedForSimple(path: string, tokens: readonly string[]): boolean {
  if (!isProtectedFromSilentEdit(path)) return true;
  if (path === "package.json") return matchedTerms(tokens, ENGINE_TERMS).length > 0;
  return matchedTerms(tokens, API_TERMS).length > 0;
}

function deletionRequested(tokens: readonly string[], path: string, prompt: string): boolean {
  if (!mentionsPath(prompt, path)) return false;
  return matchedTerms(tokens, DELETION_TERMS).length > 0;
}

/**
 * Validate one planned manifest before anything is written.
 *
 * ⚠️ THIS RUNS BEFORE `onManifest`, SO A REFUSED PLAN LEAVES THE PROJECT
 * UNTOUCHED. The message names the exact reason and tells the user how to
 * authorize the change explicitly.
 */
export function validateWebsiteScope(input: ScopeValidationInput): ScopeValidation {
  const violations: ScopeViolation[] = [];
  const broad = hasBroadAuthorization(input.prompt);
  const { tokens } = readPromptSignals(input.prompt);
  const planned = [...new Set(input.plannedPaths)];
  const deleted = [...new Set(input.deletedPaths)];
  const required = new Set(input.requiredPaths);

  for (const path of planned) {
    if (isAgentControlPath(path)) {
      violations.push({
        code: "control_file_write",
        path,
        message: `${path} is a Mavly control file and cannot be written by an agent.`,
      });
    }
  }

  for (const path of deleted) {
    if (isAgentControlPath(path)) {
      violations.push({
        code: "control_file_delete",
        path,
        message: `${path} is a Mavly control file and cannot be deleted by an agent.`,
      });
      continue;
    }
    if (required.has(path) && !deletionRequested(tokens, path, input.prompt)) {
      violations.push({
        code: "protected_file_delete",
        path,
        message: `${path} is required for the website to run or preview and was not explicitly authorized for deletion.`,
      });
      continue;
    }
    if (
      !broad &&
      !deletionRequested(tokens, path, input.prompt) &&
      (input.changeClass === "simple" || input.changeClass === "medium")
    ) {
      violations.push({
        code: "unrelated_delete",
        path,
        message: `Deleting ${path} was not requested by the user.`,
      });
    }
  }

  if (input.mode === "update" && input.changeClass === "simple" && !broad) {
    for (const path of planned) {
      /**
       * ⚠️ A VISUAL EDIT NEVER REACHES PROTECTED INFRASTRUCTURE. "Change the login
       * button color" matches the word `login`, which used to make an API/auth
       * file an allowed target for a simple change. Visual copy is not
       * authorization to touch authentication, middleware, configuration or the
       * database layer, in any language.
       */
      if (input.changeScope === "visual" && isProtectedFromSilentEdit(path)) {
        violations.push({
          code: "protected_file_edit",
          path,
          message: `${path} is a protected API/auth/configuration file; a visual change must not modify it.`,
        });
        continue;
      }
      if (!editAllowedForSimple(path, tokens)) {
        violations.push({
          code: "protected_file_edit",
          path,
          message: `${path} is a protected API/auth/configuration file; a simple edit must not change it unless the user asks for that change.`,
        });
      }
    }
  }

  const maxFiles = broad
    ? BROAD_MAX_FILES
    : input.changeScope
      ? CHANGE_SCOPE_FILE_LIMITS[input.changeScope]
      : limitsFor(input.changeClass, false);
  if (planned.length + deleted.length > maxFiles) {
    violations.push({
      code: "scope_too_large",
      message: `The plan changes ${planned.length + deleted.length} paths; a ${input.changeClass} change is limited to ${maxFiles}. Ask explicitly if this is intended to be a larger change.`,
    });
  }

  if (violations.length === 0) return { ok: true };

  const summary = violations
    .slice(0, 4)
    .map((violation) => violation.message)
    .join(" ");
  return {
    ok: false,
    violations,
    summary: `${summary} Nothing was changed. If you want this broader change, ask for it explicitly (for example: "authorize a full refactor of ...").`,
  };
}
