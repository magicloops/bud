import { AppPermissionContent } from './app-permission'
import { SourceRequestContent } from './source-request'
import { BrowserHandoffContent } from './browser-handoff'
import { WebRetrievalContent } from './web-retrieval'
import type { ToolContentRenderer } from '../types'
import {
  TerminalObserveContent,
  TerminalRunContent,
  TerminalSendContent,
  TerminalWaitContent,
} from './terminal-run'
import { TerminalManageContent } from './terminal-manage'
import { AskUserQuestionsContent } from './ask-user-questions'
import { AutomationProposalContent } from './automation-proposal'
import { BudContentToolContent } from './bud-content'

/**
 * Registry mapping tool names to their content renderers.
 *
 * To add a new tool renderer:
 * 1. Create a component file in this directory (e.g., `my-tool.tsx`)
 * 2. Import and add it to this registry
 */
export const toolContentRenderers: Record<string, ToolContentRenderer> = {
  browser_request_handoff: BrowserHandoffContent,
  web_search: WebRetrievalContent,
  web_read: WebRetrievalContent,
  'terminal.run': TerminalRunContent,
  'terminal.send': TerminalSendContent,
  'terminal.observe': TerminalObserveContent,
  'terminal.wait': TerminalWaitContent,
  'terminal.open': TerminalManageContent,
  'terminal.close': TerminalManageContent,
  'terminal.list': TerminalManageContent,
  data_request_api_key: AppPermissionContent,
  data_source_request: SourceRequestContent,
  ask_user_questions: AskUserQuestionsContent,
  automations_request_activation: AutomationProposalContent,
  automations_request_existing_contacts: AutomationProposalContent,
  bud_read: BudContentToolContent,
  bud_apply_patch: BudContentToolContent,
  skill_load: BudContentToolContent,
}
