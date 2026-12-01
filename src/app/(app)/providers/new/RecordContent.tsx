import { requireSessionPage } from "@/server/auth/session";
import { ProviderForm } from "@/features/providers/ProviderForm";
import { PageScroll } from "@/ui/shell";

export const metadata = { title: "Add provider" };

export default async function NewProviderPage() {
  await requireSessionPage("/providers/new");
  return <PageScroll><ProviderForm /></PageScroll>;
}
