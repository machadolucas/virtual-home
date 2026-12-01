import Content from "@/app/(app)/plans/new/RecordContent";
import { RecordSurface } from "@/features/records/RecordSurface";
import { requireSessionPage } from "@/server/auth/session";
import Today from "@/app/(app)/today/page";

export const metadata = { title: "Add work" };

export default async function NewTaskPage() {
  await requireSessionPage("/tasks/new");
  return (
    <>
      <Today />
      <RecordSurface href="/tasks/new" hub="/today" title="Add work" compact>
        <Content taskEntry />
      </RecordSurface>
    </>
  );
}
