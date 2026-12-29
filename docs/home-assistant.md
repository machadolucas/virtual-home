# Home Assistant integration

How virtual-home talks to Home Assistant, and the rules that keep the integration honest.

Target instance: HA **2026.9.1**, ~3300 entities, 471 devices, 30 areas, 5 floors. WebSocket API at
`ws://<host>:8123/api/websocket`.

The original design pass is `docs/design-notes/auth-security-operations.md` §8 (transport) and
`docs/design-notes/domain-scheduling-inventory.md` §6.2 / §7 (batteries, registry cache). This page
is what the code actually does; where they differ, this page and the code win.

## Ownership

The **worker process alone** holds `HA_TOKEN` and the WebSocket. The web process reads HA state from
SQLite, and calls HA REST only for request-scoped history (`VH_HA_HISTORY_ENABLED`). The token is
never in a client bundle, never in a `NEXT_PUBLIC_*` var, never in an SSR payload, and never in a log
line or an error message — every error path in `src/worker/ha` goes through `redactSecrets()`.

## Files

| File | Contents |
|---|---|
| `src/worker/ha/protocol.ts` | zod schemas + types for every WS frame and command we use; lenient registry/state records; command builders; `parseListLenient()` |
| `src/worker/ha/socket.ts` | `HaSocket` — the connection state machine, heartbeat, backoff, subscriptions, snapshots |
| `src/worker/ha/registry.ts` | pure normalisation, `diffRegistry()`, battery selection, `classifyBatteryReading()` |
| `src/worker/ha/notify.ts` | notification payload builders and inbound action parsing |
| `src/worker/ha/rest.ts` | `fetchHistory()`, `checkToken()` |
| `src/worker/ha/redact.ts` | `redactSecrets()` / `errorText()` |
| `tests/helpers/fakeHa.ts` | the fake HA server, `ManualClock`, and the sample registry |

There is **no database access** in this layer. `HaSocket` emits typed events and the persistence
layer subscribes; that keeps HA parsing out of SQL and makes the whole transport testable without a
schema.

## Connection lifecycle

```
disconnected --start()--> connecting --auth_required--> authenticating --auth_ok--> syncing --> subscribed
                              |                              |                        |            |
                              | ws error/close               | auth_invalid           |            | 2 missed pongs
                              |                              v                        |            v
                              |                          auth_failed                  |         degraded
                              |                        (>= 5 min floor)               |            |
                              +----------------------------> backoff <----------------+------------+
                                                                | full-jitter delay
                                                                +--> connecting
```

- **connecting** — `new WebSocket(haWsUrl)` with a **10 s handshake budget** that covers both the
  TCP/WS handshake and the auth exchange. HA speaks first (`auth_required`); we do not send anything
  on `open`.
- **authenticating** — send `{type:"auth", access_token}`. `auth_ok` captures `ha_version`.
- **auth_failed** — `auth_invalid` means a bad or revoked token. We do **not** fast-retry: the delay
  is floored at **5 minutes**, the state stays `auth_failed` (so `/settings/system` can show a red
  "rotate HA_TOKEN" banner rather than a generic "reconnecting"), and it is logged at `error`.
  Hammering a rejected token only fills HA's log.
- **syncing** — `get_states` plus the four `config/*_registry/list` commands, **in parallel**, then
  one `'snapshot'` event carrying all five lists. The persistence layer writes that as a single
  `BEGIN IMMEDIATE` transaction so the web never sees a half-updated registry.
- **subscribed** — steady state.
- **degraded** — two consecutive missed pongs. The socket is terminated (`terminate()`, never
  `close()`: a half-open TCP socket otherwise hangs for minutes) and we re-enter backoff.
- **backoff** — full-jitter exponential: `random() * min(60_000, 1000 * 2 ** min(attempt, 6))`.
  The jitter is not cosmetic — without it an HA restart makes every retry land in the same tight,
  perfectly aligned rhythm. The attempt counter resets once a connection reaches `subscribed`.

Other invariants:

- **Command ids are per connection**, monotonic from 1, reset on every socket.
- Pending commands live in a map with a **30 s timeout** (`HaCommandTimeoutError`), and **every**
  pending command is rejected with `HaDisconnectedError` on disconnect. No caller can hang forever.
- **Every reconnect re-subscribes and re-snapshots.** Subscription ids do not survive a new socket,
  and `state_changed` only describes the future — skipping the re-snapshot is the classic "the app
  shows yesterday's state after a network blip" bug.
- **Heartbeat**: `ping` every 30 s, `pong` expected within 10 s, two consecutive misses ⇒ `degraded`.
  This is essential, not optional: a Wi-Fi or router hiccup leaves a TCP socket that looks open and
  delivers nothing, and without the ping the worker would sit "connected" and silently stale for
  hours.

### Public API

```ts
const socket = new HaSocket({ url: env.haWsUrl, token: env.HA_TOKEN });
socket.on("state",      (s) => persistIntegrationStatus(s));   // {state, haVersion?, error?, retryInMs?}
socket.on("snapshot",   (s) => writeSnapshot(s));              // {states, entities, devices, areas, floors}
socket.on("state_changed", (d) => onStateChanged(d));          // raw HA event data
socket.on("registry",   (r) => replaceRegistry(r));            // fresh list after a re-list
socket.on("registry_updated", ({ registry }) => {});           // the invalidation signal itself
socket.start();

const off = socket.subscribeEvents("mobile_app_notification_action", handleTap);
await socket.callService("notify", "mobile_app_fixture_one", serviceData);
await socket.getStates();
await socket.listRegistries();
socket.stop();
```

`'error'` is emitted **only when a listener is attached**, so an unhandled EventEmitter `'error'`
can never take the worker down. Failures always show up in the `'state'` payload as well.

Timers, the `WebSocket` constructor, `Date.now` and `random` are all injectable via `deps` — that is
what makes the tests deterministic.

## What we subscribe to

Six always-on subscriptions (`HA_DEFAULT_EVENT_TYPES`):

- `state_changed` — every state change on the instance, filtered client-side against the linked
  entity set. At household scale this is one JSON parse per event.
- `mobile_app_notification_action` — action-button taps from notifications.
- `entity_registry_updated`, `device_registry_updated`, `area_registry_updated`,
  `floor_registry_updated` — cache-invalidation signals only (below).

`subscribeEvents(type, handler)` adds handlers; the socket keeps **one HA subscription per event
type** regardless of how many handlers there are, and re-establishes all of them after a reconnect.

**Documented upgrade path** if CPU ever shows up in the metrics: switch `state_changed` to
`subscribe_trigger` with a state trigger enumerating the linked `entity_id`s, which filters
server-side. The trade-off is that the subscription must be torn down and re-established whenever the
linked set changes, which is why it is not the default. `subscribe_entities` (compressed diffs) is a
third option but its payload format is less stable.

## Registry refresh policy

The socket coalesces registry change signals for two seconds, then requests the affected registry
from Home Assistant. A newer signal supersedes an outstanding list request. The worker also
refreshes the registries hourly and takes a current snapshot on reconnect.

For an entity rename, creation or removal, addresses in the notification tell the worker which
readings and controls to suspend until the list confirms ownership. HA reports previous field
values under `changes` (HA core issues #134613 and #152288). Only the authoritative list establishes
the new binding. Unrelated devices continue updating. After confirmation the worker reads fresh
states for affected addresses. A newer live event takes precedence over that recovery read.

After an equipment import, link or repair, steady lights and quiet sensors can take a long time
to emit their next change. Every two seconds the subscribed worker checks the local active links.
It groups saves for a quiet interval, up to two deferrals, then requests `get_states` once if
any newly connected light, switch, sensor or binary sensor still needs an observation. It retries
a failed request once. An absent state waits for the next event or reconnect.

The worker checks ownership, visibility and the current link again before saving a response.
An incoming change or removal wins over the outstanding request. No battery signals or control
commands are generated. This refresh skips ignored, hidden, disabled, diagnostic and configuration
entities and never substitutes an old registry snapshot for a measurement.
Pending device and entity registry changes suspend these reads. Each failed
registry list gets one retry before waiting for a later refresh or reconnect.

Open House and Quest viewers follow registry IDs across renames. A removed reading becomes
unavailable in the open view, and loss of the worker’s HA connection marks cached readings as
disconnected even when the browser can still reach Virtual Home.

Registry parsing is deliberately lenient (`z.looseObject`, everything but the primary key optional
and nullable, unknown keys preserved). An HA upgrade that adds or removes fields must never crash the
worker. Two shapes we specifically tolerate:

- `config_entries` is deprecated; `primary_config_entry` / `config_entry_id` win when present.
- 2026.9 **child devices** carry `parent_device_id` and have no `manufacturer` / `model` /
  `sw_version` / `hw_version` at all.

A record that fails even the lenient schema is dropped and counted (`skipped` on the snapshot and
refresh payloads) rather than failing the whole sync. A non-zero `skipped` means: read the HA release
notes.

`config/entity_registry/list` does not reliably carry `device_class` or `unit_of_measurement`; a
user override lands in `options["sensor"]` and otherwise only the state's attributes have them.
`resolveEntityMeta(entity, state)` implements that fallback chain (registry field → registry option
→ state attribute), and battery selection goes through it.

Outdoor illuminance discovery uses the same state-attribute fallback. The first full snapshot, or
the first `state_changed` event from a newly registered sensor, may therefore add an enabled lux
sensor to the small latest-state cache even when its registry row has no measurement metadata. This
breaks the bootstrap cycle: the cached attributes make it eligible for the source selector and keep
it watched before the household selects it.

## Identity rules

Precedence when matching a synced record to a cached row (`entityIdentity()`):

1. **`id`** — the entity registry entry id. This is the primary identity and what every link stores.
2. **`(platform, unique_id)`** — used only when HA gave us no registry id.
3. **`entity_id`** — last resort, and the caller logs it as weak: an `entity_id` is user-renameable,
   so a link keyed on it silently breaks.

Never link by display name.

The latest-state cache keeps only attributes used by the UI: name, unit, device class, battery
metadata, and light appearance (`brightness`, RGB, hue/saturation, Kelvin, and legacy mired color
temperature). Placed equipment resolves active links by registry identity. When the registry lacks
the unit, measurement class or label, the state must match both the registry ID and the current
address. A whole-device link supplies readings automatically. Configuration fields, ignored
readings and buttons are excluded from that expansion. Explicit links retain their roles.
The compact label keeps explicitly chosen readings and fills up to four slots with ordinary
measurements from the device. Open the equipment inspector for the rest and for diagnostics.
The 3D viewer and browser headset display the same live values and unavailable states.
Battery readings use a proportionally filled icon and never turn `unknown` or `unavailable` into
0%. A connected event stream is authoritative for `light.*` on/off state, since a steady lamp can
legitimately emit no change for days.

`diffRegistry(prev, next)` returns `{added, removed, renamed, changed}`:

- **`renamed`** — same identity *and* that identity is a real registry id, with a different
  `entityId`. Links keep their registry id. **Settings → Home Assistant → Name change history** shows the previous
  and current names and when the change was detected. A routine rename does not increment the bell.
  A renamed record is reported only in `renamed`, and its `fields` list carries its other edits too.
- An `entity_id` change on a record identified only by `(platform, unique_id)` is **not** a rename —
  rename and replacement cannot be distinguished there, so it lands in `changed`.
- **`removed`** means "present before, absent now". Callers **soft-delete** (`removed_at_ms`) and
  never hard-delete: links point at these rows.

A returning registry ID restores missing links on current installed or planned equipment and
refreshes their address and integration snapshots. Retiring a unit also retires its missing
links. A registry return cannot reactivate connections on a superseded or inactive unit.
Replacement copies only live connections when requested. Conflicting roles or retired targets
on a spare require review, and a matching live connection stays in place.
A return known only by an entity address needs review because HA can reuse the address. Open the warning to
see the affected equipment connection. **Review replacements** lists eligible entries sharing an integration ID,
a previous address, a device and reading type, or a device identifier. Search is available for other replacements.
Import and repairs fall back to the current state for missing measurement types and units, matching both
registry ID and address. Power repairs exclude cumulative energy and battery level needs a percentage.
The missing connections list on **Home Assistant** opens individual repairs and the same power
review as the notification bell. No replacement search runs until requested. A sole compatible
power or battery reading on the original device can be selected for review. Conflicting state
metadata, competing connections, reused addresses and dependent rules prevent a suggestion.
Search always requires an explicit choice. Saving verifies the reviewed identity and evidence
again. Retrying an interrupted save with the same account and selection can recover the receipt.
Repairing or retiring the connection resolves its own warning. Entity-specific rules stay on their original registry ID.

An equipment title taken directly from a whole-device import follows that device’s registry ID.
The worker updates the title on sync, records the previous name in history and leaves the bell
quiet. A local rename ends this automatically. A device linked later or chosen as a replacement
cannot take over an existing title. Older cards qualify only with both original import records
and no local name edit. Two devices can exchange names without exchanging their equipment,
history or controls. Historic informational rename alerts with registry history are resolved on
the next full sync. Open missing-connection warnings use the current equipment name in the
bell, Notifications and System. Renaming equipment preserves the original warning, its seen state
and its link to the affected connection.

The bell collects routine missing connections into a single review with a row per device.
A missing control, battery reading, link used by a condition rule or open episode, and
any unrecognised warning retain separate attention. Expand a device to inspect each
connection or mark the displayed warnings seen. The full Notifications page retains
each alert. Grouping changes neither its status nor which registry entry is linked.

## Checking readings together

**Check readings** reads the worker cache on demand for up to 500 filtered,
installed units, or for verified units on a completed import receipt. A direct
link and a whole-device link count once for the same registry entry. Shared
readings list the relevant equipment together. Registry ID and current address
must agree. No pre-link state is used. Missing and restored values stay unknown.
Power is shown in watts and temperatures in °C. Power readings can overlap and
are never added together. The view sends no Home Assistant commands.

## Battery dedupe

HA typically exposes several related entities per battery device:

| entity | device_class | unit | state | meaning |
|---|---|---|---|---|
| `sensor.x_battery` | `battery` | `%` | `68` | the level — **the only one we use** |
| `sensor.x_battery_type` | `enum` | — | `AAA` | the chemistry, useful for the part suggestion |
| `sensor.x_battery_voltage` | `voltage` | `V` | `2.9` | not a level |
| `sensor.x_battery_state` | `enum` | — | `Charging` | not a level (phones) |

`selectCanonicalBatteryEntities(entities, states, overrides)` returns
`Map<deviceId, entityRegistryId>` plus `batteryTypeEntityByDevice`:

1. **Candidates** — effective `device_class = battery` **and** unit `%`, not disabled or hidden,
   attached to a device.
2. **Hard exclusions** — `voltage` / `enum` device classes; `V` / `mV` units; `entity_id` ending
   `_battery_type`, `_battery_voltage`, `_battery_state` or containing `_battery_plugged`; and a
   latest state that is a real non-numeric value (this is what filters the `"AAA"` sensor even if it
   were mislabelled).
3. **Ranking** — manual override → a numerically verified state before a merely unavailable one →
   `_battery` / `_battery_level` suffix → shortest `entity_id` → lowest registry id.

One deliberate softening of §6.2: a state of `unknown` / `unavailable` / missing is **not** a hard
exclusion, only a demotion. It is transient, and excluding on it would make
`canonical_battery_entity_id` flap on every reconnect — and each change is audited.

A manual `asset_ha_link` with `role='battery_level'` (passed in as `overrides`) **wins outright**,
including over an entity these rules would have rejected. That is also how multi-battery devices are
handled; default behaviour stays one entity per device.

`classifyBatteryReading(raw, lastUpdatedMs, nowMs, staleHours)` returns
`{valid, value?, invalidReason?, stale}`:

- `unknown`, `unavailable`, `none`, `""`, `"AAA"` and anything non-numeric are **invalid, with no
  value** — they are the absence of a reading, **never 0 %** (hard rule #8). Treating them as 0 would
  invent low-battery tasks out of connectivity blips.
- `0` itself is a legitimate reading and survives.
- Values outside 0–100 are `out_of_range` rather than clamped.
- `stale` is `now - lastUpdated > staleHours`, and `true` when the timestamp is missing. A stale
  reading opens and closes no episode; it raises a data-quality alert instead of a maintenance task.

## Notifications

Outbound (`buildNotifyServiceCall`) produces a `notify.mobile_app_<slug>` call:

```jsonc
{
  "domain": "notify",
  "service": "mobile_app_fixture_one",
  "service_data": {
    "title": "Replace battery: Bedroom door sensor",
    "message": "Done deducts 2 × AAA · Due today",
    "data": {
      "tag": "vh:occ:occ_123:user_lucas",     // replace-in-place
      "url": "https://home.example/tasks/occ_123",
      "group": "virtual-home-maintenance",     // stacking
      "push": { "thread-id": "virtual-home" },
      "actions": [
        { "action": "URI", "title": "Open", "uri": "https://home.example/tasks/occ_123" },
        { "action": "vh_snooze", "title": "Snooze 1 day" },
        { "action": "vh_done", "title": "Done" }
      ],
      "action_data": {
        "v": 1, "occurrenceId": "occ_123", "recipientUserId": "user_lucas",
        "slotId": "slot_123", "nonce": "n_abc"
      }
    }
  }
}
```

Conventions:

- **Tag** — `vh:occ:<occurrenceId>:<recipientUserId>`, digests `vh:digest:<userId>`. iOS replaces a
  notification with the same tag, so week 3's reminder overwrites week 2's automatically.
- **Actions** — `action: "URI"` with a `uri` opens the link in the app and never round-trips to us
  (several are fine). Any other action id comes back as a `mobile_app_notification_action` event and
  must be unique within a notification. The `user_notify_device` table maps each service to a
  single person. Adding or reconnecting a phone takes effect without a restart.
- **Phone selection** — after subscribing and every five minutes, the worker separately reads
  `get_services`. Only mobile notification service keys and the check time are cached. The
  shared integration status event excludes this directory. A missing or malformed response,
  stale heartbeat, disconnection or a ten-minute-old snapshot makes availability unknown.
  Settings offers owners unassigned services with readable labels. A name match can enrich
  the label but can never choose a recipient. An owner confirms the actual address.
- **After replacement** — old attempts and clears keep their original destinations. An old
  failed send to a service the recipient no longer has cannot block the next reminder after
  HA accepts the new one. A tap needs a matching send to a currently assigned phone. When
  several phones shared the same button and one was retired, an unidentified tap is ignored.
- **`action_data`** is echoed back verbatim on a tap. Keep it small and always carry a nonce.
- **Done** records due work without a form only when the worker can specify the exact
  deductions up front. It lists up to three required supplies in 96 characters, uses the
  same dated shelf balances as the task form and leaves optional supplies untouched.
  A tracked supply needs one eligible open lot. A low battery needs an open episode and
  a known replacement. Required readings, bookings, blocked tasks and professional work
  need review. The shortcut **Complete…** opens the form for actionable calendar work.
- **`url`** deep-links into `VH_BASE_URL`, which is why the session cookie must be `sameSite: 'lax'`.
- **Clearing** — `buildClearNotification({service, tag})` sends the `message: "clear_notification"`
  sentinel. `buildNotifyServiceCall` refuses that string as a body so a clear can never be sent by
  accident. Clears are queued for both users on completion, skip and cancel; if HA is down they drain
  on reconnect, clears before notifies.
- We record `sent`, never `delivered`.

Inbound (`parseNotificationAction(event)` / `tryParseNotificationAction`) shapes one
`mobile_app_notification_action` into
`{action, actionData, replyText, tag, contextUserId, sourceDeviceName?, raw}`. It accepts the full
event envelope (preferred — that is where `context.user_id` lives) or the bare `event.data`.

**This module only shapes the data; it authorises nothing.** Everything in the event originates
outside the app, possibly from a weeks-old notification on a phone. Nonce lookup, recipient match,
expiry, allowed actions and the two-layer replay guard live in `src/domain/notify/actions.ts`.
The expiry clock starts at each phone's accepted send. For an unidentified sender, every
sent copy must still be valid. The worker compares the current task and supplies with the
offer in its own saved command. The fingerprint stays on the server. A retry can
withdraw Done when circumstances change. An earlier button without a saved digest requires review.

The replay guard, completion, stock and final effect share one transaction. A valid Done tap
without a matching receipt leaves the task open and raises a single review warning in the
bell. A duplicate cannot reapply the action. Closing that task resolves its warning.

## REST usage

Only two calls, both in `rest.ts`, both with the token in the `Authorization` header and never in a
URL, log line or error message:

- `fetchHistory({haUrl, token, entityId, startIso, endIso, fetchImpl, timeoutMs})` —
  `GET /api/history/period/<start>?filter_entity_id=&end_time=&minimal_response=true&no_attributes=true`.
  `minimal_response` + `no_attributes` are not niceties: without them a month of a one-minute sensor
  is megabytes of duplicated attributes. Non-numeric states come back as `value: null`, never 0.
  `entityId` must match `^[a-z0-9_]+\.[a-z0-9_]+$`, which also blocks query-parameter injection.
- `checkToken({haUrl, token})` — `GET /api/`, returning
  `authorized | unauthorized | unreachable | unexpected`. Never throws. This is what distinguishes
  "bad token" from "HA is down" in `/settings/system`.

**The entity allowlist is the important control, and it is the caller's job.** Without it the history
route is an open proxy letting any logged-in user read any entity's history from HA, cameras and
device trackers included. `rest.ts` deliberately knows nothing about links so it cannot be mistaken
for the control point. `VH_HA_HISTORY_ENABLED=false` removes the feature entirely.

## Running the fake HA in tests

`tests/helpers/fakeHa.ts` starts a real `ws` server on an ephemeral port, so the tests exercise
actual framing, JSON round-trips, half-open sockets and `terminate()`. Determinism comes from
`ManualClock`: nothing in `HaSocket` fires until a test advances it.

```ts
const server = await FakeHa.start();          // ws://127.0.0.1:<port>/api/websocket
const clock = new ManualClock();
const socket = new HaSocket({
  url: server.url,
  token: server.token,
  deps: {
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    random: () => 1,                          // full-jitter delay becomes the whole window
  },
});
socket.start();
await nextState(socket, "subscribed");
// ...
socket.stop();
await server.close();
```

Controls: `setToken(valid)`, `setPongEnabled(false)`, `setCallServiceError({code, message})`,
`setStalled(commandType, true)` (accept a command and never answer it), `emitEvent(type, data)`,
`emitStateChanged(entityId, newState, oldState?)`,
`renameEntity(registryId, newEntityId)` (renames in the registry **and** emits a deliberately stale
`changes` payload), `dropAllClients()`, `close()`. Observables: `registry` (mutable),
`serviceCalls`, `commandCount(type)`, `connectionCount`, `clientCount`, `notifyServices`.

`buildSampleRegistry()` is exported separately so pure tests can use the sample data without
starting a server. It contains a Parmair MAC 120 with 12 entities (including
`binary_sensor.ventilation_filter_state`, `fan.house_hrv` and three `%` sensors that are *not*
batteries), a 2026.9 child device with no hardware fields, a `service`-type Zigbee bridge, an IKEA
MYGGBETT door sensor with the full battery/battery_type/battery_voltage trio, and the two phones that
own `notify.mobile_app_fixture_one` and `notify.mobile_app_fixture_two`.

Advance the clock by *exactly* the delay you mean (`status.retryInMs` is on every `backoff` /
`auth_failed` status event). `ManualClock.advance` runs timers in due order and leaves later ones
alone, so an over-generous advance would trip the next handshake timeout on a connection that has not
finished opening yet.

Run them with:

```sh
pnpm exec vitest run tests/unit/ha
```


## Registry browsing and entity links

The settings import browser and equipment entity picker include enabled, visible registry entities
by default, including entities whose `entity_category` is `diagnostic` or `config`. Home
Assistant commonly marks useful equipment readings such as battery percentage as diagnostic, so
category is not a reason to hide an entity or its device. A device that exposes only a diagnostic
battery entity therefore remains available for import.

Entities with `disabled_by` or `hidden_by` set, and devices with `disabled_by` set, stay hidden by
default. The **Show disabled and hidden things** switch is the explicit escape hatch in the import
browser. `browseRegistry()`, `readDeviceEntities()` and `listLinkableEntities()` use this same
boundary for these registry visibility flags.

The import browser skips devices that come only from the UniFi Network integration
(`unifi`), including its duplicate network-client entries. Devices from UniFi Protect and devices
shared with another integration are eligible for import. Open linked devices from Equipment or use
the connection and repair pickers to look up registry entries. Restore previously ignored devices
under **Manage ignored items**.

## Product details on equipment

The worker caches optional `model_id` and `serial_number` from the HA device registry. These
are descriptive fields. Only a single, active, unshared physical device link in the primary
or status role can supply missing details on current equipment. A conflicting primary reading,
manufacturer or model suppresses the suggestion. A reading alone cannot identify the unit.
The overview distinguishes live values from recorded details. A model code can help find
equipment but is never copied into the household’s product code. Search accepts a complete
reported serial without including it in results. Registry previews and the equipment directory
exclude serials. Copying missing identification details into the editor is optional. Saving checks
for concurrent edits.

## Equipment link roles

From a location’s equipment list or its **New equipment** form, choose **Import from Home Assistant**.
Devices in matching areas come first. The selected location follows the search and is filled in for
new equipment. If a confirmed area mapping points elsewhere, choose the actual location before
saving. The choice applies to this unit. Open **Connections** to select individual readings or controls.

For a verified room, you can review devices together across types. Confirmed devices must match
that room. The separate one-time placement review checks unplaced devices against that room
before saving. Both use the same whole-registry duplicate checks as suggested imports.
Searching or filtering by area or availability also offers a guided review before the list
display limit, with up to 200 ready devices or possible matches and up to 50 for placement.
Advanced visibility options, floors, zones and ambiguous rooms keep the individual editor.

A single matching reading can go directly from device search to **Choose only this reading**.
The server rechecks the match, including former addresses, before linking just that reading.
When choosing one reading, check the destination equipment in results and again
before saving. Other units sharing that reading are listed with it. A draft note
stays with the selected reading and clears when you choose a different one.

Choose **New equipment** to add a unit, or **Link existing** to keep one you have
already recorded. **Review link** opens a suggested unit for confirmation. You can
choose a different one before saving.

The equipment picker lists current owners first, followed by units with the
same confirmed room and product, then the room, then the product. A short
reference distinguishes duplicate names. The order never selects a new target.
Saving rechecks the area mapping even when adding to existing equipment.

An import can suggest an existing unlinked unit if the manufacturer and model each identify
the same product in a confirmed room, with exactly one candidate on each side before search
filters. This is a hint, never a link by name. Batch import requires an explicit choice on
each match. The worker does not make that decision. The save transaction rechecks the reviewed
targets, preserves existing records and records separate counts for creations and links.

The whole-device link and one unambiguous battery percentage reading are suggested by default.
For several devices, open **Home Assistant → Import & link**. Choose an area or
filter to available devices, possible matches or existing links. Select individual
devices or the available devices in an area. When search finds available devices across areas,
**Select N available matches** selects the displayed matches together. It preserves any edits
and skips ignored or linked devices. A location-specific import keeps its own location review.
Open **Review equipment** to check how many units will be added or linked, including
devices hidden by a later filter. **Next decision** takes you to the next unresolved
match or changed device. Category changes only affect new equipment. A room is filled in only
for a confirmed area mapping. Each import checks the selected device, existing links and readings
against the reviewed details. Changed devices stay in the list for review. If the response is lost,
**Confirm import** safely repeats the original request for the same account and selection.

Search by device, room, model or part of a reading’s name in any order. Paste a complete entity
ID to find its current device. The import, connection and repair pickers also accept an old
address when its history identifies one active reading. A current address takes precedence.
An ambiguous or retired address cannot select a longer address by prefix.
**Matched reading** shows which reading led to the result. If an address or search term
identifies one visible reading on a device, **Link more** and **Choose readings or controls**
put it first and mark it **Search match**. Search leaves roles and selections unchanged.
When several readings match, the device shows one example and keeps the usual reading order.
Changing the search while editing a device in bulk keeps the original match in place.
Close and reopen the choices to see the new match first.
Hidden and ignored readings follow the same filters as the connection choices.

For imported devices, **Link more** opens the available readings with no additions selected.
After a single link to existing equipment, its **Connections** tab opens so you can check
the result.
If several units share a device, choose the unit first. An existing reading stays connected on its
own until you explicitly select **Link the whole device** to include all supported controls.
The save checks the device, all units sharing it and the selected unit’s details and roles.
If these change, refresh the choices and review again. The confirmation counts only new links.

### Connect from an existing equipment record

Choose **Link Home Assistant** from the equipment overview, or **Link a device** in Connections.
Search by device, room, model or reading. The picker ranks devices by existing linked readings,
confirmed area mappings, name and manufacturer/model agreement. These are clues only. Review
the device, its readings and control count, and any other equipment already using it. Linking
uses the device registry ID and leaves recorded equipment details and an existing primary intact.
When a canonical battery percentage is available, a checkbox offers to link it in the same save.
You can instead choose **One reading or control**. A change to the selected device, control scope,
battery eligibility or sharing requires another review. Ordinary telemetry updates do not.

Connections refreshes whole-device measurements with the controls. Open the extra readings
to see the rest. The card distinguishes unavailable readings and missing data from a measured
zero and flags a disconnected integration. Configuration text, buttons and notifications are
excluded from the readings list. The individual controls and 3D views use their existing scope.

For additional entities use **Connections → Link an entity**. Search by reading name, device, room or entity ID. Results from
a device already connected to this equipment appear first. Select a result to review its role,
add an optional note or confirm the link. A role defaults to a status reading unless an
unoccupied role clearly matches the entity. Replacing a whole-device primary requires an explicit
selection under **Role and note**.

A link role describes the entity's purpose for equipment, separately from HA's sensor device class.
Use **Primary** for occupancy on a motion sensor or the light on a lamp. Use **Status / reading**
for additional temperature, humidity, illuminance or binary readings; each entity has its own link,
and HA supplies the unit and measurement type. Use **Power** for power measurements and
**Battery level** for the battery percentage. Unknown/unavailable remains absence of a reading.

A whole-device Primary link is moved to Status when a primary entity is added, preserving the
device association and the single-primary constraint. An existing primary entity is never replaced
implicitly; duplicate entities and occupied unique roles return actionable errors. Selected devices
in bulk import expose per-device entity choices. Equipment removal preserves its history and
retires its active HA links so the device becomes available for reimport.

## Equipment controls

Signed-in household members can control linked `light` and `switch` entities from an equipment
card. The web process never receives the HA token. `GET /api/equipment/:assetId/controls` resolves
the current entity id from its registry id, reports the cached state and derives light controls
from modern `supported_color_modes`. For these two kinds `POST` accepts only explicit `turn_on` and
`turn_off` commands; light options are limited to supported brightness, `color_temp_kelvin` and RGB
values. There is no arbitrary domain, service or entity-id input.

`?kinds=climate,fan,vacuum` adds room thermostats, fans and robot vacuums to the answer. A client has
to ask, because an older one would draw them as on/off switches. Each kind has its own commands in
`src/domain/haControl.ts`:

| Kind | Commands | Limits |
| --- | --- | --- |
| `climate` | `set_temperature`, `set_hvac_mode` | The device's own range and modes. A device that reports no limits, or one above 35 °C, can't be controlled at all. That keeps saunas and boilers out. |
| `fan` | `turn_on`, `turn_off`, `set_speed` | Only what `supported_features` lists |
| `vacuum` | `start`, `pause`, `return_home` | Only what `supported_features` lists |

Locks, alarms, covers and every other kind are not accepted anywhere, and a CHECK on the table
refuses them too. AI clients (`ha.command`) stay with lights and switches.

The route verifies the entity is still linked to that equipment, enabled, available and that HA's
worker heartbeat is fresh. It then writes a short-lived `ha_control_command`. The worker rechecks
the registry identity, link, availability and capabilities immediately before calling HA. A rename
therefore follows the same registry entry instead of the old entity id. Queued commands expire
after 30 seconds. A command that reached `sending` is never retried after a timeout or worker crash,
because HA may already have applied it; its terminal error is `result_unknown`. `sent` means HA
accepted the service call. The following state event is the only observation of the resulting
device state.

A lost POST response triggers a read of `GET /api/equipment/:assetId/controls/requests/:requestId`.
The client matches the original request and entity IDs. The server scopes both receipt endpoints to
the signed-in requester and equipment. Receipts include the sending timestamp when available and
never claim an observed state. Desktop and browser XR also check the account that opened the controls.
**Check status** only reads the original request. If HA cannot determine the result, inspect the
device before restoring controls with **I checked the device**. Neither action resends the command.

### Lighting scenes

`GET /api/scenes` lists scenes with the model room their area is confirmed as. `POST /api/scenes`
takes a `requestId` and a `registryId` and queues the scene through the same worker.
`GET /api/scenes/requests/:requestId` returns the receipt to the person who sent it.

Only scenes stored by a lighting bridge are offered (`isLightingScene`: Hue and Zigbee2MQTT groups).
A scene made in Home Assistant can hold anything, a lock included, and the registry doesn't say what
is in it. A scene's state is the time of its last use, so `unknown` means unused, not unavailable.

## Ventilation fan feedback in the house view

The route legend can show separate live percentage readings for the supply and extract fans.
Bind two enabled `sensor` entities on the ventilation unit's HA device by their entity registry IDs.
Use sensors reporting each fan's output in percent. Leave a channel unbound with `none` to show
illustrative motion for that channel.

```sh
pnpm vh-admin ventilation-feedback set <supply-registry-id> <extract-registry-id>
pnpm vh-admin ventilation-feedback
```

The optional final argument to `set` sets the allowed age of the last HA report in seconds
(default 180). Pass `0` for change-only sensors that retain old report timestamps while the value
holds steady. This uses recent successful reads to confirm the feedback connection. The readback
shows `"staleAfterSeconds": 0` and keeps the original HA report timestamp. Open or reload House
after changing the configuration. The worker picks up changes without a restart. The setting lives
in the household database.

The worker streams changes through the shared HA cache and SSE stream and reads the bound states
from HA about every 20 seconds. Feedback pauses for a lost connection, a stale or unavailable
reading, or a measured 0%. The legend distinguishes these cases. Supply controls the outdoor
intake and room supply bands. Extract controls room extract and outdoor exhaust. Percentages
scale the animation rate and represent fan output. Reduced motion pauses the animation while
leaving feedback readable.
