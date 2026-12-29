/** The names a member sees in navigation and can use to find these sections in search. */
export const SECTION_DESTINATIONS = {
  today: {
    href: "/today", label: "Today", blurb: "What needs doing now, and what you finished recently.",
    aliases: [],
  },
  house: {
    href: "/house", label: "House", blurb: "Rooms, surfaces and equipment in the 3D house.",
    aliases: ["3d house"],
  },
  equipment: {
    href: "/equipment", label: "Equipment", blurb: "Equipment, Home Assistant links and service history.",
    aliases: ["devices"],
  },
  homeAssistant: {
    href: "/home-assistant", label: "Home Assistant",
    blurb: "Import devices or link readings and controls to equipment.",
    aliases: ["ha", "home assistant devices", "import", "import devices", "import from home assistant",
      "import & link", "import and link", "link devices", "link home assistant"],
  },
  systems: {
    href: "/equipment/systems", label: "Systems", blurb: "Group equipment and schedule maintenance together.",
    aliases: ["system", "equipment systems"],
  },
  supplies: {
    href: "/supplies", label: "Supplies", blurb: "Filters, bulbs, salt and paint — what is in stock and what to buy.",
    aliases: ["spare parts"],
  },
  shopping: {
    href: "/supplies/shopping", label: "Shopping list", blurb: "Supplies to buy.",
    aliases: ["shopping"],
  },
  providers: {
    href: "/providers", label: "Providers", blurb: "Professionals, contact details and service records.",
    aliases: ["contractors"],
  },
  documents: {
    href: "/documents", label: "Documents", blurb: "House drawings, manuals, photos and service records.",
    aliases: ["document library"],
  },
  history: {
    href: "/history", label: "History", blurb: "Recorded household work and who did it.",
    aliases: ["completed work"],
  },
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

const manuals = {
  href: "/documents?category=manuals",
  label: "Manuals",
  blurb: "Equipment manuals in your document library",
  aliases: ["manual", "user manuals", "equipment manuals", "instruction manuals"],
} as const;

const serviceRecords = {
  href: "/documents?category=service",
  label: "Service records",
  blurb: "Invoices, quotes and paperwork for equipment and work",
  aliases: ["service record", "service paperwork"],
} as const;

const houseDocuments = {
  href: "/documents?category=house",
  label: "House documents",
  blurb: "Floor plans and electrical and plumbing diagrams",
  aliases: ["house document", "house drawings", "floor plan", "floor plans", "blueprints", "electrical diagram", "electrical diagrams", "wiring diagram", "wiring diagrams", "plumbing diagram", "plumbing diagrams"],
} as const;

export function findSectionDestination(query: string) {
  const term = query.trim().toLowerCase().replace(/\s+/g, " ");
  return [...Object.values(SECTION_DESTINATIONS), manuals, serviceRecords, houseDocuments].find(item =>
    term === item.label.toLowerCase() || item.aliases.some(alias => term === alias),
  );
}
