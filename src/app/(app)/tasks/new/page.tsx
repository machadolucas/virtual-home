import Content from "@/app/(app)/plans/new/RecordContent";
import { requireSessionPage } from "@/server/auth/session";
import Today from "@/app/(app)/today/page";

export const metadata = { title: "Add work" };

export default async function NewTaskPage({ searchParams }: PageProps<"/tasks/new">) {
  await requireSessionPage("/tasks/new");
  return (
    <>
      <Today />
      <Content taskSearchParams={searchParams} />
    </>
  );
}
