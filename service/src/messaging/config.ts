import { config } from "../config.js";
import type { SendblueConfig } from "./sendblue.js";

export const phoneNumberPattern = /^\+[1-9]\d{7,14}$/;
export class MessagingError extends Error {
  constructor(readonly code: string) { super(code); }
}
export type MessagingConfig = SendblueConfig & { publicBaseUrl: string };
export function messagingConfig(env: NodeJS.ProcessEnv = process.env): MessagingConfig | null {
  const values = [env.SENDBLUE_API_KEY, env.SENDBLUE_API_SECRET, env.SENDBLUE_FROM_NUMBER, env.SENDBLUE_WEBHOOK_SECRET];
  if (!values.some(Boolean)) return null;
  if (!values.every(Boolean)) throw new MessagingError("imessage_configuration_incomplete");
  const [apiKey, apiSecret, fromNumber, webhookSecret] = values as string[];
  if (!phoneNumberPattern.test(fromNumber) || webhookSecret.length < 32) throw new MessagingError("imessage_configuration_invalid");
  let url: URL;
  try { url = new URL(env.SENDBLUE_PUBLIC_BASE_URL ?? config.betterAuthUrl); }
  catch { throw new MessagingError("imessage_public_url_invalid"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new MessagingError("imessage_public_url_invalid");
  }
  return { apiKey, apiSecret, fromNumber, webhookSecret, publicBaseUrl: url.origin };
}
export function messagingConfigured(): boolean {
  try { return messagingConfig() !== null; } catch { return false; }
}
