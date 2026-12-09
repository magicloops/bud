import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, asc, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { requireViewer } from "../auth/session.js";
import { grantMachine } from "../buds/repository.js";
import { pickMachineName } from "../machine-name.js";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { asBudId, asMachineId, budMachineTable, machineTable, deviceAuthFlowTable, deviceInstallClaimTable } from "../db/schema.js";
import { hashDeviceInstallClaimToken } from "./device-install-claims.js";

const DEVICE_AUTH_FLOW_TTL_MS = 15 * 60 * 1000;
const DEVICE_AUTH_POST_APPROVAL_TTL_MS = 30 * 60 * 1000;
const DEVICE_AUTH_POLL_INTERVAL_MS = 2_000;

const DeviceMetadataSchema = z.object({
  installation_id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(120),
  os: z.string().trim().min(1).max(64),
  arch: z.string().trim().min(1).max(64),
  version: z.string().trim().min(1).max(120).optional(),
  capabilities: z.record(z.unknown()).default({}),
  claim_id: z.string().trim().min(1).max(256).optional()
});

const DeviceAuthPollSchema = z.object({
  flow_id: z.string().trim().min(1),
  poll_secret: z.string().trim().min(1)
});

const DeviceAuthFlowParamsSchema = z.object({
  flowId: z.string().trim().min(1)
});

type DeviceAuthFlowRow = typeof deviceAuthFlowTable.$inferSelect;
type PublicFlowStatus = "pending" | "approved" | "completed" | "rejected" | "expired";
type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function hashPollSecret(secret: string) {
  return createHash("sha256").update(secret).digest("hex");
}

function isExpired(flow: DeviceAuthFlowRow, now = new Date()) {
  return flow.expiresAt.getTime() <= now.getTime();
}

function getFlowStatus(flow: DeviceAuthFlowRow, now = new Date()): PublicFlowStatus {
  if (flow.status === "pending" && isExpired(flow, now)) {
    return "expired";
  }
  if (flow.status === "approved" || flow.status === "completed" || flow.status === "rejected") {
    return flow.status;
  }
  return "pending";
}

function buildClaimUrl(flowId: string) {
  return new URL(`/devices/claim/${flowId}`, config.appBaseUrl).toString();
}

function serializePublicFlow(flow: DeviceAuthFlowRow) {
  return {
    flow_id: flow.flowId,
    status: getFlowStatus(flow),
    expires_at: flow.expiresAt.toISOString(),
    approved_at: flow.approvedAt?.toISOString() ?? null,
    completed_at: flow.completedAt?.toISOString() ?? null,
    approved_machine_id: flow.machineId ?? null,
    error_code: flow.errorCode ?? null,
    device: {
      name: flow.requestedName,
      os: flow.requestedOs,
      arch: flow.requestedArch,
      version: flow.requestedVersion ?? null
    }
  };
}

async function approveDeviceAuthFlowForUser(
  tx: DbTransaction,
  flow: DeviceAuthFlowRow,
  ownerUserId: string,
  now = new Date(),
) {
  const status = getFlowStatus(flow, now);
  if (status === "expired") {
    return { kind: "expired" as const };
  }
  if (status === "rejected") {
    return {
      kind: "rejected" as const,
      errorCode: flow.errorCode ?? "device_claim_rejected"
    };
  }
  if ((status === "approved" || status === "completed") && flow.machineId) {
    if (flow.approvedByUserId && flow.approvedByUserId !== ownerUserId) {
      return {
        kind: "conflict" as const,
        errorCode: flow.errorCode ?? "device_claim_conflict"
      };
    }
    return {
      kind: "approved" as const,
      machineId: flow.machineId
    };
  }

  // A removed machine's installation id is cleared, so it is never found here:
  // adding the computer again makes a new machine instead of reviving it.
  const existingMachine = await tx.query.machineTable.findFirst({
    where: eq(machineTable.installationId, flow.installationId)
  });

  if (existingMachine?.createdByUserId && existingMachine.createdByUserId !== ownerUserId) {
    await tx
      .update(deviceAuthFlowTable)
      .set({
        status: "rejected",
        errorCode: "installation_claim_conflict"
      })
      .where(eq(deviceAuthFlowTable.flowId, flow.flowId));

    return {
      kind: "conflict" as const,
      errorCode: "installation_claim_conflict"
    };
  }

  // Machines claimed before the Bud/machine split keep their `b_` ids.
  const machineId = existingMachine?.machineId ?? asMachineId(`m_${ulid()}`);
  const deviceSecret = randomBytes(32).toString("base64url");
  const nextExpiry = new Date(now.getTime() + DEVICE_AUTH_POST_APPROVAL_TTL_MS);

  // Resolve the requested name against the owner's other machines: "host"
  // stays "host", a second machine with the same hostname becomes "host-2"
  // (stable across re-claims — see pickMachineName).
  const effectiveOwner = existingMachine?.createdByUserId ?? ownerUserId;
  const ownedMachines = await tx
    .select({ machineId: machineTable.machineId, name: machineTable.name })
    .from(machineTable)
    .where(and(eq(machineTable.createdByUserId, effectiveOwner), isNull(machineTable.deletedAt)));
  const takenNames = ownedMachines.filter((machine) => machine.machineId !== machineId).map((machine) => machine.name);
  const resolvedName = pickMachineName(flow.requestedName, takenNames, existingMachine?.name ?? null);

  if (existingMachine) {
    await tx
      .update(machineTable)
      .set({
        installationId: flow.installationId,
        name: resolvedName,
        os: flow.requestedOs,
        arch: flow.requestedArch,
        version: flow.requestedVersion,
        capabilities: flow.requestedCapabilities,
        deviceSecret,
      })
      .where(eq(machineTable.machineId, machineId));
  } else {
    await tx.insert(machineTable).values({
      machineId,
      installationId: flow.installationId,
      name: resolvedName,
      os: flow.requestedOs,
      arch: flow.requestedArch,
      version: flow.requestedVersion,
      capabilities: flow.requestedCapabilities,
      status: "offline",
      deviceSecret,
      createdByUserId: ownerUserId
    });
  }
  // A machine belongs to the account: claiming one creates no Bud. The
  // callers grant it to a Bud when the claim names one of the owner's.

  await tx
    .update(deviceAuthFlowTable)
    .set({
      status: "approved",
      approvedByUserId: ownerUserId,
      machineId,
      issuedDeviceSecret: deviceSecret,
      approvedAt: now,
      expiresAt: nextExpiry,
      errorCode: null
    })
    .where(eq(deviceAuthFlowTable.flowId, flow.flowId));

  return {
    kind: "approved" as const,
    machineId
  };
}

export async function registerDeviceAuthRoutes(server: FastifyInstance): Promise<void> {
  server.post("/api/device-auth/start", async (request, reply) => {
    const body = DeviceMetadataSchema.parse(request.body ?? {});
    const flowId = `daf_${ulid()}`;
    const pollSecret = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + DEVICE_AUTH_FLOW_TTL_MS);
    const claimUrl = buildClaimUrl(flowId);

    const flowValues = {
      flowId,
      installationId: body.installation_id,
      pollSecretHash: hashPollSecret(pollSecret),
      requestedName: body.name,
      requestedOs: body.os,
      requestedArch: body.arch,
      requestedVersion: body.version ?? null,
      requestedCapabilities: body.capabilities,
      expiresAt
    };

    const claimId = body.claim_id;
    if (claimId) {
      const result = await db.transaction(async (tx) => {
        const installClaim = await tx.query.deviceInstallClaimTable.findFirst({
          where: eq(
            deviceInstallClaimTable.claimTokenHash,
            hashDeviceInstallClaimToken(claimId),
          )
        });
        const now = new Date();

        if (!installClaim) {
          return { kind: "install_claim_not_found" as const };
        }
        if (installClaim.expiresAt.getTime() <= now.getTime()) {
          return { kind: "install_claim_expired" as const };
        }
        if (installClaim.redeemedAt) {
          return { kind: "install_claim_redeemed" as const };
        }

        await tx.insert(deviceAuthFlowTable).values(flowValues);
        const flow = {
          ...flowValues,
          status: "pending",
          approvedByUserId: null,
          machineId: null,
          issuedDeviceSecret: null,
          errorCode: null,
          lastPolledAt: null,
          approvedAt: null,
          completedAt: null,
          createdAt: now,
        } satisfies DeviceAuthFlowRow;

        const approval = await approveDeviceAuthFlowForUser(
          tx,
          flow,
          installClaim.createdByUserId,
          now,
        );
        if (approval.kind !== "approved") {
          return approval;
        }
        // The user who made the install command chose a Bud for the machine.
        // If that Bud is gone by now, the claim stops naming it, so a client
        // reading the redeemed claim is not told the machine was added to it.
        const granted = installClaim.grantBudId
          ? await grantMachine(tx, { owner: installClaim.createdByUserId, budId: installClaim.grantBudId, machineId: approval.machineId })
          : false;

        await tx
          .update(deviceInstallClaimTable)
          .set({
            redeemedAt: now,
            redeemedMachineId: approval.machineId,
            redeemedInstallationId: body.installation_id,
            redeemedUserAgent:
              typeof request.headers["user-agent"] === "string"
                ? request.headers["user-agent"]
                : null,
            redeemedIp: request.ip ?? null,
            grantBudId: granted ? installClaim.grantBudId : null,
            updatedAt: now,
          })
          .where(eq(deviceInstallClaimTable.installClaimId, installClaim.installClaimId));

        return approval;
      });

      if (result.kind === "install_claim_not_found") {
        return reply.status(404).send({ error: "device_install_claim_not_found" });
      }
      if (result.kind === "install_claim_expired") {
        return reply.status(410).send({ error: "device_install_claim_expired" });
      }
      if (result.kind === "install_claim_redeemed") {
        return reply.status(409).send({ error: "device_install_claim_redeemed" });
      }
      if (result.kind === "expired") {
        return reply.status(410).send({ error: "device_auth_flow_expired" });
      }
      if (result.kind === "rejected" || result.kind === "conflict") {
        return reply.status(409).send({ error: result.errorCode });
      }
    } else {
      await db.insert(deviceAuthFlowTable).values(flowValues);
    }

    return reply.status(201).send({
      flow_id: flowId,
      claim_url: claimUrl,
      qr_payload: claimUrl,
      poll_secret: pollSecret,
      expires_at: expiresAt.toISOString(),
      poll_interval_ms: DEVICE_AUTH_POLL_INTERVAL_MS
    });
  });

  server.post("/api/device-auth/poll", async (request, reply) => {
    const body = DeviceAuthPollSchema.parse(request.body ?? {});
    const flow = await db.query.deviceAuthFlowTable.findFirst({
      where: eq(deviceAuthFlowTable.flowId, body.flow_id)
    });

    if (!flow || flow.pollSecretHash !== hashPollSecret(body.poll_secret)) {
      return reply.status(404).send({ error: "device_auth_flow_not_found" });
    }

    await db
      .update(deviceAuthFlowTable)
      .set({ lastPolledAt: new Date() })
      .where(eq(deviceAuthFlowTable.flowId, flow.flowId));

    const status = getFlowStatus(flow);
    if (status === "expired") {
      return {
        status,
        expires_at: flow.expiresAt.toISOString()
      };
    }

    if ((status === "approved" || status === "completed") && flow.machineId && flow.issuedDeviceSecret) {
      return {
        status: "approved",
        // The daemon reads `machine_id`; one from before the rename reads
        // `bud_id`. Send both until every daemon has upgraded.
        machine_id: flow.machineId,
        bud_id: flow.machineId,
        device_secret: flow.issuedDeviceSecret,
        expires_at: flow.expiresAt.toISOString()
      };
    }

    if (status === "completed") {
      return {
        status,
        machine_id: flow.machineId ?? null,
        bud_id: flow.machineId ?? null,
        expires_at: flow.expiresAt.toISOString()
      };
    }

    if (status === "rejected") {
      return {
        status,
        error_code: flow.errorCode ?? "device_claim_rejected"
      };
    }

    return {
      status: "pending",
      expires_at: flow.expiresAt.toISOString(),
      poll_interval_ms: DEVICE_AUTH_POLL_INTERVAL_MS
    };
  });

  server.get("/api/device-auth/flows/:flowId", async (request, reply) => {
    const params = DeviceAuthFlowParamsSchema.parse(request.params);
    const flow = await db.query.deviceAuthFlowTable.findFirst({
      where: eq(deviceAuthFlowTable.flowId, params.flowId)
    });

    if (!flow) {
      return reply.status(404).send({ error: "device_auth_flow_not_found" });
    }

    return serializePublicFlow(flow);
  });

  server.post("/api/device-auth/flows/:flowId/approve", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const params = DeviceAuthFlowParamsSchema.parse(request.params);
    const body = z.object({ bud_id: z.string().min(1).optional() }).strict().parse(request.body ?? {});

    const result = await db.transaction(async (tx) => {
      const flow = await tx.query.deviceAuthFlowTable.findFirst({
        where: eq(deviceAuthFlowTable.flowId, params.flowId)
      });

      if (!flow) {
        return { kind: "not_found" as const };
      }

      const approval = await approveDeviceAuthFlowForUser(tx, flow, viewer.userId);
      // Optional: add the machine to one of the viewer's Buds in the same step.
      // `grantMachine` checks the Bud is the viewer's; another user's is ignored.
      const granted = approval.kind === "approved" && body.bud_id
        ? await grantMachine(tx, { owner: viewer.userId, budId: asBudId(body.bud_id), machineId: approval.machineId })
        : false;
      return { ...approval, grantedBudId: granted ? asBudId(body.bud_id!) : null };
    });

    if (result.kind === "not_found") {
      return reply.status(404).send({ error: "device_auth_flow_not_found" });
    }
    if (result.kind === "expired") {
      return reply.status(410).send({ error: "device_auth_flow_expired" });
    }
    if (result.kind === "rejected" || result.kind === "conflict") {
      return reply.status(409).send({ error: result.errorCode });
    }

    // The claim page lands on the Bud the viewer chose, when it got the
    // machine; otherwise on any Bud that can use it, when there is one.
    const [grant] = await db.select({ budId: budMachineTable.budId }).from(budMachineTable)
      .where(and(eq(budMachineTable.machineId, result.machineId), eq(budMachineTable.createdByUserId, viewer.userId)))
      .orderBy(asc(budMachineTable.createdAt), asc(budMachineTable.budId)).limit(1);
    return {
      status: "approved",
      machine_id: result.machineId,
      bud_id: result.grantedBudId ?? grant?.budId ?? null
    };
  });
}
