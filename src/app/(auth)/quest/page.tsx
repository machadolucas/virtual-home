import { requireSessionPage } from "@/server/auth/session";
import { QuestPairing } from "./QuestPairing";

export default async function QuestPage() {
  const { user } = await requireSessionPage("/quest");
  return <section className="space-y-5 rounded-xl border border-line bg-surface p-6">
    <h1 className="text-xl font-semibold">Connect your Quest</h1>
    <QuestPairing account={user.name} />
  </section>;
}
