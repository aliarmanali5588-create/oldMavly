import { redirect } from "next/navigation";
import { DashboardTemplatesView } from "@/components/dashboard/DashboardTemplatesView";
import { loginUrlFor } from "@/lib/auth/redirect";
import { getCurrentUser } from "@/lib/supabase/server";
import { profileFromAuthUser } from "@/lib/user-profile";

export const dynamic = "force-dynamic";

export default async function DashboardTemplatesPage() {
  const user = await getCurrentUser();

  if (!user) {
    redirect(loginUrlFor("/dashboard/templates"));
  }

  return <DashboardTemplatesView profile={profileFromAuthUser(user)} />;
}
