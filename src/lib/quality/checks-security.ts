/**
 * ═══ LAYER D — SECURITY AND SECRET-EXPOSURE CHECK ═══════════════════════════
 *
 * The one check that is mandatory in every profile, and the one with the strictest
 * rule about what it may write down.
 *
 * ═══⚠️ A SECRET SCANNER THAT LOGS THE SECRET IS A SECOND BREACH ══════════════
 *
 * Every finding names the file, the line number and the KIND of secret. It never
 * names the value, never quotes the line, and never includes a prefix of the value
 * "for identification". A partial key is still key material, and quality reports
 * get stored, emailed and screenshotted.
 *
 * ═══⚠️ THIS IS A SOURCE SCAN, NOT A PENETRATION TEST ════════════════════════
 *
 * It finds credentials committed into source and dangerous patterns. It does not
 * find an authorization flaw that requires a request to prove. Every result says
 * so in `limitations`, because "security: PASSED" read as "the app is secure" is
 * the most expensive misreading available.
 *
 * Pure. No I/O, no network, no model calls.
 */

import type { QualityCheckResult, EvidenceReference, CheckStatus, Severity } from "./contracts";
import { QUALITY_CONTRACT_VERSION } from "./contracts";
import { exclusionReasonFor } from "@/lib/intelligence/project-inventory";

export const SECURITY_CHECK_VERSION = 1 as const;

export interface SecurityCheckInput {
  projectId: string;
  runId: string;
  verificationAttemptId: string;
  projectRevision: string;
  files: readonly { path: string; content: string }[];
  now?: string;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * RULES
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface SecurityRule {
  id: string;
  title: string;
  severity: Severity;
  /** What the finding means, in user-safe language. */
  explanation: string;
  pattern: RegExp;
  /**
   * ⚠️ WHEN TRUE, THE MATCH ITSELF IS SENSITIVE. The finding records the line
   * number only. This is what keeps a live key out of the report.
   */
  sensitiveMatch: boolean;
  /** Only apply to these path shapes. Empty means every file. */
  appliesTo?: (path: string) => boolean;
}

const isClientPath = (path: string): boolean =>
  /^(app|pages|src\/app|src\/pages|components|src\/components)\//.test(path) ||
  /\.(tsx|jsx)$/.test(path);

const isServerPath = (path: string): boolean =>
  /^(app|src\/app)\/api\//.test(path) ||
  /^(lib|src\/lib|server|src\/server)\//.test(path) ||
  /\.server\.(ts|js)$/.test(path);

/**
 * ⚠️ PATTERNS ARE ANCHORED TO REAL KEY SHAPES, NOT TO THE WORD "KEY". A rule that
 * matches `apiKey = process.env.STRIPE_KEY` would flag every correct usage and
 * bury the one real leak. These match literal credential material only.
 */
export const SECURITY_RULES: readonly SecurityRule[] = [
  {
    id: "openai_key",
    title: "OpenAI-style API key in source",
    severity: "critical",
    explanation: "A provider API key appears to be written directly into a source file.",
    pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/,
    sensitiveMatch: true,
  },
  {
    id: "anthropic_key",
    title: "Anthropic API key in source",
    severity: "critical",
    explanation: "A provider API key appears to be written directly into a source file.",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
    sensitiveMatch: true,
  },
  {
    id: "aws_access_key",
    title: "AWS access key id in source",
    severity: "critical",
    explanation: "An AWS access key id appears to be written directly into a source file.",
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
    sensitiveMatch: true,
  },
  {
    id: "github_token",
    title: "GitHub token in source",
    severity: "critical",
    explanation: "A GitHub token appears to be written directly into a source file.",
    pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
    sensitiveMatch: true,
  },
  {
    id: "private_key_block",
    title: "Private key block in source",
    severity: "critical",
    explanation: "A PEM private key block appears in a source file.",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
    sensitiveMatch: true,
  },
  {
    id: "supabase_service_role",
    title: "Service-role key exposed to the client",
    severity: "critical",
    explanation:
      "A Supabase service-role key appears in client-reachable code. It bypasses row-level security.",
    pattern: /\bservice[_-]?role[_-]?key\s*[:=]\s*["'][A-Za-z0-9._-]{20,}["']/i,
    sensitiveMatch: true,
    appliesTo: isClientPath,
  },
  {
    id: "hardcoded_password",
    title: "Hardcoded password",
    severity: "high",
    explanation: "A password appears to be written directly into a source file.",
    pattern: /\b(?:password|passwd|pwd)\s*[:=]\s*["'][^"'\s]{8,}["']/i,
    sensitiveMatch: true,
  },
  {
    id: "hardcoded_bearer",
    title: "Hardcoded bearer token",
    severity: "high",
    explanation: "A bearer token appears to be written directly into a source file.",
    pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}/,
    sensitiveMatch: true,
  },
  {
    id: "eval_usage",
    title: "Dynamic code execution",
    severity: "high",
    explanation:
      "`eval` executes arbitrary strings as code. If any part of that string is user input, it is a remote code execution path.",
    pattern: /\beval\s*\(/,
    sensitiveMatch: false,
  },
  {
    id: "new_function",
    title: "Dynamic function construction",
    severity: "medium",
    explanation:
      "`new Function(...)` builds executable code from a string. It is a code-injection path when the string is not fully controlled.",
    pattern: /\bnew\s+Function\s*\(/,
    sensitiveMatch: false,
  },
  {
    id: "dangerous_inner_html",
    title: "Raw HTML injection",
    severity: "medium",
    explanation:
      "`dangerouslySetInnerHTML` renders unescaped HTML. If the content is user-controlled, it is a cross-site scripting path.",
    pattern: /dangerouslySetInnerHTML/,
    sensitiveMatch: false,
  },
  {
    id: "client_secret_env",
    title: "Server secret referenced in client code",
    severity: "high",
    explanation:
      "A server-only secret is referenced in client-reachable code. `NEXT_PUBLIC_` values are shipped to the browser; anything else must not be.",
    pattern: /process\.env\.(?!NEXT_PUBLIC_)[A-Z0-9_]*(?:SECRET|PRIVATE|SERVICE_ROLE|PASSWORD)[A-Z0-9_]*/,
    sensitiveMatch: false,
    appliesTo: isClientPath,
  },
  {
    id: "sql_string_concat",
    title: "SQL built by string concatenation",
    severity: "high",
    explanation:
      "A SQL query appears to be assembled from a string. Parameterised queries are the safe form; concatenation is an injection path.",
    pattern: /(?:SELECT|INSERT|UPDATE|DELETE)[^;'"`]{0,80}["'`]\s*\+/i,
    sensitiveMatch: false,
  },
  {
    id: "http_url_literal",
    title: "Hardcoded external URL",
    severity: "low",
    explanation:
      "An external http:// URL is hardcoded. Unencrypted transport and an unconfigurable endpoint are both worth a look.",
    pattern: /["'`]http:\/\/(?!localhost|127\.0\.0\.1)[^"'`\s]{4,}["'`]/,
    sensitiveMatch: false,
  },
];

/* ═══════════════════════════════════════════════════════════════════════════
 * FINDINGS
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface SecurityFinding {
  ruleId: string;
  title: string;
  severity: Severity;
  path: string;
  /** ⚠️ LINE NUMBER ONLY. Never the matched text. */
  line: number;
  explanation: string;
  /** True when the match was credential material and was deliberately not recorded. */
  valueWithheld: boolean;
}

export interface SecurityOutcome {
  result: QualityCheckResult;
  findings: SecurityFinding[];
  /** Files skipped because they are secret-bearing by name. */
  excludedPaths: string[];
}

const MAX_LINE_SCAN = 4_000;

/**
 * Scan source for committed credentials and dangerous patterns.
 *
 * ⚠️ SECRET-BEARING FILES ARE SKIPPED, NOT SCANNED. A `.env` file is excluded by
 * name before its content is read, reusing Layer C's exclusion rules. Scanning it
 * would mean the scanner holds the secret in memory and could put it in a finding.
 */
export function runSecurityCheck(input: SecurityCheckInput): SecurityOutcome {
  const findings: SecurityFinding[] = [];
  const excludedPaths: string[] = [];

  for (const file of input.files) {
    if (exclusionReasonFor(file.path) === "secret") {
      excludedPaths.push(file.path);
      continue;
    }
    // Binary-ish content is not source; scanning it produces noise.
    if (file.content.includes("\u0000")) continue;

    const lines = file.content.split("\n").slice(0, MAX_LINE_SCAN);

    for (const rule of SECURITY_RULES) {
      if (rule.appliesTo && !rule.appliesTo(file.path)) continue;

      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (line === undefined) continue;
        if (!rule.pattern.test(line)) continue;

        findings.push({
          ruleId: rule.id,
          title: rule.title,
          severity: rule.severity,
          path: file.path,
          line: index + 1,
          explanation: rule.explanation,
          valueWithheld: rule.sensitiveMatch,
        });
        // One finding per rule per file: 40 hits of the same key is one problem.
        break;
      }
    }
  }

  // Highest severity first, then by path for determinism.
  findings.sort((a, b) => {
    const rank: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
    if (rank[a.severity] !== rank[b.severity]) return rank[b.severity] - rank[a.severity];
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    return a.line - b.line;
  });

  const critical = findings.filter((finding) => finding.severity === "critical");
  const high = findings.filter((finding) => finding.severity === "high");

  const limitations: string[] = [
    "Source-level scan only: no request was made and no runtime behaviour was exercised.",
    "This is not a penetration test and does not establish that the application is secure.",
    "Authorization and access-control logic was not exercised.",
  ];
  if (excludedPaths.length > 0) {
    limitations.push(
      `${excludedPaths.length} secret-bearing file(s) were skipped by name and not scanned.`,
    );
  }

  const status: CheckStatus = findings.length === 0 ? "PASSED" : "FAILED";
  const severity: Severity = critical.length > 0 ? "critical" : high.length > 0 ? "high" : "low";

  const evidence: EvidenceReference[] = [
    {
      kind: "static_source_inspection",
      label: `${input.files.length} files scanned against ${SECURITY_RULES.length} rules`,
      reference: `revision:${input.projectRevision}`,
      projectRevision: input.projectRevision,
    },
  ];

  /**
   * ⚠️ THE SUMMARY NAMES RULES AND FILES. It never names a value, and it never
   * quotes a line. `valueWithheld` is surfaced so a reader knows the report is
   * deliberately incomplete rather than empty.
   */
  const summary =
    findings.length === 0
      ? `No committed credentials or dangerous patterns found across ${input.files.length} files.`
      : `${findings.length} finding(s): ${[...new Set(findings.map((f) => f.title))].slice(0, 4).join("; ")}`;

  const failureDetails =
    findings.length === 0
      ? null
      : findings
          .slice(0, 20)
          .map(
            (finding) =>
              `[${finding.severity}] ${finding.title} — ${finding.path}:${finding.line}` +
              (finding.valueWithheld ? " (value withheld)" : ""),
          )
          .join("\n")
          .slice(0, 2_000);

  return {
    findings,
    excludedPaths,
    result: {
      schemaVersion: QUALITY_CONTRACT_VERSION,
      checkId: `${input.verificationAttemptId}:security`,
      runId: input.runId,
      projectId: input.projectId,
      verificationAttemptId: input.verificationAttemptId,
      checkType: "security",
      status,
      severity,
      startedAt: input.now ?? null,
      completedAt: input.now ?? null,
      durationMs: 0,
      tool: "static-parser",
      commandReference: null,
      exitCode: null,
      evidence,
      affectedFiles: [...new Set(findings.map((finding) => finding.path))].slice(0, 40),
      summary: summary.slice(0, 400),
      failureDetails,
      limitations,
      projectRevision: input.projectRevision,
      verifiedBy: "quality-engine",
      verificationMethod: "static_source_inspection",
    },
  };
}

/**
 * ⚠️ A CRITICAL SECURITY FINDING IS NOT AUTOMATICALLY REPAIRABLE.
 *
 * Removing a leaked key from source does not revoke it. The key is compromised the
 * moment it was committed, and a model editing a file cannot undo that. This is
 * the check that must reach a human.
 */
export function requiresHumanSecurityReview(findings: readonly SecurityFinding[]): boolean {
  return findings.some(
    (finding) =>
      finding.severity === "critical" &&
      (finding.ruleId.includes("key") ||
        finding.ruleId.includes("token") ||
        finding.ruleId.includes("password") ||
        finding.ruleId.includes("private")),
  );
}
