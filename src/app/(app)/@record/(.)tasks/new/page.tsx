import Content from "@/app/(app)/plans/new/RecordContent";
import { RecordSurface } from "@/features/records/RecordSurface";
import { requireSessionPage } from "@/server/auth/session";

export default async function NewTaskPage() {
  await requireSessionPage("/tasks/new");
  return (
    <RecordSurface href="/tasks/new" hub="/today" title="Add work" compact intercepted>
      <Content taskEntry />
    </RecordSurface>
  );
}
