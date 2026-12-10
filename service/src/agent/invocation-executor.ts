import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { budTable, threadTable, type MachineId } from "../db/schema.js";
import { listGrantedMachines, type GrantedMachine } from "../machines/grants.js";
import { checkAutomationPolicy } from "../personal-data/automation-policy.js";
import { config } from "../config.js";
import { providerRegistry, resolveEffectiveModelSelection } from "../llm/index.js";
import { hasHealthyBudLocalDs4Capability, isDs4ProductModel, listBudLocalGenericModels,
  parseBudLocalModelId, registerBudLocalModelsFromCapabilities } from "../llm/local-llm-capabilities.js";
import type { AgentService } from "./agent-service.js";
import { InvocationError, type Invocation } from "./invocation-repository.js";
import type { InvocationExecutor, InvocationPreflight } from "./invocation-worker.js";
import type { AgentExecutionHooks } from "./execution-lifecycle.js";
import { messagingConfigured } from "../messaging/config.js";
import { messagingService } from "../messaging/service.js";
import { initiativeExecutor, type InitiativeExecutor } from "../initiative/executor.js";
import { notificationPreferencesService } from "../initiative/preferences.js";

/** The invocation's Bud, as its owner still holds it, with the machines it has been granted. */
type OwnedBud = { machines: Array<Pick<GrantedMachine, "machineId" | "capabilities" | "isDefault">> };
async function loadOwnedBud(invocation: Invocation): Promise<OwnedBud | null> {
  const [bud] = await db.select({ budId: budTable.budId }).from(budTable)
    .innerJoin(threadTable, eq(threadTable.budId, budTable.budId)).where(and(
      eq(threadTable.threadId, invocation.threadId), eq(budTable.budId, invocation.budId),
      eq(threadTable.createdByUserId, invocation.createdByUserId), eq(budTable.createdByUserId, invocation.createdByUserId),
      isNull(threadTable.deletedAt),
    )).limit(1);
  return bud ? { machines: await listGrantedMachines(bud.budId) } : null;
}

export class ServiceInvocationExecutor implements InvocationExecutor {
  constructor(
    private readonly agent: Pick<AgentService, "getEnvironmentForBud" | "startUserMessage">,
    private readonly ownedBud = loadOwnedBud,
    private readonly hasProvider = (provider: string) => providerRegistry.hasProvider(provider),
    private readonly directDs4 = Boolean(config.ds4DirectBaseUrl),
    private readonly interruptWaits: (threadId: string) => Promise<unknown> = async () => {},
    private readonly automationPolicy = checkAutomationPolicy,
    private readonly checkMessageConnection = (invocation: Invocation) => messagingService.assertInvocationConnection(invocation),
    private readonly notifications: Pick<InitiativeExecutor, "handles" | "execute"> = initiativeExecutor,
    private readonly learnNotificationPreferences = (invocation: Invocation, signal: AbortSignal) => notificationPreferencesService.learn(invocation, signal),
  ) {}

  async preflight(invocation: Invocation, checkPause = true): Promise<InvocationPreflight> {
    const bud = await this.ownedBud(invocation);
    if (!bud) throw new InvocationError("invocation_authority_lost");
    if (invocation.origin === "human") await this.checkMessageConnection(invocation);
    const policy = await this.automationPolicy(invocation, checkPause);
    if (policy !== "ready") return policy;
    // Approved notification jobs have no tools or machine access. They still
    // resolve their immutable cloud-model selection and current rule authority.
    if (await this.notifications.handles(invocation)) {
      if (parseBudLocalModelId(invocation.model) || (isDs4ProductModel(invocation.model) && !this.directDs4))
        throw new InvocationError("notification_requires_cloud_model");
      const selection = resolveEffectiveModelSelection({ requestedModel: invocation.model,
        requestedReasoning: invocation.reasoningEffort, serviceDefaultModel: invocation.model, validateAvailability: false });
      return this.hasProvider(selection.modelReasoning.providerName) ? "ready" : "waiting_for_model";
    }
    const environment = await this.agent.getEnvironmentForBud(invocation.budId);
    const online = (machineId: MachineId) => environment.machines.some(machine => machine.machine_id === machineId && machine.status === "online");
    // A machine-local model is served by the machine named in its id, which
    // need not be the Bud's default. Checked first: it does not depend on the
    // default machine being online.
    const local = parseBudLocalModelId(invocation.model);
    if (local) {
      const machine = bud.machines.find(candidate => candidate.machineId === local.machineId);
      // A person chose this model for this turn, so a machine the Bud cannot
      // reach is an error. An automation waits: the grant may come back.
      if (!machine && invocation.origin !== "automation") throw new InvocationError("model_machine_not_granted");
      if (!machine || !online(machine.machineId) ||
        !listBudLocalGenericModels(machine.capabilities).some(model => model.id === local.servedModelId)) {
        return "waiting_for_model";
      }
      registerBudLocalModelsFromCapabilities(machine.machineId, machine.capabilities);
    }
    // An automation on a Bud with no machine runs: there is nothing to wait
    // for, and the turn gets the same "no machine" environment as a chat. On a
    // Bud that has machines it waits while none of them is online.
    // Known gap: an automation that only needs service-side data could run
    // with its machines offline, but whether a turn uses the terminal is
    // decided while it responds, so preflight cannot tell. It waits.
    if (invocation.origin === "automation" && environment.machines.length > 0 &&
      !environment.machines.some(machine => machine.status === "online")) return "waiting_for_machine";
    const fallback = bud.machines.find(machine => machine.isDefault) ?? null;
    if (isDs4ProductModel(invocation.model) && !this.directDs4 &&
      (environment.mode !== "normal" || !fallback || !hasHealthyBudLocalDs4Capability(fallback.capabilities))) return "waiting_for_model";
    // An explicit persisted selection never takes the thread/default fallback
    // path, including when a provider is temporarily unconfigured.
    const selection = resolveEffectiveModelSelection({ requestedModel: invocation.model,
      requestedReasoning: invocation.reasoningEffort, serviceDefaultModel: invocation.model, validateAvailability: false });
    if (!this.hasProvider(selection.modelReasoning.providerName)) return "waiting_for_model";
    return "ready";
  }

  async execute(invocation: Invocation, signal: AbortSignal, hooks: AgentExecutionHooks) {
    const checkpoint = async () => {
      await hooks.checkpoint();
      signal.throwIfAborted();
      // Automated turns never downgrade to service-only execution if the Bud
      // disappears after preflight. Mid-turn failure is not an automatic replay.
      if (await this.preflight(invocation, false) !== "ready") throw new InvocationError("selected_execution_unavailable");
    };
    await checkpoint();
    if (await this.notifications.handles(invocation)) {
      return this.notifications.execute(invocation, signal, { ...hooks, googleEnabled: false, imessageEnabled: false,
        budContentEdit: false, checkpoint, beforeTool: async () => { throw new InvocationError("notification_tools_forbidden"); } });
    }
    const selection = resolveEffectiveModelSelection({ requestedModel: invocation.model,
      requestedReasoning: invocation.reasoningEffort, serviceDefaultModel: invocation.model, validateAvailability: false });
    let interruption: Promise<unknown> | undefined;
    const interrupt = () => {
      interruption ??= this.interruptWaits(invocation.threadId).catch(() => {});
    };
    signal.addEventListener("abort", interrupt, { once: true });
    try {
      signal.throwIfAborted();
      const started = await this.agent.startUserMessage(invocation.threadId, {
      model: selection.model, reasoningEffort: selection.reasoningEffort,
      modelSelectionSource: "explicit_request", ownerUserId: invocation.createdByUserId,
      reservedTurnId: invocation.turnId, signal,
      executionHooks: { ...hooks, googleEnabled: invocation.origin === "human",
        imessageEnabled: invocation.origin === "human" && messagingConfigured(), checkpoint,
        beforeTool: async directive => { await checkpoint(); await hooks.beforeTool(directive); } },
    });
      const outcome = await started.completion;
      if (invocation.origin === "human" && outcome.status === "succeeded" && !signal.aborted) {
        // The reply is already durable; bounded learning retains the original worker
        // lease, but an optional preference failure must not turn that reply into a failure.
        try { await this.learnNotificationPreferences(invocation, signal); } catch { /* Nonfatal; never expose source text/provider errors. */ }
      }
      return outcome;
    } finally {
      signal.removeEventListener("abort", interrupt);
      await interruption;
    }
  }
}
