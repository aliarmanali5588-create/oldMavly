import { redirect } from "next/navigation";
import ConversationWorkspace from "@/components/conversations/ConversationWorkspace";
import { loginUrlFor } from "@/lib/auth/redirect";
import { getCurrentUser } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function ChatPage() {
  const user = await getCurrentUser();
  if (!user) redirect(loginUrlFor("/chat"));
  return <ConversationWorkspace />;
}
