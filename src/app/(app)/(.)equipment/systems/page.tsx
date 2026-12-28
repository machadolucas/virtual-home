import Hub from "@/app/(app)/equipment/systems/page";
import { requireSessionPage } from "@/server/auth/session";

export default async function Page({ searchParams }: {
  searchParams: Promise<{ system?: string | string[] }>;
}) {
  await requireSessionPage("/equipment/systems");
  return <Hub searchParams={searchParams} />;
}
