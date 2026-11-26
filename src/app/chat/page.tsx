import { permanentRedirect } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * The standalone chat product is retired. Conversation is native to the
 * Builder Workspace; old bookmarks land on the dashboard composer, which is
 * the single entry point. This stub remains so /chat never 404s or renders a
 * duplicate experience.
 */
export default function ChatPage() {
  permanentRedirect("/dashboard");
}
