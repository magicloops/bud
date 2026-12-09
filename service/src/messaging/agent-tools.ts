import type { CanonicalTool } from "../llm/index.js";

export type IMessageToolName = "imessage_send";

export const IMESSAGE_AGENT_TOOLS: CanonicalTool[] = [{
  name: "imessage_send",
  description: "Queue a short iMessage to the verified person linked to this exact chat. Use only when the user requests a text or a conversation on iMessage calls for a reply. You cannot select a recipient or send from another chat. A normal final reply to an incoming iMessage is already delivered automatically, so this tool is optional for an explicit message; using it suppresses automatic delivery of this turn's final reply. Keep the full intended reply in the text. A pending result confirms local queuing only, never delivery or reading; do not repeat a queued or uncertain send. Human chats only. Questions or approvals requiring Bud UI must be completed in signed-in Bud, never inferred from an arbitrary text reply.",
  parameters: {
    type: "object",
    properties: { text: { type: "string", minLength: 1, maxLength: 4000, description: "The complete plain-text message to the linked person." } },
    required: ["text"],
    additionalProperties: false,
  },
}];
