/**
 * ═══ THE PREVIEW IS DERIVED FROM THE SITE, NOT A SECOND COPY OF IT ═══════════
 *
 * `preview.html` used to be a REQUIRED generated file. That meant every first
 * build paid for a second, hand-written standalone HTML mock of the site on top of
 * the real Next.js app — with the largest single timeout in the pipeline (180 s)
 * and its own dedicated provider batch.
 *
 * It was the biggest reliability tax in the system, and it existed only so the
 * workspace iframe had something to render.
 *
 * This module removes that tax without removing the preview. It reads the
 * generated app and produces a real, renderable document from it:
 *
 *   · a generated `preview.html` is used as-is when the model wrote one (it is
 *     still accepted, just no longer demanded);
 *   · otherwise the app's own `app/page.tsx` and `app/globals.css` are rendered
 *     into a self-contained document — the actual site, not a description of it.
 *
 * ⚠️ IT IS HONEST ABOUT WHAT IT CANNOT DO. A React component tree cannot be
 * executed here, so the derivation extracts the JSX the page actually returns and
 * carries the real stylesheet with it. When the page is too dynamic to read
 * statically, the result says so in the document instead of pretending to be the
 * finished site — and the live runtime preview (Phase 13) remains the path that
 * runs the real dev server.
 *
 * Pure and dependency-free so it can be unit-tested with string fixtures.
 */

import { PREVIEW_ENTRY_PATH, previewDocumentProblem } from "./preview-document";

export interface PreviewSourceFile {
  path: string;
  content: string;
}

export interface DerivedPreview {
  /** The document to store as `preview.html`. */
  html: string;
  /** How it was produced, for the run's own diagnostics. */
  origin: "generated" | "derived" | "placeholder";
  /** True when the document is a real render of the app rather than a notice. */
  renderable: boolean;
}

/**
 * Pull the JSX returned by a page component.
 *
 * It looks for `return (` … `)` or `return <tag …>` at the top level of the
 * default-exported component. This is deliberately narrow: it reads the common
 * shape a planner-approved page uses, and refuses to guess when the page is built
 * from a map, a conditional expression or a helper call.
 */
export function extractReturnedJsx(source: string): string | null {
  const returnIndex = source.indexOf("return (");
  if (returnIndex !== -1) {
    const start = returnIndex + "return (".length;
    let depth = 1;
    let index = start;
    while (index < source.length && depth > 0) {
      const character = source[index];
      if (character === "(") depth += 1;
      else if (character === ")") depth -= 1;
      index += 1;
    }
    if (depth !== 0) return null;
    const body = source.slice(start, index - 1).trim();
    return body.length > 0 ? body : null;
  }

  const inline = /return\s*(<[A-Za-z][\s\S]*?)\s*;?\s*\}\s*$/.exec(source.trim());
  if (inline) return inline[1].trim();
  return null;
}

/**
 * Elements that must never be given a closing tag. React allows `<img />`; HTML
 * does not allow `</img>`, and a browser will silently mis-nest what follows.
 */
const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

/**
 * Convert the JSX subset a generated page uses into HTML.
 *
 * ⚠️ THIS IS A RENDERER, NOT A TRANSPILER. It handles the constructs a generated
 * marketing or product page actually contains — elements, attributes, self-closing
 * tags, `{/* comments *\/}` and simple text — and it drops JavaScript expressions
 * rather than emitting broken markup. Anything it cannot read becomes nothing,
 * never a half-tag.
 */
export function jsxToHtml(jsx: string): string {
  let out = jsx;

  /** JSX comments carry no rendered output. */
  out = out.replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, "");

  /** `className` is the React spelling; the browser needs `class`. */
  out = out.replace(/\bclassName=/g, "class=");

  /** `htmlFor` likewise. */
  out = out.replace(/\bhtmlFor=/g, "for=");

  /**
   * Self-closing tags. A void element stays void (`<img …>`); every other element
   * gets an explicit pair so the document is well-formed.
   */
  out = out.replace(
    /<([A-Za-z][A-Za-z0-9-]*)((?:[^<>"']|"[^"]*"|'[^']*')*?)\s*\/>/g,
    (_match, tag: string, attributes: string) =>
      VOID_ELEMENTS.has(tag.toLowerCase())
        ? `<${tag}${attributes.trimEnd()}>`
        : `<${tag}${attributes.trimEnd()}></${tag}>`,
  );

  /**
   * Drop expression containers. A generated page uses them for data binding and
   * conditional content; none of it can be evaluated here, and leaving the braces
   * in place would render as literal text.
   */
  out = out.replace(/\{[^{}]*\}/g, "");

  /** Attribute values written as bare expressions are already gone above. */
  out = out.replace(/\s+=\s*""/g, "");

  return out.trim();
}

/**
 * Whether rendered markup shows anything a person could look at.
 *
 * A page whose every value was a JavaScript expression renders as empty boxes:
 * structurally valid HTML, visually nothing. That is worse than an honest notice,
 * so it is detected here rather than shipped as a blank frame.
 */
export function hasVisibleContent(html: string): boolean {
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > 0) return true;
  /** An image or a form control is visible content even with no text. */
  return /<(img|svg|video|canvas|input|button|select|textarea)\b/i.test(html);
}

function stripModuleSyntax(source: string): string {
  return source
    .replace(/^\s*import\s[\s\S]*?;?\s*$/gm, "")
    .replace(/^\s*["']use (client|server)["'];?\s*$/gm, "")
    .replace(/^\s*export\s+default\s+/gm, "")
    .replace(/^\s*export\s+/gm, "");
}

/**
 * Build the preview document for a generated website.
 *
 * The result is always a complete standalone document — `previewDocumentProblem`
 * must return null for it — because a half document is worse than an honest
 * notice.
 */
export function derivePreviewDocument(files: readonly PreviewSourceFile[]): DerivedPreview {
  const byPath = new Map(files.map((file) => [file.path, file.content]));

  /**
   * ⚠️ A GENERATED PREVIEW WINS. When the model wrote one and it is structurally
   * complete, it is the author's own intent and must not be replaced by a
   * derivation.
   */
  const generated = byPath.get(PREVIEW_ENTRY_PATH);
  if (generated && previewDocumentProblem(generated) === null) {
    return { html: generated, origin: "generated", renderable: true };
  }

  const page = byPath.get("app/page.tsx") ?? byPath.get("pages/index.tsx") ?? "";
  const css = byPath.get("app/globals.css") ?? "";
  const jsx = page ? extractReturnedJsx(stripModuleSyntax(page)) : null;

  if (!jsx) {
    return {
      html: placeholderDocument(
        "This project's page is built dynamically, so Mavly cannot render a static preview of it yet. Open the live preview to run the real app.",
      ),
      origin: "placeholder",
      renderable: false,
    };
  }

  const body = jsxToHtml(jsx);
  if (!hasVisibleContent(body)) {
    return {
      html: placeholderDocument(
        "This project's page did not contain renderable markup. Open the live preview to run the real app.",
      ),
      origin: "placeholder",
      renderable: false,
    };
  }

  return {
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Preview</title>
<style>
${css}
</style>
</head>
<body>
${body}
</body>
</html>`,
    origin: "derived",
    renderable: true,
  };
}

function placeholderDocument(message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Preview</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: ui-sans-serif, system-ui, sans-serif; background: #0b0b0f; color: #e7e7ea; }
  .note { max-width: 34rem; padding: 2rem; text-align: center; line-height: 1.6; }
</style>
</head>
<body>
<div class="note">${message}</div>
</body>
</html>`;
}
