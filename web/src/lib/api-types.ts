export type ApiCurrentUser = {
  auth_type?: 'cookie' | 'bearer'
  user: {
    id: string
    email: string
    email_verified: boolean
    name: string
    image: string | null
  }
  session: {
    id: string | null
    expires_at: string | null
  }
  profile: {
    username: string
    created_at: string
    updated_at: string
  }
  linked_accounts: {
    github: boolean
    google: boolean
  }
  linked_providers: string[]
}

export type ApiUpdateProfileInput = {
  username: string
}

export type ApiDeviceAuthFlow = {
  flow_id: string
  status: 'pending' | 'approved' | 'completed' | 'rejected' | 'expired'
  expires_at: string
  approved_at: string | null
  completed_at: string | null
  approved_machine_id: string | null
  error_code: string | null
  device: {
    name: string
    os: string
    arch: string
    version: string | null
  }
}

export type ApiDeviceAuthApproval = {
  status: 'approved'
  machine_id: string
  /** A Bud that can use the machine; null when none has been granted it. */
  bud_id: string | null
}

/** A device running the daemon. Device facts live here, not on the Bud. */
export type ApiMachine = {
  machine_id: string
  name: string
  os: string
  arch: string
  version: string | null
  tags: string[]
  capabilities: Record<string, unknown>
  status: string
  last_seen_at: string | null
  created_at: string
}

export type ApiBudMachine = ApiMachine & { is_default: boolean }

/** `GET /api/machines`: the owner's inventory, with the Buds granted each machine. */
export type ApiMachineInventoryEntry = ApiMachine & { bud_ids: string[] }

/**
 * The agent a thread talks to. It reaches devices through `machines` (its
 * grants, default first); `default_machine_id` is null for a Bud with none.
 */
export type ApiBud = {
  bud_id: string
  name: string
  /** Never null from `GET /api/buds`; the `PATCH` response returns the stored value, which can be. */
  accent_color: string | null
  /** What a new thread on this Bud starts with; null means the service default. */
  default_model: string | null
  default_reasoning_effort: string | null
  created_at: string
  default_machine_id: string | null
  machines: ApiBudMachine[]
  /** The Bud this one was cloned from (`POST /api/buds/:budId/clone`); provenance only. */
  cloned_from_bud_id: string | null
  listed: boolean
}

/** `GET /api/buds/:bud_id/content`: the Bud's own instructions (`BUD.md`) and skills. `commit` is null before anything is written. */
export type ApiBudContent = {
  commit: string | null
  bud_md: string
  files: Array<{ path: string; size: number; executable: boolean }>
  /** `valid` is false when the skill's SKILL.md is missing or malformed; `problem` then says why, and the Bud is not shown the skill. */
  skills: Array<{ name: string; description?: string | null; valid?: boolean; problem?: string | null; files: string[] }>
  /** Skills every Bud has. `replaced` when this Bud has its own skill of that name. */
  built_in_skills?: Array<{ name: string; description: string; replaced: boolean }>
}

/** `GET /api/buds/:bud_id/content/file` */
export type ApiBudContentFile = { commit: string; path: string; content: string }

/** One file in `PUT /api/buds/:bud_id/content`; `content: null` deletes it. */
export type ApiBudContentChange = { path: string; content: string | null; executable?: boolean }

/** A successful `PUT …/content` or `POST …/content/restore`. */
export type ApiBudContentWrite = { commit: string; parent: string | null; changed_paths: string[] }

/** One entry of `GET /api/buds/:bud_id/content/log`. */
export type ApiBudContentCommit = {
  commit: string
  parent: string | null
  summary: string
  actor: 'agent' | 'user' | 'unknown'
  /** The thread that made an agent's change, while it still exists. */
  thread: { thread_id: string; title: string | null } | null
  /** The earlier version this change restored, if it is a restore. */
  restores: string | null
  committed_at: string
  changed_paths: string[]
}

export type ApiBudContentLog = { commits: ApiBudContentCommit[]; next_before: string | null }

/** `GET /api/buds/:bud_id/content/commits/:commit`: the entry and its unified diffs against the version before. */
export type ApiBudContentCommitDetail = ApiBudContentCommit & {
  files: Array<{ path: string; status: 'added' | 'modified' | 'deleted'; patch: string }>
}

/** `POST /api/device-install-claims`: a one-time command that installs the daemon and claims the machine. */
export type ApiInstallClaimCreated = {
  install_claim_id: string
  expires_at: string
  install_command: string
}

/** `GET /api/device-install-claims/:id`. `grant_bud_id` is the Bud the machine was to be added to. */
export type ApiInstallClaim = {
  install_claim_id: string
  status: 'pending' | 'redeemed' | 'expired'
  expires_at: string
  redeemed_machine_id: string | null
  grant_bud_id: string | null
}

export type ApiReasoningLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** One live terminal of a thread, as carried on thread rows. */
export type ApiThreadTerminal = {
  session_id: string
  /** `t1`, `t2`, …: unique per thread, never reused. */
  handle: string | null
  label: string | null
  /** `lost`: open, but its shell is gone (the machine restarted); it can be restarted or closed. */
  state: string
  is_default: boolean
  /** The machine the terminal runs on. */
  machine_id: string
}

/** `GET/POST /api/threads/:threadId/terminals[/:sessionId]`. */
export type ApiTerminal = ApiThreadTerminal & {
  thread_id: string
  cwd: string | null
  cols: number
  rows: number
  created_at?: string
  started_at?: string
  last_activity_at?: string
}

export type ApiOpenTerminalResponse = ApiTerminal & { created: boolean }

/** `409` from `POST /api/threads/:threadId/terminals` at the per-thread cap. */
export type ApiTerminalLimitReached = {
  error: 'terminal_limit_reached'
  limit: number
  open_terminals: string[]
}

export type ApiThread = {
  thread_id: string
  bud_id: string
  title: string | null
  created_at: string
  last_conversation_at?: string | null
  last_activity_at?: string | null
  last_message_preview?: string | null
  message_count?: number
  pinned?: boolean
  archived?: boolean
  /**
   * Live terminals, oldest first. Present on list, detail (`/open`) and owner
   * feed rows; absent on mutation responses that return the bare thread.
   */
  terminals?: ApiThreadTerminal[]
  model?: string | null
  reasoning_effort?: ApiReasoningLevel | null
  effective_model?: string | null
  effective_reasoning_effort?: ApiReasoningLevel | null
  model_warning?: string | null
  model_selection_source?: 'thread' | 'service_default' | null
  /** The thread this one was forked from; its conversation carries over as model context. */
  forked_from_thread_id: string | null
  /** The thread whose agent started this one; null when a person did. */
  created_by_thread_id: string | null
  /** False keeps the thread out of the thread list, unseen counts and push. It stays reachable by id. */
  listed: boolean
}

/** What a thread started by an agent is doing (`GET /api/threads/:threadId/started`). */
export type ApiStartedThreadState =
  | 'queued' | 'working' | 'waiting_for_you' | 'waiting_on_thread' | 'needs_review'
  | 'finished' | 'failed' | 'stopped' | 'idle'

/** A thread list row plus its state and how many threads it has started itself. */
export type ApiStartedThread = ApiThread & { state: ApiStartedThreadState; started_count: number }

/** `GET /api/threads/:threadId/started`: the threads this thread's agent started, listed or not. */
export type ApiStartedThreadsResponse = { threads: ApiStartedThread[] }

/** An awaited thread's state on the waiting thread's page; `deleted` when its thread is gone. */
export type ApiThreadWaitTargetState =
  | 'queued' | 'working' | 'waiting_for_you' | 'needs_review' | 'finished' | 'failed' | 'stopped' | 'deleted'

/** One pending `thread_wait` of a thread, with each awaited thread's live state. */
export type ApiThreadWait = {
  wait_id: string
  call_id: string
  until: 'all' | 'first'
  created_at: string
  threads: Array<{ thread_id: string; bud_id: string | null; title: string | null; invocation_id: string; state: ApiThreadWaitTargetState }>
}

/** `GET /api/threads/:threadId/waits` and `POST …/waits/stop`: the thread's pending waits, oldest first. */
export type ApiThreadWaitsResponse = { waits: ApiThreadWait[] }

/** `POST /api/threads/:threadId/fork`: 201, or 200 for a retry with the same `creation_key`. */
export type ApiForkThreadResponse = { thread_id: string; thread: ApiThread }

export type ApiToolPresentation = {
  kind: 'questions' | 'app_permission' | 'automation_activation' | 'bootstrap' | 'browser_handoff' | 'terminal' | 'generic'
  id: string | null
  status: string | null
}

export type ApiMessage = {
  tool_payload?: Record<string, unknown> | null
  presentation?: ApiToolPresentation
  message_id: string
  client_id: string
  role: string
  display_role: string
  metadata?: Record<string, unknown>
  content: string
  created_at: string
}

export type ApiTurnTiming = { turn_id: string; work_duration_ms: number | null }
export type ApiThreadListPage = {
  threads: ApiThread[]
  page: { has_more: boolean; next_cursor: string | null }
  feed_checkpoint: { epoch: string; sequence: number }
}

export type ApiMessagePage = {
  turn_timings?: ApiTurnTiming[]
  messages: ApiMessage[]
  page: {
    limit: number
    returned: number
    has_more_before: boolean
    has_more_after: boolean
    before_cursor: string | null
    after_cursor: string | null
  }
}

export type ApiCreateMessageResponse = {
  message_id: string
  client_id: string
  message: ApiMessage
  invocation?: ApiAgentInvocation
  agent?: {
    started: boolean
    queued?: boolean
    mode: ApiAgentEnvironmentMode
    machine_status: ApiAgentMachineStatus
    stream_cursor?: string
  }
}

/** Follows the Bud's default machine: online, disconnected, or the Bud has none. */
export type ApiAgentEnvironmentMode = 'normal' | 'machine_offline' | 'no_machine'

export type ApiAgentMachineStatus = 'online' | 'offline' | 'none'

export type ApiAgentEnvironmentMachine = {
  machine_id: string
  name: string
  os: string
  status: 'online' | 'offline'
  is_default: boolean
  last_seen_at: string | null
}

export type ApiAgentToolAvailability = 'available' | 'unavailable'

export type ApiAgentEnvironment = {
  mode: ApiAgentEnvironmentMode
  bud_id: string
  /** The Bud's default machine: where tools run when a call names none. */
  machine_id: string | null
  machine_status: ApiAgentMachineStatus
  reason: 'machine_disconnected' | 'no_machine' | null
  last_seen_at: string | null
  /** Every machine granted to the Bud, default first. */
  machines: ApiAgentEnvironmentMachine[]
  tools: {
    terminal: ApiAgentToolAvailability
    web_view: ApiAgentToolAvailability
    ask_user_questions: ApiAgentToolAvailability
  }
}

export type ApiAskUserQuestionKind =
  | 'boolean'
  | 'single_choice'
  | 'multi_choice'
  | 'text'
  | 'number'
  | 'place'

/** A place to choose on a map: start from `query` or the saved place `place_id`, with `radius_m` suggested. */
export type ApiAskUserQuestionPlace = {
  name: string
  query?: string
  place_id?: string
  radius_m?: number
}

export type ApiAskUserQuestionChoice = {
  choice_id: string
  label: string
  description?: string
}

export type ApiAskUserQuestionAnswer =
  | { kind: 'boolean'; value: boolean }
  | { kind: 'single_choice'; choice_id: string }
  | { kind: 'multi_choice'; choice_ids: string[] }
  | { kind: 'text'; value: string }
  | { kind: 'number'; value: number }
  /** The user's pin. The service adds `place_id` and `operation` once it has saved the place. */
  | { kind: 'place'; name: string; latitude: number; longitude: number; radius_m: number; address?: string
    place_id?: string; operation?: 'created' | 'updated' }

export type ApiAskUserQuestion = {
  question_id: string
  kind: ApiAskUserQuestionKind
  label: string
  help_text?: string
  importance?: 'required' | 'important' | 'optional'
  skippable?: boolean
  choices?: ApiAskUserQuestionChoice[]
  place?: ApiAskUserQuestionPlace
  default_answer?: ApiAskUserQuestionAnswer
  multiline?: boolean
  placeholder?: string
  min_length?: number
  max_length?: number
  min?: number
  max?: number
  step?: number
  unit?: string
  [key: string]: unknown
}

export type ApiAskUserQuestionsRequest = {
  schema: 'ask_user_questions_request_v1'
  request_id: string
  title?: string
  body?: string
  submit_label?: string
  skip_all_label?: string
  questions: ApiAskUserQuestion[]
  [key: string]: unknown
}

export type ApiAskUserQuestionResponseAnswer = {
  question_id: string
  status: 'answered' | 'skipped'
  answer?: ApiAskUserQuestionAnswer
  skip_reason?: 'user_skipped' | 'not_applicable' | 'unknown'
}

export type ApiAskUserQuestionsResponseInput = {
  schema: 'ask_user_questions_response_v1'
  client_response_id: string
  answers: ApiAskUserQuestionResponseAnswer[]
}

export type ApiAskUserQuestionsToolResult = {
  schema: 'ask_user_questions_tool_result_v1'
  request_id: string
  title?: string
  body?: string
  responses: Array<{
    question_id: string
    question: Pick<ApiAskUserQuestion, 'question_id' | 'kind' | 'label' | 'help_text' | 'choices' | 'place'>
    status: 'answered' | 'skipped'
    answer?: ApiAskUserQuestionAnswer
    display_answer?: string
    skip_reason?: 'user_skipped' | 'not_applicable' | 'unknown'
  }>
  summary_markdown: string
}

export type ApiContextBudgetEstimateBasis =
  | 'model_agnostic_estimate'
  | 'provider_usage_trigger'
  | 'provider_token_count'

export type ApiContextBudgetConfidence = 'low' | 'medium' | 'high'

export type ApiContextBudgetSource =
  | 'durable_reconstruction'
  | 'active_agent_decision'
  | 'compaction_event'
  | 'unknown'

export type ApiContextBudgetPhase = 'idle' | ApiAgentCompactionPhase | null

export type ApiContextBreakdownKind =
  | 'system_prompt'
  | 'bud_content'
  | 'runtime_instructions'
  | 'compaction_summary'
  | 'user_messages'
  | 'assistant_text'
  | 'reasoning'
  | 'tool_calls'
  | 'tool_output'
  | 'images'
  | 'tool_schemas'

export type ApiContextBudgetBreakdownEntry = {
  kind: ApiContextBreakdownKind
  tokens: number
  /** Share of the heuristic composition sum (0..1), not measured attribution. */
  percent_of_estimated_input: number
}

export type ApiContextBudgetProviderUsageEstimate = {
  estimated_input_tokens: number
  input_tokens: number
  output_tokens: number
  reasoning_tokens?: number
  delta_tokens: number
  llm_call_id: string
  confidence: Extract<ApiContextBudgetConfidence, 'medium' | 'high'>
}

export type ApiContextBudgetAvailable = {
  status: 'available'
  model: string
  provider: string
  context_window_tokens: number
  usable_context_window_tokens: number
  reserved_output_tokens: number
  usable_input_window_tokens: number
  compaction_enabled: boolean
  compaction_threshold_ratio: number
  compaction_threshold_tokens: number
  effective_budget_tokens: number
  message_estimated_tokens: number
  tool_schema_tokens: number
  estimated_input_tokens: number
  /** Heuristic composition; may differ from anchored primary usage (absent on older services). */
  breakdown?: ApiContextBudgetBreakdownEntry[]
  /** Completed compactions; null when the snapshot source did not count them. */
  compaction_count?: number | null
  remaining_context_tokens: number
  percent_of_context_budget: number
  percent_of_model_window: number
  basis: ApiContextBudgetEstimateBasis
  confidence: ApiContextBudgetConfidence
  source: ApiContextBudgetSource
  phase: ApiContextBudgetPhase
  reason: ApiAgentCompactionReason | null
  turn_id: string | null
  checked_at: string | null
  stale: boolean
  updated_at: string
  latest_checkpoint_id: string | null
  compacted_through_message_id: string | null
  compacted_through_llm_call_id: string | null
  provider_usage_estimate?: ApiContextBudgetProviderUsageEstimate | null
}

export type ApiContextBudgetUnknown = {
  status: 'unknown'
  model: string
  provider: string | null
  reason: 'unknown_model_context_window' | 'invalid_context_policy' | 'conversation_unavailable' | 'count_failed'
  source: ApiContextBudgetSource
  phase: ApiContextBudgetPhase
  turn_id: string | null
  checked_at: string | null
  stale: boolean
  updated_at: string
}

export type ApiContextBudget = ApiContextBudgetAvailable | ApiContextBudgetUnknown

export type ApiAgentCompactionPhase = 'pre_turn' | 'mid_turn' | 'standalone_turn'

export type ApiAgentCompactionReason =
  | 'context_limit'
  | 'context_error_retry'
  | 'model_downshift'
  | 'user_requested'

export type ApiAgentCompactionTrigger = 'auto' | 'manual' | 'model_downshift'

export type ApiAgentCompactionStartEvent = {
  turn_id: string
  trigger: ApiAgentCompactionTrigger
  reason: ApiAgentCompactionReason
  phase: ApiAgentCompactionPhase
  tokens_before: number
  threshold_tokens: number | null
  context_window_tokens: number | null
  usable_context_window_tokens: number | null
  reserved_output_tokens: number | null
  usable_input_window_tokens: number | null
  effective_budget_tokens: number | null
  started_at: string
}

export type ApiAgentCompactionDoneEvent = ApiAgentCompactionStartEvent & {
  checkpoint_id: string
  tokens_after: number
  finished_at: string
  context_budget?: ApiContextBudget | null
  /** The durable `role: "compaction"` transcript row (absent on older services). */
  message?: ApiMessage
}

export type ApiAgentCompactionFailedEvent = ApiAgentCompactionStartEvent & {
  error_code: string
  retryable: boolean
  finished_at: string
}

export type ApiAgentLastError = {
  turn_id: string
  code: string
  message: string
  retryable: boolean
  occurred_at: string
}

export type ApiDraftReasoning = {
  client_id: string
  text: string
  llm_call_id: string
  index: number
  provider: string
  provider_model: string
  started_at?: string
  updated_at: string
}

export type ApiAgentInvocation = {
  work_duration_ms?: number | null
  invocation_id: string
  turn_id: string
  input_message_id: string
  origin: 'human' | 'automation' | 'agent'
  status: string
  model: string
  reasoning_effort: string
  reserves_thread: boolean
  attempt: number
  outcome_code: string | null
  latest_start_at: string | null
  next_attempt_at: string
  cancel_requested_at: string | null
  created_at: string
  updated_at: string
  /** Present on `needs_review` rows: what the run is known to have dispatched. */
  review?: { action_count: number; used_terminal: boolean }
}

export type ApiPendingQuestion = {
  request_id: string
  turn_id: string
  client_id: string
  call_id: string
  request: ApiAskUserQuestionsRequest
  created_at: string
}

/** Local wall-clock time on ISO weekdays (1 = Monday … 7 = Sunday) in an IANA zone. */
export type ApiAutomationSchedule = { local_time: string; weekdays: number[]; timezone: string }

/** Empty activity_types means any workout. */
export type ApiWorkoutFilter = { activity_types: string[]; min_duration_minutes: number }

/** A saved place, from `/api/data/places`. */
export type ApiPlace = { id: string; name: string; note: string | null; coordinate: { lat: number; lon: number }; radius_m: number
  /** The address the user gave or picked for the place (≤300 characters). */
  address: string | null
  /** Changes when the place is moved or resized; phone geofences are installed per revision. */
  geometry_revision: string
  created_by: 'user' | 'agent'; created_at: string; updated_at: string }

/** Saved place IDs (1–20). */
export type ApiPlaceTrigger = { place_ids: string[] }
/** Empty place_ids means a visit anywhere. */
export type ApiVisitFilter = { place_ids: string[]; min_duration_minutes: number }

export type ApiAutomationTrigger =
  | { event_type: 'contact.added'; sources: { source_ids: string[] } }
  | { event_type: 'schedule'; schedule: ApiAutomationSchedule }
  | { event_type: 'workout.completed'; workout_filter: ApiWorkoutFilter; max_event_age_seconds: number }
  | { event_type: 'place.arrived' | 'place.departed'; place_trigger: ApiPlaceTrigger; max_event_age_seconds: number }
  | { event_type: 'visit.ended'; visit_filter: ApiVisitFilter; max_event_age_seconds: number }

export type ApiAutomationDefinition = ApiAutomationTrigger & {
  name: string
  instruction: string
  bud_id: string
  model_mode?: 'inherit' | 'explicit'
  origin_thread_id?: string | null
  model: string
  reasoning_effort: ApiReasoningLevel
  target: { mode: 'new_thread' } | { mode: 'existing_thread'; thread_id: string }
  data_access: { scopes: Array<'contacts.read' | 'location.read' | 'health.read'>; history_days: number }
  latest_start_seconds: number
  max_invocations_per_day: number
}

export type ApiAutomationModelResolution = { model: string; reasoning_effort: string; source: string; warning: string | null }

export type ApiAutomationProposal = {
  model_resolution?: ApiAutomationModelResolution | null
  review_operation?: 'create' | 'update'
  destination_thread_title?: string | null
  proposal_id: string
  automation_id: string
  invocation_id: string
  thread_id: string
  bud_id: string
  call_id: string
  definition: ApiAutomationDefinition
  draft_version: number
  grant_version: number
  version: number
  status: 'pending' | 'approved' | 'declined' | 'canceled' | 'expired' | 'stale'
  activated_revision: number | null
  expires_at: string
  decided_at: string | null
  created_at: string
  updated_at: string
}

export type ApiPendingAutomationRequest = {
  proposal_id: string
  turn_id: string
  client_id: string | null
  call_id: string
  created_at: string
  proposal: ApiAutomationProposal
}

export type ApiBootstrapSelection = {
  automation_id: string
  expected_version: number
  sources: { source_ids: string[] }
  search: string
  max_contacts: number
  mode: 'batched' | 'per_contact'
  exclude_previously_delivered: boolean
}

export type ApiBootstrapProposal = Omit<ApiAutomationProposal, 'draft_version' | 'activated_revision'> & {
  kind: 'existing_contacts'
  revision: number
  selection: ApiBootstrapSelection
  member_count: number
  group_size: number
  group_count: number
  bootstrap_id: string | null
}

export type ApiPendingBootstrapRequest = Omit<ApiPendingAutomationRequest, 'proposal'> & {
  proposal: ApiBootstrapProposal
}

/** The tool call the model is writing now, and how much of its arguments has arrived. */
export type ApiToolWriting = { name: string; bytes: number; started_at: string };
export type ApiOutputActivity = { llm_call_id: string; state: "working" | "text" | "awaiting_completion"; tool?: ApiToolWriting };

export type ApiAgentState = {
  output_activity?: ApiOutputActivity | null
  invocations?: ApiAgentInvocation[]
  pending_browser_waits?: Array<{ turn_id: string; invocation_id: string; pending_tool: NonNullable<ApiAgentState["pending_tool"]> }>
  pending_questions?: ApiPendingQuestion[]
  pending_automation_requests?: ApiPendingAutomationRequest[]
  pending_bootstrap_requests?: ApiPendingBootstrapRequest[]
  /** Open requests for a data source (bud-mobile `plan/data-sources-ux` Phase 2b). */
  pending_source_requests?: Array<{
    request_id: string; turn_id: string; client_id: string | null; call_id: string; created_at: string
    request: { request_id: string; source: string; purpose: string; level: string | null; status: string }
  }>
  pending_data_requests?: Array<{
    request_id: string; turn_id: string; client_id: string | null; call_id: string; created_at: string
    request: { request_id: string; app_label: string; purpose: string; status: string; version: number }
  }>
  active: boolean
  turn_id: string | null
  phase:
    | 'idle'
    | 'starting'
    | 'thinking'
    | 'tool_running'
    | 'waiting_for_user'
    | 'waiting_for_terminal'
    | 'streaming_message'
  can_cancel: boolean
  stream_cursor: string
  pending_tool: {
    client_id: string
    call_id: string
    name: string
    args: Record<string, unknown>
    started_at?: string
  } | null
  draft_assistant: {
    client_id: string
    text: string
    started_at?: string
    updated_at: string
  } | null
  draft_reasoning?: ApiDraftReasoning[]
  updated_at: string
  environment?: ApiAgentEnvironment | null
  context_budget?: ApiContextBudget | null
  last_error?: ApiAgentLastError | null
}

export type ApiFileSession = {
  file_session_id: string
  machine_id: string
  thread_id: string | null
  operation_id?: string | null
  active_stream_id?: string | null
  root: {
    key: string
  }
  path: {
    raw_path?: string | null
    relative_path: string
  }
  permissions: string[]
  state: 'ready' | 'unavailable' | 'revoked' | 'expired'
  file_url: string
  max_bytes: number
  content_identity?: Record<string, unknown> | null
  expires_at: string
  revoked_at?: string | null
  audit_correlation_id?: string
  display_metadata?: Record<string, unknown>
  transport?: Record<string, unknown> | null
  degraded?: {
    available: false
    code: string
    message: string
  } | null
  created_at?: string
  updated_at?: string
}

export type ApiOpenThreadFileResponse = {
  file_session: ApiFileSession
  viewer: {
    suggested_kind: 'markdown' | 'code' | 'text' | 'unknown'
    language?: string
    display_name: string
    line?: number
    column?: number
    max_display_bytes: number
  }
}

export type ApiProxyTransport = {
  available: boolean
  code?: string | null
  message?: string | null
  device_session_id?: string | null
  control_transport_session_id?: string | null
  data_transport_session_id?: string | null
  transport_kind?: string | null
  health?: Record<string, unknown> | null
  selection_reason?: string | null
  candidate_transports?: Array<Record<string, unknown>>
}

export type ApiProxiedSite = {
  proxied_site_id: string
  machine_id: string
  display_name: string
  slug: string
  endpoint_host: string
  view_url: string
  target_host: '127.0.0.1' | 'localhost' | '::1' | string
  target_port: number
  path: string
  access_policy: 'private_owner' | string
  enabled: boolean
  state: 'ready' | 'disabled' | 'expired' | string
  listener_state?: 'running' | 'stopped' | 'unknown'
  retired_access?: { links: string[]; keys: string[] }
  app_identity?: {
    state: 'verified' | 'review' | 'unavailable' | 'unverified'
    app_id: string | null
    generation: number | null
    registration: string | null
    reason: string | null
    proposal: {
      watch_id: string
      registration: string
      app_id: string | null
      generation: number | null
      action: 'enroll' | 'reopen'
    } | null
  }
  expires_at: string
  disabled_at: string | null
  last_accessed_at: string | null
  transport?: ApiProxyTransport | null
  websocket_transport?: ApiProxyTransport | null
  capabilities?: {
    websocket?: boolean
  } | null
  created_at: string
  updated_at: string
}

export type ApiProxiedSiteListResponse = {
  proxied_sites: ApiProxiedSite[]
  transport: ApiProxyTransport
  websocket_transport?: ApiProxyTransport | null
}

export type ApiThreadWebView = {
  thread_id: string
  machine_id: string
  proxied_site_id: string
  selected_path: string | null
  created_at: string
  updated_at: string
  proxied_site: ApiProxiedSite
}

export type ApiThreadWebViewResponse = {
  web_view: ApiThreadWebView | null
}

export type ApiViewerGrantResponse = {
  bootstrap_url: string
  view_url: string
  expires_at: string
}

/** A link the owner made so someone without an account can use a web view. */
export type ApiProxiedSiteShare = {
  share_id: string
  proxied_site_id: string
  label: string
  /** Where the link takes a guest: a path, fixed when the link was made. */
  landing_path: string
  state: 'active' | 'used_up' | 'suspended' | 'expired' | 'revoked'
  /** Null: the link never expires; it works until revoked. */
  expires_at: string | null
  /** Null: no limit. */
  max_sessions: number | null
  session_count: number
  data_access_ack: string[]
  suspended_at: string | null
  revoked_at: string | null
  revoked_reason: string | null
  first_used_at: string | null
  first_used_by: string | null
  last_used_at: string | null
  created_at: string
}

/** An app key the site's app holds: what a guest could read through the app. */
export type ApiShareDataAccess = {
  key_id: string
  app_label: string | null
  scopes: string[]
  contact_fields: string[]
  health_types: string[]
  location_precision: string
  history_days: number
}

export type ApiProxiedSiteSharesResponse = {
  machine_name: string | null
  /** Every link that can still be revoked, then the newest that have ended. */
  shares: ApiProxiedSiteShare[]
  /** How many links can still be revoked. */
  live_count: number
  data_access: ApiShareDataAccess[]
  /** The owner's other web views of the same app with links that still work. */
  other_web_views: ApiSharedWebView[]
}

export type ApiSharedWebView = {
  proxied_site_id: string
  display_name: string
  endpoint_host: string
  live_count: number
}

/** The link is returned only here, once. */
export type ApiCreateShareResponse = {
  share: ApiProxiedSiteShare
  link: string
}

export function normalizeCapabilities(caps: unknown): {
  sessions: boolean
  terminal: boolean
} | null {
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    return null
  }

  const record = caps as Record<string, unknown>
  return {
    sessions: record.sessions === true,
    terminal: record.terminal === true,
  }
}

// ---------------------------------------------------------------------------
// Model view: GET /api/threads/:thread_id/model-context
// ---------------------------------------------------------------------------

export type ApiModelContextSource =
  | { kind: 'system_prompt'; scope: 'default' | string; version: string }
  | { kind: 'bud_content'; bud_id: string; commit: string | null }
  | { kind: 'runtime_instruction' }
  | { kind: 'fork_note'; source_thread_id: string }
  | { kind: 'checkpoint_summary'; checkpoint_id: string }
  | { kind: 'checkpoint_history'; checkpoint_id: string }
  | { kind: 'message'; message_id: string; client_id: string; role: string }
  | { kind: 'ledger'; llm_call_id: string }
  | { kind: 'repair' }

export type ApiModelContextBlock =
  | { type: 'text'; text: string; assistant_phase?: string }
  | { type: 'image'; media_type: string; data: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string | ApiModelContextBlock[]; is_error?: boolean }
  | { type: 'reasoning'; text: string }
  | { type: 'reasoning_redacted' }

export type ApiModelContextMessage = {
  index: number
  role: 'system' | 'user' | 'assistant'
  source: ApiModelContextSource
  content: ApiModelContextBlock[]
  estimated_tokens: number
}

export type ApiModelContext = {
  model: string
  provider: string
  generated_at: string
  turn_active: boolean
  compaction: { checkpoint_id: string; compacted_through_message_id: string | null } | null
  system_prompt: { scope: string; version: string } | null
  tools: Array<{ name: string; description: string; parameters: unknown }>
  tool_schema_tokens: number
  messages: ApiModelContextMessage[]
  estimated_input_tokens: number
  context_budget: ApiContextBudget | null
}

/** Canonical thread-open boundary; optional workbench data loads separately. */
export type ApiThreadOpen = {
  thread: ApiThread
  transcript: ApiMessagePage
  agent_state: ApiAgentState
  stream_cursor: string | null
  included: { web_view: false; browser: false; context_budget: false }
}
