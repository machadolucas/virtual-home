import Content from "@/app/(app)/procedures/[id]/RecordContent";
import { requireSessionPage } from "@/server/auth/session";
import Hub from "@/app/(app)/procedures/page";
export default async function Page(props: { params: Promise<{ id: string }>; searchParams: Promise<Record<string,string|string[]|undefined>> }) {
  const { id } = await props.params;
  await requireSessionPage(`/procedures/${id}`);
  return <><Hub/><Content {...props}/></>;
}
