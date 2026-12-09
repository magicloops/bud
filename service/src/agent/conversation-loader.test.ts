import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { db } from "../db/client.js";
import { CHECKPOINT_SUMMARY_PREFIX } from "./context-budget.js";
import { AgentConversationLoader } from "./conversation-loader.js";
import type { AgentContextCheckpoint } from "./context-checkpoint-repository.js";
import { AGENT_SYSTEM_PROMPT, AGENT_SYSTEM_PROMPT_VERSION, resolveSystemPrompt } from "./system-prompt.js";

function createLoader(checkpoint: AgentContextCheckpoint | null = null): AgentConversationLoader {
  return new AgentConversationLoader({
    async getLatestCompletedCheckpoint() {
      return checkpoint;
    },
  });
}

test("system prompt scopes ask_user_questions usage policy", () => {
  assert.match(AGENT_SYSTEM_PROMPT, /Ask all currently needed user questions in one ask_user_questions call/);
  assert.match(AGENT_SYSTEM_PROMPT, /Do not ask multiple questions as a markdown list/);
  assert.match(AGENT_SYSTEM_PROMPT, /Never spill extra questions into markdown/);
  assert.match(AGENT_SYSTEM_PROMPT, /A normal markdown question is only for exactly one simple freeform answer/);
  assert.match(AGENT_SYSTEM_PROMPT, /convert it into ask_user_questions/);
  assert.match(AGENT_SYSTEM_PROMPT, /One-question prompts are fine for binary, choice, or constrained numeric decisions/);
  assert.match(AGENT_SYSTEM_PROMPT, /Never request passwords, API keys, tokens, private keys, or other secrets through ask_user_questions/);
  assert.match(AGENT_SYSTEM_PROMPT, /Every question is skippable, even when importance is "required"/);
});

test("load normalizes persisted tool rows and preserves preferred cwd context", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(db, "select", () => ({
    from() {
      return {
        where() {
          return {
            async orderBy() {
              return [
                {
                  role: "user",
                  content: "List the files",
                  metadata: { preferred_cwd: "/repo" },
                },
                {
                  role: "reasoning",
                  content: "I need to inspect the directory listing.",
                  metadata: {
                    artifact_kind: "reasoning",
                    model_visible: false,
                    llm_call_id: "llm-call-1",
                  },
                },
                {
                  role: "tool",
                  content: JSON.stringify({
                    tool: "terminal.interrupt",
                    call_id: "call_interrupt_1",
                  }),
                  metadata: null,
                },
                {
                  role: "tool",
                  content: JSON.stringify({
                    tool: "terminal.send",
                    call_id: "call_legacy_send_1",
                    text: "ls",
                    submit: true,
                  }),
                  metadata: null,
                },
                {
                  role: "tool",
                  content: JSON.stringify({
                    tool: "terminal.observe",
                    call_id: "call_observe_1",
                    view: "screen",
                    lines: 25,
                  }),
                  metadata: null,
                },
                {
                  role: "assistant",
                  content: "Done.",
                  metadata: null,
                },
              ];
            },
          };
        },
      };
    },
  }) as never);

  const loader = createLoader();
  const messages = await loader.load("thread-1");

  assert.equal(messages[0]?.role, "system");
  assert.deepEqual(messages[1], {
    role: "user",
    content: [{ type: "text", text: "List the files\n\n[Preferred CWD: /repo]" }],
  });
  assert.deepEqual(messages[2], {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "call_interrupt_1",
        name: "terminal_send",
        input: { key: "ctrl+c" },
      },
    ],
  });
  assert.deepEqual(messages[4], {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "call_legacy_send_1",
        name: "terminal_send",
        input: { text: "ls" },
      },
    ],
  });
  assert.deepEqual(messages[6], {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "call_observe_1",
        name: "terminal_observe",
        input: { lines: 25, view: "screen" },
      },
    ],
  });
  assert.deepEqual(messages.at(-1), {
    role: "assistant",
    content: [{ type: "text", text: "Done." }],
  });
  assert.equal(
    messages.some((message) =>
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === "text" && block.text.includes("directory listing")),
    ),
    false,
  );
});

test("load prefers same-provider ledger output over duplicate assistant product rows", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  let selectCalls = 0;
  mock.method(db, "select", () => {
    selectCalls += 1;

    if (selectCalls === 1) {
      return {
        from() {
          return {
            where() {
              return {
                async orderBy() {
                  return [
                    {
                      messageId: "message-user-1",
                      role: "user",
                      content: "Inspect the terminal",
                      metadata: null,
                      createdAt: new Date("2026-04-30T10:00:00.000Z"),
                    },
                    {
                      messageId: "message-assistant-1",
                      role: "assistant",
                      content: "I will inspect first.",
                      metadata: { llm_call_id: "llm-call-1" },
                      createdAt: new Date("2026-04-30T10:00:01.000Z"),
                    },
                    {
                      messageId: "message-tool-1",
                      role: "tool",
                      content: JSON.stringify({
                        tool: "terminal.observe",
                        call_id: "call-observe-1",
                        view: "screen",
                      }),
                      metadata: { llm_call_id: "llm-call-1" },
                      createdAt: new Date("2026-04-30T10:00:02.000Z"),
                    },
                  ];
                },
              };
            },
          };
        },
      };
    }

    return {
      from() {
        return {
          innerJoin() {
            return {
              where() {
                return {
                  async orderBy() {
                    return [
                      {
                        llmCallId: "llm-call-1",
                        createdAt: new Date("2026-04-30T10:00:01.000Z"),
                        model: "gpt-5.5",
                        requestMode: "openai_responses",
                        itemKind: "text",
                        itemDirection: "output",
                        itemSequence: 0,
                        canonicalPayload: {
                          type: "text",
                          text: "I will inspect first.",
                        },
                        providerPayload: {},
                      },
                      {
                        llmCallId: "llm-call-1",
                        createdAt: new Date("2026-04-30T10:00:01.000Z"),
                        model: "gpt-5.5",
                        requestMode: "openai_responses",
                        itemKind: "tool_use",
                        itemDirection: "output",
                        itemSequence: 1,
                        canonicalPayload: {
                          type: "tool_use",
                          id: "call-observe-1",
                          name: "terminal_observe",
                          input: { view: "screen" },
                        },
                        providerPayload: {},
                      },
                    ];
                  },
                };
              },
            };
          },
        };
      },
    };
  });

  const loader = createLoader();
  const messages = await loader.load("thread-1", { provider: "openai" });

  assert.deepEqual(messages, [
    {
      role: "system",
      content: [{ type: "text", text: AGENT_SYSTEM_PROMPT }],
    },
    {
      role: "user",
      content: [{ type: "text", text: "Inspect the terminal" }],
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: "I will inspect first.", assistantPhase: "commentary" },
        {
          type: "tool_use",
          id: "call-observe-1",
          name: "terminal_observe",
          input: { view: "screen" },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call-observe-1",
          content: JSON.stringify({
            tool: "terminal.observe",
            call_id: "call-observe-1",
            view: "screen",
          }),
        },
      ],
    },
  ]);
});

test("load derives assistant phase from transcript metadata fallback", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(db, "select", () => ({
    from() {
      return {
        where() {
          return {
            async orderBy() {
              return [
                {
                  role: "assistant",
                  content: "I will inspect first.",
                  metadata: { segment_kind: "intermediate" },
                },
                {
                  role: "assistant",
                  content: "Done.",
                  metadata: { assistant_phase: "final_answer", segment_kind: "final" },
                },
              ];
            },
          };
        },
      };
    },
  }) as never);

  const loader = createLoader();
  const messages = await loader.load("thread-1");

  assert.deepEqual(messages.slice(1), [
    {
      role: "assistant",
      content: [
        { type: "text", text: "I will inspect first.", assistantPhase: "commentary" },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Done.", assistantPhase: "final_answer" }],
    },
  ]);
});

test("load prepends checkpoint replacement history and keeps visible transcript delta", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(db, "select", () => ({
    from() {
      return {
        where() {
          return {
            async orderBy() {
              return [
                {
                  messageId: "message-user-after",
                  role: "user",
                  content: "Continue after checkpoint",
                  metadata: null,
                  createdAt: new Date("2026-05-23T10:01:00.000Z"),
                },
              ];
            },
          };
        },
      };
    },
  }) as never);

  const loader = createLoader({
    checkpointId: "checkpoint-1",
    threadId: "thread-1",
    trigger: "auto",
    reason: "context_limit",
    phase: "pre_turn",
    implementation: "local_summary",
    status: "completed",
    sourceProvider: "openai",
    sourceModel: "gpt-5.5",
    sourceReasoningEffort: "low",
    summary: "Earlier context summary.",
    replacementHistory: [
      {
        role: "system",
        content: [{ type: "text", text: "stale system prompt" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Checkpoint summary" }],
      },
    ],
    compactedThroughMessageCreatedAt: "2026-05-23 10:00:00+00",
    compactedThroughMessageId: "017dbb12-3865-44fc-8228-17bc55af2cd5",
    compactedThroughLlmCallCreatedAt: null,
    compactedThroughLlmCallId: null,
    budCommit: null,
    inputTokensBefore: 1000,
    estimatedTokensAfter: 100,
    error: null,
    tenantId: null,
    createdByUserId: "user-1",
    createdAt: new Date("2026-05-23T10:00:01.000Z"),
    completedAt: new Date("2026-05-23T10:00:02.000Z"),
  });

  const { messages, reconstruction } = await loader.loadWithDiagnostics("thread-1");

  assert.deepEqual(messages, [
    {
      role: "system",
      content: [{ type: "text", text: AGENT_SYSTEM_PROMPT }],
    },
    {
      role: "user",
      content: [{ type: "text", text: "Checkpoint summary" }],
    },
    {
      role: "user",
      content: [{ type: "text", text: "Continue after checkpoint" }],
    },
  ]);
  assert.equal(reconstruction.checkpointApplied, true);
  assert.equal(reconstruction.checkpointId, "checkpoint-1");
  assert.equal(reconstruction.checkpointReplacementHistoryMessageCount, 1);
  assert.equal(
    reconstruction.compactedThroughMessageId,
    "017dbb12-3865-44fc-8228-17bc55af2cd5",
  );
});

test("loadWithDiagnostics marks provider switches as canonical fallback degradation", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  let selectCalls = 0;
  mock.method(db, "select", () => {
    selectCalls += 1;

    if (selectCalls === 1) {
      return {
        from() {
          return {
            where() {
              return {
                async orderBy() {
                  return [
                    {
                      messageId: "message-user-1",
                      role: "user",
                      content: "Continue",
                      metadata: null,
                      createdAt: new Date("2026-04-30T10:00:00.000Z"),
                    },
                    {
                      messageId: "message-assistant-1",
                      role: "assistant",
                      content: "I checked it.",
                      metadata: { llm_call_id: "llm-call-anthropic" },
                      createdAt: new Date("2026-04-30T10:00:01.000Z"),
                    },
                    {
                      messageId: "message-tool-1",
                      role: "tool",
                      content: JSON.stringify({
                        tool: "terminal.observe",
                        call_id: "call-observe-1",
                        view: "screen",
                      }),
                      metadata: { llm_call_id: "llm-call-anthropic" },
                      createdAt: new Date("2026-04-30T10:00:02.000Z"),
                    },
                  ];
                },
              };
            },
          };
        },
      };
    }

    if (selectCalls === 2) {
      return {
        from() {
          return {
            leftJoin() {
              return {
                async where() {
                  return [
                    {
                      provider: "anthropic",
                      llmCallId: "llm-call-anthropic",
                      status: "completed",
                      itemDirection: "output",
                      itemVisibility: "provider_only",
                    },
                    {
                      provider: "anthropic",
                      llmCallId: "llm-call-anthropic",
                      status: "completed",
                      itemDirection: "output",
                      itemVisibility: "product_text",
                    },
                  ];
                },
              };
            },
          };
        },
      };
    }

    return {
      from() {
        return {
          innerJoin() {
            return {
              where() {
                return {
                  async orderBy() {
                    return [];
                  },
                };
              },
            };
          },
        };
      },
    };
  });

  const loader = createLoader();
  const { messages, reconstruction } = await loader.loadWithDiagnostics("thread-1", {
    provider: "openai",
  });

  assert.deepEqual(messages.slice(1), [
    {
      role: "user",
      content: [{ type: "text", text: "Continue" }],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "I checked it." }],
    },
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-observe-1",
          name: "terminal_observe",
          input: { view: "screen" },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call-observe-1",
          content: JSON.stringify({
            tool: "terminal.observe",
            call_id: "call-observe-1",
            view: "screen",
          }),
        },
      ],
    },
  ]);
  assert.deepEqual(reconstruction, {
    mode: "canonical_fallback",
    targetProvider: "openai",
    degraded: true,
    degradedReasons: [
      "provider_switch_canonical_fallback",
      "missing_provider_ledger",
      "canonical_fallback_messages",
      "provider_only_items_omitted",
    ],
    sourceProviders: ["anthropic"],
    providerNativeCallCount: 0,
    providerNativeOutputItemCount: 0,
    canonicalFallbackMessageCount: 2,
    omittedProviderOnlyItemCount: 1,
    providerCallCounts: {
      anthropic: 1,
    },
    providerOnlyOutputItemCounts: {
      anthropic: 1,
    },
  });
});

test("loadWithDiagnostics keeps compatible Anthropic thinking replay provider-native", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  let selectCalls = 0;
  mock.method(db, "select", () => {
    selectCalls += 1;

    if (selectCalls === 1) {
      return {
        from() {
          return {
            where() {
              return {
                async orderBy() {
                  return [
                    {
                      messageId: "message-user-1",
                      role: "user",
                      content: "Continue",
                      metadata: null,
                      createdAt: new Date("2026-04-30T10:00:00.000Z"),
                    },
                    {
                      messageId: "message-assistant-1",
                      role: "assistant",
                      content: "Visible plan.",
                      metadata: { llm_call_id: "llm-call-anthropic" },
                      createdAt: new Date("2026-04-30T10:00:01.000Z"),
                    },
                  ];
                },
              };
            },
          };
        },
      };
    }

    if (selectCalls === 2) {
      return {
        from() {
          return {
            leftJoin() {
              return {
                async where() {
                  return [
                    {
                      provider: "anthropic",
                      llmCallId: "llm-call-anthropic",
                      status: "completed",
                      itemDirection: "output",
                      itemVisibility: "provider_only",
                    },
                    {
                      provider: "anthropic",
                      llmCallId: "llm-call-anthropic",
                      status: "completed",
                      itemDirection: "output",
                      itemVisibility: "product_text",
                    },
                  ];
                },
              };
            },
          };
        },
      };
    }

    return {
      from() {
        return {
          innerJoin() {
            return {
              where() {
                return {
                  async orderBy() {
                    return [
                      {
                        llmCallId: "llm-call-anthropic",
                        createdAt: new Date("2026-04-30T10:00:01.000Z"),
                        model: "claude-sonnet-4-6",
                        requestMode: "anthropic_messages",
                        itemKind: "reasoning",
                        itemDirection: "output",
                        itemSequence: 0,
                        canonicalPayload: {
                          type: "reasoning",
                          text: "Think first.",
                          providerData: {
                            provider: "anthropic",
                            payload: {
                              type: "thinking",
                              thinking: "Think first.",
                              signature: "sig-1",
                            },
                          },
                        },
                        providerPayload: {
                          type: "thinking",
                          thinking: "Think first.",
                          signature: "sig-1",
                        },
                      },
                      {
                        llmCallId: "llm-call-anthropic",
                        createdAt: new Date("2026-04-30T10:00:01.000Z"),
                        model: "claude-sonnet-4-6",
                        requestMode: "anthropic_messages",
                        itemKind: "text",
                        itemDirection: "output",
                        itemSequence: 1,
                        canonicalPayload: {
                          type: "text",
                          text: "Visible plan.",
                        },
                        providerPayload: {},
                      },
                    ];
                  },
                };
              },
            };
          },
        };
      },
    };
  });

  const loader = createLoader();
  const { messages, reconstruction } = await loader.loadWithDiagnostics("thread-1", {
    provider: "anthropic",
    targetModel: "claude-sonnet-4-6",
    targetReasoning: { enabled: true, effort: "medium", summaryLevel: "auto" },
  });

  assert.deepEqual(messages.slice(1), [
    {
      role: "user",
      content: [{ type: "text", text: "Continue" }],
    },
    {
      role: "assistant",
      content: [
        {
          type: "reasoning",
          text: "Think first.",
          providerData: {
            provider: "anthropic",
            payload: {
              type: "thinking",
              thinking: "Think first.",
              signature: "sig-1",
            },
          },
        },
        { type: "text", text: "Visible plan." },
      ],
    },
  ]);
  assert.deepEqual(reconstruction, {
    mode: "provider_native",
    targetProvider: "anthropic",
    targetModel: "claude-sonnet-4-6",
    targetReasoning: { enabled: true, effort: "medium", summaryLevel: "auto" },
    degraded: false,
    degradedReasons: [],
    sourceProviders: ["anthropic"],
    providerNativeCallCount: 1,
    providerNativeOutputItemCount: 2,
    canonicalFallbackMessageCount: 0,
    omittedProviderOnlyItemCount: 0,
    providerCallCounts: {
      anthropic: 1,
    },
    providerOnlyOutputItemCounts: {
      anthropic: 1,
    },
  });
});

test("loadWithDiagnostics falls back when Anthropic thinking replay is incompatible", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  let selectCalls = 0;
  mock.method(db, "select", () => {
    selectCalls += 1;

    if (selectCalls === 1) {
      return {
        from() {
          return {
            where() {
              return {
                async orderBy() {
                  return [
                    {
                      messageId: "message-user-1",
                      role: "user",
                      content: "Continue",
                      metadata: null,
                      createdAt: new Date("2026-04-30T10:00:00.000Z"),
                    },
                    {
                      messageId: "message-assistant-1",
                      role: "assistant",
                      content: "Visible plan.",
                      metadata: { llm_call_id: "llm-call-anthropic" },
                      createdAt: new Date("2026-04-30T10:00:01.000Z"),
                    },
                  ];
                },
              };
            },
          };
        },
      };
    }

    if (selectCalls === 2) {
      return {
        from() {
          return {
            leftJoin() {
              return {
                async where() {
                  return [
                    {
                      provider: "anthropic",
                      llmCallId: "llm-call-anthropic",
                      status: "completed",
                      itemDirection: "output",
                      itemVisibility: "provider_only",
                    },
                    {
                      provider: "anthropic",
                      llmCallId: "llm-call-anthropic",
                      status: "completed",
                      itemDirection: "output",
                      itemVisibility: "provider_only",
                    },
                    {
                      provider: "anthropic",
                      llmCallId: "llm-call-anthropic",
                      status: "completed",
                      itemDirection: "output",
                      itemVisibility: "product_text",
                    },
                  ];
                },
              };
            },
          };
        },
      };
    }

    return {
      from() {
        return {
          innerJoin() {
            return {
              where() {
                return {
                  async orderBy() {
                    return [
                      {
                        llmCallId: "llm-call-anthropic",
                        createdAt: new Date("2026-04-30T10:00:01.000Z"),
                        model: "claude-sonnet-4-6",
                        requestMode: "anthropic_messages",
                        itemKind: "reasoning",
                        itemDirection: "output",
                        itemSequence: 0,
                        canonicalPayload: {
                          type: "reasoning",
                          text: "Think first.",
                          providerData: {
                            provider: "anthropic",
                            payload: {
                              type: "thinking",
                              thinking: "Think first.",
                              signature: "sig-1",
                            },
                          },
                        },
                        providerPayload: {
                          type: "thinking",
                          thinking: "Think first.",
                          signature: "sig-1",
                        },
                      },
                      {
                        llmCallId: "llm-call-anthropic",
                        createdAt: new Date("2026-04-30T10:00:01.000Z"),
                        model: "claude-sonnet-4-6",
                        requestMode: "anthropic_messages",
                        itemKind: "reasoning_redacted",
                        itemDirection: "output",
                        itemSequence: 1,
                        canonicalPayload: {
                          type: "reasoning_redacted",
                          providerData: {
                            provider: "anthropic",
                            payload: {
                              type: "redacted_thinking",
                              data: "canonical",
                            },
                          },
                        },
                        providerPayload: {
                          type: "redacted_thinking",
                          data: "provider",
                        },
                      },
                      {
                        llmCallId: "llm-call-anthropic",
                        createdAt: new Date("2026-04-30T10:00:01.000Z"),
                        model: "claude-sonnet-4-6",
                        requestMode: "anthropic_messages",
                        itemKind: "text",
                        itemDirection: "output",
                        itemSequence: 2,
                        canonicalPayload: {
                          type: "text",
                          text: "Visible plan.",
                        },
                        providerPayload: {},
                      },
                    ];
                  },
                };
              },
            };
          },
        };
      },
    };
  });

  const loader = createLoader();
  const { messages, reconstruction } = await loader.loadWithDiagnostics("thread-1", {
    provider: "anthropic",
    targetModel: "claude-haiku-4-5-20251001",
    targetReasoning: { enabled: false },
  });

  assert.deepEqual(messages.slice(1), [
    {
      role: "user",
      content: [{ type: "text", text: "Continue" }],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Visible plan." }],
    },
  ]);
  assert.deepEqual(reconstruction, {
    mode: "canonical_fallback",
    targetProvider: "anthropic",
    targetModel: "claude-haiku-4-5-20251001",
    targetReasoning: { enabled: false },
    degraded: true,
    degradedReasons: [
      "same_provider_incompatible_reasoning",
      "canonical_fallback_messages",
      "provider_only_items_omitted",
    ],
    sourceProviders: ["anthropic"],
    providerNativeCallCount: 0,
    providerNativeOutputItemCount: 0,
    canonicalFallbackMessageCount: 1,
    omittedProviderOnlyItemCount: 2,
    providerCallCounts: {
      anthropic: 1,
    },
    providerOnlyOutputItemCounts: {
      anthropic: 2,
    },
    sameProviderIncompatibleCallCount: 1,
    sameProviderIncompatibleOutputItemCount: 3,
  });
});

test("repairOrphanedToolCalls injects interrupted results for calls without outputs", async () => {
  const { repairOrphanedToolCalls } = await import("./conversation-loader.js");
  const messages = [
    { role: "user" as const, content: [{ type: "text" as const, text: "run it" }] },
    {
      role: "assistant" as const,
      content: [
        { type: "tool_use" as const, id: "call_ok", name: "terminal_run", input: { command: "true" } },
      ],
    },
    {
      role: "user" as const,
      content: [{ type: "tool_result" as const, tool_use_id: "call_ok", content: "{}" }],
    },
    {
      role: "assistant" as const,
      content: [
        { type: "tool_use" as const, id: "call_orphan", name: "terminal_send", input: { key: "enter" } },
      ],
    },
    { role: "user" as const, content: [{ type: "text" as const, text: "try again" }] },
  ];

  const repaired = repairOrphanedToolCalls(messages as never);
  assert.equal(repaired.injectedResults, 1);
  // Synthetic result lands immediately after the orphaned assistant message.
  const injected = repaired.messages[4] as { role: string; content: Array<Record<string, unknown>> };
  assert.equal(injected.role, "user");
  assert.equal(injected.content[0].type, "tool_result");
  assert.equal(injected.content[0].tool_use_id, "call_orphan");
  assert.match(String(injected.content[0].content), /interrupted/);
  // The matched pair is untouched and message count grew by exactly one.
  assert.equal(repaired.messages.length, messages.length + 1);
});

test("resolveSystemPrompt returns the default file with a stable content-hash version", async () => {
  const resolved = await resolveSystemPrompt({ threadId: "thread-1" });
  assert.equal(resolved.text, AGENT_SYSTEM_PROMPT);
  assert.equal(resolved.scope, "default");
  assert.equal(resolved.version, AGENT_SYSTEM_PROMPT_VERSION);
  assert.match(resolved.version, /^sha256:[0-9a-f]{16}$/);
});

test("loadWithDiagnostics returns provenance parallel to the model-visible messages", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(db, "select", () => ({
    from() {
      return {
        where() {
          return {
            async orderBy() {
              return [
                { messageId: "m-1", clientId: "c-1", role: "user", content: "List the files", metadata: null },
                {
                  messageId: "m-2",
                  clientId: "c-2",
                  role: "tool",
                  content: JSON.stringify({ tool: "terminal.send", call_id: "call_1", text: "ls" }),
                  metadata: null,
                },
                { messageId: "m-3", clientId: "c-3", role: "assistant", content: "Done.", metadata: null },
              ];
            },
          };
        },
      };
    },
  }) as never);

  const checkpoint = {
    checkpointId: "chk-1",
    createdAt: new Date("2026-09-01T00:00:00.000Z"),
    compactedThroughMessageId: "m-0",
    compactedThroughMessageCreatedAt: new Date("2026-08-31T00:00:00.000Z"),
    compactedThroughLlmCallId: null,
    replacementHistory: [
      {
        role: "user",
        content: [{ type: "text", text: `${CHECKPOINT_SUMMARY_PREFIX}\n\nEarlier work.` }],
      },
      { role: "user", content: [{ type: "text", text: "Please continue." }] },
    ],
  } as unknown as AgentContextCheckpoint;

  const loaded = await createLoader(checkpoint).loadWithDiagnostics("thread-1");

  assert.equal(loaded.sources.length, loaded.messages.length);
  assert.deepEqual(loaded.sources, [
    { kind: "system_prompt", scope: "default", version: AGENT_SYSTEM_PROMPT_VERSION },
    { kind: "checkpoint_summary", checkpoint_id: "chk-1" },
    { kind: "checkpoint_history", checkpoint_id: "chk-1" },
    { kind: "message", message_id: "m-1", client_id: "c-1", role: "user" },
    // One tool row replays as a tool_use assistant message plus a tool_result
    // user message; both carry the row's provenance.
    { kind: "message", message_id: "m-2", client_id: "c-2", role: "tool" },
    { kind: "message", message_id: "m-2", client_id: "c-2", role: "tool" },
    { kind: "message", message_id: "m-3", client_id: "c-3", role: "assistant" },
  ]);
  assert.equal(loaded.messages[0]?.role, "system");
  assert.equal(loaded.messages[4]?.role, "assistant");
  assert.equal(loaded.messages[5]?.role, "user");
});

test("repairOrphanedToolCalls tags injected results in the provenance side-channel", async () => {
  const { repairOrphanedToolCalls } = await import("./conversation-loader.js");
  const messages = [
    { role: "assistant", content: [{ type: "tool_use", id: "call_x", name: "terminal_send", input: {} }] },
  ];
  const repaired = repairOrphanedToolCalls(messages as never, [{ kind: "ledger", llm_call_id: "llm-9" }]);
  assert.equal(repaired.injectedResults, 1);
  assert.deepEqual(repaired.sources, [{ kind: "ledger", llm_call_id: "llm-9" }, { kind: "repair" }]);
  assert.equal(repaired.messages.length, 2);
});

test("load skips compaction transcript rows so the model never sees the marker", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(db, "select", () => ({
    from() {
      return {
        where() {
          return {
            async orderBy() {
              return [
                { messageId: "m-1", clientId: "c-1", role: "user", content: "Hello", metadata: null },
                {
                  messageId: "m-2",
                  clientId: "c-2",
                  role: "compaction",
                  content: "Summary of earlier work.",
                  metadata: { artifact_kind: "context_compaction", model_visible: false, checkpoint_id: "chk-9" },
                },
                { messageId: "m-3", clientId: "c-3", role: "assistant", content: "Hi.", metadata: null },
              ];
            },
          };
        },
      };
    },
  }) as never);

  const loaded = await createLoader().loadWithDiagnostics("thread-1");
  assert.deepEqual(
    loaded.messages.map((message) => message.role),
    ["system", "user", "assistant"],
  );
  assert.equal(JSON.stringify(loaded.messages).includes("Summary of earlier work."), false);
});

test("fork replay omits channel notices from every segment and preserves explicit iMessage tool pairing", async t => {
  t.after(() => mock.restoreAll());
  const segments = [
    [
      { messageId: "source-user", clientId: "source-user", role: "user", content: "Text me the address", metadata: null },
      { messageId: "source-notice", clientId: "source-notice", role: "assistant", content: "SOURCE OFFLINE NOTICE",
        metadata: { channel: "imessage", model_visible: false } },
      { messageId: "source-tool", clientId: "source-tool", role: "tool",
        content: JSON.stringify({ tool: "imessage_send", call_id: "call_text", args: { text: "Dinner at 12 Main Street" }, status: "pending" }),
        metadata: null },
    ],
    [
      { messageId: "fork-notice", clientId: "fork-notice", role: "assistant", content: "FORK WAITING NOTICE",
        metadata: { channel: "imessage", model_visible: false } },
      { messageId: "fork-user", clientId: "fork-user", role: "user", content: "Continue here", metadata: null },
    ],
  ];
  let reads = 0;
  mock.method(db, "select", () => ({ from: () => ({ where: () => ({
    orderBy: async () => segments[reads++],
  }) }) }) as never);
  const loader = new AgentConversationLoader({
    getLatestCompletedCheckpoint: async () => null,
    getForkLink: async threadId => threadId === "fork" ? {
      sourceThreadId: "source", messageCreatedAt: "2026-12-01 00:00:00+00", messageId: "source-tool",
      llmCallCreatedAt: null, llmCallId: null, sourceCheckpointId: null, sourceHadTerminal: false,
    } : null,
  });
  const loaded = await loader.loadWithDiagnostics("fork");
  assert.equal(reads, 2);
  assert.doesNotMatch(JSON.stringify(loaded.messages), /SOURCE OFFLINE NOTICE|FORK WAITING NOTICE/);
  assert.deepEqual(loaded.messages[2], { role: "assistant", content: [{
    type: "tool_use", id: "call_text", name: "imessage_send", input: { text: "Dinner at 12 Main Street" },
  }] });
  assert.deepEqual(loaded.messages[3], { role: "user", content: [{
    type: "tool_result", tool_use_id: "call_text", content: segments[0][2].content,
  }] });
  assert.equal(loaded.sources.some(source => source.kind === "fork_note"), true);
  assert.deepEqual(loaded.sources.filter(source => source.kind === "message").map(source => source.message_id),
    ["source-user", "source-tool", "source-tool", "fork-user"]);
  assert.equal(loaded.sources.length, loaded.messages.length);
});
