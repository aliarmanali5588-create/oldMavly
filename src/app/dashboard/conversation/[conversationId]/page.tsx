import { redirect } from "next/navigation";
import { DashboardConversationView } from "@/components/dashboard/DashboardConversationView";
import { loginUrlFor } from "@/lib/auth/redirect";
import { getCurrentUser } from "@/lib/supabase/server";
import { profileFromAuthUser } from "@/lib/user-profile";

export const dynamic = "force-dynamic";

export default async function DashboardConversationThreadPage({
  params,
}: {
  params: Promise<{ conversationId: string }>;
}) {
  const { conversationId } = await params;
  const user = await getCurrentUser();

  if (!user) {
    redirect(loginUrlFor(`/dashboard/conversation/${encodeURIComponent(conversationId)}`));
  }

  return (
    <DashboardConversationView
      profile={profileFromAuthUser(user)}
      conversationId={conversationId}
    />
  );
}
