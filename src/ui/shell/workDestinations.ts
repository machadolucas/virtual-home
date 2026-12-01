/** The names a member sees in navigation and can use to find these sections in search. */
export const WORK_DESTINATIONS = {
  projects: {
    href: "/projects",
    label: "Projects",
    blurb: "Home improvements and costs",
    aliases: ["project", "home improvements", "home improvement"],
  },
  plans: {
    href: "/plans",
    label: "Maintenance plans",
    blurb: "Schedules and due dates",
    aliases: ["plan", "plans", "maintenance plan", "maintenance schedule", "maintenance schedules"],
  },
  procedures: {
    href: "/procedures",
    label: "Procedures",
    blurb: "Instructions and checklists",
    aliases: ["procedure", "instructions", "checklist", "checklists"],
  },
} as const;

export function findWorkDestination(query: string) {
  const term = query.trim().toLowerCase().replace(/\s+/g, " ");
  return Object.values(WORK_DESTINATIONS).find((item) =>
    term === item.label.toLowerCase() || item.aliases.some((alias) => term === alias),
  );
}
