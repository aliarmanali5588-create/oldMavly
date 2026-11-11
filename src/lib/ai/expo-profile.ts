/**
 * ═══ EXPO PROFILE SELECTION — PURE ══════════════════════════════════════════
 *
 * A website project may be generated as an Expo + React Native Web app. The
 * decision is made here, deterministically, from the persisted project type,
 * the user's prompt and the current files — never by the model.
 *
 * ⚠️ CONSERVATIVE ON PURPOSE. A prompt that merely mentions React Native in an
 * unrelated context does not convert a Next.js project. An existing Expo
 * project keeps its profile on later updates even when the prompt does not
 * repeat the word "Expo".
 *
 * ⚠️ ONLY A WEBSITE PROJECT MAY SELECT EXPO. An Android project stays native;
 * this module never turns it into a web app.
 */

export interface ExpoIntentFile {
  path: string;
  content: string;
}

const EXPO_CONFIG = /^app\.config\.(?:js|ts|mjs|cjs)$/;
const NEGATIVE_INTENT =
  /\b(?:no|without|not|never|avoid|don'?t|do not)\b[^.!?]{0,60}\b(?:expo|react[\s-]?native)\b/i;

function manifestIsExpo(files: readonly ExpoIntentFile[]): boolean {
  const manifest = files.find((file) => file.path === "package.json");
  if (manifest) {
    try {
      const parsed = JSON.parse(manifest.content) as Record<string, unknown>;
      const dependencies = {
        ...(parsed.dependencies && typeof parsed.dependencies === "object"
          ? (parsed.dependencies as Record<string, unknown>)
          : {}),
        ...(parsed.devDependencies && typeof parsed.devDependencies === "object"
          ? (parsed.devDependencies as Record<string, unknown>)
          : {}),
      };
      if (dependencies.expo || dependencies["expo-router"]) return true;
    } catch {
      // A malformed manifest is not evidence of Expo; generation will report it.
    }
  }
  return files.some((file) => file.path === "app.json" || EXPO_CONFIG.test(file.path));
}

/**
 * True only when the run should use the Expo web profile. `existingFiles`
 * preserves an Expo project across updates; otherwise an explicit, non-negated
 * request is required.
 */
export function shouldGenerateExpoWeb(input: {
  projectType: "website" | "android" | null | undefined;
  prompt: string;
  existingFiles?: readonly ExpoIntentFile[];
}): boolean {
  if (input.projectType !== "website") return false;
  if (input.existingFiles && manifestIsExpo(input.existingFiles)) return true;
  if (NEGATIVE_INTENT.test(input.prompt)) return false;
  return /\b(?:expo|react[\s-]?native(?:\s+web)?)\b/i.test(input.prompt);
}
