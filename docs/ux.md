# UX and the design system

What the app should feel like: **a calm architectural workspace**, not a dashboard. Crisp
typography on paper-coloured surfaces, restrained colour, one accent, real density on desktop and
real thumb targets on a phone. No decorative charts, no fake statistics, no animation that loops.

Tokens live in `src/app/globals.css`; components in `src/ui` (`src/ui/shell` for the app frame).
Where this document and the code disagree, the code wins — but change both.

---

## 1. Navigation

The fixed record header keeps the saved name in view as you scroll and shows **Draft**
while you have unsaved edits. Close returns to the starting view. Open **Unsaved drafts**
to return to a named record in this tab. The saved name stays stable while editing it.

Desktop sections are grouped as Work (Today, Projects, Maintenance plans), House (House, Equipment, Home Assistant, Systems, Supplies, Shopping) and Records (Procedures, Providers, Documents, History). Phones have five fixed destinations: Today, House, Equipment, Shopping and More. More exposes every remaining destination and marks the current section.

| Section | Route | What it answers |
|---|---|---|
| Today | `/today` | What needs doing now, and what was just finished. |
| House | `/house` | The 3D house: rooms, surfaces, equipment, their history. |
| Equipment | `/equipment` | Equipment records, systems, links and bulk actions. |
| Home Assistant | `/home-assistant` | Find devices, add equipment and link readings or controls. |
| Projects | `/projects` | Household projects. |
| Maintenance plans | `/plans` | Maintenance schedules and due dates. |
| Procedures | `/procedures` | Instructions. |
| Shopping list | `/supplies/shopping` | What to buy. |
| Supplies | `/supplies` | What is in stock, what to buy. |
| Providers | `/providers` | Professionals and their related work. |
| Documents | `/documents` | Manuals, images and service records with inline previews. |
| History | `/history` | What was actually done, by whom, with proof. |

Plus **Settings** (`/settings`): it sits at the bottom of the sidebar
on desktop and inside the account menu on phones. Its sub-navigation is
`Security · Household · Users · Home Assistant · House model · AI connections · System`, grouped as *Your account*,
*Household*, *System*.

`/` redirects to `/today`. There is no landing page: the app opens on the work.

The nav table is `src/ui/shell/nav.ts` — a single source for the sidebar, the phone tab bar, the
settings sub-navigation and the settings index. `isActive(href, pathname)` decides selection by
longest prefix, so `/house/room/kitchen` still highlights House.

Projects, Maintenance plans and Procedures show their purpose when a desktop sidebar link is
focused or hovered. The header and full search page also offer **Go to section** shortcuts.
Searching for “manuals” opens the filtered document library from that group. “Instructions” and
“maintenance schedules” lead to Procedures and Maintenance plans.

In **Places**, a mapped room, floor, building or zone has two destinations. Select the name
to open it in House, or **Equipment** to see its list and add or import units there.

Search accepts recorded batch codes and opens the matching lot on the supply. Find supplies
by equipment name, model, room or recorded role. Equipment clues must belong to the same unit.
The header and Supplies results distinguish **Used by**, **Planned for** and **Fit record**. A possible fit
alone does not add a quantity or count toward shopping needs. Work can be found
by its task or plan title together with the equipment or place it concerns. Open occurrences
come first when a recurring task has several copies. Closing a record opened from the header returns focus to the search field. The preview fetches
current matches and reselects the inspected record when it still matches.
Opening a map or a room’s equipment also keeps the query and the exact action you chose.
For long result groups, **View all** opens the full list for that group.
Search completed work by combining the task title, notes, provider, serviced equipment,
system or place. Results show the serviced unit even if the plan has moved to a replacement.
Room names refer to the current recorded or mapped room.

Project links use one search. Choose a result directly and check the selection before
pressing **Add link**. The chosen record stays visible across searches and pages.
Equipment can be found by room, model, system or an explicit House symbol. Systems can be
found by a member name. Saved links keep the details that distinguish similar records.

## 2. Layout rules

The shell (`src/ui/shell/AppShell.tsx`) is a fixed-height frame:

```
h-dvh, overflow-hidden
├─ sidebar (desktop only)        w-sidebar / w-sidebar-collapsed
└─ column
   ├─ header                     h-topbar   search · HA pill · account
   ├─ main   min-h-0 flex-1 overflow-hidden      <-- DOES NOT SCROLL
   └─ tab bar (phones only)      h-tabbar   in normal flow, not fixed
```

**`<main>` never scrolls.** A page therefore chooses one of two contracts:

- **Ordinary page** — wrap content in `PageScroll`, which owns the scroll container, the max width
  (`max-w-6xl`) and the page padding. Every page except `/house` does this.
- **Workspace page** — fill the box and manage overflow yourself (`Workspace` is the helper).
  `/house` needs this: a full-viewport 3D canvas with no page scroll and no iOS rubber-banding.

Two consequences worth knowing:

- A page that forgets `PageScroll` simply cannot be scrolled. That is the intended failure mode —
  better than two nested scrollbars nobody can explain.
- The phone tab bar is in normal document flow, so `<main>` already excludes its height. Nothing
  needs bottom padding to compensate, and the workspace gets exactly the space that is left.

Inside a page: `PageHeader` (eyebrow, `<h1>`, description, actions) then `Panel`s. **Panels do not
nest.** A panel inside a panel means the information architecture is wrong, not that a border is
missing.

### House workspace controls

Use the Property browser to find places or add items. Breadcrumbs narrow the list to a place.
Search accepts name and location words in any order, including Finnish room names. Category buttons
refine the results. **Clear** returns to the previous place and category. **Not placed yet** appears
above placed equipment and has its own count. Select an item's name to open the equipment record
or **Place** to position it on the map.
A scoped list includes unplaced equipment only when its assigned room belongs there. Selecting
a row inspects it, its chevron browses into it, and Frame is an explicit camera action. The Outside
row opens its browse scope directly. The search shortcut expands a collapsed browser, and F6 cycles
the visible regions. Add opens equipment, furniture, tree, route, endpoint or annotation
creation in that same pane. Trees are documented assets and appear under Outside → Trees.
Creation fields remain beside Add; existing-object edits belong to the floating right inspector.
Closing the inspector clears a read-only selection or preserves an active edit for Resume details.

The canvas fills the remaining workspace. Browse combines click-to-select with drag-to-orbit;
empty clicks clear selection. Pan and precision Select remain icon tools with accessible names.
Room labels have an architectural text treatment; equipment labels are status badges. Only one
expanded equipment label remains open, and outside interactions collapse it.

Camera, floors/walls, fullscreen and image export remain immediately available. View opens one
popover with Visibility, Cut and separation, Lighting, Appearance and Advanced disclosures. There
are no nested view/rendering tabs. All existing rendering controls and preference scopes remain.
Under Visibility, **Show all infrastructure** turns all route types on or off together. A dash
means some types are on. Selecting it turns them all on. The system, active-service and
renovation-date filters still apply.
The route inspector names the filters hiding the selected route. For a current installed or planned run, it
can turn on the corresponding presentation switches without changing the historical date or
the current active-only setting.
The desktop toolbar's **3D help** opens gesture instructions on demand. Phones show a dismissible
touch hint beside the model.
Phone Browse/Add, Details and View sheets reuse the desktop contents around a persistent canvas.

The directory and header search use the mapped room or reference floor when equipment has no
assigned location. **Room from House** identifies a saved room. **Map level only** identifies
a positioned marker on a floor's coordinate system, including outdoors. It appears when browsing
that level, but only a recorded location or mapped room establishes membership in a building.
Equipment → Edit details → Location lets members override the map location or return to it.
**Compare rooms** shows the currently filtered units whose assigned room differs from a
positioned House marker in another verified room. Choose which records should follow
House. The review starts with none selected. Updating removes only those room overrides
and leaves physical positions, zones, floor references and Home Assistant untouched.
Older edits keep newer location and software choices unless the editor also changed
them, in which case both versions appear for review.
Changing the directory location keeps the marker at its saved coordinates.

Creating equipment in House records the selected room when it matches the current model.
Creating a marker without a room keeps the floor as a map reference only. Repeating the
creation after moving a marker leaves the newer position intact.
Supply compatibility, replacement choices, parent equipment and reminder rules use the
same location hints. Maintenance reminders use a verified room if a unit has no assigned
location. A map level alone is omitted because it can also refer to the yard.

In **Maintenance → What it consumes**, choose a supply, its role and the amount for one
change. A battery role can set the supplies for a battery task. The editor asks for the role
explicitly and shows the stock unit. Whole items need whole quantities. Notes stay with the
supply and role when its amount changes. Cancel discards the draft, and saving checks for
changes made elsewhere before replacing the list. An archived item can stay on the list
or be removed. Parts-list kits do not show a shortage for the kit itself.

On installed equipment, **Count stock** updates the shared balance of a stocked supply.
Count all the spares on the shelf or choose one lot. A count starts blank and accepts zero.
The same supply has one count action even when it serves several roles. Before saving, the
app checks the balance and that the equipment still uses the item. The amount per change
stays the same.

Use **New supply** within **Edit consumables** to save an item without leaving the equipment
record. Enter its unit and amount per change, then choose its role. An unfinished line keeps
your notes. Canceling the equipment edit leaves the catalog item in Supplies with no stock
movement. If a save reply is lost, **Review unconfirmed supply** checks the original request.

In Supplies, **Edit details** explains which records already use a unit. You can correct an
unused unit. Once an amount depends on it, changing that unit would alter the meaning of
the recorded amount. A possible fit alone leaves the unit editable. Saved fractions and
stock movements also prevent a switch to whole units only.

Supplies search includes equipment names and rooms for saved amounts. **Used by equipment**
lists installed and planned units, roles and quantities per change. **What it fits** keeps
separate fit records and their confidence. Choose **Set amount** there to open that unit’s
editor with the supply selected. Review the role and amount before saving. Recording a possible
fit alone has no effect on a task or on stock.

For supplies counted in whole units, enter whole numbers for the reorder threshold,
target and supplier pack size. An unrelated edit keeps older fractional values.
When adding an item, paste a product link and choose **Use** to take the supplier name
from the website. You can edit that name. A link or article number needs a supplier.
Matching manufacturer and product codes lead to the existing supply, even if archived.
If the reply is lost, **Confirm original item** checks the same details in the open form.
Confirming an earlier supplier save also preserves later price and preference changes.
Shopping rounds up the final quantity to buy and ignores fractional packs for these
items. Stock, demand and the projected balance keep their recorded precision.

Shopping requests, arrivals, purchases, shelf counts and usage entries keep their
original unit and counting method while open. If another member changes those settings
before the first entry, the save leaves stock and requests alone. **Close for now** keeps
your entry for reference. **Discard and refresh** loads the updated supply.

On an installed unit, **Use on matching units** offers the same supply, role and amount to
other installed units with the same product identity. Review the locations and select the units
that need it. Nothing is selected initially. Existing amounts and notes stay in place, the
original notes stay with the source, and stock is unchanged. For batteries, the shortcut
excludes conflicting defaults and open alert tasks. Use each unit’s own editor for exceptions.

Adding equipment from a location opens the form with that location selected. The member can
choose another location and return to the original directory. A planned unit can be recorded
before installation and put into service from its details when ready. That change makes it
eligible for maintenance. The installation date stays optional.

On **New equipment**, choose **Use a saved model** to fill the manufacturer, model and
product code from an installed or planned unit. The serial number, location and other
details stay as entered. Edit the values under **Additional details** or undo the fill.
The shortcut is available when all three product fields are empty.

Open **Manual or nameplate (optional)** to include a manual or a photo of
the equipment label. The file stays in the draft until you choose **Add the equipment**. If the
network drops during saving, confirm the original submission to recover the unit with its file.

Equipment records enter **Edit details** locally inside their current panel. The sheet keeps
the saved name and a single row of Save and Discard controls stays at the bottom while you
scroll. If another edit needs a decision, the form focuses the conflicting values. Save returns
to details only after a successful write. Discard confirms unsaved work. Neither action
navigates away from a House background or changes its camera or selection. Record panels give PageScroll the available height.
retained portal bodies handle wheel input without the modal blocker cancelling it. Ordinary
sheets retain their own scrollable bodies.

Save/Discard/Keep editing guards use the active editor's actual save result before changing edits.
A failed save retains the draft. Explicit Cancel discards; collapse does not. Physical placement,
immutable model input, route confidence and floor-specific route points remain unchanged.

The detailed feature descriptions below retain their behavioral requirements. References there
to the former bottom tray, rendering tabs or Property tree are superseded by this layout.

---

## 3. Tokens

### Colour

Light is the design target; dark is a full re-tint, not an inversion. `:root` holds the light ramp
as `--vh-*` values; two blocks override the ramp for dark (`prefers-color-scheme: dark` unless
`[data-theme="light"]`, and `[data-theme="dark"]` for an explicit choice). `@theme inline` maps the
ramp onto Tailwind names, so **one class follows both modes** and there is no `dark:` variant
anywhere in the codebase.

| Group | Tailwind names | Use |
|---|---|---|
| Paper | `paper`, `surface`, `surface-2`, `surface-3`, `surface-4` | page → panel → input/stripe → hover → pressed |
| Lines | `line`, `line-strong` | hairlines; input and emphasis borders |
| Ink | `ink`, `ink-2`, `ink-3`, `on-accent` | primary, secondary, muted, text on accent |
| Accent | `accent`, `accent-hover`, `accent-active`, `accent-soft`, `accent-text` | one deep blue (`#2f5fd0`) for selection and primary actions |
| Status | `ok`, `due`, `overdue`, `blocked`, `unknown`, `stale` (+ `*-soft`) | see §5 |
| Viewport | `viewport` | the ground behind the 3D house — `#f4f4f2` light, `#100f0e` dark |
| Effects | `ring`, `scrim` | focus ring, overlay backdrop |

**There is one control for the mode**: System / Light / Dark in the account menu
(`src/ui/shell/ThemeMenu.tsx`), stored as `vh-theme` in `localStorage` and applied by a blocking
inline script in `<head>` (`themeScript()` in `src/ui/shell/theme.ts`) before the first paint —
which is why a pinned dark theme never flashes white on navigation. `system` **removes**
`data-theme` rather than setting a third value, because that is exactly what the token blocks are
written against. The choice is per browser and grants nothing, so it never reaches the database;
the one appearance setting that *is* shared is the 3D background (§11.4).

Every ink and status foreground clears 4.5:1 on its intended background in both modes. Avatar
display colours are used at ~20 % over the panel surface with ink-coloured text, so an arbitrary
stored hue can never make initials unreadable — and a non-hex value is rejected before it reaches
CSS.

### Space, radius, shadow

Spacing is Tailwind's 4 px scale. Named layout metrics: `--vh-sidebar-w` (15rem),
`--vh-sidebar-w-collapsed` (3.5rem), `--vh-topbar-h` (3.25rem), `--vh-tabbar-h` (3.75rem) — exposed
as `w-sidebar`, `h-topbar`, `h-tabbar`.

Radius: `rounded-xs` 3px (dots, key caps) · `sm` 5px (inputs, badges) · `md` 8px (buttons, rows) ·
`lg` 12px (panels) · `xl` 16px (dialogs, sheets).

Shadow: `shadow-panel` (a panel sitting on paper) · `shadow-pop` (popovers, toasts) ·
`shadow-overlay` (dialogs, sheets). Nothing else casts a shadow.

### Typography

Inter Variable, vendored under `src/app/fonts/` (SIL OFL 1.1, `Inter-LICENSE.txt`, unmodified) and
loaded with `next/font/local` — not a CDN, because the CSP is `font-src 'self' data:` and the app
must work with no internet. Monospace is a system stack (`--font-mono`), used only for ids, keys and
`Kbd`.

Numbers use **tabular numerals**: `th`, `td`, `time`, `output` and the `.vh-tnum` class. Any figure
that can change between renders (quantities, due dates, counters) must be tabular so it does not
jitter.

### Motion

`--vh-dur-instant` 80ms · `--vh-dur-fast` 120ms · `--vh-dur-base` 180ms · `--vh-dur-slow` 260ms,
with `--vh-ease` and `--vh-ease-out`. Enter/exit animations are named keyframes (`vh-fade-in`,
`vh-pop-in`, `vh-slide-up`, `vh-slide-from-right`, …) applied through Radix `data-state`.

**No continuous animation exists in this app** — no shimmer skeletons, no marching progress stripes,
no pulsing status dots. The single exception is the busy spinner, and a global
`prefers-reduced-motion` block in `globals.css` clamps every duration to 1 ms and every iteration
count to 1, which leaves the spinner a static glyph. That block is the guarantee: it also covers
animations that come from Radix rather than from our classes.

## 4. Component inventory (`src/ui`)

| Component | Notes |
|---|---|
| `Button` | `primary` / `secondary` / `ghost` / `danger`; `sm` `md` `lg`; `loading` (spinner + `aria-busy` + disabled); `icon`, `iconTrailing`. `buttonClasses()` styles an `<a>`/`Link` identically. |
| `IconButton` | Icon-only; `label` is **required** and becomes the accessible name and title. 44 px below `md:`, 28–36 px above. |
| `Input`, `Textarea` | Shared `fieldSurface` chrome; `icon` / `trailing` slots; `aria-invalid` restyles the field. |
| `Field` | Label + control + help + error with real ids, via a **render callback** (`{ id, describedBy, invalid, errorId }`) — no `cloneElement` magic. Help text is never replaced by the error; both are announced. |
| `Select` | Searchable combobox for all lists, including viewer fields; typing filters labels and hints, arrows and Enter choose, Escape cancels. Options retain optional `hint` lines. |
| `Checkbox`, `Switch`, `RadioGroup` | 18 px controls inside ≥44 px rows on phones. `Switch` means "applies immediately"; `Checkbox` belongs in submitted forms. |
| `SegmentedControl` | Radix ToggleGroup, single mode; one tab stop, arrow keys between segments. Ignores deselection — a segmented control always has a selection. |
| `Dialog` | Centred modal for short decisions. Focus trap/restore, Escape, scroll lock from Radix. More than a couple of fields belongs on a page. |
| `Sheet` | Same Radix Dialog, anchored to an edge. `bottom` (phone default, ≤88 dvh, safe-area padded, grab handle) or `right` (desktop inspector). |
| `Popover` | Non-modal transient surface: filters, small menus, the account menu. |
| `Tooltip` | Supplementary only — tooltips do not exist on touch, so nothing essential lives here. `TooltipProvider` is mounted once by the shell. |
| `Tabs` | Underline + weight change marks the active tab. `TabsPanel` is the content. |
| `Badge`, `StatusBadge`, `StatusDot` | See §5. |
| `ConnectionPill` | `connected` / `degraded` / `disconnected` / `unknown` for Home Assistant. |
| `Panel` | The app's one container: bordered paper, optional header/footer, `flush` for tables, `fill` for workspace columns. |
| `EmptyState` | Icon, title, description, `bullets` (what *will* be here), actions, provenance `note`. The default look of an unfinished screen. |
| `Skeleton` | Static, unanimated placeholder. |
| `Kbd` | One key cap; compose for chords. |
| `Toast` | Module-scope store + `ToastViewport` (mounted in the root layout), no dependency. Outcomes of user actions only — never background events, because a toast nobody sees is a lost message. Errors persist until dismissed; other tones auto-dismiss. |
| `DataTable` | Dense, quiet, deliberately dumb: sorting/filtering/paging belong to the URL, not to component state. Sortable headers are real `<button>`s with `aria-sort` on the `<th>`. |
| `Breadcrumb` | House trails; the last crumb is `aria-current="page"` and never a link. |
| `Avatar` | Initials over a tint of the person's display colour; deterministic fallback colour from the name. |
| `ProgressBar` | Determinate, or a **static** striped track when indeterminate. |
| `Spinner` | The only looping animation; stops looping under reduced motion. |

Shell (`src/ui/shell`): `AppShell`, `SidebarNav`, `MobileTabBar`, `GlobalSearch`, `UserMenu`,
`HouseMark`, `PageScroll`, `PageHeader`, `Workspace`, `nav.ts`, `sidebarStore.ts`.

Helpers: `cn()`, `focusRing`, `focusRingInset`, and `status.ts` (pure, React-free, so the worker and
tests can use it).

`cn()` has no `tailwind-merge`, and that has one consequence worth knowing: **conflicting utilities
are resolved by stylesheet order, not by class-list order.** Appending the caller's `className` last
does not make it win — `p-1.5` after `p-3` still loses. So primitives do not set utilities callers
commonly override; they expose a prop instead (`Popover`'s `padded`, `Button`'s `size`, `Panel`'s
`flush`) or let `className` replace the default outright (`HouseMark`). Margins, `hidden` and grid
placement are safe to pass, because nothing sets them.

## 5. States

Six status kinds, each with its **own glyph** as well as its own colour:

| Kind | Glyph | Means |
|---|---|---|
| `ok` | check | Nothing due; last completion is inside the interval. |
| `due` | clock | Due now or within the household lead time. |
| `overdue` | warning triangle | Due date passed, no completion recorded. |
| `blocked` | ban | A supply is missing, or a professional is booked. |
| `unknown` | question | No data. **Never a value** — not zero, not "fine". |
| `stale` | cloud-off | The last reading is too old to trust. |

`unknown` and `stale` are different on purpose: "we have no reading" is not "we have an old
reading", and neither is "everything is fine". `STATUS_URGENCY` sorts `overdue → due → blocked →
stale → unknown → ok`; `unknown` ranks **above** `ok` because missing information is something to
look at.

Rules:

- **No colour-only meaning.** Status carries a glyph; selection carries a left rule *and* a tint;
  the active tab carries an underline *and* a weight change; a required field says "(required)".
- `Badge` wherever there is room for words. `StatusDot` only in dense rows, and it still carries an
  accessible name (pass `label={null}` only when the same status is spelled out in adjacent text).
- **Empty ≠ zero.** An empty screen gets an `EmptyState` that says what will appear and where it
  comes from. Never a "0" tile, never a placeholder chart, never an invented statistic.
- Loading is a `Skeleton` or a disabled control with a spinner — never a layout that jumps.
- Errors are specific about what failed and what was *not* changed. Sign-in is the one place with a
  deliberately generic message ("Wrong username or password"), with rate limiting as the single
  exception ("Too many attempts, wait a minute") because lockout and a typo need different
  reactions.

## 6. Keyboard conventions

| Key | Effect |
|---|---|
| `Tab` / `Shift-Tab` | Move between controls. Every interactive element is reachable. |
| `/` | Focus the global search — suppressed while typing in a field or contenteditable. |
| `Escape` | Close the top dialog, sheet, popover, select or tooltip; clear the search field. |
| `Enter` / `Space` | Activate the focused control. Password fields carry `enterKeyHint="go"`. |
| `↑` `↓` | Move within a Select/menu list. |
| `←` `→` | Move between tabs and segmented-control segments (one tab stop per group). |
| `Home` / `End` | First/last item in a Radix list. |

Also:

- **Skip to content** is the first focusable element on every app page (`#main`).
- Focus is always visible: a 2 px `ring`-coloured outline, offset 2 px (inset where an offset ring
  would be clipped). No component ever sets `outline: none` without a replacement.
- Focus order follows the DOM; nothing uses a positive `tabindex`.
- Dialogs and sheets trap focus and restore it to the trigger on close (Radix).
- **Back to equipment** returns focus to the same file if it is still visible,
  even after a tab change or a new filing changes the gallery.
- The sidebar is a plain list of links — one tab stop each, `aria-current="page"` on the active row.
  No roving-focus widget to relearn.

## 7. Phones (below `md:`, 768 px)

Phones are for doing the work in front of you: instructions, completing a task, taking a photo,
checking a supply, finding a piece of equipment. Desktop is for planning and for the house model.

- Sidebar is replaced by a **bottom tab bar** with the same four sections in the same order; the
  active tab gets a tinted roundel plus a heavier stroke. Settings moves into the account menu.
- Every touch target is ≥44 px. `IconButton` grows to 44 px below `md:`; checkbox, switch and radio
  rows are ≥44 px tall even though the control itself is 18 px.
- Detail surfaces are bottom `Sheet`s (grab handle, ≤88 dvh, `env(safe-area-inset-bottom)` padding),
  not centred dialogs.
- `viewport-fit=cover` plus safe-area padding on the top bar, the tab bar and bottom sheets, so the
  notch and home indicator never overlap content.
- Toasts sit above the tab bar, centred, within thumb reach. Only the latest routine success
  occupies a slot. Messages with descriptions, warnings, errors and actions take priority.
  Dismissing an upload error leaves the underlying editor open. Retrying a failed action
  clears its previous error on reply while preserving unrelated messages.
- Tables hide `desktopOnly` columns rather than shrinking to unreadable; wide content scrolls inside
  its own container so the page never scrolls sideways.
- The account menu, search hint key caps and tooltips degrade gracefully: nothing important is
  reachable only by hover.

## 8. Login (`/login`)

Centred card on a masked drafting grid — architectural, not cute. Behind
`VH_SHOW_ACCOUNT_HINTS`, the household members are pre-listed as avatar buttons: clicking one fills
the username and focuses the password field. That is deliberate user enumeration, and it is the
right trade for two accounts on a private hostname (see
`docs/design-notes/auth-security-operations.md` §3.7).

- The `username` input is **always in the DOM** — visually hidden when hints are shown, never
  removed and never `display: none` — so iOS Passwords and other managers can fill it and offer to
  save the pair. "Sign in as someone else" reveals it.
- "Keep me signed in" defaults to **on** (30 days of inactivity), wired to `rememberMe`.
- `next` is validated by `safeNextPath` (same-origin relative paths only), so a crafted Home
  Assistant notification link cannot bounce the user off-site after sign-in.
- On success the page does a **full navigation**, not a client push, so the proxy and every server
  component see the new cookie on the first request.
- Recovery is CLI-only (`pnpm vh-admin set-password`), stated in small text on the page. There is no
  mail transport, so there is no reset link to send — and none to steal.
- **Passkeys.** The username field carries `autocomplete="username webauthn"` (and the password
  field `current-password webauthn`, because with avatar hints the username field is visually
  hidden and the password field is the one people focus) and, where
  `PublicKeyCredential.isConditionalMediationAvailable()` says so, the page starts a conditional
  passkey request on load: the browser lists this site's passkeys in the username autofill. A
  secondary "Sign in with passkey" button starts the modal request (aborting the conditional one).
  Both end in the same full navigation to `next`. A dismissed prompt says "cancelled"; any refusal
  (unknown passkey, inactive account) gets one generic message pointing at the password.

## 9. Settings → Security

Reads a **fresh** session (bypassing the 60 s cookie cache) because it shows and revokes sessions.

Panels: Password, **Passkeys**, Signed-in devices. The Passkeys panel lists the user's own passkeys
(name, provider when the AAGUID is known, synced vs this-device-only, not-backed-up warning, added
date), adds one ("Add a passkey", named automatically; a session that signed in more than 10
minutes ago gets "For security, sign in again to add a passkey." with a sign-in-again button that
returns to this page), renames inline and deletes behind a
confirmation that notes signed-in devices stay signed in. Owners remove *another* member's passkeys
from Settings → Users → Manage member ("Remove passkeys", two-step).

Signed-in devices lists **every** active session of the user (unexpired, impersonations hidden),
this device first and then newest first, with the total in the panel subtitle. The first 20 rows
are shown with a "Show all N sessions" button below them; "Sign out others" reaches every session
whether or not it is shown. The list is read from the `session` table
(`src/server/queries/settings/sessions.ts`), not Better Auth's `/list-sessions`: in 1.7.5 that
endpoint stops at the adapter's 100-row `findMany` default, so a user with more sessions saw only
the oldest 100, usually without the device in hand. `freshAge` is 0, so there is no "not fresh"
state to render; the page's own fresh `getSession` read is the gate. Password change and
single-session revoke work from any valid session.

## 10. Maintenance screens

The maintenance slice is five routes plus one export handler. Server components by default, server
actions for every write, client components only where a decision needs a form.

| Route | What it is |
|---|---|
| `/today` | The daily list of work and scheduled visits, with shortcuts to the next action. |
| `/tasks/[id]` | One task. The primary phone screen. |
| `/plans`, `/plans/new`, `/plans/[id]` | The recurring obligations and the form that defines them. |
| `/tasks/new` | Add one-time work from Today. Recurrence, instructions, assignment and materials are available under **Repeat or add details**. |
| `/procedures`, `/procedures/[id]` | Written instructions, versioned on each save. |
| `/history` | What was actually done — and what was not. |
| `GET /api/exports/maintenance` | JSON (all datasets) or CSV (one dataset), with the §8.4 envelope. |

Code: pages under `src/app/(app)/{today,tasks,plans,procedures,history}`, reads in
`src/server/queries/maintenance/*`, writes in `src/server/actions/maintenance/*`, client components
and the pure helpers in `src/features/maintenance/*`. The helpers are React-free and tested
(`tests/unit/features/maintenance/`): `grouping.ts` (which section a row belongs to), `dueDate.ts`
(every date and due phrase in the slice), `materials.ts` (pre-fill and the short-line diff),
`schedule.ts` (form ↔ `RecurrenceRule`, and the preview), `progress.ts` (resume position).

### 10.1 The rule the whole slice is shaped by

In **Today → Add work** or **Maintenance plans → New plan**, type a title first.
If it names one piece of equipment or one system unambiguously, **Use** selects it in one
step. Editing the title leaves your choice in place. You can also search the picker by room,
manufacturer, model or product code. It includes model details from Home Assistant when
one linked device identifies the unit and agrees with its saved details.

In **Add work**, **Whole property** is a shortcut for general work.
**Today**, **Tomorrow** and **In a week** set the deadline using the household calendar.
Applying a suggested repeat carries the deadline forward as the first due date. Undo keeps
edits to that date. These shortcuts never set a date for previous work.

If a new task or schedule loses its save reply, the form holds the submitted details and
offers **Confirm original task** or **Confirm original schedule**. Keep the same tab and
session to recover the result. A confirmed retry opens the original work without creating a
second copy. After a reload or sign-in change, check Maintenance plans before starting over.

When editing a plan, changes to separate fields can save together. For example, renaming
a plan leaves a newer pause in place. If two people change the same field, compare the saved
and draft values together and choose which to keep. **Confirm original changes** checks the
same edit after an interrupted reply. Later changes stay in place.

On Today, choose a task title to see the work or choose its equipment name to open
**Maintenance**. For a condition alert, the name opens **Connections** so you can check
the reading. A system name opens the system. Equipment links on tasks and schedules
use each record’s own target, even when the schedule now points to a different unit.

AGENTS.md rule 6 — **never fabricate maintenance history** — is a UI problem as much as a schema
one, because every convenient shortcut is a way to write a lie. So, concretely:

- **Record work…** on a due or ready task opens its completion form. The task title opens the full record.
  History and stock change only when the user confirms the completion.
- **Add supply** opens a search inside Record work. Supplies saved for the equipment appear
  first, with their saved amount when it is unambiguous. Edit or remove an added supply
  without changing the plan. Required supplies start with the planned quantity. Optional
  supplies start at zero and have a shortcut for the suggested amount. Browse additional
  matches with Next and Previous. The list excludes supplies already on the form. If you remove
  the last supply you just added, reopening the list restores its search with fresh results. A work
  record and its corrections can include up to 120 supplies across the plan, instructions
  and equipment.
- For a tracked supply, the app looks for a single lot with enough stock on the work date.
  It prefers an open lot, then earlier expiry and purchase dates. It does not combine lots
  or open kits. Later deliveries cannot cover earlier work, and later recorded uses still
  count against the available quantity. Changing the date or amount clears the stock
  adjustment choice. The receipt links back to each supply.
  Opening an individual completion from History or search shows the recorded amounts,
  notes, photos and any shortfall directly, including on phones. Open the equipment,
  system or supply from this entry to check its current details.
- **A schedule anchor is not a completion.** Plan setup and the plan page say so in words; History
  shows no row for it, and the task header spells out where the next date came from
  (`anchorWording`).
- **A snooze is only a reminder.** The dialog says what it does not touch, and it is per person.
- **A postpone keeps `original_due_date`**, and the row shows both dates.
- **A skip requires a reason** and is labelled "skipped" everywhere, never "completed".
- **Scheduled visits** lists agreed appointments in the next 30 days in date and time order.
  A visit can appear before its task deadline enters the overview. Requests and concluded visits
  remain accessible from the task. The task stays open until the user records its outcome.
  Moving the due date to match an appointment is a separate choice. Selecting a provider shows their saved phone and email beside the booking fields.
  Closing a reschedule keeps the draft on the task. Loading a newer booking explicitly replaces
  the reviewed details if another member has changed the appointment.
- **A recovered condition reading closes nothing.** §6.5's three choices are the only way out.
- **Do again** on a completed one-time task or its History entry opens a new task for today
  with its original title and target. Current instructions carry over. Choose a new version if
  the old one is no longer available. Readings, notes, bookings, materials used and assignments
  stay with the previous work. An existing open task with the same title and target gets an
  **Open matching task** link. If someone finishes matching work while you edit, cancel
  the draft and reopen the receipt to start again. **Ask me later** points to an existing
  waiting schedule with the same name, target and repeat interval. Voiding the original
  completion reopens its task and leaves separate work open. Voids, replacements and
  recurring or condition work are excluded from **Do again**.
- **Receipt actions → Void this completion** shows which follow-up would be cancelled. The
  original entry stays in History with the reason. Earlier work links to the recorded outcome
  and uses the original date precision.
- **Reopen** and **Void** can cancel only the untouched follow-up that the selected entry
  generated. If the schedule moved on, the unit was replaced, the follow-up has activity or
  the relationship cannot be verified, the receipt explains why. A link opens the current task.
  The server checks again before restoring the previous schedule and reversing any stock changes.
- **An approximate anchor never gets an exact overdue count** — the wording becomes "estimated
  overdue" rather than "overdue by 47 days".

### 10.2 `/today`

**How records connect** shows how work on equipment moves from a plan to a task
and then to history. Select a step to see related records and where to go next.
Equipment opens an installed unit's manual or, if none is linked, a unit's Home
Assistant connections. Under **Equipment**, **Systems** highlights the largest
group of two or more units with matching House symbols and no active system.
Follow the link to see that group, then choose which units to include. If there
is no such group, the link opens the Systems overview.

Plans opens a new plan with that unit selected, or its
maintenance tab if it already has an active or paused recurring plan. Examples
create no records. **View tasks** moves focus to the work queue and keeps its
filters. The map remembers whether you left it expanded on this browser.

Five sections from `groupToday`, in this order: **Needs attention** (overdue or due today, split
into yours / shared / the other member's), **Ready to do** (inside 7 days), **Condition alerts**
(HA-derived, with the reading and the threshold), **Blocked / waiting**, **Upcoming 30 days**. A
sixth panel lists plans still waiting for a starting point.

Blocking beats the due date: a task you cannot start is in "waiting", not in "needs attention".
Condition work gets its own section at any due date, because the row needs the battery reading
beside it. Sort is `(priority DESC, due_date ASC)`, exactly as §3.3 specifies.

Row actions are **Open**, **Snooze 1 day** and **Postpone…** — the two that need no decision, plus
the one that needs a small one. Snooze is hidden if you are not a recipient or your
reminder is already snoozed to tomorrow’s delivery time or later. A stale shortcut
also preserves that reminder. Open the task to choose an earlier date if needed.

Phone reminders also offer **Done** for simple due work. The reminder names any supplies
that tapping Done will deduct. **Complete…** opens the work form when more detail is
needed. Blocked work and condition reviews open at the task. If the task or deduction
changed after the reminder went out, the bell shows **Work wasn’t recorded** with a link
to review it. Finishing, skipping or cancelling the task clears that warning.

The health banner reads `integration_status` **and** `worker_heartbeat`, and keeps them apart: a
stale heartbeat means the *worker* is down, which is a different sentence from "Home Assistant is
unreachable". With no status row at all it says so — `unknown` is never rendered as healthy. When
everything is fine it collapses to one quiet line.

No page in this slice shows a computed statistic. Counts are counts of rows on the screen.

### 10.3 `/tasks/[id]`

The phone screen. Header (status, due, original due when postponed, assignee avatars, priority,
effort), the target with **Locate in house** (`/house?sel=equipment:<placementId>`, falling back to
`asset:<id>` / `room:<modelNodeId>`; a system says it has no single place), the condition panel
where relevant, the frozen instructions, materials with live stock, photos, the completion record,
the typed timeline, and earlier work on the same plan or unit.

- **Instructions come from the occurrence's frozen `procedure_version_id`**, never from the
  procedure's current version. Progress is stored per step and per checklist item, and the runner
  opens at the first step that is neither done nor skipped. It advances after the server confirms
  the save and keeps typed readings when a step is collapsed. **Save reading** corrects a checklist
  value independently of its checkbox. Ticking a box with an untouched field preserves a reading
  entered on another device. **Record completion** includes typed readings from collapsed steps.
  Its preview shows the values that will be saved. If a saved reading changed on another device,
  the member can compare the values before closing the task.
- For a check that asks for a photo, **Choose a task photo** reuses a picture already on the task.
  **Add photo** takes or uploads one for that check. Saving the photo checks the item. On an open
  task, **Clear photo from check** reopens the item and keeps the picture in the gallery. Closed
  tasks keep their recorded pictures beside their original checks. Older checks with no recorded
  picture say so.
- **Materials** show the ledger balance — the same number the completion transaction checks — with
  a one-click "waiting for materials" that writes a block whose reason names the parts.
- In **What it needs** or a procedure’s **Materials**, choosing a supply adds it once. Edit
  the amount beside the name. Uncheck **Required** if you may need it but typically use none.
  The work form starts optional amounts at zero. Existing notes stay with their supply, and
  archived lines can be kept or removed. Plan amounts apply to open tasks. Publishing new
  instructions leaves existing tasks on their original procedure version.
- **Photos** post to `/api/upload` (which sniffs the type and strips GPS) and are then linked by a
  server action; the input is `capture="environment"`, so a phone opens the camera.
- **Actions** live in a sticky bottom bar: Complete…, Snooze, Postpone, Waiting for…, Book a
  professional, Skip. Big targets, thumb reach, and `Complete…` first.
- **Record work** confirms the outcome, performer and time. It starts with the signed-in member
  and “Just now”. Expected material quantities are visible and editable before saving. **Change
  details or add notes** exposes other performers, earlier dates, outcomes, actual minutes and
  notes. Actual minutes start blank. An earlier date starts at day precision, and exact
  precision requires a time. A partial completion closes the task.
- **Insufficient stock** (§5.3) is handled inside the completion dialog: the response comes back
  with its lines, every field the user typed stays, each short line gets *Adjust stock up /
  Consume what's there / Note the discrepancy*, and resubmitting reuses the same `requestId` so a
  lost response cannot double-complete. The dialog stays open during submission. Escape and Close
  hide it and keep its draft and request ID. Cancel discards the draft.

### 10.4 `/plans`

One page, not a wizard: every answer changes the schedule preview, and a wizard would hide it
behind "next". The schedule chooser offers six questions in plain language and says, for each, what
it does about drift — the difference between "6 months after it was last done" (drifts on purpose)
and "every April and October" (never moves) is the single hardest idea in the app. Under it, a live
preview of the next three dates, computed on the *server* by the same `computeNextDue` the
scheduler uses, in the household time zone, with its assumption stated.

Choose a starting point or **Ask me later**. Deferring saves a paused plan with no anchor or task.
An equipment record offers **Set starting point** for one waiting schedule and lists the choices
under **Maintenance** when several are waiting. Open work takes priority on the overview.
A recorded installation day can set the starting point. When only a month or year is known, the
form shows that precision and lets the member choose a different starting point. Setup records
no completion. If another member starts the plan or changes its target or cadence while setup
is open, the form offers to show the saved plan before trying again.

Editing a plan never rewrites open work: an occurrence is a snapshot, so changes take effect on the
next one, and the page says that out loud.
The equipment picker shows the recorded location or, when available, the room or level from House.
A note-only edit follows the plan's current equipment. If two people change its target, the form
names the latest target and keeps the draft while the editor decides which one to use.

### 10.5 `/procedures`

A published procedure opens as instructions. **Edit procedure** opens the editor, and a new
procedure opens in its first draft. Saving requires at least one step and opens the published
instructions. A manual reference with a starting page opens the attached PDF on that page.
**Paste a list of steps** adds one step per nonblank line, in order. When numbered instructions
copied from a manual wrap across lines, choose **Use 3 numbered steps** (with the detected count)
to preview the joined lines. **Undo grouping** restores the original text. You can edit each step
and add detailed instructions or checks. **Choose a saved file** on a reference
searches by document or equipment name.
Under equipment notes, **Specific unit** searches active equipment by name, location or model.
Add a model name, a unit or both. The reader links a unit note to the equipment record. A
previously linked retired unit can stay on its original note. Tool notes can be edited alongside
the tool name. For an incomplete check, tool, reference or equipment note, the button beside
**Save procedure** takes you to the missing field and keeps your other entries. It also
catches a page range that starts after it ends. Tasks separate notes for the current
unit from model notes. Expand **Notes for other units** to see the rest.
Version history links to published versions via `?version=<id>`. Under **Record checks and readings**,
open a task by its name, target and due date. The earliest open task appears first. The current reader
labels tasks using earlier instructions. A specific version shows only the open tasks using that version.
From the current instructions, **Start a task with these instructions** fills in the title and
version. Choose what the work is for and save. If work is already open, its links appear first,
followed by **Start another task**. A version published during editing can be reviewed before saving.

On Equipment Overview, **Write instructions** lets a member enter a title and one step per
line, then **Save instructions** immediately. Numbered or bulleted steps keep their order and
long lines retain their complete text. A title alone starts a draft for the detailed editor.
Both drafts and published instructions appear on the original unit. Replacing the unit preserves
that association. A manual or a general procedure can also start a set of instructions.
**Instructions from linked files** on Equipment Overview opens published steps that cite a file
kept with that unit. Two units sharing a manual can read the same instructions. The filename and
cited page identify the source. Instructions written for a specific unit stay with that unit.

**Schedule maintenance** on the current instructions carries the title and version into a
recurring plan. If the instructions were written on an installed unit, that equipment is already
selected and can be changed. For instructions made from a saved manual or other cited document,
both a one-time task and a recurring schedule select the one installed unit linked to the files
cited by that version. The field explains the choice. You can pick another unit, system or room.
When several units share the files, opening the instructions from Equipment keeps that unit
selected, including after viewing another version. Each unit has its own draft. If the unit
loses the link, the form keeps your other entries and asks you to choose the target again.
From the Procedures library, the linked units appear first with their rooms and models.
General instructions leave the choice open. If the original unit is
out of service, the form identifies it and asks where the work should happen. Creating instructions
on their own leaves schedules and work history untouched.
Existing recurring schedules appear with their targets and status. A schedule waiting for a
starting point opens directly in setup, even before its first task exists. **Create another
schedule** remains available for another unit or maintenance interval.

### 10.6 `/history`

One table, with the row type labelled: completions, voided completions, skipped, cancelled,
bookings. Filters (date range, target, types) live in the URL, so a filtered view is shareable and
survives a reload.

Exports are the whole record rather than the filtered view, because an export that silently omitted
rows is a worse file to keep. `?format=json` returns the envelope plus every dataset;
`?format=csv&dataset=…` returns one flat table and carries the envelope in `X-VH-Export-Context`
(one dataset per request rather than a zip, which would mean an archiver dependency to serve two
people on a LAN).

---

## 10. Supplies, equipment and settings screens

The three screens in this slice share one habit: **every number says where it came from, and
anything unknown says so in words.** That is the same rule as §5's status kinds, applied to
quantities, battery levels and health figures.

### 10.1 Routes

| Route | What it answers |
|---|---|
| `/supplies` | What is on the shelf, and what to buy. Filter chips (`To buy · Expiring · Kits · Everything`) and the search live in the URL, so a filtered list is a link. |
| `/supplies/new`, `/supplies/[partId]` | Define an item; see its ledger. `?edit=1` on the detail page swaps the panels for the form. |
| `/supplies/shopping` | One-time requests and reorder suggestions grouped by supplier, with copy-as-text and **Record arrival** on each line. Only confirming actual receipt adds stock. |
| `/equipment` | Every unit, grouped by location, with battery, HA link state and open-task count. |
| `/equipment/new`, `/equipment/[assetId]` | Add a unit; see one unit's whole record. `?edit=1` as above. |
| `/equipment/systems` | The groupings that span rooms: ventilation, water, electrical, network. |
| `/settings/{household,users,home-assistant,model,system}` | Configuration, with the consequence of each field spelled out. |
| `/api/exports/{inventory,equipment}` | JSON, or `?format=csv&dataset=<name>`. Both carry the §8.4 envelope. |

`/equipment` and `/projects` have their own top-level navigation links. The phone bar uses five fixed, touch-sized destinations; More exposes the remaining sections. The equipment list supports filtered multi-selection and removal with confirmation; removal preserves history and retires HA links, allowing reimport. Its header links directly to HA import.

The Equipment directory combines text search with **Filters** for an exact category or active
system. **No active system** finds units outside all active groups. Filters keep earlier selections.
Use **Select equipment → Change category** to review each old and new category, including hidden
selections. The action skips units already in that category and refuses the whole change if a
reviewed record has changed. It leaves locations, software flags, links and placements alone.

Filter by a saved lighting, network or heating and ventilation symbol for a shortcut to review
the visible **Appliance** records together. The same suggestion appears for a selection with
consistent symbols. You can change the proposed category and uncheck exceptions. References
distinguish similar names. Only checked units carry over to **Add to system**. Saving rechecks
the account, records, displayed product details, assigned rooms and House markers. Moving a
marker within the same room keeps the review valid. If a reviewed record changes,
**Refresh list** returns to the current results with your search and selection intact.
**Confirm save** checks the original request after a lost reply, even the next day.
Leaving with an unconfirmed save prompts you first.

Saving unrelated edits in an older equipment form preserves the newer category.
The same applies to product code, parent equipment, purchase price and currency,
warranty date and expected life. Changes to different fields combine automatically.
If someone changed the same detail, compare both values and choose which one to keep.
Price and currency always stay together.

Use **Filters → Status or battery → No installation date** to find installed equipment
with missing dates. Narrow the list by room, model or system, then choose **Fill dates
for N shown** to review the matches. After saving, the filter stays on the remaining units.

**Select equipment → Fill dates** sets one known installation year, month or exact day
for up to 200 installed units without dates. Hidden selections start unchecked.
The review leaves existing dates, schedules and service history alone. A partial date
retains its precision and cannot serve as the exact start of a new schedule.

**Matching model** lists models used by at least two installed physical units. Counts cover
the whole home. The current search, location and other filters narrow the results further.
The manufacturer, model, model suffix, device model code and saved product code must match.
**View N matching units** opens this list from a record and includes that unit. An unavailable
model link shows no matches until you clear it. In Systems, choose **Equipment → Matching
model** to select a set of members together. **Selected only** still shows the entire selection.

**Missing links**, **Low battery** and **Due now** show the number of affected units.
Missing links opens each record at Connections with missing links above live controls.
An alert still goes to its exact connection. Due now uses the household date, even before
the first reminder. It includes condition alerts and work due today or earlier, leaving
blocked and booked calendar work in its own section on Today. Tap a single due task by
title or open the equipment for its Maintenance tab while filtering by Due now.
**Filters → Status
or battery** also finds linked batteries whose readings are old, invalid or unavailable.
Low battery uses a current percentage at or below the household threshold. A reading
alone does not mean a sustained condition has triggered work. To organize results from
a plain text search, choose **Select N shown**.

Choose **Select equipment** to select or clear all visible units in one room while keeping
other rooms and hidden selections intact. When only one room is visible, use **Select all
filtered**. Outside selection mode, **Locate** goes straight to the unit's verified marker in
House. **Room** opens a known room when there is no exact position.

**House symbol** groups units by the symbol saved on their current physical marker. Choose
**All lighting** to see lamps, spots and LED bars across rooms, or pick an exact symbol.
Counts include the current search and other filters. **No saved symbol** includes automatic
markers and records without a verified position. The filters never infer a device type from
an entity name or change a category. **Deselect hidden** drops only the selections outside
the current results. The category and system reviews show each saved symbol and recheck
it on save. Header and directory searches also match saved symbols and their groups.

On filtered results, choose **Select N shown** to start with every match selected. After changing
categories, the result offers to group the same units. After grouping, it offers to change their
categories. Each follow-up opens its own review with the original selection, even if a filter now
hides some units. A new search or selection clears the shortcut.

Open **Systems** in the sidebar or under **More** on phones. The header search finds a system by its name, kind or a
member’s name. The preview identifies the member when it explains the match. Project and search
links open the matching group directly.

Search equipment, places and systems with or without accents. For example, `ylakerta`
finds `Yläkerta`. Combine a floor and a room name to distinguish rooms with the same name.
An equipment result explains when a previous name, House symbol or Home Assistant detail
helped find the match.

The header also finds installed and planned **Routes** in the current House model. Combine a
route name or type with a room, floor, endpoint or size. Paste the displayed **Ref** to
find a particular run when several have the same name and medium.
Open a result to review its assignment
in Systems or choose **Locate** to show the run directly in House. The result shows
the status and location so you can tell similar runs apart. After opening a system
or a route in Systems, refocus the header to compare the next match without retyping.
The list refreshes and highlights the last result if it still matches.

On an equipment result, **Locate** goes to the verified House marker.
**Room** opens a mapped room when the exact position is unknown.
Arrow down moves from the equipment record to the available map shortcut.

Choose **View active equipment** on an active system to open Equipment with the group already selected.
The Systems overview counts each unit once, even if it belongs to several active systems.
**Review ungrouped units** goes directly to **No active system** in Equipment.
This filter stays in the URL so you can return to the remaining units.
**Due now**, **Missing links** and **Low battery** count only units in the current group.
Search within that group, open a record and return to the same selection. An unavailable or
ambiguous system link keeps the results empty until you clear the filter or choose another system.

**Select equipment → Add to system** groups the selection in a new or existing active system.
For a new system, **Also cover** can include the verified rooms of the selected equipment.
It starts off. Check the rooms before including them, especially for hidden selections.
Review includes units hidden by the current filter and marks existing members. Additions leave
other memberships, roles and coverage intact. Open **View system** to see just that group, then
**All systems** to return to the list. From any current unit, **Connections → Add to system**
opens the same review without leaving the record. Its memberships link directly to each group.

If a connection drops while saving a system, membership or route link, **Confirm save**
checks that same submission using the original account. Once a change is saved, confirmation
recovers the result without repeating it, even after another member edits the system.

**Saved systems** puts active groups first, with direct links to open work or plan
setup. Search by system, equipment, model, room, route, endpoint, task or plan.
Matches within a group lead to the relevant record. Decommissioned systems remain
searchable. **Group more items** jumps to remaining setup choices.

Open a system for its full equipment list. **Locate** goes to a verified marker in House and
**Room** goes to the room when only that is known. A system’s declared coverage stays separate
from each unit’s location. The system page also shows its own open tasks and recurring schedules.
Choose **Add work** or **Schedule maintenance** on an active system to preselect the group.
The task and supply totals apply once to the whole system. Each system has separate drafts.
Expand **Equipment work** for tasks on current members. The attention count uses the same
rules as Today. Each task opens on the unit being serviced. The group's own work stays separate.
Systems with more than 12 members show the first 12. Search the whole list by name,
room, floor, role, model or saved House symbol. The location filter distinguishes rooms
on different floors. Former members remain available with their status while the location
summary counts only installed and planned units. A level-only marker does not establish a room.

**Set up my systems** turns saved equipment symbols and route types into suggested
groups. Review them together and choose **Include planned items** only if you want
to group future equipment or routes. Expand a group to rename it, search its units
or routes and leave out exceptions. Search keeps other checked items. **Undo**
restores the previous selection without changing your names.

**Create systems** saves the checked groups together, up to 200 units and 200 routes
in one save. Drawings, existing systems and room coverage stay unchanged. Choose
**Confirm save** after a lost reply. The result offers **Open system** and **Start
a plan** for each new group without starting maintenance automatically.

Before the first active system, eligible equipment groups appear above unassigned
routes. Open a group to review its members. The page keeps the sections in place
while you work, even after you create your first system.

**Group equipment from House** starts with current equipment that has an explicit House
symbol and no active system. Heating and ventilation have separate groups with editable
names and matching kinds. A single unit opens directly in review. Open a larger group
to filter and choose units, or use **Review all** to start with the whole group
selected when it fits. Use **Edit selection** to change which units are included.
Review the rooms and symbols, then select an existing system or edit the suggested name
and kind. When creating a system, optionally include verified equipment rooms in coverage.
Returning to selection clears this choice. Categories and placements stay unchanged.
On an open active system, **Add equipment from House** offers the same groups and
keeps that system as the destination. Review the selected units together before saving.
When one to three ungrouped symbols match the system type, the review shortcut opens
with just those units selected. Heating and ventilation use separate suggestions.
Tasks keep their original target if a schedule moves later. **View system** returns to the
group from either a task or a plan.

In **Systems → Edit**, change the name or status under Details. Search Equipment by name, room, manufacturer, model or category.
When an active system already has the name you typed, review the match. In Add to system
you can reuse it without losing the selection. Ordinary creation and editing still allow
a separate same-named system after confirmation. The House grouping and route shortcuts
require distinct names. A change to the matching systems during review requires a fresh check.
Use Coverage for places served even if the equipment is elsewhere. Each tab counts its selection.
If the rooms with installed equipment are served, choose **Add equipment rooms** to include
the listed rooms once. An assigned room takes precedence over a marker. You can uncheck
individual rooms or undo the addition without losing manual choices. These additions follow
the equipment selection until Save. Saved coverage then stays independent of equipment moves.
Bulk changes affect only the visible matches. **Selected only** helps review the result before Save.
That review starts with all checked items and has its own search. Leave the review to restore
your original search. **Deselect hidden** drops only the items outside the current results.
When you uncheck saved units or places, the footer shows how many will be removed.
**Undo removals** restores them and keeps any new selections. New systems created by
hand start with type **Other**. The House shortcuts suggest a type from the chosen
symbols or routes. Use a model or product code to distinguish similar units.
Closing a changed dialog pauses it on the current Systems page. **Resume** reopens the
draft with its original checks. Cancel discards edits. A paused draft blocks deletion.
Deleting a system rechecks the account, version, members and coverage you reviewed.
A system can hold 200 units and 100 places. A saved role stays with its
member. Equipment that has gone out of service stays listed until explicitly removed.

On the **Systems** list, **Unassigned routes in House** groups the available drawings by type.
When two or more known types have no active system with their name or kind, **Review systems**
offers to create one system per type in a single save, up to 200 routes in total. Expand
each group to inspect the runs. Uncheck an exception, or filter by name, reference, room
or endpoint and choose **Leave out matches**. Search keeps other routes selected and
shows how many are outside the results. The footer shows the total across all checked
groups, including planned routes and equipment. Individual choices survive switching groups
or planned runs off and back on. Empty groups skip their equipment too. The review
can also include ungrouped equipment when one to three saved symbols match a type.
Check the units you want under each group. Unchecking the group leaves its units out.
If a selected route or unit changes, none of the groups are saved. Room coverage
and drawings stay as they were.

Choose the type to start with an empty selection or **Review all** to review up to 200
runs of that type together, including planned runs. **Edit selection** lets you adjust the list.
The **All** status includes both installed and planned routes in a single search.
Inside a system, expand **Routes** to find linked runs by name, medium, room, endpoint or
installation status. **Show more** reveals the next matches. These filters leave links intact.
Choose a type, select the runs you want and review them together. Choose an active system or
create one in the same save. A selection of one known type can suggest an editable name and
kind for a new group. A change to a reviewed route prevents the entire save, including creation.

When creating a system from routes, up to three ungrouped units with related House symbols
can appear beside the name. These are suggestions by symbol only. Check the units you want.
For larger sets or different symbols, expand **Add equipment from House** to include equipment
in the same save. The symbol filter starts with a related group when available. Choose
**Any symbol** to see all candidates. Nothing starts checked. Selected equipment stays with
the new system draft, and **Selected only** shows the full list across filters. If equipment
changes during review, the system and route links stay unsaved too.

**Link routes** in a system opens available runs from the current House model. The type filter
starts on a matching group when possible. Choose **All types** to see other media. Review installed
and planned runs separately. **Selected only** shows the entire selection across both lists.
**Link** saves up to 200 at once. Each run belongs to at most one system. **Unlink routes** lets
you correct a link, including on an old drawing, without changing its points, photos or dates.
Removed and unresolved runs are counted separately from current ones. Length refers to the path
drawn on the map. Linking routes to an existing system leaves members and coverage unchanged.

On an active system page, expand **Routes** to move matches straight to another active system
or split them into a new one. The review includes all matching current routes, even beyond
the first page. **Edit selection** lets you uncheck runs. Similar names have a reference
to help tell them apart. Up to 200 routes move together. Archived and unresolved runs stay
behind, as do the original system, its members, coverage and work.
When opening a specific route from House or search, **Move this route** takes just that
run to an existing or new system in one save. Only active source systems offer this shortcut.

### 10.2 Quantities

Everything is integer thousandths in the database and unit-aware on screen
(`src/features/inventory/units.ts`):

- A whole amount never grows a decimal tail: `2000` is `2 pcs`, never `2.000 pcs`.
- A kit counts in **kits**, because that is what is on the shelf — `1 kit`, `2 kits` — even though
  its stored unit is `pcs`.
- A comma is accepted on input, because a Finnish keyboard produces one; the decimal separator on
  output is always `.`, because those strings end up in CSV and in copy-as-text.
- A **negative** balance renders as negative, with an `overdue` glyph and a "reconcile" call to
  action. It is how a noticed discrepancy is recorded honestly (§1.8), and clamping it to zero
  would hide exactly the row somebody needs to see.

Shopping forecasts include required quantities from open tasks. Optional supplies appear in
the outlook with a separate total. Open a task directly from that list to check its requirements.
In **Add to shopping list**, choose **New supply** to save an item and request it once
in the same step. An empty catalog opens that form directly. If an active supply has
the same name, choose it to review its existing request. The stock balance stays unchanged.
Enter in the name moves to quantity. Enter on a valid quantity saves the request.
You can check the list of existing supplies and return to what you typed before choosing one.
Shopping accepts a one-time quantity from the list or from a stocked supply record. It shows
the larger of that request and the forecast restock amount, since one purchase covers both.
Recording an arrival reduces the reviewed request by the quantity actually received. A partial
arrival leaves the rest on the list. A future delivery can be entered on the supply record and
leaves the request outstanding. An arrival can also be recorded as stock only. Removing a request
keeps any automatic suggestion. The equipment consumables list uses the same household date as
the supply record when showing what is on hand.

### 10.3 The kit rule, said out loud

Every kit surface carries one sentence verbatim, from `src/features/inventory/labels.ts`:

> Stock is counted where the goods physically are; opening a kit moves its contents to the
> component parts.

It appears on the list when the `Kits` filter is on, on the part detail page, in the "Open a kit"
dialog, and next to the "this is a kit" checkbox — which is the moment somebody forms a mental
model of how counting works. `is_kit` is not editable afterwards: the ledger rows already written
mean different things on each side of that line.

### 10.4 Battery, and the words for "we do not know"

`src/features/assets/battery.ts` is the only place a battery reading becomes text, and it has no
code path that produces `0 %` from a missing reading (AGENTS.md rule 8):

| Reading | Shown as | Status kind |
|---|---|---|
| A recent number | `72 %` | `ok`, or `due` at or under the household threshold |
| A number older than the stale window | `Last read 40 %` | `stale` |
| `unknown` / `unavailable` / non-numeric / no link | `Battery unknown` | `unknown` |
| A real `0` from HA | `0 %` | `due` |

`stale` and `unknown` stay distinct on screen, because "we have an old reading" and "we have no
reading" call for different actions.

### 10.5 HA link states are not all failures

**Room matches** shows suggestions and undecided areas first. Confirmed and rejected
matches have a compact row. Choose **Change** to revise one. Floor choices show floors,
and areas offer rooms and zones. **Start over** clears a decision. A change in another
tab requires a fresh review. Changing an area sets the location for future imports and
leaves existing equipment in place.

**Manage** and **All rules** in Equipment open reminder rules directly, skipping the device
importer. Return to the unit’s Connections tab or open **All Home Assistant settings**.

**Reminder rules** in Home Assistant settings use household battery levels and times by
default. Filter saved rules by name, address, equipment, supply or status. Expand **Task
details** to check the title template and fallback supply. Choose **New rule** and one
reading to search the registry by device, room, name or address.
For low-battery rules the search lists the monitored level of each eligible device. A low
reading without a linked unit raises a warning. A task needs equipment for its history.
An enabled rule for a single reading takes priority over equipment and whole-house rules.
The low and clear limits are inclusive. Both forms check each effective pair before saving.

On an equipment record, **Connections → Battery reminders** shows which rule applies
to each monitored battery. The **Set battery reminder** shortcut previews the household
defaults for an unambiguous reading. Confirm once to watch that reading. The rule follows
the registry entry through renames and remains on that entry when a connection is repaired.
An existing rule opens in Settings for review.

In Equipment, choose **Filters → Status or battery → Has battery link**, then **Review
battery reminders** for the shown units. This also works for low and missing readings.
To choose individual units, use **Select equipment → Battery reminders**.
Review up to 200 direct battery links together. Visible eligible
units start checked and hidden ones start unchecked. Existing and paused rules, shared or
unmonitored readings and open battery work stay unchanged. The save checks each selected
link and the household settings again. No reading is needed to set a reminder.

A Home Assistant rename updates the active connection by registry ID. Names originally imported
from the device follow it automatically until edited locally. History stays in Settings. The bell
stays quiet. A missing connection needs review only while its identity is absent or uncertain.
Returning stable IDs restore their links on current equipment. A different device requires confirmation.

For a brand-new replacement, **Use same model** fills the saved manufacturer, model and
product code. Review or edit them before saving. Blank fields stay unknown. Enter the new
serial number separately and set its expected life later in **Edit details**. The same
shortcut is available when recording work. Copying Home Assistant links is opt-in in both
forms. For a battery change, leave whole-unit replacement unchecked.
Closing an edited replacement keeps it with this open record across equipment tabs.
Use **Resume replacement** on Overview to continue or **Cancel** to clear the draft.

**Replace equipment** lets you choose a recorded spare. Planned units appear first and
the selection starts blank. Check the room, model and status, especially when choosing
equipment already in service. The swap date becomes the replacement’s installation date.
The spare keeps its assigned location or inherits the old unit’s assignment if it has none.
Only live Home Assistant connections can be copied. Retiring equipment also retires its
missing links and closes their warnings. Open **Previous unit** in Quick access to
check the original record and service history.
Use **Move active system memberships** to put the replacement in the same systems
with the same roles. This is optional. If the spare already has a conflicting role,
resolve the difference or leave the option off. Past work and open tasks stay with
their original unit.

Search and the equipment directory also recognize previous equipment names from the change
history. Paste a full Home Assistant entity ID to open **Connections** on matching equipment.
Results distinguish an explicit link from a visible reading on a linked device. If a
device belongs to multiple units, each appears once. A previous ID
is a search clue only while it has a single recorded owner and no current owner. Search shows
the current equipment title and explains historical matches. It never changes links.

### 10.6 `/history`

One table, with the row type labelled: completions, voided completions, skipped, cancelled,
bookings. Filters (date range, target, types) live in the URL, so a filtered view is shareable and
survives a reload.

Exports are the whole record rather than the filtered view, because an export that silently omitted
rows is a worse file to keep. `?format=json` returns the envelope plus every dataset;
`?format=csv&dataset=…` returns one flat table and carries the envelope in `X-VH-Export-Context`
(one dataset per request rather than a zip, which would mean an archiver dependency to serve two
people on a LAN).

---

## 10. Supplies, equipment and settings screens

The three screens in this slice share one habit: **every number says where it came from, and
anything unknown says so in words.** That is the same rule as §5's status kinds, applied to
quantities, battery levels and health figures.

### 10.1 Routes

| Route | What it answers |
|---|---|
| `/supplies` | What is on the shelf, and what to buy. Filter chips (`To buy · Expiring · Kits · Everything`) and the search live in the URL, so a filtered list is a link. |
| `/supplies/new`, `/supplies/[partId]` | Define an item; see its ledger. `?edit=1` on the detail page swaps the panels for the form. |
| `/supplies/shopping` | One-time requests and reorder suggestions grouped by supplier, with copy-as-text and **Record arrival** on each line. Only confirming actual receipt adds stock. |
| `/equipment` | Every unit, grouped by location, with battery, HA link state and open-task count. |
| `/equipment/new`, `/equipment/[assetId]` | Add a unit; see one unit's whole record. `?edit=1` as above. |
| `/equipment/systems` | The groupings that span rooms: ventilation, water, electrical, network. |
| `/settings/{household,users,home-assistant,model,system}` | Configuration, with the consequence of each field spelled out. |
| `/api/exports/{inventory,equipment}` | JSON, or `?format=csv&dataset=<name>`. Both carry the §8.4 envelope. |

`/equipment` and `/projects` have their own top-level navigation links. The phone bar uses five fixed, touch-sized destinations; More exposes the remaining sections. The equipment list supports filtered multi-selection and removal with confirmation; removal preserves history and retires HA links, allowing reimport. Its header links directly to HA import.

### 10.2 Quantities

Everything is integer thousandths in the database and unit-aware on screen
(`src/features/inventory/units.ts`):

- A whole amount never grows a decimal tail: `2000` is `2 pcs`, never `2.000 pcs`.
- A kit counts in **kits**, because that is what is on the shelf — `1 kit`, `2 kits` — even though
  its stored unit is `pcs`.
- A comma is accepted on input, because a Finnish keyboard produces one; the decimal separator on
  output is always `.`, because those strings end up in CSV and in copy-as-text.
- A **negative** balance renders as negative, with an `overdue` glyph and a "reconcile" call to
  action. It is how a noticed discrepancy is recorded honestly (§1.8), and clamping it to zero
  would hide exactly the row somebody needs to see.

Shopping accepts a one-time quantity from the list or from a stocked supply record. It shows
the larger of that request and the forecast restock amount, since one purchase covers both.
Recording an arrival reduces the reviewed request by the quantity actually received. A partial
arrival leaves the rest on the list. A future delivery can be entered on the supply record and
leaves the request outstanding. An arrival can also be recorded as stock only. Removing a request
keeps any automatic suggestion. The equipment consumables list uses the same household date as
the supply record when showing what is on hand.

### 10.3 The kit rule, said out loud

Every kit surface carries one sentence verbatim, from `src/features/inventory/labels.ts`:

> Stock is counted where the goods physically are; opening a kit moves its contents to the
> component parts.

It appears on the list when the `Kits` filter is on, on the part detail page, in the "Open a kit"
dialog, and next to the "this is a kit" checkbox — which is the moment somebody forms a mental
model of how counting works. `is_kit` is not editable afterwards: the ledger rows already written
mean different things on each side of that line.

### 10.4 Battery, and the words for "we do not know"

`src/features/assets/battery.ts` is the only place a battery reading becomes text, and it has no
code path that produces `0 %` from a missing reading (AGENTS.md rule 8):

| Reading | Shown as | Status kind |
|---|---|---|
| A recent number | `72 %` | `ok`, or `due` at or under the household threshold |
| A number older than the stale window | `Last read 40 %` | `stale` |
| `unknown` / `unavailable` / non-numeric / no link | `Battery unknown` | `unknown` |
| A real `0` from HA | `0 %` | `due` |

`stale` and `unknown` stay distinct on screen, because "we have an old reading" and "we have no
reading" call for different actions.

### 10.6 Writes that never overwrite

- **Stock take** asks for the count and records the **delta**. When the shelf matches, nothing is
  written to the ledger and the screen says so — the count still lands in the audit trail, because
  "somebody counted and it agreed" is what makes the number trustworthy.
- **Correct** appends a mirror row pointing at the original; both stay visible, and the button
  disappears once a row has been corrected (the database allows exactly one).
- **Open a kit / undo** is one reversible movement group, not an availability derivation.
- **Replace equipment** creates a second `asset` row. Plans move forward; completions never do. The
  history panel shows the whole chain and marks the rows that belong to an earlier unit.
- **Retire** is deliberately separate from replacing: nothing took its place, so nothing claims to.
- **Acknowledge an alert** means "I have seen this", not "this is fixed" — `resolved_at_ms` stays
  null and only the condition going away clears it.

### 10.7 Settings, and what is deliberately absent

Settings → Household spells out the notification policy in prose and states that **09:00 is a
provisional default**. Every field says what changing it does, because "catch-up digest threshold"
means nothing on its own.

Two things are missing on purpose, and each page says why:

- **No user creation, no password reset for somebody else, no delete.** Those need machine access
  (`pnpm vh-admin`). The display colour is the one profile field a browser may change, because it
  is the one that grants nothing.
- **No Home Assistant token field.** It lives in the server environment and is scrubbed out of the
  error strings this page renders.

Model reconciliation is implemented: imports that find unresolved references wait for per-row
decisions, and applying the completed reconciliation activates the imported model revision.
The current model remains visible until that decision is applied.

Provider management, inline provider creation, exact completion links, paginated record search
and reversible storage repair are documented in `docs/workflows.md`. The audited gap inventory
and remaining device acceptance checks are in `docs/implementation-issues.md`.

Settings → System draws memory as a plain inline `<svg>` polyline baselined at **zero**, and refuses
to draw a trend from fewer than two samples: one point is not a trend, and a flat line would imply
a stability nobody observed. A missing `backup_run` row renders as "no backup has ever been
recorded" — that is the alert, not a gap in the page.

### 10.8 Exports

Both routes are behind `authed` and `private, no-store`. JSON returns every dataset by default;
`?dataset=<name>` narrows it. CSV serves **one dataset per file** with the §8.4 context as a leading
key/value block — one HTTP response is one file, so the context leads the CSV instead of sitting
beside it as `_context.json`. Conventions: a UTF-8 BOM and CRLF for Excel, ISO-8601 UTC instants
with a `*_local_date` companion, a decimal quantity beside every `*_milli`, empty fields for NULL,
and a leading `'` on anything Excel would treat as a formula.

---

## 11. The 3D workspace (`/house`)

An installed or planned route can open its system from the inspector. The link carries the
route ID so two paths with the same name stay distinct. Systems checks the latest assignment.
An unassigned route opens a review with just that path selected and its correct status.
A linked route shows its system and offers a separate unlink review. An unavailable route
does not fall back to another path. Edits to geometry leave system membership alone.

Browse house → Infrastructure includes runs with recorded points in the selected room.
Search by nominal size or the reference shown on runs with the same name and medium.
The same run has one reference across floors. **Frame** can enable the route layer, type
and system for a current run. It preserves the renovation date, active-only filter and drafts.
A run can cross multiple rooms and floors and still appears only once per search. A line
crossing a room on screen does not establish a connection. Search also recognizes saved
equipment symbols. In **Not placed yet**, use **Show more** to reach matching units past
the first twelve. Similar units include location, category and a short reference when needed.
**Place** on a unit with a confirmed room starts an editable draft in that room, including
from the room inspector. If the current floor view hides the room, the camera moves to it.
The placement is saved only after confirmation. **Frame** and **Show me** reveal the
appropriate equipment or tree layer and use the displayed height on exploded floors.
Framing a fixture under the eaves also reveals the roof. On a phone, **Show me where it is**
uses a top-down plan indoors and a 3D view for roof fixtures. If a section cut hides the
requested marker or a new draft in an assigned room, the view adjusts that cut. Inspecting a record
or selecting equipment without a working canvas leaves layer visibility alone.

The workspace is three landmark regions — tree · canvas · inspector — around one store and one
imperative scene. It is the only part of the app that draws pixels we do not own, and it once had
its own colour vocabulary. It does not any more.

### 11.1 The viewer uses the tokens, like everything else

`src/house/**` carries **no** hardcoded palette utility. Not `bg-white`, not `border-neutral-300`,
not `text-neutral-500`, not `bg-sky-50`. The whole tree is walked by
`tests/unit/house/tokens.test.ts`, which fails with the offending file and line, and whose
allow-list is empty. The mapping, when you are converting something:

| Was | Is | Why |
|---|---|---|
| `bg-white` on a panel | `bg-surface` | the tree panel, the inspector, the control bar |
| the workspace gutter, the canvas skeleton | `bg-paper`, `bg-surface-2` | page ground vs. a sunken fill |
| `bg-neutral-50/100` fills, table stripes, key caps | `bg-surface-2` | |
| `hover:bg-neutral-100/200` | `hover:bg-surface-3` (pressed: `surface-4`) | |
| `border-neutral-200/300` | `border-line`; inputs and emphasis `border-line-strong` | |
| `text-neutral-800/900` | `text-ink` | |
| `text-neutral-600/700` | `text-ink-2` | |
| `text-neutral-400/500` | `text-ink-3` | labels, metadata, legends, hints — never below 4.5:1 |
| `sky-*` | the `accent` family, and `outline-ring` for focus | selection and primary action |
| `amber-*` | `due` / `due-soft` | warnings, "inferred", uncertainty |
| `red-*` | `overdue` / `overdue-soft` | |
| grey informational badges | `unknown` / `unknown-soft`; stale telemetry `stale` / `stale-soft` | |

Reuse a primitive wherever it is a drop-in. The tree's search field is `Input` — which is the fix
for the reported bug, because `fieldSurface` is what carries the readable ink, the token surface and
a `placeholder:text-ink-3` that survives dark mode. Remember `cn()`'s caveat (§4): conflicting
utilities are resolved by stylesheet order, not class-list order.

The 2D plan and wall-elevation route editors are chrome too, so their SVG paint references the ramp
directly (`fill="var(--vh-paper-2)"`, `stroke="var(--vh-accent)"`) — a `fill` that flips with
selection cannot be a Tailwind utility.

### 11.2 Chips over the canvas

Anything floating over the render sits on a background that is a **household choice** — a token, a
solid colour, or a gradient. So it brings its own surface:

```
bg-surface/85 text-ink border border-line backdrop-blur-sm shadow-pop
```

(or the same with `surface-2`). Never a raw `bg-white/90` or `bg-neutral-900/85`: one of the two
disappears against a user gradient. This covers the room and equipment labels, the "+N" cluster
badge, the DOM marker buttons, the snap read-out and the loading bar.

### 11.3 Scene-side colours

three holds colours as numbers inside long-lived materials and instance attributes, so the scene
cannot follow a CSS variable on its own. `src/house/scene/palette.ts` resolves the values it needs
from the live `--vh-*` properties (with the shipped literals as the SSR/test fallback) and
`src/house/hooks/usePaletteSync.ts` re-pushes them on a theme change — one change, one re-apply, one
`invalidate()`.

In the palette: the selection emissive and its outline, the marker `instanceColor` per HA state, the
snap indicator, the route point handle, and the hue-neutral "planned" route. **Not** in the palette,
deliberately: `surface.defaultColor` and the architectural edges (that is the house, not the chrome,
and `NoToneMapping` exists so a saved hex renders literally), and `SYSTEM_COLORS` — the seven route
hues are colour-blind-safe identity, drawn against the model rather than the background, and the
ramp has no per-system hue to map them onto.

### 11.4 The background control

Modes are `theme` (the `--vh-viewport` token, and the default), `solid` and `gradient`
(`src/house/model/background.ts` — pure, so the viewer, the settings page and the server action can
all import it). Rendering is CSS on the canvas host; the WebGL context is transparent (D-024).

The control (`src/features/settings/HouseBackgroundControl.tsx`) is one component in two places: the
workspace's **Rendering** section, and Settings → Household → **Appearance**. Mode segmented
control, labelled colour inputs, a preset row, Reset. It is optimistic with revert-on-error, and the
write is debounced 600 ms — the same debounce the surface-colour picker uses, because a native
colour input fires on every pointer move.

It is **household-level**, and the copy says so: the model is the household's, and a per-person
background would have the two of them describing different pictures over the phone. NULL in the
column means "follow the theme", which is also what a malformed stored value falls back to — the
House page must not break on a hand-edited row.


### HA entity selection and bulk import

An unconnected equipment record offers **Link Home Assistant**. Choose **Whole device** to see
available readings and controls together. Matches explain which details agree, including confirmed
room mappings, equipment names and manufacturer plus model. Search by reading, device or room.
Review the device and any other equipment sharing it. A suitable battery percentage can be linked
for low-battery checks in the same step. **Link device** keeps the equipment's existing details.
Choose **One reading or control** for a single entity. Both paths are also available in **Connections**.
You can also choose **Only this** beside an available reading or control in the device
preview. Check the selection before linking. **Back to device** keeps your search,
including the note and role if you return to the same entry. **Battery level** requires
a percentage sensor identified as a battery.

Entities belonging to equipment's active HA device links appear first in the entity picker, before
its result limit is applied. Disabled and hidden entries are filtered before limiting; enabled diagnostic and config
entities, including battery sensors, remain available. Associated entries are marked “This equipment’s device”.

Primary identifies the main function: occupancy for a motion sensor, or the light entity for a
lamp. Adding a primary entity moves a whole-device primary association to Status / reading;
it never silently replaces another primary entity. Status / reading also holds additional
measurements such as temperature, humidity and illuminance. These are measurement types already
provided by HA, not separate link roles. Power and battery level retain their specialized roles.
Selected rows in the HA bulk importer expose entity role controls before import.
After a bulk import, **Add N to system** opens an optional review of the units actually
created or linked, including those outside the current search. A lost reply must be
confirmed before grouping. Skipped devices stay out. The original account, receipts,
links and active units are checked both when opening the review and when saving.
Expired or changed imports can be organized from Equipment.


### Equipment contacts

On Equipment, a booked provider's name opens their contact details. History links to the professional
who performed the recorded work and labels archived providers and work on another unit.
The return control in a provider record leads back to the equipment tab or task that opened it.

### Equipment trash and focus

The equipment page has an **Active equipment / Trash** switch. Trash offers permanent multiselect
deletion for unused out-of-service records. Rows with service history, tasks, replacement chains,
projects, infrastructure, documents or other dependencies are locked with a reason. The server
rechecks eligibility inside the same transaction as deletion and records an audit entry; the
confirmation lists the records and explains that their owned HA links and placement setup also
get deleted. The toolbar stacks on narrower screens so selection counts cannot overlap actions.

The property tree omits the redundant address root and gives every floor separate **Rooms**,
**Equipment**, **Infrastructure** and **Furniture** sections. Infrastructure is grouped into pipes,
ducts, cables and the other recorded route kinds; a run crossing floors appears under each affected
floor. Buildings, floors and room sections open by default, and a single-floor building such as the
garage folds into one row. Equipment appears once in its floor section rather than being repeated
under its room. Property-tree focus
consistently frames buildings and outdoor areas as well as floors, rooms and equipment. Floors and
rooms open in perspective from directly above with roofs, floor ceilings and upper floors out of
the way. Angled
equipment focus cuts camera-side and intervening wall assemblies low, preserving back walls and
mount surfaces for context. The reveal is temporary, resets with Overview and pauses during
editing. Choosing a floor clears an older room/equipment reveal so the requested floor always wins;
orbit remains available immediately afterward. The layer controls keep their saved settings.
Select and place reserve left-drag for their tool while wheel zoom and right-drag pan remain usable;
holding Space temporarily returns left-drag to the camera.

Room and floor names shown in the viewer prefer an explicit household label, then a confirmed Home
Assistant area or floor name, then the app location/model name. When confirmed room mappings on one
floor all point to the same HA floor, that HA floor name is used for display without creating a new
mapping. The room/floor inspector can rename labels and hide one room or all area labels on a floor;
resetting follows the automatic name again. Semantic `attic` and `void` rooms start hidden, without
private-name rules. **Area labels** in Layers hides building and room labels together while leaving
equipment labels visible; phones expose the same switch beside the model.

### Live fixtures

Furniture is a separate model layer and a separate lightweight record. Furniture is listed by floor
in the House browser (`ScopedBrowser`, which scopes the same `buildPropertyTree` hierarchy); its
Add menu (and the phone House screen) can add regular or L-shaped sofas, single or double beds, bedside tables,
chairs, dining tables, computer desks, bicycles, shelves, cabinets/wardrobes, kitchen counters,
rugs, benches, TV racks, stools and outdoor wheelie bins. Every object previews while its physical X/Y/Z position, width, depth, height or
yaw is edited; Save persists it, Cancel restores the previous view and saved object. Furniture has
no maintenance, documents or Home Assistant controls. A package revision keeps these records by
stable `modelId`; a removed floor is shown in the list as needing reassignment rather than dropping
the record.
If the furniture list fails to load, the House browser (desktop panel and the phone Browse sheet)
says so in an alert with **Retry**; until it loads, furniture is missing from the list and the
model, and saving a piece is refused.

Equipment labels show their main linked reading. Clicking a label expands its other linked readings;
battery-linked equipment includes its percentage. The placement's chosen silhouette survives save
and reload. Live lights tint nearby model surfaces with their Home Assistant brightness and colour.
Rotating the camera does not swap which lights illuminate the scene. Every active light also has a
luminous source core. Rendering offers a device-local detailed-light slider from 0 to 256 (default 64), plus
**All installed lights**, which removes the total cap and allocates only the installed visible fixtures.
More lights cost more render passes and shadow memory; performance mode retains two. Batched lighting is the default and the conservative WebGL
recommendation becomes the number of lights rendered per pass, not a measure of GPU speed. Each pass
is a full-resolution, linear HDR screen-space contribution. Contributions are cached until the camera,
geometry, material or relevant lights change; they are never baked into surface UV lighting. Real
shadows are reused while valid and geometry updates invalidate dependent lighting and shadow data.
Nearby surfaces receive direct PBR light, while surfaces outside a finite light's reach use a cheaper
unlit depth/occlusion-preserving path for that pass. Cached-target memory uses bounded eviction with
the same fidelity when a contribution must be rendered again.

Turning Batched lighting off restores the legacy single-pass renderer and clamps the total to the
hardware recommendation. Its "Try higher limits" control unlocks testing up to 64 and "Use
recommended" restores the estimate. Shader compilation rejection automatically restores that
recommendation and shows a recovery message. The budget, batching and experimental choices are remembered
in this browser. Lights beyond
the detailed budget keep their source and simpler surface glows. Brightness and colour
changes reuse existing shadows. Occluded equipment markers and labels start hidden and can be shown
from Layers.

For downlights and ground spike spots, placement editing includes **Spotlight direction**. Choose
**Aim in 3D view**, point at a surface and click to set the beam direction. The preview arrow does not
move the equipment. Yaw/pitch fields provide the same operation on phones and for keyboard users.
**Reset direction** restores the fixture default; normal Save/Cancel and Undo apply.

Placement also accepts door frames, door leaves and other visible model objects. Click the actual
face to attach with a **Free / other surface** mount. The height and X/Y/Z fields allow fine
adjustment; editing Y now updates the mounting height too. Model scans and equipment markers are
not attachment surfaces.

**Nudge** moves just the chosen axis. Rotation keeps the position fixed. For floor and
unattached markers, crossing a room boundary updates the room and keeps the same height
above the new floor. Undo restores the position and room together. Attached markers keep
their mounting surface and room.

Daylight controls live under Rendering: Live time follows the model location; Studio keeps a steady
architectural light; date/time and morning/noon/night shortcuts preview another time. The time zone
is shown beside the input. Location/north overrides affect rendering only, are remembered in this browser,
and disclose model north certainty.
The optional outdoor-condition controls list worker-cached Home Assistant illuminance and weather
entities. Selections are remembered per browser by stable entity-registry id, then resolved to the
entity's current renameable id on each page load. In Live time, fresh lux adjusts global brightness
and weather adjusts brightness and colour; Manual and Studio remain deterministic overrides.
Unknown, unavailable, stale, removed or disconnected sources fall back to calculated daylight and
are never interpreted as zero. The calibrated normal global illumination is now 100%, matching the
previous 150% appearance.
Soft shadows can be switched to crisp shadows. Performance mode reduces the site shadow map.
Rendering is split into Light, Environment, Quality and Background sub-tabs so the desktop tray
does not become a long scrolling form. Performance mode, detailed-light settings, time mode and
manual preview date, illumination intensity, shadow softness, location and north are device-local.
The background remains a shared household setting, and Home Assistant source choices retain their
separate stable-identity browser preferences. Reset device settings restores only the device-local
rendering choices; camera, floor focus and editing state remain transient.
Expanded sensor labels use font-independent SVG icons, including a complete thermometer for
temperature, with their text readings retained for screen readers.

Global illumination intensity in Rendering → Daylight and shadows (phone: Rendering)
scales sunlight, moonlit fill and ambient/studio light from 0–300%, with 100% as the
default. It is a rendering-only override independent of time, remembered in this browser; equipment light brightness
is unchanged. PNG captures use the adjusted illumination.

Equipment placement's **Shown as** picker offers household appliances, plumbing, sauna heaters,
network/media equipment, lamp variants and trees. A tree keeps all normal equipment notes,
documents, issues and maintenance records without needing a Home Assistant link. Its placement
offers a 0.5–30 m physical height and scales its trunk and crown together. Dollhouse wall modes cut
trees with the walls so the yard cannot obscure interior focus. Wall/floor/ceiling spots expose **Spotlight direction**:
enter yaw/pitch or use **Aim in 3D view** on desktop. Aiming points from the actual fixture head.
Choose **Solar panel** to reveal width, length, thickness and tilt fields. Click a visible roof to
align its slope, then adjust position/rotation numerically as needed. Panel dimensions are metres;
other equipment silhouettes use representative physical dimensions so appliances and standing
fixtures read at a credible scale against the house. Every panel remains a separate equipment placement.
Additional equipment silhouettes cover an upright hot-water tank, ventilation machine, wall and
tower speakers, wood/electric stoves with ovens and an outdoor barbecue. Outdoor wood storage uses
an open-fronted shack with visible stacked logs; its Width, Depth and Height fields default to
1 × 2.5 × 2.2 m and persist with the placement.

Open **Home Assistant** from the sidebar, **More** on phones or **Equipment → Import from Home Assistant**.
Connection details, all room matches, reminder rules and name changes are under **Home Assistant settings**.
Old import bookmarks and room links still open the device list.

Choose **Check readings** on an import receipt or in **Equipment**. Filter by
room, model or system first to compare just those units. Pick Lights to see
which are on, Power to rank individual meters, or a sensor type to compare
readings. An equipment name opens its Connections. Map pins in the directory
review locate a unit or its room in House. Refresh gets the latest worker
snapshot. A new link may need to wait for its first report. After an import,
the open panel checks the cache once more if readings are still pending and
the worker is connected. Closing or refreshing cancels that check. Older readings and
disconnected snapshots are labelled and kept out of the current summaries.

On the main **Home Assistant** page, expand the missing connection count.
Choose **Review** by a reading or device to see replacements without leaving
your search. The unit name opens its full **Connections** tab. To compare several
power readings, use **Review power readings** and check only the ones you recognise.
The list stays available across device filters. Room-specific imports omit this shortcut.

On an unfiltered visit, **Suggested imports** offers devices with useful readings
from the last Home Assistant snapshot. Open a room group to review up to 50 at
once. Review only selects the devices. **Import** saves them. Matches need an
explicit link or separate-unit choice. No individual reading role is assumed.
After saving, **Add to system** can group those units. Dismiss the receipt for
the next suggestion. In **See all**, check similar records under **Check links**
and use **Choose room** to place up to 50 devices without a confirmed area mapping.
Select devices for one room, then choose the room once. The review checks for
similar equipment, changed devices and conflicting links. Choose another room
or leave exceptions for individual review. **Keep choosing** lets you add
eligible devices to that room and pick readings. The room applies only to
this import. It does not update saved area matches or Home Assistant.
Search and the full list still include devices outside these suggestions.

Filter by area, device status or search to review all matching device types
together. The device review uses confirmed rooms, **Check matches** asks before
linking, and **Choose room** groups unplaced devices. Each review covers
matches beyond the first page. Narrow the filter for more than 50 unplaced
devices. When you start from one room, the guided review stays in that room.
Confirmed assignments elsewhere are left for individual review.

To keep rooms for later, open **See all → Match rooms for future imports**.
Choose a free room for each area, or leave it out. The guide shows examples
and any consistent room from linked equipment. Only reviewed matches are saved.
Mappings determine future import defaults and where room scenes appear in Virtual
Home. Saved equipment stays put and Home Assistant itself is unchanged. Review
the updated suggestions for those areas, then choose **All suggestions** to return.
Review or change existing matches under **Home Assistant settings → Room matches**.

When a type such as Lighting spans multiple confirmed rooms, **Across rooms**
offers one review for the type. Narrow the rooms or remove individual devices.
Possible matches and unplaced devices remain separate. The receipt includes
only successful imports and can start one system for those units. Larger selections
save in groups of up to 50. An interruption can leave earlier groups saved.

**Connect existing equipment** starts from physical units without any Home Assistant
links. Choose a unit and find its device by name, area, model or reading. Matches
show the evidence and keep same-name devices separate. Check the reading address
and any different confirmed room before saving. One review connects up to 50
distinct pairs. A changed pair stops the save. The receipt links to each unit
and offers **Add to system**. Equipment names, categories and rooms stay intact.
Use individual setup for additional links or shared devices, and **Connections**
for missing links.

Narrow the list by Home Assistant area and link status. **Available** includes
unlinked devices with a **Possible match**. **Linked** shows devices with one
or more equipment links. With no pending selections, **Group equipment in Systems**
opens the household overview to choose units for shared maintenance.
A selection survives changes to the area, search and
status. Open **Device filters** to include ignored, disabled or offline devices.
Large lists show the first 64 devices in floor and area order. **Show more** moves
focus to the first newly shown device. **Show all** appears when more than one
batch remains. Search, counts and bulk selection cover every matching device,
including those farther down the list. Expanding the list uses the existing results.

Choose **New equipment** or **Link existing** beside a device. **Review link** opens a
specific possible match for confirmation. To add readings to a linked unit, choose **Link more**.
The picker explains why a unit appears first. Look for its room, model or short
reference when two units share a name. All eligible units remain searchable.
When starting from equipment, the one-reading picker shows the unit and its location,
plus other units already linked to that reading. A note applies only to its own reading.
Ignored devices show **Restore**. Home Assistant rows keep their selection, details and actions in aligned columns.
Search by the name you gave a unit in Equipment, including a unit linked by just one reading.
Each **Already** link opens that record's Connections tab. Closing it returns to the search and
selection. While the search updates, actions on earlier results pause until the new list arrives.
**Available** filters linked devices out of the registry list. Selected-device entity choices
show explicit Disabled, Hidden and availability badges, so diagnostic readings remain distinguishable
from entities HA cannot currently provide. Dropdowns with explanatory hints open wider than a compact
trigger when space allows, and remain constrained to the phone viewport.

Additional symbols cover Wi-Fi access points, robot vacuums, indoor/outdoor heat pumps, HomePods,
network switches, security cameras, fans and humidifiers. Linked climate entities show HVAC activity
and current temperature in the compact label; expansion shows available target temperatures and fan
mode. Unknown/unavailable values remain unavailable.

Vertical and horizontal LED bars have a saved **LED bar length (m)** (0.05–20 m, default 1 m).
Their cross-section stays fixed and total light output scales with length at the same HA brightness.
Lighting uses a bounded, illustrative point source at the bar's centre, not a photometric strip model.
Motion sensors and security cameras expose saved yaw/pitch and **Detection / viewing range (m)**
(0.1–30 m). **Edit in 3D (E)** opens placement, type, mount, dimensions and aiming controls.
Selecting a motion sensor shows the Hue indoor profile (100°, 5 m default) or outdoor profile
(160° horizontal × 80° vertical, 12 m default). Equipment model metadata, including SML001/003
and SML002/004, selects the profile before room placement; missing/unrecognized models use an
explicitly labelled indoor/outdoor placement assumption. A saved range always wins. The indoor
profile is drawn symmetrically around its specified 100° field; the outdoor profile is wider than
it is tall. Guides are bounded by radial reach and remain illustrative: no wall clipping or PIR
sensitivity simulation. Cameras retain their illustrative 60° profile and 5 m default. Regular
sensors have no aiming controls or cone, even if an older placement stored aim settings. The guide
does not configure HA detection coverage.

Profile references: [Signify Hue catalogue](https://www.assets.signify.com/is/content/Signify/Assets/philips-lighting/romania/20221010-philips-hue-catalogue-2022-eng-1.pdf),
[Signify outdoor sensor manual](https://media.flixcar.com/f360cdn/Signify-388294618-8719514342262-929003067401.pdf),
and [Philips model IDs](https://www.philips-hue.com/en-sg/support/hue-motionaware).
**Show equipment** in Layers (or below the phone viewer) hides markers, equipment labels, lights and
selection cones together. Cones are excluded from PNG downloads and do not keep an idle viewer rendering.

**Hide occluded equipment** in Layers (also below the phone viewer) hides equipment labels and
click targets behind visible floors, walls, doors and other model surfaces. Turn it on when viewing
upstairs to stop downstairs sensors showing through the floor. It follows the camera, hidden layers,
wall cuts and exploded floors; selected equipment obeys the same occlusion. Turn it off to see
through the model again. Like the other layer switches, this is a session-only view preference.

The discreet counter in the viewer's bottom-right corner measures actual rendered FPS during
sustained motion and shows **idle** when the demand-rendered scene settles. It does not force the
viewer to render. Hidden floors now also hide their 3D equipment models; disabling occlusion only
allows seeing equipment through visible geometry, not equipment on floors deliberately hidden.

Furniture starts from **Add furniture**, a searchable catalog with actual model miniatures. Choosing
an item activates a hover preview in the model; click a floor or other upward-facing surface to place
it. Equipment can also attach to a visible vertical equipment or furniture face: the preview faces
outward and clears the supporting body, while an item dropped on top retains exact contact. Equipment
and furniture cannot overlap each other. Collision follows the visible procedural parts, so open space
under tables and between shelves remains usable; rugs and floor-heating markers are underlays rather
than solid blockers. Red previews indicate a wall, door, equipment or furniture collision and cannot
be committed, and the same check applies to numeric Save. The details pane contains
physical size and rotation fields, **Reposition in 3D**, Save and Cancel. Clicking saved furniture
opens that same pane. Numerical positioning remains available for keyboard and phone use. Furniture
keeps its own records and has no equipment-documentation overhead.

Equipment and furniture placement share a grid and a press-and-turn gesture: click to position, or
hold the button and move around that point to rotate in 45° increments before releasing. Alt ignores
the grid. Hover previews show the full model and red indicates a wall collision. Equipment can be
placed on a washing machine, cabinet or other visible support; the saved height remains physical.
Moving a support later does not automatically carry items on it. Select mode opens furniture details;
Move mode keeps fixture clicks available but never selects or highlights property surfaces.

## Documents and protected edits

`/documents?category=house` opens **House documents**. From the 3D House, open Browse at **Property**
and choose **House drawings and documents** to reach the same library. Browser Back returns to the
House selection. In **All drawing types**, **Upload house documents** files new PDFs and images under
General. Choose a drawing type first to file into it directly, for example with **Upload floor plans**.
The selected type applies to new files and existing files that have no House filing. An already filed
drawing keeps its title and type. A single file opens in the reader. If its existing type differs
from the chosen filter, the results show its saved type and a link to the original. A batch stays on
the results page and shows a link to each filed document. **Retry remaining files** keeps the original
type even after a filter change. A batch paused by a sign-in change resumes when the selecting
account signs back in and retries. The reader also lets you change a drawing’s type. Filing an existing
document keeps its other uses, including links to equipment. A scan filed as an electrical
diagram can be found by searching for “wiring diagram” even if its filename is uninformative.
Choose **Drawing type** to narrow House documents, then search for a place or phrase printed on a drawing.
A phrase can wrap across printed lines on the same PDF page. The library, house search and the reader’s **Find** recognize it. Opening a matching PDF goes to its first matching page. **Clear search** keeps the drawing type.
Select **All drawing types** to include the rest.

On an equipment overview, **Add manual** attaches a file directly to that unit. **Schedule
maintenance** opens the recurring schedule with that equipment selected. From a manual, **Schedule
maintenance** starts a schedule that links back to the page you are reading. A photo
can be the source too. When only one installed unit is linked, the schedule selects it for you.
Opening a shared manual from equipment keeps that unit selected when you schedule from the file,
a page, selected text or a reminder. Each unit keeps a separate draft for that page. Unlinking the unit
asks for a new choice, even if only one other unit remains. Starting in the document library puts
the linked units first in the list. You can choose other equipment, a system,
a place or the whole property. If a link changes before you save, the form keeps your work and
asks you to check the automatic choice. An explicit choice stays yours. Set the interval and
starting point. Each resulting task opens the source. The reader lists existing schedules
alongside the pages they use.

For work that needs its own checklist, **Create instructions** carries the open PDF
page into a draft. The reader also links to current published instructions citing the document.

Equipment Overview shows **maintenance suggestions** when indexed PDFs suggest recurring work.
It combines repeated instructions across the unit’s manuals and links to the original pages.
Conflicts require comparing sources. Matching active and paused schedules on that unit remain
visible. Review opens a draft for that equipment and leaves the starting date to you.
The overview checks up to eight indexed manuals and 500 KB of extracted text, with up to 16 tasks.

Open **Maintenance in this manual** on any page of a manual PDF to find recurring work in the
locally indexed pages. Matching instructions share a suggestion. Different intervals for the same
task show the sources to compare, with no default interval. **Review schedule** uses the first
cited page and keeps the original available. Existing schedules citing those pages appear alongside
the suggestions. Saving a schedule is always a separate choice. Returning to an open document
updates its linked records without discarding unsaved edits.

When a page contains a clear repeat instruction, **Suggested reminders** lets you review it
without selecting text. For example, “Vaihda suodattimet kuuden kuukauden välein” offers
**Vaihda suodattimet** every six months after completion. You can edit the task and interval,
choose the equipment and set the starting point before saving. An existing draft offers a choice
to keep your work or use the suggested task and interval. The reader checks the open page locally
for a limited set of Finnish and English phrases. When a Finnish instruction gives a short range,
choose an interval to review. The reader flags approximate intervals before you start the draft.
On a scan, use **Read text** first and check
the result against the original.

On equipment, **Maintenance → Review manual suggestions** opens the same suggestions
as Overview. **Select all fixed intervals** picks only unambiguous single intervals for
this unit. Ranges, approximate intervals, assignment, guides and additional units remain
individual choices. **Resume reminder draft** returns to the selection after checking
existing work or editing equipment. Confirming an interrupted save uses its original request.

When a new reminder matches an active or paused schedule on the same file and page, for the same
target, title and repeat interval, the draft offers **Open existing schedule**. Choose **Create
another schedule** only if you want both. A different target or interval is independent.

To reuse the manual's own wording, highlight a short task in the PDF and choose **Schedule selected
text**. Open **Page text** to select wording with the keyboard. On a scan or photo,
first read the image text and select the words there. The schedule opens with an editable title.
Selecting a simple English instruction such as “Clean the filter every three months” offers
**Use 3 months after each completion** beside the repeat fields. Choose it to fill the editable
interval, then choose the starting point. For conditional wording or operating hours, enter the
schedule yourself. Returning with different wording offers to keep or replace an unfinished title
and preserves any frequency you have already edited. The selection stays in this tab.

Starting with a manual in Documents, choose an existing unit or **Add new equipment** above the preview.
For a new unit, enter its name and choose **Add equipment and link file**. The expandable settings show
the service status and file type. A matching name offers a shortcut to the existing unit. Files already
used as equipment manuals also default to Manual when filed with another unit. The reader shows the
linked units with their location and status when available.

Highlight a passage on a text-based PDF before opening the form to start with those words.
The form also offers **Choose text from page** for keyboard selection. Review the steps before
saving. Closing the form and paging through the open manual keeps unfinished text with its original page.

`/documents` lists attachment files and service-document records together. Search includes
titles, filenames, linked equipment model details, and available PDF text. Combine words
from a file and one linked unit in any order, such as **manual hallway fan**. This works
in the header, Documents and **Link an existing file**. Only a phrase found in the PDF
opens a specific page. Library and header
search results show the first matching PDF page and open the document there. Choose Service records
to see just the filed paperwork. Both searches can find it by equipment, provider, visit reference,
completed work or attached filename. Unnumbered records use the type and linked subject as their title. The Manuals view lists
files explicitly marked as manuals or attached to equipment as manuals. Uploading in Manuals
classifies the file even when the library already has the same bytes. In Equipment → Documents,
upload a file or choose Link an existing file to reuse a saved PDF or image. A saved manual
defaults to Manual. A close-up photo can also be filed as a nameplate and removed from either
list independently. The reader’s Back button returns to the preceding view with its query or tab;
the Close button returns to the start of the record chain. Linking an existing library file
to equipment offers the same choices. Under Linked records, the file type next to each unit can be changed independently.

After filing a manual on one installed unit, the reader offers **Same model** when other installed
units share its manufacturer and exact model. Review the names and rooms, select any or all, then
link the manual once. Nothing is selected automatically. Existing filings are skipped. The units
share the file and keep separate identifiers, instructions, service history and reminders.
**Already saved for this model** on the equipment record also uses an unambiguous linked
Home Assistant product when model fields are blank. A different variant code keeps manuals
separate. You choose whether to file the suggested manual.

A service record must
reference equipment, a booking or completed work. Each record type uses the same searchable related-record
picker and can retain one of each relationship. A file, number and notes are optional. More details contains
the provider, dates, amount and currency, and opens when editing an existing record.
Use **Choose a saved file** to find a PDF or photo without uploading it again. A single
unambiguous equipment link offers **Use this equipment**. Removing or changing the file
releases a choice made from that suggestion and preserves manual choices. **Add provider**
creates the provider separately and selects it as issuer. Canceling the draft keeps the
provider in the directory. Choosing an issuer never changes who performed the work.
The detail page previews private PDF/image bytes inline, edits metadata, and links/unlinks equipment
and projects. Unlinking retains the original. Service-record deletion removes its polymorphic links,
requires a fresh session and explicit confirmation, and never deletes the attachment itself.

PDF.js and its worker are installed locally. `/api/pdf-worker` serves the installed worker bytes
behind session authentication; no CDN is contacted. At most two PDF previews render at a time. Each preview releases its worker after painting,
and the library unloads its canvas when it moves off screen. The full viewer renders the current page with a selectable text layer, page search,
zoom, rotation and fit-to-width. **Find** opens search. **View** groups zoom, rotation and download. Images support zoom and drag-to-pan. The viewer uses the shared
fullscreen surface and overlay scope so dialogs stay usable inside native or fallback fullscreen.
The original file is a secondary download action. Encrypted/invalid PDFs retain a download fallback.

Long editors mark their DOM root with `data-unsaved`; search/filter forms do not. The shell records
input/change events in these scopes, protects links, explicit Cancel and browser Back, and adds the
browser's unload warning. Save hooks clear only the editor revision they actually saved, retaining
new input typed while a request is in flight. Network failures retain edits and retry identity.
Household changes and reconnections queue one refresh for when the tab is visible.
Unsaved edits and keyboard focus in a procedure step keep that refresh on hold.
The Home Assistant registry prepares a device's import form only when it opens.
Changing a reading in a bulk selection leaves other device rows in place.
Add/remove/reorder controls that change values without an input event call `markActiveEditorDirty`.
New editor surfaces must opt in, including fields rendered outside a native form.


## Workspace input and fullscreen

Pan is a labelled tool. Shift + primary drag temporarily pans; right-drag and keyboard camera controls remain available. Mouse preserves wheel zoom. The remembered Trackpad preset maps two-finger wheel gestures to pan and Ctrl/pinch wheel gestures to zoom. Explicit zoom, frame and reset controls remain available. Camera gestures own their input and cannot also place equipment or route points.

Phones keep the canvas mounted and use Browse, Details and View bottom sheets. Closing Details preserves placement and furniture drafts; numeric placement, notes, photos, infrastructure and rendering remain accessible. Floor/wall controls are grouped in View to keep the canvas clear.

Fullscreen expands the existing workspace using native fullscreen when supported and a fixed viewport fallback otherwise. The canvas, camera and draft stores are not recreated. An exit button remains visible. Dialog, sheet, popover and document-viewer portals use the active fullscreen container.

Equipment and compatible supply records link to the equipment’s current physical placement. When only
a mapped room is known, the link names and frames that room. Equipment without either stays in the record view.

Equipment Overview links directly to the earliest open task and a saved manual. When several
manuals are linked, the shortcut opens Documents. Recorded values and location notes appear
on Overview. Edit details gives access to the full record, and replacement and retirement
actions sit under a disclosure at the bottom. Device
controls pause polling when their record is parked and refresh when it reopens. The notification bell shows unseen alerts and pending AI review requests. Missing connections on the same unit share one bell entry. Expand it to open individual warnings or mark the visible warnings for this unit seen together. New warnings and those beyond the preview remain unseen. Today links to all open household alerts, including alerts someone has already seen and stale battery readings for devices without equipment links, applicable rules or open incidents. Those background readings appear in the bell if the household starts using the device. Mark seen records that a household member has read an alert. Resolution is tracked separately. Event refresh and polling keep the bell current on visible pages. Connection status and the last successful reminder check do not establish phone delivery.

Phone workspace sheets use `keepMounted`: their content is kept in an inert, hidden parking element
and moved back through a stable portal when opened. Radix's actual modal content still unmounts, so
closed sheets retain field state without holding focus, scrolling or outside pointer locks. Controlled
sheets remember the invoking control and restore focus when closed. `Select` portals share the active
fullscreen overlay container and do not steal focus if it was deliberately moved after choosing.

### Routed record surfaces

Equipment, supply, project, plan, procedure, provider, document and task records use canonical URLs
and a shared record surface, including their authoring controls. Opening a contextual link intercepts
the route in the authenticated `@record` slot and retains the originating screen. Direct navigation
or reload renders the domain's normal hub behind the same surface. Closing a contextual surface returns through the complete record chain to its originating hub,
including its filters and mounted workspace. Closing a directly loaded surface replaces its URL with
its canonical hub. Per-entry history metadata preserves ordinary browser navigation: Back and
Forward continue to navigate record history. History completions have `/history/completions/[id]`;
legacy `?completion=` links redirect there while retaining supported query context.

The app-level record provider owns retained editor bodies independently of route adapters. Closing a
surface keeps drafts; explicit Cancel discards them. A small unsaved-drafts entry lets users reopen
retained forms. Clean cached surfaces are bounded to six; dirty surfaces remain mounted to avoid data
loss. Retention is in memory for the browser session, not persistent draft storage across reloads;
leaving/reloading the document still invokes the browser's unsaved-work warning. Page editors outside
record surfaces retain their navigation warning. Remote refresh waits while edits are unsaved.

A parallel slot has both a default null fallback and explicit null root/catch-all pages, so moving to
a hub clears the intercepted surface. Record content and authorization are shared with the canonical
page adapter. The presentation includes a visible Close control even for an unavailable record.

Inactive cached record previews unmount their image/PDF renderer; PDF.js destroys its loading task
and worker on cleanup. Metadata editors remain mounted. Background library previews also suspend
while a record surface is active. Static Systems and Shopping routes have explicit paired
interception adapters: the main slot renders the hub and the record slot renders nothing, preventing
the dynamic equipment/supply ID match from treating a hub name as a record ID.

On a Mac with local text recognition, open a photo or PDF in Documents and choose **Read text from photo** or the page image. Select the words you need to copy a model number, or open **Create instructions** to add the selected wording to the steps. A passage wrapped across several lines can become one step. For a photo filed as an equipment **Nameplate**, select a single identifier and choose **Use as model** or **Use as serial number**. Check and correct the values beside the photo, then save them together. A shared photo asks which unit the label belongs to. Review letters and digits against the image before saving. PDF instructions keep a link back to the source page.
