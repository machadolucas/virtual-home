# Providers, record links, search and storage repair

These interfaces complete the connections between maintenance, household records and documents.
They use the existing session and `writeTx` boundaries; the public repository contains synthetic
fixtures only.

## One-time work

A **Once only** plan asks for a due date and immediately creates its single task. This date is a
schedule input, never a completion. Completing or skipping the task creates no successor; later
scheduler ticks cannot recreate it. An unknown date creates no task until setup is completed.

**Maintenance plans** lists open tasks by due date. Choose **Set starting point** on a waiting
plan to enter its first date directly. Expand **Past one-time work** to open the recorded work
or revisit a skipped task. Reopening the task returns it to the open list.

## Professional maintenance

`/providers` and global search match providers by name, trade, contact person, phone or email.
Call or email a provider from their directory entry. Open their record to edit contact details,
preferred status and notes, or find their maintenance plans, bookings, recorded completions and
service documents. Only a name is required when adding a provider. Trade, phone and email are
available immediately. **More provider details** holds the contact person, website, address,
business number, notes and preferred status. Editing shows all saved fields. Email and HTTP(S)
website fields are validated.

The usual-provider field in a maintenance plan, and provider fields in booking dialogs, share an
inline **Add provider** action. Saving the provider selects it and preserves the maintenance draft.
If a save reply is interrupted, **Confirm previous save** retries the submitted contact details.
**Manage providers** opens the directory in a separate tab so it does not discard the draft.

Archiving removes a provider from new choices and clears their usual-provider setting on plans.
Existing bookings, completions and documents retain their references. Restoring makes the provider
available again; it does not silently recreate old plan defaults. Provider records are never
hard-deleted through this interface. Shared service functions in `src/server/services/providers.ts`
validate, write and audit these changes for both the web interface and local integrations.

Bookings retain their distinction from work: recording a booking or marking attendance never
completes a task. A booking can change its provider, date, times, stated arrival window, reference,
contact note and status. Rescheduling preserves the household-local wall times across daylight
saving changes. Clearing the appointment date clears both time instants. Invalid time ranges are
rejected explicitly. A cancellation validates that the booking is still this task's current
booking before clearing it; it cannot clear another task's appointment.

## Links and finding records

`/search` shows up to four matches per record type. Choose **View all** in a group to browse
that type in pages of 25. Refining the words keeps the selected type. A search such as a room
and equipment model, or a shelf and supply name, can match across fields in either order.
The header’s **View all results** stays available while previews load. Section shortcuts can open
the Manuals list or another household workspace directly. Percent signs and underscores match literally.
Opening a match in the text of a PDF from search or the document library takes you to the matching
page and highlights the words in the drawing or manual. Use **Find** to search the rest of the file.

Open a room, floor or building in search to select it in House. When a place has no current
model match, its link opens the equipment assigned to it and its rooms. In a room’s House
inspector, select an equipment name to open its record. **Select in model** frames a unit
whose position is known. Returning from the record keeps the room selected.

Project relationship fields use the authenticated `/api/project-link-candidates` endpoint and a
paginated picker for every supported record kind, including tasks, completions and service
records. Users do not need to copy database IDs. Tasks and completed history entries provide
**Add to project**, and a project's timeline links to the exact recorded completion.

The Projects list shows work in progress and planned work first, followed by ideas and closed
projects. When the list reaches six projects, typing part of a name filters it immediately.
Closing a project returns to that filtered list.

From an appointment, the task receipt or a recorded completion in History, choose **Add invoice
or report**. The visit and its equipment are already linked, even when the unit has since been
replaced. For an appointment the form shows who was booked. For completed work it shows the
recorded performer. Choose **Use as issuer** only if that provider issued the document. The
invoice date and amount stay blank until entered. Saving keeps the receipt open and links
to the new document. Previously filed paperwork stays visible on
a voided receipt. Provider pages distinguish document, booking and work links.

On an equipment record, **Documents → New service record** starts a report linked to that unit.
Starting from **Documents → New service record** opens an invoice and lets you choose equipment,
a booking or completed work. Both entry points offer all six record types. A file is optional.
**More details** contains the provider, dates, cost and currency.
Open the original PDF or photo to find **Service records using this file**. Choose a saved invoice
or report to see its details. If the file covers a second visit, choose **Use in another service record**.
When the original is filed with just one installed unit, **Use this equipment** saves a search.
You can still choose a different unit. Selecting a booking or completed visit carries its equipment
into the form and offers **Use as issuer** for the booked provider or performer. The issuer stays
your choice. Removing a visit releases its suggested unit and keeps any unit you chose yourself.

New links must refer to the same work and equipment. Cancelled or superseded bookings, missed
appointments and voided work stay visible on existing paperwork only. If a link changes during
filing, **Refresh choices** updates the picker while keeping your invoice details and attachment.

`/history?completion=<id>` isolates a completion, including a voided entry belonging to a task
that has since reopened. This avoids navigating to a newer completion on the same task. The
ordinary history page uses expandable rows on phones and the detailed table on larger screens.
History and completed-work search show the recorded outcome and performer. A separate recorder
is named when someone logged the work for another person or provider. Exact times use the
household time zone. Day-only and month-only entries keep their recorded precision. Completed-work
search lists the most recent records first and opens the corresponding completion. A date range
includes a month-only completion whenever the range overlaps that month. Opening a filtered
completion directly and closing it restores the dates, target and row types from the link.

Equipment, supply and project metadata loaders authenticate before reading private record names.
A parent layout's session check is not relied upon to protect parallel metadata work.

## Reversible storage repair

Settings → System → Storage integrity reports missing original/derivative files, files without
attachment metadata, and project links whose target record is missing. Interactive inspection is
read-only: it does not acknowledge, raise or resolve background alerts. The worker's nightly scan
continues raising or resolving its deduplicated integrity alerts. A partial or failed storage scan
is reported as an error, never presented as a clean result. Symbolic-link storage roots are refused.

**Move to quarantine** requires a fresh session and rechecks references under the DB write lock.
Referenced originals and generated image copies cannot be quarantined. A file written within the
last minute is refused because the upload pipeline installs files before committing metadata.
Traversal, aliases, symbolic links and nonregular files are rejected.

Quarantine and restore stage a hard link without overwriting any existing path, retain the original
until the database journal commits, then remove the original link. A failed transaction removes
only the staged link. The source bytes remain recoverable if the process stops between stages; a committed journal
identifies any remaining cleanup. If final cleanup fails, both copies and the journal remain: **Restore file**
or **Clean up copy** retries the cleanup after verifying they still reference the same bytes.
A changed or occupied path is never overwritten or removed. Quarantine must be on the same
filesystem as attachments; a failed hard-link operation preserves the source and reports an error.

Restoration reloads the current quarantine row, validates its original path and current attachment
references, and refuses to substitute quarantined bytes for a newly registered attachment. No
attachment record or project relationship is deleted automatically. Audit records identify the
household member who quarantined or restored each file.

## Household members and access

Settings → Users lets owners create members, change names, usernames and account access, reset passwords,
remove a member's passkeys, and manage notification devices. Password resets and deactivation keep
passkeys; "Remove passkeys" is the only browser path that deletes someone else's, and it leaves
their sessions alone. Every member adds, renames and deletes their own passkeys under
Settings → Security. Other members retain full household feature access and can view
who receives reminders. New accounts default to member; owner access is limited to account
management and does not grant a generic authentication administration API.

The initial owner is assigned to an existing username with `pnpm vh-admin bootstrap-owner <username>`.
This is an idempotent local recovery operation, refuses a different existing owner, and stores no
household IDs in migrations. Every account mutation checks a fresh session and current owner
access. The last active owner cannot be demoted or deactivated.

Deactivation requires an explicit choice: shared household work or another active member receives open assigned work. It retains names and
history, reassigns plans and open tasks, revokes sessions and AI connections, rejects pending AI
requests, and stops reminders. Restoring an account does not restore old tokens, devices or
assignments. Shared reminders and assignment choices support every active household member.

## Reconnect a phone

If a phone stops getting reminders, open **Settings → Users**. The household owner can choose
**Reconnect phone** beside a missing phone, select the current phone in Home Assistant and
confirm **Use this phone**. This keeps the recipient and mute setting. The owner can also
choose **Add a device** for a new phone. Virtual Home checks the list in the background.
It never sends a test reminder or redirects messages based on a matching name.

## Home Assistant equipment

If a device already exists in Home Assistant, choose **Equipment → Import from Home Assistant**
to open the device list. If you have already created its equipment record, open it and choose
**Link Home Assistant**. Search by room, device name, model or reading. Review the matching
device and select **Link device** to include its readings and supported controls. You can also
choose **One reading or control**. Open **Role and note** to change how that reading is used.

If a search finds one matching reading on a device, **Choose only this reading** lets you
connect it without adding other controls. A complete former entity ID works too. When importing
a device with a single matching make and model in the same confirmed room, choose **Use existing**
to keep the equipment you already set up. In a batch, choose **Link existing** or create a
separate unit for each possible match.

On the equipment overview, **From Home Assistant** shows available details as soon as the
device is connected. You can search by model code without saving anything. In **Edit details**,
**Fill empty fields** copies missing manufacturer, model or serial information into your draft.
Check it against the label and save if you want to keep those details after unlinking.

Adding several devices? In **Settings → Home Assistant → Import & link**, select the devices
you want in each room. Choose **Review** to see the full list and adjust any suggested categories.
If you changed the search, you can remove the hidden selections together. Choose **Import** once.
If the connection drops, choose **Confirm import** to check what saved and finish the rest.

Virtual Home follows Home Assistant renames automatically. If you give equipment your own name
here, it keeps that name. To find a renamed unit, type a previous name or paste a complete
Home Assistant entity ID in **Search** or **Equipment**. The result shows the current name and
explains the match. Reused IDs only lead to their current owner. You can also see name changes
under **Settings → Home Assistant → Name change history**.

**Room matches** and **Reminder rules** at the top of the Home Assistant page jump past the
device list. Open **Connection details** for diagnostics and server setup.

If a connection goes missing, its alert opens the equipment’s **Connections** tab. A returning
device with the same identity reconnects automatically. Switching to different hardware needs
your confirmation.

Devices and individual entities can be ignored locally without changing Home Assistant or
removing existing equipment links. Ignore uses registry/device identities, survives cache refresh
and renames, and is reversible through Undo or Manage ignored items. The default import browser
hides ignored devices/entities; Show ignored items includes them for review. Bulk ignore and
restore apply to explicit selections. Removed cache entries remain restorable in the ignored list.

## Today and supplies

Today counts unseen updates the same way as the bell. Routine renames follow Home Assistant
automatically. **Review all open alerts** keeps previously seen issues and background battery
warnings available without repeating the count. In the bell you can mark the listed routine
connection warnings as seen together. If the set changes, review the refreshed list first.
This leaves the links, warnings that need individual review and maintenance history untouched.

If a power reading disappears, choose **Review power readings** in the bell or Notifications.
The review looks for a single compatible reading on the same Home Assistant device.
Compare the previous and proposed names, tick the readings you recognise and select **Reconnect**.
Each selection reconnects the original equipment and clears its warning. If the reply is lost,
**Confirm reconnection** checks that same selection. A reused address, shared device, competing
match or rule needs individual review. Opening the list never changes a connection.

When multiple units of the same model have the same routine work from the same manual page,
due date, schedule and assignment, expand the row on Today to see each unit and room. Work,
snoozes and history stay separate. A grouped phone reminder opens Today with your own and shared
work. Open an individual reminder to go directly to that task.

Today opens with household health and a 30-day work overview. Choose **Everyone** or **Mine and shared**
to see that scope across the work filters. The optional guide below the queue and recent work
explains how the records fit together and remembers whether it was open on this device.

**Add work** opens a one-time task with today's household date and shared, normal priority.
Enter a name, choose equipment, a system, a location or **Whole property**, and adjust the due date if needed. Whole property works before a house model or equipment has been added.
On installed equipment, **Add work** on Overview or Maintenance starts with that unit selected.
You can change the target in the form. Each equipment record keeps its own unfinished task.
Try typing “Replace the ventilation filters every three months” or “Vaihda suodattimet kuuden kuukauden välein”.
Choose the suggested repeat to use the interval and keep your first due date. **Undo repeat** restores
the original wording unless you have edited it. You can still change the first date, add details or
adjust the repeat before saving. Without that choice, the text stays a one-time task.

**Create task** opens the resulting task. **Repeat or add details** keeps those entries while
you add a schedule, assignment, instructions or materials. A recurring schedule has its own
starting point. **Plans → New plan** asks you to choose what the plan applies to and when its
schedule starts. For work that repeats after completion, **Choose the first due date** puts the
first task on the household calendar date you enter. If you already entered a due date for a
one-time task, switching it to repeat after completion keeps that deadline. Later due dates count from when someone
records doing the work. The original task keeps the chosen deadline in its record.
Use **Start today** to begin without a previous service date, or **Ask me later**
to save a paused plan until you can set it up. Calendar schedules and optional plan details are
available in the same form.

When scheduling from a manual page, **Instructions from this page** lists published steps
that cite that page, including a range containing it. Choose the title to read them or **Use steps**
to attach them. Instructions written for the selected equipment appear first. If the steps change
before you save, review them again or remove the link. You can also choose other instructions
under **More plan details**.

In **Documents → Manuals**, choose **Upload manual**. If the file name or title contains a
distinctive model code, the reader suggests matching installed equipment above the preview.
Check the unit and room, then choose **File manual**. You can also search by model and room
in the equipment picker. Documents and Search use the same clues to find previously filed manuals.

You only need to upload a manual once. On equipment with the same manufacturer and model,
**Already saved for this model** shows the file and where it came from. Open the title to
preview it or choose **Use this manual** in Overview or Documents. That links the saved copy.
It leaves reminders and work history alone. A trusted Home Assistant device can supply missing
manufacturer and model details without saving a copy first. When a Home Assistant model code
is available for either unit, both units need the same code for suggestions and shared setup.
You can still file a manual directly with an individual unit after checking the version.

On equipment with indexed manuals, open **Maintenance suggestions** and **Choose reminders**.
Select any combination of tasks to see their first due dates together. A range lets you choose
one interval. The first interval starts today and later ones start when you record the work.
The tasks are assigned to you unless you select the household. Each saved schedule links to
its manual page. Existing schedules and conflicting instructions stay in the individual list.
Use **Review schedule** there for a different starting date, materials or other details.
Retrying after a connection problem checks the original save.

Select an interval to see published instructions that cite that page. Choose **Include instructions**
to add those steps to the task. If several guides cite the same page, pick the right one or leave
**Reminder only** selected. Instructions written for a particular unit stay with that unit.

To schedule several matching units together, choose tasks from one manual. Under **Also schedule
for matching equipment**, select the other units you want. Check the names, rooms, new manual links
and total number of schedules before saving. Each unit gets its own reminders. You can finish one
without completing the others. **Assign to the whole household** changes who receives the work.

When you add another unit later, open **Maintenance suggestions** on the original equipment and
choose **Add reminders to other units**. Select the tasks and new units. Each new schedule starts
today. The first unit keeps its dates and history. This shortcut uses simple active reminders from
the same manual page and interval. It leaves out paused work, professional service, conflicting
intervals and plans that need individual review.

Only installed units with an exact manufacturer, model and matching model code (if available) can join. Units with another
manual, another filing for this file, or an active or paused schedule for any selected task need
individual review. You can start up to 32 schedules at once. If a reviewed unit changes before
you save, refresh the suggestions and check the selection again.

When following instructions, **Step done** saves the readings you entered on that step and
moves to the next one. **Save reading** saves just one value. Checkboxes keep their own state.
If someone changed a reading on another device, compare both values, choose which to keep
and try again. An invalid or conflicting value leaves the step open. Recording completion is
a separate action.

On **Today**, **Continue instructions** returns to the next unfinished step of a started task.
Once the steps are settled, **Review checks** jumps to any outstanding check, including a
checked item that still needs a reading. Skipped steps are shown separately. Updated versions
of a procedure apply to future tasks, so you can finish with the instructions you started.

Open **What it needs** to add supplies to the work. If the equipment has a saved filter or
other supply, choose **Add to this work** to use its usual quantity. An inspection can leave this
section empty. If you change equipment, the form asks which of its supplies you want to keep.
For an item you haven't entered before, choose **New supply**, enter its name, unit and expected
quantity, then **Save supply and add to work**. This saves the item in **Supplies** even if you
later cancel the work. Stock changes when someone records receiving or using the item.

A snooze delays only your reminder. Today offers a one-day snooze when tomorrow would delay the
first notification. Open an upcoming task to choose a later reminder date. If another member
postpones a task while your dialog is open, it shows you their new due date and keeps your proposal
for review. Today’s **Overview** shows overdue work, the next 30 days and condition alerts. If a task
is due further ahead, open **Later**. Blocked work and professional bookings are available under
**Waiting** regardless of their due date. Each queue keeps your **Everyone** or **Mine and shared** choice.
Supplies opens with **Everything**. Search by item, code, shelf or equipment, then narrow the
list to items to buy, expiring lots or kits. Opening **Search all supplies** keeps the words you typed.
On an item, **Add purchase** records an arrival. Date, lot, storage, price and notes are in
**Receipt details**. For a tracked batch, choose **Which lot → New lot** on either receipt form.
Enter the label and optional expiry. Estimated supplies also need the full container size.
Recording the receipt adds the lot and the stock movement together. **Record use** asks how much you used. **Count stock** asks how much you found.
The count starts with the whole shelf. For items with labelled lots you can count one lot at a time.

If another member changes the balance while you count, review the new balance in the same form.
The shopping list compares recorded delivery dates with task dates, so a later delivery can
leave an earlier task short.
A shopping receipt saves the shelf you reviewed. If the delivery has no shelf yet, choose
**No storage place** under **Receipt details**.
An open stock alert on Today links to the affected item. A current count clears the alert once
the item and its named lots have nonnegative balances. The household can mark an alert seen
while it is still open.
If a supplier save loses its response, the dialog keeps the original details for confirmation.
A confirmed creation replays the original result even after the usual 24-hour retry window or
after the supplier has been removed. Supplier edits retain the ordinary 24-hour replay window.

## Filing a set of files

In **Documents**, choose **Manuals** for instructions, **House documents** for plans and
drawings, or **All documents** to store files without classifying them yet. Choose multiple files
in the picker or drop PDFs and photos on the upload button. Select a drawing type first to file
a whole set there. A single upload opens the file. A batch shows each result and a link to read it.
Identical files reuse the saved copy.

**Pause after this file** lets the current upload finish. Keep the tab on the same category
and use **Resume uploads** when ready. After a connection failure, **Retry remaining files**
skips confirmed uploads and keeps the original filing choice. If the account changes, sign back
into the selecting account before retrying. Discarding the rest keeps the saved files.

## Care and manuals in the native Quest app

In a walkthrough, on the tabletop or in mixed reality, select a device and choose **Care & manuals**.
Or open **Explore → Find → Care** to see equipment with open tasks or manuals, ordered by next
due date. Search by equipment, room, next task or a manual title. Select a result to open
its care record directly. **Back to Find** restores your search.

Open a task to read its steps and warnings. Choose **Start step** or **Resume step** to work
through one step at a time. Tick simple checks or mark a step done. **Undo step** reverses the
mark. Missing checks stay visible even when the parent step is marked. Navigation alone never
saves progress. The task stays open until you record the work on desktop. Use desktop for
professional work, readings and photo evidence.

**Open manual** goes straight to the cited page when that manual is filed on the unit. You can also pick a manual and use **Go to page**. On a scan,
**Read scan** asks the home server to recognize that page locally. Check diagrams, measurements
and safety instructions against the original. The headset view shows text only and recognition
can make mistakes. Reading a task has no effect on completion, inventory or reminder dates.
