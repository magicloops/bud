# Web search in Codex: current implementation

This is an implementation walkthrough for adding another web-search tool. It describes the checkout at commit `1530f828cbaea015bc0fc53c0486e2f889a677f3`, inspected on 2026-09-08. Links are relative to the repository root; named functions are useful search anchors if line numbers change.

## 1. There are two execution paths

Both paths use a remote search service. Neither implementation opens a local browser, reads browser cookies, or operates signed-in browser tabs. However, only one runs entirely inside the model response service:

| Aspect | Hosted Responses search | Standalone search extension |
| --- | --- | --- |
| Model-facing tool | `{"type":"web_search", ...}` | Function `run` in namespace `web`, usually called `web.run` |
| Who dispatches the search? | The model response service | Codex's local tool runtime |
| Search network request | Part of the remote Responses execution; no separate search request from the Codex handler | Codex sends `POST <provider base URL>/alpha/search` |
| Local implementation | Tool specification and response-event handling | `codex-web-search-extension`, including schema, request construction, output, and activity events |
| Model-visible completion | Hosted response items; there is no local web-search function-output builder | Plaintext `function_call_output` associated with the function call ID |
| Client-visible activity | Core `TurnItem::WebSearch` | `TurnItem::Extension(ExtensionItem::WebSearch(...))` |
| Structured result metadata | Current core event mapping sets `results: None` | Remote `results` pass through to client activity and persistence |

The public Responses API example using `tools=[{"type":"web_search"}]` describes the first interface. The second calls a distinct `alpha/search` interface. Its presence in this repository does **not** establish public API availability, account entitlement, or backend equivalence. The repository also does not implement the remote crawler, index, ranking, or page extraction service.

Primary sources: [hosted specification](codex-rs/core/src/tools/hosted_spec.rs), [standalone executor](codex-rs/ext/web-search/src/tool.rs), [search HTTP client](codex-rs/codex-api/src/endpoint/search.rs).

```mermaid
flowchart TD
    A[Resolved turn configuration and provider capabilities] --> B[Tool plan]
    B --> C{Standalone extension eligible and registered?}
    C -->|Yes| D[Expose web.run function]
    D --> E[Model emits function_call]
    E --> F[Codex extension executor]
    F --> G[POST provider base URL / alpha/search]
    G --> H[Text to model; structured results to clients]
    H --> I[Next model request]
    C -->|No| J{Hosted search eligible?}
    J -->|Yes| K[Expose hosted web_search specification]
    K --> L[Remote Responses service executes search]
    L --> M[Codex receives web_search_call activity]
    J -->|No| N[No built-in web search exposed]
```

## 2. Configuration and effective access mode

The canonical setting is top-level `web_search`. `WebSearchMode` has four values:

| Mode | Hosted tool fields | Standalone `settings.external_web_access` |
| --- | --- | --- |
| `disabled` | Tool omitted | Extension not selected |
| `cached` | `external_web_access: false` | `false` |
| `indexed` | `external_web_access: true`, `indexed_web_access: true` | `"indexed"` |
| `live` | `external_web_access: true` | `true` |

The source comment on `ToolSpec::WebSearch` describes indexed access as restricting live fetches to indexed URLs. Cached versus live access is enforced by the remote service using these request settings; Codex does not maintain a local search-result cache here.

`resolve_web_search_mode` applies the following precedence after configuration loading: explicit `ConfigToml.web_search`, legacy `WebSearchCached` flag, legacy `WebSearchRequest` flag, then a caller fallback to `Cached`. Therefore disabling both legacy flags does not disable search. The CLI's `--search` supplies the canonical `web_search="live"` override.

Mode selection also passes through managed requirements and provider capabilities. `resolve_web_search_mode_for_turn`:

- Requires provider `external_web_access` support for `live` and `indexed`.
- Checks each candidate against the constrained mode's allowed values.
- With `PermissionProfile::Disabled` and a preferred mode other than `disabled` or `indexed`, tries `live`, `cached`, then `disabled`.
- Otherwise keeps the preferred mode if permitted, then tries `cached`, `live`, and `disabled`.
- Falls back to `disabled` if no candidate succeeds.

The effective mode is set in turn-context construction. Review-session setup separately attempts to disable web search. Do not assume the original config-file string is necessarily the effective turn mode.

The optional tool configuration is:

```toml
web_search = "cached"

[tools.web_search]
context_size = "medium"
allowed_domains = ["example.com"]

[tools.web_search.location]
country = "US"
region = "California"
city = "San Francisco"
timezone = "America/Los_Angeles"
```

`WebSearchToolConfig` maps `context_size` to `search_context_size`, `allowed_domains` to `filters.allowed_domains`, and `location` to approximate `user_location`. The standalone API DTO can represent additional settings such as blocked domains and image settings, but this extension's configuration adapter does not populate them. These config settings are distinct from per-command `domains` and `recency` supplied by the model.

Sources: [configuration types](codex-rs/protocol/src/config_types.rs), [configuration resolution](codex-rs/core/src/config/mod.rs) (`resolve_web_search_mode`, `resolve_web_search_config`, `resolve_web_search_mode_for_turn`), [turn configuration](codex-rs/core/src/session/turn_context.rs), [managed requirements](codex-rs/config/src/config_requirements.rs), [CLI overrides](codex-rs/cli/src/main.rs), [review configuration](codex-rs/core/src/session/review.rs).

## 3. How Codex chooses which tool to expose

There are separate installation, provider, feature, and registration gates.

1. App-server's `thread_extensions` installs `codex_web_search_extension::install`. That registers thread-lifecycle, configuration-change, and tool contributors. An embedding of core must supply the extension registry; the core tests explicitly install the extension where needed.
2. The extension stores `WebSearchExtensionConfig` at thread start and replaces it on configuration changes. It contributes an executor only when search is enabled and the provider is OpenAI, uses OpenAI actor authorization, or explicitly sets `supports_standalone_web_search`.
3. Core's `standalone_web_search_enabled` additionally requires provider namespace support, provider web-search support, and either `model_info.use_responses_lite` or the `StandaloneWebSearch` feature.
4. `append_extension_tool_executors` filters the exact name `ToolName::namespaced("web", "run")` using those gates and the effective enabled mode. It wraps the executor in `ExtensionToolAdapter` and registers it as an external runtime.
5. Only a successful registration of that extension executor marks standalone search available for hosted-tool suppression.
6. `hosted_model_tool_specs` adds hosted search if standalone search did not successfully register, the provider supports web search, and the mode permits it. It returns no hosted tools at all for Responses Lite or basic guardian sessions.

The `standalone_web_search` feature is `UnderDevelopment` and defaults to `false` in this checkout. Responses Lite can select standalone search without this flag, because Lite requires client-executed tools. A flag alone is insufficient if the extension is absent or its other gates fail.

Registration collisions matter: `register_external` skips an occupied name and returns `false`; it does not replace the existing runtime. A dynamic or MCP `web.run` alone does not suppress hosted search. The `hosted_web_search_fallback_follows_winning_browser_runtime` test specifically covers an MCP runtime winning the name collision while hosted `web_search` remains available.

Sources: [extension installation](codex-rs/app-server/src/extensions.rs), [extension configuration and contribution](codex-rs/ext/web-search/src/extension.rs), [tool planning](codex-rs/core/src/tools/spec_plan.rs), [registration](codex-rs/core/src/tools/registry.rs), [feature defaults](codex-rs/features/src/lib.rs), [provider capability contract](codex-rs/model-provider/src/provider.rs), [provider configuration](codex-rs/model-provider-info/src/lib.rs), [selection tests](codex-rs/core/src/tools/spec_plan_tests.rs).

## 4. Hosted Responses path

### Tool definition and model request

`create_web_search_tool` builds a `ToolSpec::WebSearch`. The enum serializes with `type: "web_search"`; unset optional fields are omitted. It carries access flags, filters, approximate location, search context size, and optional content types.

`ModelInfo.web_search_tool_type` selects text-only behavior or `search_content_types: ["text", "image"]`. Text-only leaves the field absent. A minimal cached specification is:

```json
{"type":"web_search","external_web_access":false}
```

The specification becomes part of the model prompt's tools and is serialized into the Responses request by the client. Normal requests use `tool_choice: "auto"`, so exposing the tool does not force the model to search. The client requests streamed responses. Actual tool-use decisions depend on the model and its instructions.

There is no locally declared search-query JSON schema for this hosted tool and no local executor that implements it. `ToolRouter::build_tool_call` dispatches function/custom calls and supported client tool-search calls; a hosted `WebSearchCall` follows the non-local-tool response path.

### Activity, history, and continuation

The remote service emits `ResponseItem::WebSearchCall`, whose current Rust fields are optional `id`, `status`, `action`, and internal metadata. `WebSearchAction` describes search, open-page, find-in-page, or an unknown action.

Core processes streamed output items, maps a web-search item into `TurnItem::WebSearch`, and emits item lifecycle events. The event mapper derives display detail from the action and sets `results: None`. Completed response items are recorded in conversation history and rollouts. `WebSearchCall` is accepted as an API-history item for later requests.

A hosted web-search activity item does not itself schedule a local search future or require a local function-output round trip. The remote service can continue model generation within the response. The client-visible action is not a dump of all retrieved text or an implementation of the service's internal search state.

Sources: [hosted specification](codex-rs/core/src/tools/hosted_spec.rs), [wire serialization](codex-rs/tools/src/tool_spec.rs), [model request construction](codex-rs/core/src/client.rs), [tool-call routing](codex-rs/core/src/tools/router.rs), [response types](codex-rs/protocol/src/models.rs), [stream handling](codex-rs/core/src/session/turn.rs), [completed-item handling](codex-rs/core/src/stream_events_utils.rs), [event mapping](codex-rs/core/src/event_mapping.rs), [history filtering](codex-rs/core/src/context_manager/history.rs).

## 5. Standalone `web.run` path

### Model-facing schema and instructions

`WebSearchTool::spec` returns a namespace containing one function, `web.run`. It uses `strict: false`, has no output schema, and requests direct exposure. The executor reports support for parallel tool calls.

`commands_schema` generates JSON Schema from `SearchCommands` using Schemars draft 2019-09, inline subschemas, and no added null type for optional fields. The tool deliberately uses `parse_tool_input_schema_without_compaction` to preserve parameter descriptions and metadata.

The function description is compiled from `web_run_description.md`. It explains commands, batching, when to search, citations, and source word limits. These are model-facing instructions, not equivalent Rust validators. For example, the description says at most four search queries, but `SearchCommands.search_query` is an ordinary `Option<Vec<SearchQuery>>` without a four-item bound in its type.

| Command field | Main arguments |
| --- | --- |
| `search_query`, `image_query` | Array of `{q, recency?, domains?}` |
| `open` | Array of `{ref_id, lineno?}` |
| `click` | Array of `{ref_id, id}` |
| `find` | Array of `{ref_id, pattern}` |
| `screenshot` | Array of `{ref_id, pageno}`; PDF page numbers are zero-based |
| `finance` | Array of `{ticker, type, market?}` |
| `weather` | Array of `{location, start?, duration?}` |
| `sports` | Array with `fn`, `league`, optional team/opponent/date/count/locale/tool fields |
| `time` | Array of `{utc_offset}` |
| `response_length` | `short`, `medium`, or `long` |

Multiple command families can appear in one call. This is a broader interface than a single search query. The DTO uses typed enums for finance asset types, sports functions/leagues, and response length.

Sources: [executor and tool specification](codex-rs/ext/web-search/src/tool.rs), [schema construction](codex-rs/ext/web-search/src/schema.rs), [command DTOs](codex-rs/codex-api/src/search.rs), [model-facing description](codex-rs/ext/web-search/web_run_description.md).

### Dispatch and HTTP request

For a direct invocation, the model emits a `function_call` with namespace `web`, name `run`, arguments, and a call ID. Core records the call and schedules execution through its ordinary tool runtime. `ExtensionToolAdapter` supplies model slug, call ID, conversation history, model truncation policy, turn metadata, environments, and a turn-item emitter.

`WebSearchTool::handle_call` then:

1. Reads function arguments and deserializes `SearchCommands`. Empty or whitespace-only arguments become an empty command object. Invalid JSON or typed fields produce `FunctionCallError::RespondToModel`.
2. Computes one summary action for client display from the commands.
3. Gets the configured provider's API provider and API auth, and creates `SearchClient` with `ReqwestTransport` and the shared default HTTP client.
4. Builds `SearchRequest` and the originator/turn metadata headers.
5. Emits a started web-search activity item and the legacy `WebSearchBegin` event.
6. Sends the search request, receives its complete JSON response, emits completion activity, and returns the text output.

The body has the following fields:

| Request field | Value supplied by the extension |
| --- | --- |
| `id` | Extension **session** store's level ID; not the tool call ID |
| `model` | Current tool call's model slug |
| `reasoning` | Omitted (`None`), even though the DTO supports it |
| `input` | Filtered recent conversation, described below; omitted if empty |
| `commands` | Parsed model arguments |
| `settings` | Configuration-derived settings, including `allowed_callers: ["direct"]` |
| `max_output_tokens` | Current model truncation policy's token budget converted to `u64` |

`SearchClient::search` serializes this body and posts to relative path `alpha/search`. `EndpointSession` builds the URL from the provider, applies provider authentication, and uses the provider's retry policy. This is a non-streaming JSON request, separate from the model response stream. The executor adds `originator` when present and `x-codex-turn-metadata` when it can be encoded as a valid header.

The app-server integration test demonstrates `/api/codex/alpha/search` with mocked ChatGPT bearer auth and `/v1/alpha/search` with custom-provider bearer auth. Those paths reflect the configured mock base URLs, not fixed production hosts. The custom-provider case sets `supports_standalone_web_search = true`; declaring that setting alone cannot make an arbitrary server implement the endpoint.

Provider/auth failures and HTTP/response-decoding failures become `FunctionCallError::Fatal` in this executor. There is no search-specific retry loop or fallback to hosted search after a request fails. Shared HTTP retries are separate from tool-selection fallback. The executor has no dedicated failed-search completion item: a failure after `emit_started` returns before its success completion emission.

Sources: [extension adapter](codex-rs/core/src/tools/handlers/extension_tools.rs), [executor](codex-rs/ext/web-search/src/tool.rs), [request DTO](codex-rs/codex-api/src/search.rs), [HTTP endpoint](codex-rs/codex-api/src/endpoint/search.rs), [shared HTTP session](codex-rs/codex-api/src/endpoint/session.rs), [end-to-end app-server test](codex-rs/app-server/tests/suite/v2/web_search.rs).

### Conversation sent to the search service

`recent_input` constructs a separate search-context payload from conversation history:

- It keeps the previous and current recognized user text messages and intervening assistant context.
- User messages contribute only `InputText`; user images are excluded.
- Contextual user fragments that do not parse as user messages are excluded.
- Assistant messages are cloned with IDs removed. Plaintext inter-agent messages can be converted into assistant text prefixed with their author.
- The tail helper discards assistant commentary after the current user message; the unit test explicitly covers this.
- Intervening assistant output text is truncated to a total budget of 1,000 tokens.
- System/developer messages and tool calls/results are not selected by this function.

This is not a blanket 1,000-token limit on the entire request: the limit is specifically on assistant output text. This helper does not impose a corresponding token cap on the two selected user messages.

Reference IDs such as `turn0search0` are passed back to the service in later commands. This extension contains no local result-ID lookup table or page cache. Its stable request `id` supplies session identity, but server-side reference lifetime, retention, and restoration behavior cannot be established from this client code alone.

Source: [search history selection and tests](codex-rs/ext/web-search/src/history.rs).

### Response, model output, and structured results

`SearchResponse` contains `output: String`, optional `encrypted_output`, and optional `results: Vec<serde_json::Value>`.

The executor uses `output` and `results`; it does not consume, replay, or persist `encrypted_output` through this path. `SearchOutput` returns `output` as an `InputText` content item inside `ResponseInputItem::FunctionCallOutput`, keyed by the original call ID. Core can then continue the model loop with the tool result.

Illustrative model-facing output shape:

```json
{
  "type": "function_call_output",
  "call_id": "web-run-1",
  "output": [{"type": "input_text", "text": "Search result"}]
}
```

`SearchOutput::to_response_item` does not locally truncate its string. The extension requests a remote `max_output_tokens` limit; a replacement backend must not assume that merely returning through this type enforces a hard output-size cap. Code-mode output has its additional enclosing execution/output machinery.

Structured `results` travel separately in the completed activity item and legacy completion event. They do not get appended by `SearchOutput` to the model's text. The JSON values are deliberately opaque so new remote result fields survive older Codex clients. Missing results remain `None`, while an explicitly empty array remains `Some([])`. The executor records serialized result bytes in the `codex.web_search.results.payload_bytes` histogram when metrics are available; this measurement is not a size limit.

The local output log preview is the fixed string `[standalone web search output]`. This does not mean the result is absent from conversation history or rollouts.

Sources: [response DTO](codex-rs/codex-api/src/search.rs), [executor](codex-rs/ext/web-search/src/tool.rs), [output conversion](codex-rs/ext/web-search/src/output.rs), [extension item DTO](codex-rs/ext/items/src/web_search.rs).

## 6. Code mode, client display, persistence, and memories

### Code mode

Standalone search is a client-executable function, so code mode can invoke it as `await tools.web__run({...})`. The existing integration tests cover both ordinary and indexed standalone search through code mode. Hosted `ToolSpec::WebSearch` itself generates no callable code-mode declaration; it remains a hosted tool rather than a JavaScript function implemented by the local registry.

The extension's `allowed_callers: ["direct"]` request setting is still used in the tested code-mode path. It is a setting for the search endpoint, not a core prohibition on invoking the extension through code mode. Likewise, `supports_parallel_tool_calls: true` advertises executor capability; actual scheduling remains subject to the surrounding runtime.

Sources: [code-mode tool declarations](codex-rs/tools/src/code_mode.rs), [code-mode integration tests](codex-rs/core/tests/suite/code_mode.rs) (`code_mode_can_call_standalone_web_search`, `code_mode_can_call_indexed_standalone_web_search`).

### Client activity and presentation

Both internal paths convert to app-server `ThreadItem::WebSearch`, serialized as a `webSearch` item, with `id`, `query`, optional `action`, and optional `results`. The extension item has camelCase action tags; the Responses protocol action type is a separate representation. Preserve the explicit conversion between them.

Standalone start events contain an empty query and absent action/results. On completion, `command_action` selects one representative action in priority order: text search, image search, first open operation with a literal URL, then first find operation. Other operations become `Other`. An `open` of a reference ID alone cannot be resolved to a URL by this local display helper. A batched request therefore has one summary activity item, not necessarily one item per operation.

`web_search_action_detail` chooses a query or the first of multiple queries with `...`, a URL, or a pattern/URL description. TUI `WebSearchCell` displays “Searching the web” and then “Searched the web”, using these details. The TUI activity cell is distinct from the assistant's cited answer.

The standalone description instructs the model to cite ordinary Markdown links and reserve service reference IDs for subsequent tool calls. The Rust executor does not synthesize the final cited answer or validate citation accuracy.

Sources: [app-server item conversion](codex-rs/app-server-protocol/src/protocol/v2/item.rs), [extension item type](codex-rs/ext/items/src/web_search.rs), [summary action](codex-rs/ext/web-search/src/tool.rs), [shared detail formatting](codex-rs/core/src/web_search.rs), [TUI search cell](codex-rs/tui/src/history_cell/search.rs), [legacy event conversion](codex-rs/protocol/src/legacy_events.rs).

### Persistence and external-context handling

Rollout policy persists hosted `WebSearchCall` response items and standalone function call/output items. Standalone activity uses the extension envelope and legacy events; the app-server integration test shuts down the server, reopens it, calls `thread/read`, and verifies that the completed search item and opaque result fields survive.

Persistent display history does not demonstrate that a remote search session or its reference IDs can be restored indefinitely. Those are separate service-side concerns.

`SearchOutput::contains_external_context()` returns `true`. If `memories.disable_on_external_context` is enabled, generic tool handling marks the thread's memory mode polluted. Hosted search is handled separately by `response_item_may_include_external_context`, which recognizes `ResponseItem::WebSearchCall`. A replacement should preserve the intended external-context signal.

Sources: [rollout policy](codex-rs/rollout/src/policy.rs), [extension event emitter](codex-rs/core/src/tools/handlers/extension_tools.rs), [persistence integration test](codex-rs/app-server/tests/suite/v2/web_search.rs), [tool external-context handling](codex-rs/core/src/tools/registry.rs), [hosted external-context handling](codex-rs/core/src/stream_events_utils.rs).

## 7. Implications for adding a different search tool

These are implementation options inferred from the current boundaries, not changes made by this document.

| Intended change | Likely implementation boundary | Behavior to decide explicitly |
| --- | --- | --- |
| Keep `web.run`, change the search backend | Existing extension's provider/request/output boundary, preferably with backend code outside core | How a new backend implements commands, references, access modes, context, and result limits |
| Supply a compatible custom search service | Provider configuration plus an implementation of `alpha/search` | Authentication, endpoint support, settings semantics, output contract; the capability flag is only an opt-in |
| Add a separate tool alongside current search | New extension executor or MCP tool with a distinct name | Whether both tools should be exposed, and instructions distinguishing their purposes |
| Replace built-in search completely | Explicit selection policy in the tool planner plus the new executor | Disabling hosted fallback, Lite compatibility, provider gates, collision behavior |
| Replace only hosted search | Tool-plan selection and an ordinary function executor | A function named `web_search` is not the hosted `type: "web_search"`; it needs dispatch and output handling |

For a backend replacement, the existing `ext/web-search` split provides a useful starting boundary: `extension.rs` for config/lifecycle, `schema.rs` for model input, `tool.rs` for execution, `history.rs` for outbound context, and `output.rs` for model output. Avoid putting a new backend implementation into already-large core orchestration files.

The compatibility decisions most likely to affect users or model behavior are:

1. **Tool identity and selection:** preserve or deliberately change `web.run`, the hosted suppression rule, and the meaning of `web_search=disabled`.
2. **Search session state:** determine how open/click/find reference IDs work across calls, concurrent calls, turns, resumed sessions, and backend changes.
3. **Access policy and credentials:** decide how cached/indexed/live map to the new backend and which authentication it uses. The existing executor makes a direct host HTTP request; it does not use an exec-server browser or shell sandbox implementation.
4. **Context and output bounds:** explicitly cap outbound context, model-visible text, and client-visible result metadata. Do not mistake assistant-tail truncation or a requested server token budget for a total local hard cap.
5. **Model instructions:** update the schema and description together if the replacement supports fewer command families or different citation/reference formats.
6. **Events and persistence:** preserve start/completion IDs, `webSearch` client shape, raw response-item compatibility, old rollout reading, and external-context marking where applicable.
7. **Failure semantics:** decide whether malformed commands, transport failures, cancellation, and partial search failures are recoverable model outputs or fatal turn errors; do not silently change these contracts.

## 8. Existing tests to use when implementing a replacement

| Test location | Existing coverage relevant to search |
| --- | --- |
| [core hosted integration tests](codex-rs/core/tests/suite/web_search.rs) | Cached default, legacy precedence, config forwarding, permission changes between turns, indexed access, Bedrock behavior |
| [tool-plan tests](codex-rs/core/src/tools/spec_plan_tests.rs) | Extension availability, hosted fallback, name collisions, dynamic/MCP names, provider/runtime gates |
| [hosted-spec tests](codex-rs/core/src/tools/hosted_spec_tests.rs) | Serialized options and content-type selection |
| [standalone app-server tests](codex-rs/app-server/tests/suite/v2/web_search.rs) | Full function call → search HTTP request → model output loop, ChatGPT/custom auth, metadata headers, lifecycle events, opaque results, persisted thread read |
| [code-mode integration tests](codex-rs/core/tests/suite/code_mode.rs) | Nested `tools.web__run` execution and indexed mode |
| [Responses Lite tests](codex-rs/core/tests/suite/responses_lite.rs) | Standalone availability and lack of hosted tools in Lite |
| [SQLite state tests](codex-rs/core/tests/suite/sqlite_state.rs) | Search interaction with external-context memory state |
| [extension source tests](codex-rs/ext/web-search/src/extension.rs), [history tests](codex-rs/ext/web-search/src/history.rs), [output tests](codex-rs/ext/web-search/src/output.rs) | Settings mapping, contribution, context selection, plaintext result shape |
| [search API client tests](codex-rs/codex-api/src/endpoint/search.rs) | Typed request/response serialization, absent versus empty results, preservation of unknown result fields |
| [TUI snapshots](codex-rs/tui/src/history_cell/snapshots/codex_tui__history_cell__tests__web_search_history_cell_snapshot.snap) | Rendered search activity; update snapshot coverage if visible behavior changes |

This walkthrough was checked against source and existing test assertions. No production search endpoint was exercised and no Rust tests were run for this documentation-only change.
