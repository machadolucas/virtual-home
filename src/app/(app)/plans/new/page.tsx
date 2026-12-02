import Content from "@/app/(app)/plans/new/RecordContent";
import { requireSessionPage } from "@/server/auth/session";
import Hub from "@/app/(app)/plans/page";

export default async function Page({ searchParams }: PageProps<"/plans/new">) {
  await requireSessionPage("/plans/new");
  return <><Hub /><Content planSearchParams={searchParams} /></>;
}
