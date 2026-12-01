import Content from "@/app/(app)/equipment/new/RecordContent";
import { requireSessionPage } from "@/server/auth/session";

export const metadata = { title: "New equipment" };

export default async function NewEquipmentPage({ searchParams }: PageProps<"/equipment/new">) {
  await requireSessionPage("/equipment/new");
  return <Content searchParams={searchParams} />;
}
