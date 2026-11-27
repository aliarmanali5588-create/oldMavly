/**
 * Login-page UI vs functional authentication.
 *
 * The incident request was "add a login page". That is a UI task unless the
 * user asks for working sign-in, an account store, sessions or a backend. This
 * pure classifier tells the existing planner which contract to use so it does
 * not demand a database model for a UI-only page or claim working auth when the
 * project has no supported backend.
 *
 * It never calls a provider, never touches a database and never changes the
 * generated source. It is advisory input to the existing generation pipeline.
 */

export type LoginIntent = "ui_only" | "functional_auth" | "not_login";

export interface LoginIntentInput {
  prompt: string;
  /** True when a managed backend is ready for this project. */
  hasReadyBackend?: boolean;
}

const LOGIN_SURFACE = /\b(login|sign.?in|log.?in|auth|authentication)\b/iu;
const FUNCTIONAL = /\b(working|functional|real|actual)\b.{0,30}\b(auth|login|sign.?in)\b|\b(auth|login|sign.?in)\b.{0,30}\b(working|functional|real|actual)\b|\b(user accounts?|register|sign.?up|sessions?|persist|database|backend|credentials)\b/iu;

export function classifyLoginIntent(input: LoginIntentInput): {
  intent: LoginIntent;
  requiresBackend: boolean;
  reason: string;
} {
  if (!LOGIN_SURFACE.test(input.prompt)) {
    return { intent: "not_login", requiresBackend: false, reason: "no login surface requested" };
  }
  if (FUNCTIONAL.test(input.prompt)) {
    return {
      intent: "functional_auth",
      requiresBackend: true,
      reason: input.hasReadyBackend
        ? "functional authentication requested and a ready backend is available"
        : "functional authentication requested but no ready backend is confirmed",
    };
  }
  return {
    intent: "ui_only",
    requiresBackend: false,
    reason: "login interface requested without functional authentication requirements",
  };
}
