import Link from "next/link";
import { buttonClasses } from "@/ui";
import { requireSessionPage } from "@/server/auth/session";
import { PageScroll, PageHeader } from "@/ui/shell";
import { NotificationsPageContent } from "@/features/notifications/Notifications";
export const metadata = { title: "Notifications" };
export default async function NotificationsPage({ searchParams }: {
  searchParams: Promise<{ includeAcknowledged?: string | string[] }>;
}) {
  const showSeen = (await searchParams).includeAcknowledged === "1";
  await requireSessionPage(showSeen ? "/notifications?includeAcknowledged=1" : "/notifications");
  return (
    <PageScroll>
      <PageHeader
        title="Notifications"
        description="Mark an alert seen after you’ve read it. It stays open until the issue is resolved."
        actions={
          <nav aria-label="Alert view" className="flex flex-wrap gap-2">
            <Link href="/notifications" aria-current={!showSeen ? "page" : undefined} className={buttonClasses({ variant: !showSeen ? "secondary" : "ghost", size: "sm" })}>
              Unseen only
            </Link>
            <Link href="/notifications?includeAcknowledged=1" aria-current={showSeen ? "page" : undefined} className={buttonClasses({ variant: showSeen ? "secondary" : "ghost", size: "sm" })}>
              All open alerts
            </Link>
          </nav>
        }
      />
      <NotificationsPageContent key={String(showSeen)} includeAcknowledged={showSeen} />
    </PageScroll>
  );
}
