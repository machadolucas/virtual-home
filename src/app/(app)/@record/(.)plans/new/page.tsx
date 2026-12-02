import Content from "@/app/(app)/plans/new/RecordContent";
import { requireSessionPage } from "@/server/auth/session";

export default async function Page({ searchParams }: PageProps<"/plans/new">) {
  await requireSessionPage("/plans/new");
  return <Content planSearchParams={searchParams} intercepted />;
}
