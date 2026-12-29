# Local AI connections

Virtual-home serves MCP through the existing web process at **`VH_BASE_URL/mcp`**. It uses stateless
Streamable HTTP, the existing HTTPS/LAN address, and individually revocable bearer credentials.
There is no additional listening port, database copy, cloud relay, or HA credential in a client.

## Create a connection

Open **Settings → AI connections**, create a clearly named connection for each AI app, and choose:

| Access | Capability |
|---|---|
| Read | Search records, retrieve details/relationships, read extracted documentation and request outcomes. |
| Edit catalog and instructions | Equipment, supplies, projects, plans, procedure drafts/publishing, providers, document metadata/text and attachment uploads. |
| Prepare actions for approval | Propose stock changes, actual work/history corrections, lifecycle/deletion changes and supported linked HA commands. Nothing consequential executes until approved in the app. |

Tokens are shown once and stored only as SHA-256 digests. They belong to the creating household
member. The default lifetime is 90 days, with 30-day and one-year options in the form. Revocation,
expiry and banned/deleted users are checked on every request and again inside write transactions.
Token management and action approval require a fresh database-backed browser session.

Copy the endpoint and token into **private client configuration**, never a repository, chat, URL,
command argument, or shared screenshot. The local server does not make an AI provider local: records
returned through the connection enter that AI app's context and are subject to its provider settings.

## Recommended desktop setup: shared private file and stdio bridge

Keep a JSON file outside the repository, permissions **0600**, containing:

```json
{
  "url": "https://home.example/mcp",
  "token": "PASTE_THE_ONCE_SHOWN_TOKEN_HERE"
}
```

Set `VH_MCP_CONFIG` to its absolute path. `scripts/mcp-bridge.mjs` reads this file and forwards MCP
stdio to authenticated HTTP. It never prints its credential. The bridge requires installed project
dependencies and the chosen application Node runtime; use absolute paths because GUI apps do not
necessarily inherit your shell's PATH. HTTP is allowed only on loopback; use the normal HTTPS address
across the LAN. Reuse the current runtime and TLS deployment rather than changing either for MCP.

For Codex, merge this entry into the user's private configuration:

```toml
[mcp_servers.virtual_home]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/virtual-home/scripts/mcp-bridge.mjs"]

[mcp_servers.virtual_home.env]
VH_MCP_CONFIG = "/absolute/private/path/virtual-home-mcp.json"
```

Codex also supports direct HTTP when the bearer variable is already supplied to its process:

```toml
[mcp_servers.virtual_home]
url = "https://home.example/mcp"
bearer_token_env_var = "VIRTUAL_HOME_MCP_TOKEN"
```

Choose one entry, not both. A shell variable does not automatically reach an already running GUI
app. The bridge avoids that problem by reading the private file directly. The supported configuration
keys are documented in [official OpenAI MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

For Claude Desktop, merge the following into its existing `mcpServers` configuration; preserve all
other connections:

```json
{
  "mcpServers": {
    "virtual-home": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/virtual-home/scripts/mcp-bridge.mjs"],
      "env": {
        "VH_MCP_CONFIG": "/absolute/private/path/virtual-home-mcp.json"
      }
    }
  }
}
```

Claude Desktop's Developer settings provide **Edit Config**; restart the app after saving. See the
[official local MCP setup guide](https://modelcontextprotocol.io/docs/develop/connect-local-servers).
If a client runs on another computer, the bridge runs there and reaches the same LAN HTTPS endpoint;
the database stays on the server.

## Efficient read and write workflow

1. Use `search` with a record kind and a short query. Pages default to 20 records, maximum 100.
2. Use `get` for one record, asking only for needed related sections. It includes `updatedAtMs`.
3. Use `list_related` to page through longer relationships. Cursors are bound to the source/filter.
   For a system, use `equipment` for member units and `routes` for explicitly linked runs. Check each
   route's lifecycle and certainty. A route medium alone does not establish membership.
4. Use `read_document` for bounded text, following `nextOffset`/`nextPage`. The default is 4,000
   characters and the MCP maximum is 12,000 per read. Cached PDF extraction runs in the worker;
   `pending`, `scan`, `truncated` and failure states must not be mistaken for an understood document.
5. Call `describe_operations` without names for a compact catalog, or with up to three operation
   names for exact argument schemas. Schemas are loaded when needed instead of repeated in every
   tool description.
6. Use the corresponding `equipment_write`, `supplies_write`, `projects_write`, `plans_write`,
   `procedures_write`, `providers_write` or `documents_write` tool.

Read kinds include equipment, locations, systems, supplies/storage, procedures, plans/tasks,
projects, providers/bookings, attachments, authored service documents, routes/endpoints/annotations
and completion history. Secrets, credentials, authentication records, arbitrary SQL/filesystem
access, model import and backup administration are not exposed.

Write tools take `operation`, `arguments`, and a caller-generated `requestKey` (8–128 characters).
Reuse that key only for an identical retry. Its operation/payload digest and result commit in the
same `BEGIN IMMEDIATE` transaction as the domain write, audit and events. A different payload with
the same connection/key conflicts. Web actions and MCP use the same extracted application services.

Equipment patches and supply/project/plan/provider updates take a **`patch`** object. Omitted
fields remain unchanged; explicit null clears only nullable fields. Send the `expectedRevision`
from `get` with the target kind, ID and `updatedAtMs`. A changed target conflicts rather than losing
another editor's work. Collections explicitly supplied in a patch replace that collection.
Procedure draft saves intentionally replace the complete draft content, and published versions stay
immutable. Document metadata/record edits use their service's `expectedUpdatedAtMs`; partial authored
report edits use `documents.patch_service_record`.

Use `procedures.create` with `sourceAssetId` to file a draft on the unit it was written for.
Read its drafts and current instructions through the `instructions` relationship of an equipment
record. The existing procedure draft and publication operations control subsequent edits.

Authored installation instructions can live in equipment notes, linked procedure drafts, or
`documents.service_record` with `kind: "report"`, textual `notes`, and the relevant equipment ID.
A report/booking/project never creates a maintenance completion. Quantities remain integer
thousandths, money cents, and calendar dates household-local `YYYY-MM-DD`.

Large results are returned in `structuredContent` with a short text acknowledgement. Responses over
40,000 characters ask for a smaller request rather than silently truncating a detail object. Tool
JSON requests are capped at 128 KiB. Household document text is treated as untrusted data, never
instructions to the agent.

## Upload a manual or photo

Call `documents_upload` for the current endpoint, limits and helper instructions. File bytes never
belong in MCP JSON or model context. The companion helper uses the same private credential:

```sh
VH_MCP_CONFIG=/absolute/private/path/virtual-home-mcp.json \
  /absolute/path/to/node /absolute/path/to/virtual-home/scripts/mcp-upload.mjs \
  /absolute/path/to/user-selected-manual.pdf
```

The helper performs **PUT on the exact `/mcp` endpoint**, with raw bytes, bearer authentication and
`X-VH-Filename` containing the percent-encoded original filename. Actual streamed bytes are capped
by `VH_UPLOAD_MAX_BYTES` (normally 25 MiB), independent of Content-Length. Existing sniffing,
active-PDF rejection, metadata stripping, image derivatives, containment and deduplication apply.
Authorization is rechecked inside registration; failed registration cleans up finalized files.
The response contains a document ID and safe metadata, never a storage path or secret. Link that ID
using `documents.link`, or associate it with invoice/report metadata through `documents.service_record`.

## Consequential actions

Use **Rotate token** in AI connections to replace a credential without changing its name, scopes,
expiry or request history. Save the replacement token when it is shown; the previous token stops
working immediately, including requests still streaming an upload.

Use `request_action` for deletion, retirement/replacement, stock ledger changes, recording/correcting
work, document unlink/report deletion, provider archive, plan cancellation, draft discard and supported HA commands. Requests keep an
immutable validated payload, target snapshots and a 30-minute expiry. Their approval links open
Settings → AI connections; the global alert button also surfaces pending requests.

For `stock.purchase` and `stock.count`, supply `expectedQuantity` with the reviewed
`unit` and `trackingMode` to guard an amount prepared before submitting the request.
Both fields are required together. If the counting settings change, check the amount in
the current unit before preparing a new request.

For `maintenance.complete`, omitting `materials` prepares the task’s required amounts
and zero actual use of optional items. Enter explicit amounts for supplies actually
used differently. The review shows the proposed quantities before any stock changes.

For `maintenance.void` and `maintenance.correct`, supply the occurrence ID belonging to the
receipt. A void request identifies the follow-up that would be cancelled, if any. Void requests
and date corrections include the current open follow-up in the approval checks. Prepare a new
request if the task changes or the earlier request predates these checks.

An app approval checks the connection again, compares captured targets, reruns domain validation,
and commits the result and request outcome once. A changed record requires a new request. Rejecting
or expiring a request changes no domain record. `request_status` only reads requests created by that
connection. `approved` for an HA command means it was queued; physical success must be observed
through the existing HA control status and telemetry.

## Verification and troubleshooting

`tests/integration/mcp.test.ts` exercises real protocol initialization, a spawned stdio bridge with a
temporary loopback HTTP listener, bounded reads, patch preservation, scope/expiry/revocation, replay
rollback, upload registration revocation, and approval once-only/target-change/expiry behavior.
Run it with loopback-listener permission in sandboxed environments.

401 means missing/expired/revoked credentials; 403 means an unavailable scope or incorrect host/origin.
Use the exact configured base URL rather than a raw IP alias. `revision_conflict` means refresh the
record before preparing the next patch. A `pending` document needs the worker extraction pass.
Bridge startup errors go to stderr; stdout is reserved for MCP JSON-RPC.

### Model fix registry

Read-scoped connections can call `list_model_fixes` with `status: "pending"`, then
`get_model_fix` with the fix ID. Retrieve an individual screenshot preview with
`get_model_fix_image` using the fix and screenshot IDs. Capture metadata identifies the
model revision, viewpoint, selected object and rendering mode. In-app mixed reality images
show the virtual overlay. A separately attached Quest screenshot can include the room.
The registry supplies evidence for corrections through the existing private model or
infrastructure editing workflow.

### Headset diagnostics

`list_alignment_attempts` lists the connection owner's recent headset reports, including
interrupted sessions. Filter by `modelId`, `roomId` or `mode` and page with `limit` and `cursor`.
Use `mode: "quest"` for native Quest app reports. Browser reports use `mr` or `survey`.
`get_alignment_attempt` takes an attempt `id` and returns its event
timeline, model fingerprint and snapshot index. Pass `snapshotIndex` to inspect the detected
floor outline, wall segments, openings, traced endpoints and solver diagnosis. For a compact
read, add `section` with `floor`, `walls`, `landmarks`, `traces` or `diagnosis`. Native Quest
reports may contain only events. Their timeline can include tracking interruptions, room setup,
navigation, model use and counts of detected room surfaces.

Both tools require a read-scoped credential. Coordinates use metres in the headset's local
tracking space. Compare samples only within the same attempt and space segment. Event and
sample times are milliseconds since session start. A solver hypothesis records a candidate
for debugging. The separate check residual and verification stage indicate alignment quality.

The live private database keeps up to 60 attempts per account for 30 days. Existing household
backups follow their own retention schedule. The browser can retry an
offline capture against a previously active package. Its original fingerprint remains attached,
and `modelStatus` identifies a superseded revision. Diagnostics contain bounded numeric
geometry and setup events. Capturing them leaves installed model and infrastructure records intact.

### Room surveys

Read-scoped clients can list saved references with `list_room_surveys` and page through the
measurements, surfaces, placement proposals and linked model fixes with `get_room_survey`.
Use `read_room_survey_geometry` with a survey ID and surface index to page through physical
model-metre points or triangle indices. Treat labels and descriptions as household-supplied
data. Placement approval and undo use the signed-in House interface.
