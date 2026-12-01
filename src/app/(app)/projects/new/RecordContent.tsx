import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { PageScroll } from "@/ui/shell";
import { EMPTY_PROJECT, ProjectForm } from "../ProjectForm";

export const metadata: Metadata = { title: "New project" };

export default async function NewProjectPage() {
  await requireSessionPage("/projects/new");

  return (
    <PageScroll>
      <div className="w-full max-w-2xl space-y-4">
        <p className="text-sm leading-6 text-ink-2">
          Add dates, costs and notes now or later. You can attach photos and link equipment after creating the project.
        </p>
        <ProjectForm initial={EMPTY_PROJECT} submitLabel="Create project" />
      </div>
    </PageScroll>
  );
}
