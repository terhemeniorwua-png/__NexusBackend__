import type { Integration, IntegrationProvider, Prisma, PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../../db/prisma';
import { recordAuditEvent } from '../../services/audit';
import { AppError } from '../../utils/errors';
import { logger } from '../../utils/logger';
import { requireWorkspaceAccess, WorkspaceCapability } from '../workspaces/authorization';
import {
  createProviderLifecycle,
  toIntegrationError,
  type ProviderLifecycle,
} from './provider-lifecycle';
import {
  createSlackNotificationService,
  slackChannelFromConfig,
  type EnqueueSlackNotificationResult,
  type SlackNotificationKind,
  type SlackNotificationService,
} from './slack-notifications';
import { decryptIntegrationToken, encryptIntegrationToken } from './token-crypto';
import {
  createIntegrationPickerService,
  type IntegrationPickerService,
} from './integration-picker.service';

// Access and refresh tokens are encrypted with AES-256-GCM (token-crypto.ts) before
// storage. INTEGRATION_ENCRYPTION_KEY must be set or connect() fails with 503.
//
// Slack, Google Calendar and GitHub are WORKSPACE-level connections: one active
// row per workspace, visible to members, connectable/disconnectable by workspace
// admins/managers only (UpdateWorkspace). Other providers stay personal.
//
// Lifecycle:
// - `refresh` rotates an expiring access token through the provider adapter.
// - `setEnabled` lets the owner/manager pause an integration without deleting it.
// - `disconnect` revokes the provider token when possible, then marks the local
//   record DISCONNECTED. Provider-side data is never deleted.
// - `enqueueSync` / `processSyncJobs` provide a durable, retryable sync queue.

const WORKSPACE_LEVEL_PROVIDERS = new Set<IntegrationProvider>([
  'SLACK',
  'GOOGLE_CALENDAR',
  'GITHUB',
]);

type Input = { userId: string };

const SYNC_BATCH_SIZE = 10;
const STALE_SYNC_RUNNING_MS = 5 * 60_000;
const MIN_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const REFRESH_WINDOW_MS = 5 * 60_000;

export interface ProcessSyncJobsResult {
  claimed: number;
  succeeded: number;
  retried: number;
  failed: number;
}

function backoffFor(attempts: number): number {
  const delay = MIN_BACKOFF_MS * 2 ** Math.max(0, attempts - 1);
  return Math.min(delay, MAX_BACKOFF_MS);
}

function summary(integration: Integration & { config?: unknown }) {
  const config = (integration.config ?? {}) as Record<string, unknown>;
  return {
    id: integration.id,
    provider: integration.provider,
    status: integration.status,
    enabled: integration.enabled,
    workspaceId: integration.workspaceId,
    externalEmail: integration.externalEmail,
    scopes: integration.scopes,
    config,
    lastError: integration.lastError,
    lastRefreshedAt: integration.lastRefreshedAt?.toISOString() ?? null,
    lastSyncedAt: integration.lastSyncedAt?.toISOString() ?? null,
    createdAt: integration.createdAt.toISOString(),
  };
}

function jobSummary(job: {
  id: string;
  integrationId: string;
  status: string;
  attempts: number;
  maxRetries: number;
  lastError: string | null;
  nextAttemptAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: job.id,
    integrationId: job.integrationId,
    status: job.status,
    attempts: job.attempts,
    maxRetries: job.maxRetries,
    lastError: job.lastError,
    nextAttemptAt: job.nextAttemptAt.toISOString(),
    startedAt: job.startedAt?.toISOString() ?? null,
    completedAt: job.completedAt?.toISOString() ?? null,
    createdAt: job.createdAt.toISOString(),
  };
}

export function createIntegrationService(
  prisma: PrismaClient = getPrismaClient(),
  lifecycle: ProviderLifecycle = createProviderLifecycle(),
  slackNotifications: SlackNotificationService = createSlackNotificationService({ prisma }),
  picker: IntegrationPickerService = createIntegrationPickerService({
    prisma,
    lifecycle,
    slackNotifications,
  }),
) {
  const encryptToken = encryptIntegrationToken;
  const isWorkspaceLevel = (provider: IntegrationProvider, workspaceId: string | null): boolean =>
    WORKSPACE_LEVEL_PROVIDERS.has(provider) && workspaceId !== null;

  async function requireManage(userId: string, integration: Integration): Promise<void> {
    if (
      isWorkspaceLevel(integration.provider, integration.workspaceId) &&
      integration.workspaceId
    ) {
      await requireWorkspaceAccess(prisma, {
        userId,
        workspaceId: integration.workspaceId,
        capability: WorkspaceCapability.UpdateWorkspace,
      });
      return;
    }
    if (integration.workspaceId) {
      await requireWorkspaceAccess(prisma, {
        userId,
        workspaceId: integration.workspaceId,
        capability: WorkspaceCapability.UpdateWorkspace,
      });
      return;
    }
    if (integration.userId !== userId) {
      throw new AppError(404, 'INTEGRATION_NOT_FOUND', 'That integration does not exist');
    }
  }

  async function findForCaller(userId: string, integrationId: string): Promise<Integration> {
    const integration = await prisma.integration.findUnique({ where: { id: integrationId } });
    if (!integration)
      throw new AppError(404, 'INTEGRATION_NOT_FOUND', 'That integration does not exist');
    await requireManage(userId, integration);
    return integration;
  }

  async function markError(integration: Integration, error: unknown): Promise<AppError> {
    const appError = toIntegrationError(error);
    await prisma.integration.update({
      where: { id: integration.id },
      data: { status: 'ERROR', lastError: appError.message.slice(0, 500) },
    });
    return appError;
  }

  /**
   * Refresh the access token when the provider supports it. Returns the updated
   * row. This is also used by the sync worker, so it never trusts a client
   * supplied token.
   */
  async function refreshIntegration(integration: Integration): Promise<Integration> {
    if (integration.status === 'DISCONNECTED') {
      throw new AppError(
        409,
        'INTEGRATION_DISCONNECTED',
        'Reconnect the integration before refreshing it',
      );
    }
    if (!integration.refreshTokenCiphertext) {
      throw new AppError(
        400,
        'INTEGRATION_NO_REFRESH_TOKEN',
        'This integration has no refresh token',
      );
    }

    const refreshToken = decryptIntegrationToken(integration.refreshTokenCiphertext);
    const refreshed = await lifecycle.refresh(integration.provider, refreshToken);
    if (!refreshed) {
      throw new AppError(
        400,
        'INTEGRATION_REFRESH_UNSUPPORTED',
        'This provider does not expose a token refresh flow',
      );
    }

    return prisma.integration.update({
      where: { id: integration.id },
      data: {
        accessTokenCiphertext: encryptToken(refreshed.accessToken),
        ...(refreshed.refreshToken
          ? { refreshTokenCiphertext: encryptToken(refreshed.refreshToken) }
          : {}),
        tokenExpiresAt: refreshed.tokenExpiresAt ? new Date(refreshed.tokenExpiresAt) : null,
        status: 'ACTIVE',
        lastError: null,
        lastRefreshedAt: new Date(),
        needsReconnect: false,
      },
    });
  }

  return {
    async connect(
      input: Input & {
        provider: IntegrationProvider;
        workspaceId?: string | null;
        accessToken: string;
        refreshToken?: string | null;
        tokenExpiresAt?: string | null;
        scopes?: string[];
        externalUserId?: string | null;
        externalEmail?: string | null;
        config?: Record<string, unknown>;
      },
    ) {
      const workspaceId = input.workspaceId ?? null;
      const workspaceLevel = WORKSPACE_LEVEL_PROVIDERS.has(input.provider);

      if (workspaceLevel && !workspaceId) {
        throw new AppError(
          400,
          'WORKSPACE_REQUIRED',
          'This integration must be connected to a workspace',
        );
      }

      if (workspaceId) {
        // Workspace-level integrations require admin/manager permission; personal
        // integrations connected in a workspace context require membership.
        await requireWorkspaceAccess(prisma, {
          userId: input.userId,
          workspaceId,
          capability: workspaceLevel
            ? WorkspaceCapability.UpdateWorkspace
            : WorkspaceCapability.ViewWorkspace,
        });
      }

      const accessTokenCiphertext = encryptToken(input.accessToken);
      const refreshTokenCiphertext = input.refreshToken ? encryptToken(input.refreshToken) : null;
      const tokenData = {
        status: 'ACTIVE' as const,
        enabled: true,
        accessTokenCiphertext,
        refreshTokenCiphertext,
        tokenExpiresAt: input.tokenExpiresAt ? new Date(input.tokenExpiresAt) : null,
        scopes: input.scopes ?? [],
        externalUserId: input.externalUserId ?? null,
        externalEmail: input.externalEmail ?? null,
        ...(input.config ? { config: input.config as Prisma.InputJsonValue } : {}),
        lastError: null,
        revokedAt: null,
        needsReconnect: false,
      };

      const connectWorkspaceLevel = async (
        tx: Prisma.TransactionClient,
        wsId: string,
      ): Promise<Integration> => {
        const existing =
          (await tx.integration.findFirst({
            where: { provider: input.provider, workspaceId: wsId, userId: input.userId },
          })) ??
          (await tx.integration.findFirst({
            where: { provider: input.provider, workspaceId: wsId },
            orderBy: { createdAt: 'desc' },
          }));
        const row = existing
          ? await tx.integration.update({
              where: { id: existing.id },
              data: { ...tokenData, userId: input.userId, workspaceId: wsId },
            })
          : await tx.integration.create({
              data: {
                userId: input.userId,
                workspaceId: wsId,
                provider: input.provider,
                ...tokenData,
              },
            });
        // One active connection per workspace for workspace-level providers.
        await tx.integration.updateMany({
          where: {
            provider: input.provider,
            workspaceId: wsId,
            id: { not: row.id },
            status: 'ACTIVE',
          },
          data: { status: 'DISCONNECTED' },
        });
        return row;
      };

      const connectPersonal = async (tx: Prisma.TransactionClient): Promise<Integration> => {
        const existing = await tx.integration.findFirst({
          where: { userId: input.userId, provider: input.provider, workspaceId: null },
          orderBy: { createdAt: 'desc' },
        });
        return existing
          ? tx.integration.update({ where: { id: existing.id }, data: tokenData })
          : tx.integration.create({
              data: {
                userId: input.userId,
                workspaceId: null,
                provider: input.provider,
                ...tokenData,
              },
            });
      };

      const integration = await prisma.$transaction(async (tx) => {
        const created =
          workspaceLevel && workspaceId
            ? await connectWorkspaceLevel(tx, workspaceId)
            : !workspaceId
              ? await connectPersonal(tx)
              : await tx.integration.upsert({
                  where: {
                    userId_provider_workspaceId: {
                      userId: input.userId,
                      provider: input.provider,
                      workspaceId,
                    },
                  },
                  create: {
                    userId: input.userId,
                    workspaceId,
                    provider: input.provider,
                    ...tokenData,
                  },
                  update: { ...tokenData },
                });
        await recordAuditEvent(tx, {
          workspaceId,
          actorId: input.userId,
          action: 'integration.connected',
          targetType: 'Integration',
          targetId: created.id,
          metadata: { provider: input.provider, workspaceId },
        });
        return created;
      });

      return summary(integration);
    },

    async disconnect(input: Input & { integrationId: string }) {
      const integration = await prisma.integration.findUnique({
        where: { id: input.integrationId },
      });
      if (!integration)
        throw new AppError(404, 'INTEGRATION_NOT_FOUND', 'That integration does not exist');

      const workspaceLevel = isWorkspaceLevel(integration.provider, integration.workspaceId);
      if (workspaceLevel && integration.workspaceId) {
        // Any workspace admin/manager may disconnect.
        await requireWorkspaceAccess(prisma, {
          userId: input.userId,
          workspaceId: integration.workspaceId,
          capability: WorkspaceCapability.UpdateWorkspace,
        });
      } else if (integration.workspaceId) {
        await requireWorkspaceAccess(prisma, {
          userId: input.userId,
          workspaceId: integration.workspaceId,
          capability: WorkspaceCapability.UpdateWorkspace,
        });
      } else if (integration.userId !== input.userId) {
        throw new AppError(404, 'INTEGRATION_NOT_FOUND', 'That integration does not exist');
      }

      // Revocation is best effort. A provider outage or an already-revoked
      // token must not prevent the local record from being disconnected.
      let revocation: { revoked: boolean; detail?: string } = {
        revoked: false,
        detail: 'No access token was available for revocation',
      };
      try {
        const accessToken = decryptIntegrationToken(integration.accessTokenCiphertext);
        revocation = await lifecycle.revoke(integration.provider, accessToken);
      } catch (error) {
        logger.warn('integration_revocation_failed', {
          integrationId: integration.id,
          provider: integration.provider,
          error,
        });
      }

      await prisma.$transaction(async (tx) => {
        const revokedAt = revocation.revoked ? new Date() : null;
        if (workspaceLevel && integration.workspaceId) {
          await tx.integration.updateMany({
            where: { provider: integration.provider, workspaceId: integration.workspaceId },
            data: {
              status: 'DISCONNECTED',
              enabled: false,
              lastError: revocation.revoked ? null : (revocation.detail?.slice(0, 500) ?? null),
              ...(revokedAt ? { revokedAt } : {}),
              needsReconnect: false,
            },
          });
        } else {
          await tx.integration.update({
            where: { id: integration.id },
            data: {
              status: 'DISCONNECTED',
              enabled: false,
              lastError: revocation.revoked ? null : (revocation.detail?.slice(0, 500) ?? null),
              ...(revokedAt ? { revokedAt } : {}),
              needsReconnect: false,
            },
          });
        }
        if (integration.provider === 'SLACK' && integration.workspaceId) {
          const slackUserLink = (tx as unknown as { slackUserLink?: { deleteMany: (args: unknown) => Promise<unknown> } }).slackUserLink;
          if (slackUserLink?.deleteMany) {
            await slackUserLink.deleteMany({ where: { workspaceId: integration.workspaceId } });
          }
        }
        await recordAuditEvent(tx, {
          workspaceId: integration.workspaceId,
          actorId: input.userId,
          action: 'integration.disconnected',
          targetType: 'Integration',
          targetId: integration.id,
          metadata: {
            provider: integration.provider,
            providerRevoked: revocation.revoked,
            revocationDetail: revocation.detail ?? null,
          },
        });
      });

      return { ok: true, providerRevoked: revocation.revoked };
    },

    async list(input: Input & { workspaceId?: string }) {
      if (input.workspaceId) {
        await requireWorkspaceAccess(prisma, {
          userId: input.userId,
          workspaceId: input.workspaceId,
          capability: WorkspaceCapability.ViewWorkspace,
        });
      }

      const integrations = await prisma.integration.findMany({
        where: {
          status: { not: 'DISCONNECTED' },
          ...(input.workspaceId
            ? {
                OR: [
                  { workspaceId: input.workspaceId, userId: input.userId },
                  {
                    workspaceId: input.workspaceId,
                    provider: { in: Array.from(WORKSPACE_LEVEL_PROVIDERS) },
                  },
                  { workspaceId: null, userId: input.userId },
                ],
              }
            : { userId: input.userId }),
        },
        orderBy: [{ provider: 'asc' }, { createdAt: 'desc' }],
      });

      // One row per workspace-level provider+workspace (prefer ACTIVE).
      const bestWorkspaceLevel = new Map<string, (typeof integrations)[number]>();
      for (const i of integrations) {
        if (!WORKSPACE_LEVEL_PROVIDERS.has(i.provider) || !i.workspaceId) continue;
        const key = `${i.provider}:${i.workspaceId}`;
        const current = bestWorkspaceLevel.get(key);
        if (!current || (current.status !== 'ACTIVE' && i.status === 'ACTIVE'))
          bestWorkspaceLevel.set(key, i);
      }
      const visible = integrations.filter((i) => {
        if (!WORKSPACE_LEVEL_PROVIDERS.has(i.provider) || !i.workspaceId) return true;
        return bestWorkspaceLevel.get(`${i.provider}:${i.workspaceId}`) === i;
      });

      return visible.map(summary);
    },

    async refresh(input: Input & { integrationId: string }) {
      const integration = await findForCaller(input.userId, input.integrationId);
      try {
        const updated = await refreshIntegration(integration);
        await recordAuditEvent(prisma, {
          workspaceId: updated.workspaceId,
          actorId: input.userId,
          action: 'integration.refreshed',
          targetType: 'Integration',
          targetId: updated.id,
          metadata: { provider: updated.provider },
        });
        return summary(updated);
      } catch (error) {
        const appError = await markError(integration, error);
        await recordAuditEvent(prisma, {
          workspaceId: integration.workspaceId,
          actorId: input.userId,
          action: 'integration.refresh_failed',
          targetType: 'Integration',
          targetId: integration.id,
          metadata: { provider: integration.provider, error: appError.message.slice(0, 300) },
        });
        throw appError;
      }
    },

    async setEnabled(input: Input & { integrationId: string; enabled: boolean }) {
      const integration = await findForCaller(input.userId, input.integrationId);
      if (input.enabled && integration.status === 'DISCONNECTED') {
        throw new AppError(
          409,
          'INTEGRATION_DISCONNECTED',
          'Reconnect the integration before enabling it',
        );
      }
      if (input.enabled && integration.needsReconnect) {
        throw new AppError(
          409,
          'INTEGRATION_RECONNECT_REQUIRED',
          'Reconnect the integration before enabling it',
        );
      }
      const updated = await prisma.integration.update({
        where: { id: integration.id },
        data: { enabled: input.enabled },
      });
      await recordAuditEvent(prisma, {
        workspaceId: updated.workspaceId,
        actorId: input.userId,
        action: input.enabled ? 'integration.enabled' : 'integration.disabled',
        targetType: 'Integration',
        targetId: updated.id,
        metadata: { provider: updated.provider },
      });
      return summary(updated);
    },

    async updateConfig(input: Input & { integrationId: string; config: Record<string, unknown> }) {
      const integration = await findForCaller(input.userId, input.integrationId);

      // A picker id must be one the provider currently returns for *this*
      // connection. Validation happens before anything is persisted so a stale
      // or hand-crafted id can never be saved and silently break delivery.
      if (input.config.googleCalendarId !== undefined) {
        if (integration.provider !== 'GOOGLE_CALENDAR') {
          throw new AppError(
            400,
            'INTEGRATION_CONFIG_MISMATCH',
            'googleCalendarId is only valid for a Google Calendar connection',
          );
        }
        const calendarId =
          typeof input.config.googleCalendarId === 'string'
            ? input.config.googleCalendarId.trim()
            : '';
        if (!calendarId) {
          throw new AppError(
            400,
            'GOOGLE_CALENDAR_ID_REQUIRED',
            'Choose a Google calendar before saving',
          );
        }
        await picker.assertCalendarSelectable({ integration, calendarId });
      }

      if (input.config.slackChannelId !== undefined) {
        if (integration.provider !== 'SLACK') {
          throw new AppError(
            400,
            'INTEGRATION_CONFIG_MISMATCH',
            'slackChannelId is only valid for a Slack connection',
          );
        }
        const channelId =
          typeof input.config.slackChannelId === 'string'
            ? input.config.slackChannelId.trim()
            : '';
        if (!channelId) {
          throw new AppError(400, 'SLACK_CHANNEL_REQUIRED', 'Choose a Slack channel before saving');
        }
        await picker.assertChannelSelectable({ integration, channelId });
      }

      const current = (integration.config ?? {}) as Record<string, unknown>;
      const next = { ...current, ...input.config };
      const updated = await prisma.integration.update({
        where: { id: integration.id },
        data: { config: next as Prisma.InputJsonValue },
      });
      await recordAuditEvent(prisma, {
        workspaceId: updated.workspaceId,
        actorId: input.userId,
        action: 'integration.config_updated',
        targetType: 'Integration',
        targetId: updated.id,
        metadata: { provider: updated.provider },
      });
      return summary(updated);
    },

    async getStatus(input: Input & { integrationId: string }) {
      const integration = await findForCaller(input.userId, input.integrationId);
      const latestJob = await prisma.integrationSyncJob.findFirst({
        where: { integrationId: integration.id },
        orderBy: { createdAt: 'desc' },
      });
      return {
        integration: summary(integration),
        lastSyncAt: integration.lastSyncedAt?.toISOString() ?? null,
        lastError: integration.lastError,
        latestJob: latestJob ? jobSummary(latestJob) : null,
      };
    },

    /**
     * List the public Slack channels the connected bot can post to.
     *
     * Workspace-level connection: requires workspace update permission (via
     * `findForCaller`). The stored token is decrypted only for this call and
     * never returned. A revoked token immediately marks the integration as
     * needing reconnection so the UI can prompt instead of retrying.
     */
    async slackChannels(input: Input & { integrationId: string }) {
      const integration = await findForCaller(input.userId, input.integrationId);
      if (integration.provider !== 'SLACK') {
        throw new AppError(
          400,
          'INTEGRATION_NOT_SLACK',
          'Channel listing is only available for Slack integrations',
        );
      }
      if (integration.status === 'DISCONNECTED') {
        throw new AppError(
          409,
          'INTEGRATION_DISCONNECTED',
          'Reconnect Slack before listing channels',
        );
      }
      if (!integration.enabled) {
        throw new AppError(
          409,
          'INTEGRATION_DISABLED',
          'Enable the Slack integration before listing channels',
        );
      }
      if (integration.needsReconnect) {
        throw new AppError(
          409,
          'SLACK_RECONNECT_REQUIRED',
          'Reconnect Slack before listing channels',
        );
      }

      let accessToken: string;
      try {
        accessToken = decryptIntegrationToken(integration.accessTokenCiphertext);
      } catch {
        throw new AppError(
          409,
          'SLACK_TOKEN_UNREADABLE',
          'The stored Slack token cannot be read. Reconnect Slack.',
        );
      }

      const result = await slackNotifications.listChannels({ accessToken });
      if (!result.ok) {
        if (result.revoked) {
          const message = `SLACK_TOKEN_REVOKED: ${result.error}`;
          await prisma.integration.updateMany({
            where: { id: integration.id, needsReconnect: false },
            data: {
              status: 'ERROR',
              needsReconnect: true,
              lastError: message.slice(0, 500),
            },
          });
          throw new AppError(
            409,
            'SLACK_RECONNECT_REQUIRED',
            'Reconnect Slack before listing channels',
          );
        }
        if (result.retryAfterMs !== undefined) {
          throw new AppError(
            429,
            'SLACK_RATE_LIMITED',
            'Slack is rate limiting channel listing. Try again shortly.',
          );
        }
        throw new AppError(
          502,
          'SLACK_CHANNELS_UNAVAILABLE',
          'Slack did not return a channel list. Try again later.',
        );
      }

      return result.channels;
    },

    async enqueueSync(input: Input & { integrationId: string }) {
      const integration = await findForCaller(input.userId, input.integrationId);
      if (integration.status === 'DISCONNECTED') {
        throw new AppError(
          409,
          'INTEGRATION_DISCONNECTED',
          'Reconnect the integration before syncing it',
        );
      }
      if (!integration.enabled) {
        throw new AppError(409, 'INTEGRATION_DISABLED', 'Enable the integration before syncing it');
      }
      const job = await prisma.integrationSyncJob.create({
        data: { integrationId: integration.id },
      });
      await recordAuditEvent(prisma, {
        workspaceId: integration.workspaceId,
        actorId: input.userId,
        action: 'integration.sync_queued',
        targetType: 'IntegrationSyncJob',
        targetId: job.id,
        metadata: { integrationId: integration.id, provider: integration.provider },
      });
      return jobSummary(job);
    },

    async listSyncJobs(input: Input & { integrationId: string; limit?: number }) {
      const integration = await findForCaller(input.userId, input.integrationId);
      const jobs = await prisma.integrationSyncJob.findMany({
        where: { integrationId: integration.id },
        orderBy: { createdAt: 'desc' },
        take: Math.min(100, Math.max(1, input.limit ?? 25)),
      });
      return jobs.map(jobSummary);
    },

    async retrySyncJob(input: Input & { integrationId: string; jobId: string }) {
      const integration = await findForCaller(input.userId, input.integrationId);
      const job = await prisma.integrationSyncJob.findFirst({
        where: { id: input.jobId, integrationId: integration.id },
      });
      if (!job) throw new AppError(404, 'SYNC_JOB_NOT_FOUND', 'That sync job does not exist');
      if (job.status === 'RUNNING') {
        throw new AppError(409, 'SYNC_JOB_RUNNING', 'The sync job is already running');
      }
      const updated = await prisma.integrationSyncJob.update({
        where: { id: job.id },
        data: {
          status: 'PENDING',
          attempts: 0,
          lastError: null,
          startedAt: null,
          completedAt: null,
          nextAttemptAt: new Date(),
        },
      });
      await recordAuditEvent(prisma, {
        workspaceId: integration.workspaceId,
        actorId: input.userId,
        action: 'integration.sync_retried',
        targetType: 'IntegrationSyncJob',
        targetId: updated.id,
        metadata: { integrationId: integration.id },
      });
      return jobSummary(updated);
    },

    /**
     * Claim and process due sync jobs. The claim uses `FOR UPDATE SKIP LOCKED`,
     * so several API instances can run the worker safely. A provider failure
     * is retried with bounded exponential backoff and then recorded on both the
     * job and the integration.
     */
    async processSyncJobs(
      options: { limit?: number; now?: Date } = {},
    ): Promise<ProcessSyncJobsResult> {
      const now = options.now ?? new Date();
      const limit = options.limit ?? SYNC_BATCH_SIZE;

      await prisma.integrationSyncJob.updateMany({
        where: {
          status: 'RUNNING',
          startedAt: { lt: new Date(now.getTime() - STALE_SYNC_RUNNING_MS) },
        },
        data: {
          status: 'FAILED',
          completedAt: now,
          lastError: 'Sync did not finish before the stale-run timeout',
        },
      });

      const claimed = await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM "IntegrationSyncJob"
          WHERE "status" = 'PENDING' AND "nextAttemptAt" <= ${now}
          ORDER BY "nextAttemptAt" ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        `;
        const ids = rows.map((row) => row.id);
        if (ids.length === 0) return [];
        await tx.integrationSyncJob.updateMany({
          where: { id: { in: ids } },
          data: { status: 'RUNNING', startedAt: now },
        });
        return tx.integrationSyncJob.findMany({
          where: { id: { in: ids } },
          include: { integration: true },
        });
      });

      const result: ProcessSyncJobsResult = {
        claimed: claimed.length,
        succeeded: 0,
        retried: 0,
        failed: 0,
      };

      for (const job of claimed) {
        if (job.type === 'OUTBOUND_EVENT') {
          try {
            const outcome = await slackNotifications.processJob(job, now);
            if (outcome === 'succeeded') result.succeeded += 1;
            else if (outcome === 'retried') result.retried += 1;
            else result.failed += 1;
          } catch (error) {
            const message =
              error instanceof Error
                ? error.message.slice(0, 500)
                : 'The outbound notification failed';
            await prisma.integrationSyncJob.updateMany({
              where: { id: job.id, status: 'RUNNING' },
              data: {
                status: 'FAILED',
                completedAt: now,
                attempts: job.attempts + 1,
                lastError: message,
              },
            });
            result.failed += 1;
            logger.warn('integration_outbound_job_failed', { jobId: job.id, error: message });
          }
          continue;
        }

        const integration = job.integration;
        if (integration.status === 'DISCONNECTED' || !integration.enabled) {
          await prisma.integrationSyncJob.updateMany({
            where: { id: job.id, status: 'RUNNING' },
            data: {
              status: 'FAILED',
              completedAt: now,
              attempts: job.attempts + 1,
              lastError: 'The integration is disabled or disconnected',
            },
          });
          result.failed += 1;
          continue;
        }

        try {
          let current = integration;
          const expiresSoon =
            current.tokenExpiresAt !== null &&
            current.tokenExpiresAt.getTime() - now.getTime() <= REFRESH_WINDOW_MS;
          if (expiresSoon && current.refreshTokenCiphertext) {
            current = await refreshIntegration(current);
          }
          await prisma.integration.update({
            where: { id: current.id },
            data: { lastSyncedAt: now, status: 'ACTIVE', lastError: null },
          });
          await prisma.integrationSyncJob.updateMany({
            where: { id: job.id, status: 'RUNNING' },
            data: {
              status: 'SUCCEEDED',
              completedAt: now,
              attempts: job.attempts + 1,
              lastError: null,
            },
          });
          result.succeeded += 1;
        } catch (error) {
          const attempts = job.attempts + 1;
          const message = error instanceof Error ? error.message.slice(0, 500) : 'The sync failed';
          if (attempts >= Math.max(1, job.maxRetries)) {
            await prisma.integrationSyncJob.updateMany({
              where: { id: job.id, status: 'RUNNING' },
              data: { status: 'FAILED', completedAt: now, attempts, lastError: message },
            });
            await prisma.integration.update({
              where: { id: integration.id },
              data: { status: 'ERROR', lastError: message },
            });
            result.failed += 1;
          } else {
            await prisma.integrationSyncJob.updateMany({
              where: { id: job.id, status: 'RUNNING' },
              data: {
                status: 'PENDING',
                attempts,
                lastError: message,
                nextAttemptAt: new Date(now.getTime() + backoffFor(attempts)),
              },
            });
            result.retried += 1;
          }
          logger.warn('integration_sync_failed', {
            integrationId: integration.id,
            jobId: job.id,
            attempts,
            error: message,
          });
        }
      }

      return result;
    },

    /** Per-workspace Slack notification settings (channel, on/off). Needs workspace update permission. */
    async updateSlackSettings(
      input: Input & {
        workspaceId: string;
        slackChannelId?: string;
        slackChannelName?: string | null;
        notificationsEnabled?: boolean;
      },
    ) {
      await requireWorkspaceAccess(prisma, {
        userId: input.userId,
        workspaceId: input.workspaceId,
        capability: WorkspaceCapability.UpdateWorkspace,
      });

      const integration = await prisma.integration.findFirst({
        where: {
          workspaceId: input.workspaceId,
          provider: 'SLACK',
          status: 'ACTIVE',
          enabled: true,
        },
        orderBy: { createdAt: 'desc' },
      });
      if (!integration) {
        throw new AppError(
          404,
          'SLACK_NOT_CONNECTED',
          'Connect Slack to this workspace before configuring notifications',
        );
      }

      const current = (integration.config ?? {}) as Record<string, unknown>;
      const next: Record<string, unknown> = { ...current };
      if (input.slackChannelId !== undefined) next.slackChannelId = input.slackChannelId.trim();
      if (input.slackChannelName !== undefined) next.slackChannelName = input.slackChannelName;
      if (input.notificationsEnabled !== undefined)
        next.notificationsEnabled = input.notificationsEnabled;
      if (
        next.notificationsEnabled !== false &&
        !slackChannelFromConfig(next as Prisma.JsonValue)
      ) {
        throw new AppError(
          400,
          'SLACK_CHANNEL_REQUIRED',
          'Choose a Slack channel before enabling notifications',
        );
      }

      // Validate a newly chosen channel against the provider before saving it.
      if (input.slackChannelId !== undefined) {
        const channelId = input.slackChannelId.trim();
        if (channelId) {
          await picker.assertChannelSelectable({ integration, channelId });
        }
      }

      const updated = await prisma.integration.update({
        where: { id: integration.id },
        data: { config: next as Prisma.InputJsonValue },
      });
      await recordAuditEvent(prisma, {
        workspaceId: input.workspaceId,
        actorId: input.userId,
        action: 'integration.slack_settings_updated',
        targetType: 'Integration',
        targetId: updated.id,
        metadata: {
          provider: 'SLACK',
          notificationsEnabled: next.notificationsEnabled ?? true,
          channelConfigured: Boolean(slackChannelFromConfig(next as Prisma.JsonValue)),
        },
      });
      return summary(updated);
    },

    /** Enqueue a Slack notification for a workspace event. Needs workspace update permission. */
    async enqueueSlackNotification(
      input: Input & {
        workspaceId: string;
        kind: SlackNotificationKind;
        dedupeKey: string;
        text: string;
        metadata?: Record<string, unknown>;
      },
    ): Promise<EnqueueSlackNotificationResult> {
      await requireWorkspaceAccess(prisma, {
        userId: input.userId,
        workspaceId: input.workspaceId,
        capability: WorkspaceCapability.UpdateWorkspace,
      });
      return slackNotifications.enqueue(input);
    },
  };
}

export type IntegrationService = ReturnType<typeof createIntegrationService>;
