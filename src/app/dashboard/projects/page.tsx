import { redirect } from "next/navigation";
import { AllWebsitesView } from "@/components/dashboard/AllWebsitesView";
import { loginUrlFor } from "@/lib/auth/redirect";
import { getCurrentUser } from "@/lib/supabase/server";
import { profileFromAuthUser } from "@/lib/user-profile";

export const dynamic = "force-dynamic";

export default async function DashboardProjectsPage() {
  const user = await getCurrentUser();

  if (!user) {
    redirect(loginUrlFor("/dashboard/projects"));
  }

  return <AllWebsitesView profile={profileFromAuthUser(user)} />;
}
