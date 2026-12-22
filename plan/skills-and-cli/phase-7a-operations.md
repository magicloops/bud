# Phase 7a · Google operation inventory

[Review and release conditions](phase-7a-review.md) · [Reproduction](../../debug/phase-7a-google.md)

Compared Bud `04ffa11` with Google's [published MCP inventory](https://developers.google.com/workspace/guides/mcp-server-tools)
and linked input, output and scope references on 18 December 2026.
These are schema comparisons. No Google account, MCP session or user data
was used. Each linked tool is a candidate mapping. Availability, exact
field semantics and confirmation requirements still need integration tests.

**Proposed scope.** Start 7b with the ten reads marked **Read**. Stage
the three **Write** operations in 7c. **Hold** means no command in the
initial set. Never substitute a different operation or drop an unsupported
filter or retry over direct REST. Test that unknown operations remain unavailable even after an
upstream catalog change. These choices are reversible product proposals.

## How to read the tables

- All rows require one owner-verified connection ID. The current direct
  path caps Google's scopes at the stored service selection. The proposed
  agent path additionally requires an approved Bud, machine and task,
  the agent OAuth client for that account, and any Google confirmation.
  See [current scope checks](../../service/src/google/config.ts). Scope names
  below omit the standard Google prefix. Use the minimum verified set for
  enabled operations. A listed scope can be sufficient without being the only one.
- **R** reads. Reauthorize each page against the same account and filters.
  Retry only a definite transient read failure under current authority.
  **W** changes provider state. Require explicit approval, check the receipt,
  then inspect provider state as indicated. Ambiguity requires review.
  Observing similar state never justifies repeating a change.
- Current [limits](../../service/src/google/google.spec.md) include four
  admitted calls per owner per process, 45 seconds per operation, 64 KiB
  provider requests, 1 MiB responses and 32 KiB of transformed result text.
  Paged REST lists default to 10 and cap at 25 where Bud accepts a size.
  Test encoded MCP and CLI sizes separately. Return complete JSON with
  explicit omissions. Credentials stay in the service.

## Calendar

[Bud catalog](../../service/src/google/calendar.ts). Read access currently
requests `calendar.calendarlist.readonly`, `calendar.events.readonly` and
`calendar.events.freebusy`. Write replaces the event read scope with
`calendar.events`. MCP calendar listing accepts the first scope. Event
reads accept `calendar.events.readonly`, event writes accept
`calendar.events` and suggestions accept free/busy. Omit unused scopes.

| Bud operation | REST input, result and recovery | MCP comparison | Plan |
| --- | --- | --- | --- |
| `calendar_list_calendars` R | Page of IDs, zones and roles | [`list_calendars`](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/list_calendars) paginates. Verify role coverage before displaying it. | Read |
| `calendar_list_events` R | Calendar, ordered time range, query ≤300. Expanded events by start time | [`list_events`](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/list_events) has time range, full text and paging. Verify recurring instances and ordering. | Read |
| `calendar_get_event` R | Calendar and event ID to event with etag | [`get_event`](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/get_event) supports event detail. Do not promise an editable REST etag. | Read |
| `calendar_free_busy` R | POST for ≤20 calendars to per-calendar busy intervals and errors | [`suggest_time`](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/suggest_time) returns suggested slots and omitted attendees. Cannot infer exact busy intervals. | Hold |
| `calendar_create_event` W | Dates or zoned times, ≤50 attendees, notifications. Returns event. Look up deterministic event ID after uncertainty | [`create_event`](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/create_event) can invite people. No equivalent client-chosen event ID identified. | Hold |
| `calendar_update_event` W | Patch one event or series with If-Match. Reread after 412 or lost reply | [`update_event`](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/update_event) lacks the current conditional etag input. | Hold |
| `calendar_delete_event` W | Event or instance with If-Match and notification policy. Check event after uncertain deletion | [`delete_event`](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/delete_event) lacks the conditional etag input. | Hold |

## Gmail

[Bud catalog](../../service/src/google/gmail.ts). Bud requests `gmail.readonly`
or `gmail.modify`. Listed read tools accept the former, listed mutations
the latter. For the proposed writes evaluate `gmail.compose` for drafts
and `gmail.messages.modify` for label changes against the actual approved
client before requesting broader rights. Compose permits up to 50 addresses
per list, a 500-character subject, 24,000-character plain body and 20
references. Never enable attachments, automatic signatures or arbitrary HTML.

| Bud operation | REST input, result and recovery | MCP comparison | Plan |
| --- | --- | --- | --- |
| `gmail_search_messages` R | Query ≤1,000 to matching message and thread IDs | [`search_threads`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/search_threads) returns threads. Introduce explicit thread search and label its semantics. Never claim every message in a matching thread matched. | Read |
| `gmail_get_message` R | ID to bounded headers, body and attachment metadata | [`get_message`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/get_message) select plain text and preserve omissions. | Read |
| `gmail_get_thread` R | Thread ID to newest messages, omissions and follow-up IDs | [`get_thread`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/get_thread) check completeness and bound the result. | Read |
| `gmail_list_drafts` R | Page of draft and message IDs | [`list_drafts`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/list_drafts) project only needed fields. | Read |
| `gmail_get_draft` R | ID to draft with decoded message | [`get_draft`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/get_draft) use plain text. Preserve attachment warnings. | Read |
| `gmail_list_labels` R | System and user label IDs and names | [`list_labels`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/list_labels) restrict projection to the original fields. | Read |
| `gmail_send_message` W | New mail or reply, returns message IDs. Inspect sent mail by generated Message-ID, which cannot prevent duplicates | [`send_message`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/send_message) and [`reply`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/reply) have different reply semantics and no equivalent caller-set Message-ID identified. | Hold |
| `gmail_create_draft` W | Full new message to draft ID. Inspect recent drafts before any further action | [`create_draft`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/create_draft) start with a plain new draft only. Verify recipients, disable signature, reconcile ambiguous matches manually. | Write |
| `gmail_update_draft` W | Replace whole message by ID. Reread draft including recipients | [`update_draft`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/update_draft) cannot prove the reviewed version stayed current. | Hold |
| `gmail_send_draft` W | Send by draft ID to message. Check draft and sent mail | [`send_message`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/send_message) accepts `draftId` but cannot bind the send to a reviewed immutable version. | Hold |
| `gmail_delete_draft` W | Permanent discard by ID. Verify absence | No matching deletion tool listed. | Hold |
| `gmail_create_label` W | Name ≤225 to label ID. Inspect existing labels | [`create_label`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/create_label) maps to creation. Defer mailbox administration. | Hold |
| `gmail_update_label` W | ID and name ≤225 to renamed label. Inspect by ID | [`update_label`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/update_label) supports more settings. Defer edits across the mailbox. | Hold |
| `gmail_delete_label` W | Delete user label across all messages. Inspect label list | No matching deletion tool listed. | Hold |
| `gmail_modify_message` W | Add or remove ≤25 labels per list to one message. Inspect resulting labels | [`update_message_labels`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/update_message_labels) atomic update. Start with star and unstar only. Verify current state before and after. | Write |
| `gmail_trash_message` W | Message ID to trashed message. Inspect labels | [`trash_message`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/trash_message) exists. Defer destructive operations. | Hold |
| `gmail_untrash_message` W | Restore by message ID. Inspect labels | [`untrash_message`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/untrash_message) exists. Revisit with trash. | Hold |

## Drive

[Bud catalog](../../service/src/google/drive.ts). Bud requests `drive.readonly`
or broad `drive`. Listed reads accept `drive.readonly` and listed writes
include `drive.file`. Prefer `drive.file` for eligible user-selected or
app-created files. It does not establish access to every existing file.
Validate selection with the agent client. No initial content export.
Current names are ≤255 characters and decoded uploads ≤24,000 bytes.

| Bud operation | REST input, result and recovery | MCP comparison | Plan |
| --- | --- | --- | --- |
| `drive_search_files` R | Drive query ≤2,000, optional shared drive to metadata and incomplete flag | [`search_files`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/search_files) uses its own query language. Disable snippets. Prove shared-drive restriction and incomplete results first. | Hold |
| `drive_get_file` R | ID to metadata, capabilities and numeric version | [`get_file_metadata`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/get_file_metadata) disable snippets and distinguish opaque etag from numeric version. Start with selected files. | Read |
| `drive_read_file` R | Uploaded text or explicit Docs/Slides text and first-sheet CSV export. Limit 24,000 bytes | [`download_file_content`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/download_file_content) supports export and base64. [`read_file_content`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/read_file_content) gives a different representation. Confirm formats and handling of binary data. | Hold |
| `drive_create_folder` W | Name and parent to folder metadata. Check ID and parent | [`create_file`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/create_file) with folder MIME type. Only reviewed private destinations. Check exact parent and effective permissions. | Write |
| `drive_upload_file` W | Frozen bytes, MIME, parent and optional import to file. Check ID and destination | [`create_file`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/create_file) supports content. Conversion defaults differ. No unreviewed format changes. | Hold |
| `drive_update_file` W | Numeric version, metadata or full blob replacement to file. Reread metadata and revision | [`update_file`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/update_file) and [`upload_file_revision`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/upload_file_revision) support opaque etag preconditions. Splitting a combined change could leave partial success. | Hold |
| `drive_copy_file` W | ID and optional destination or title to new file. Inspect destination | [`copy_file`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/copy_file) maps to copy. Confirm source revision and inherited access first. | Hold |
| `drive_move_file` W | Version, new parent and ≤10 removed parents to metadata. Inspect all parents | [`update_file`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/update_file) accepts one parent with etag. Verify original parent and permission effects. | Hold |
| `drive_trash_file` W | Version and ID to trashed item. Inspect state and descendants | [`trash_file`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/trash_file) takes ID without equivalent version guard. | Hold |
| `drive_restore_file` W | Version and ID to restored item. Inspect state and destination | No matching restore operation identified in [`update_file`](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/update_file) or the inventory. | Hold |

Keep the shared Drive write reservation where applicable. A REST version
preflight leaves a race with other clients. An MCP etag is meaningful only
on the specific operations that accept it. A provider-generated ID or
optional pregenerated ID cannot be assumed available after a lost response.
