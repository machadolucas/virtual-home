import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ProjectFiles } from "@/app/(app)/projects/[id]/ProjectFiles";
import type { ProjectAttachmentView } from "@/server/queries/infrastructure/projects";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("@/server/actions/infrastructure/projects", () => ({
  addProjectAttachment: vi.fn(),
  removeProjectAttachment: vi.fn(),
}));

it("keeps older project photos and documents accessible by name in the reading view", () => {
  const base = { seq: 0, byteSize: 1, caption: null, hasWebCopy: false };
  const attachments: ProjectAttachmentView[] = [
    { ...base, linkId: "link-photo", attachmentId: "older-photo", kind: "photo",
      role: "inspection", hasWebCopy: true, mime: "image/png", originalFilename: "Paint sample.png" },
    { ...base, linkId: "link-original", attachmentId: "original-only", kind: "photo",
      role: "inspection", mime: "image/png", originalFilename: "Wall sample.png" },
    { ...base, linkId: "link-pdf", attachmentId: "older-pdf", kind: "document",
      role: null, mime: "application/pdf", originalFilename: "Paint receipt.pdf" },
  ];
  const html = renderToStaticMarkup(createElement(ProjectFiles, {
    projectId: "fixture-project", attachments, managing: false, onDone() {},
  }));
  expect(html).toContain("Other files");
  const links = html.match(/<a\b[^>]*>[\s\S]*?<\/a>/g) ?? [];
  expect(links).toHaveLength(3);
  expect(links[0]).toContain('href="/documents/older-photo"');
  expect(links[0]).toContain('src="/api/attachments/older-photo?v=thumb"');
  expect(links[0]).toContain("Paint sample.png");
  expect(links[1]).toContain('src="/api/attachments/original-only"');
  expect(links[2]).toContain('href="/documents/older-pdf"');
  expect(links[2]).toContain("Paint receipt.pdf");
  expect(html).not.toContain('type="file"');
  expect(html).not.toContain(">Remove<");
});
