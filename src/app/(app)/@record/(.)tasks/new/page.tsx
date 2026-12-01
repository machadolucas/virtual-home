import Content from "@/app/(app)/plans/new/RecordContent";
import { requireSessionPage } from "@/server/auth/session";

export default async function NewTaskPage({ searchParams }: PageProps<"/tasks/new">) {
  await requireSessionPage("/tasks/new");
  return (
    <Content taskSearchParams={searchParams} intercepted />
  );
}
