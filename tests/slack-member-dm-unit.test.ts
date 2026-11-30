import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type { PrismaClient } from '@prisma/client';
import { Logger } from '../src/utils/logger';
import { createSlackNotificationService } from '../src/modules/integrations/slack-notifications';
import { encryptIntegrationToken } from '../src/modules/integrations/token-crypto';

function silentLogger(): Logger {
  return new Logger('error', {}, () => undefined);
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

type FakeOptions = {
  integration?: { id: string; config: Record<string, unknown> } | null;
  links?: Array<{ userId: string; slackUserId: string }>;
  memberships?: Array<{ userId: string }>;
  prefs?: Array<{ userId: string; slackEnabled: boolean }>;
  onCreate?: (data: Record<string, unknown>) => void;
  createError?: unknown;
};

function fakePrisma(options: FakeOptions = {}): PrismaClient {
  return {
    integration: {
      findFirst: async () => options.integration ?? null,
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
    slackUserLink: {
      findMany: async () => options.links ?? [],
      updateMany: async () => ({ count: 1 }),
    },
    workspaceMembership: {
      findMany: async () => (options.memberships ?? (options.links ?? []).map((l) => ({ userId: l.userId }))),
    },
    notificationPreference: {
      findMany: async () => options.prefs ?? [],
    },
    integrationSyncJob: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (options.createError) throw options.createError;
        options.onCreate?.(data);
        return { id: `job-${Math.random()}` };
      },
      updateMany: async () => ({ count: 1 }),
    },
  } as unknown as PrismaClient;
}

const baseInput = {
  workspaceId: 'ws-1',
  projectId: 'project-1',
  taskId: 'task-1',
  taskKey: 'OPS-1',
  taskTitle: 'Fix thing',
  status: 'ASSIGNED',
  assigneeId: 'user-1',
  assignedAt: '2026-11-17T09:00:00.000Z',
};

describe('Slack member DM delivery', () => {
  test('DM is enqueued only with a link plus preference on', async () => {
    const created: Array<Record<string, unknown>> = [];
    const service = createSlackNotificationService({
      prisma: fakePrisma({
        integration: { id: 'int-1', config: { slackChannelId: 'C123' } },
        links: [
          { userId: 'user-1', slackUserId: 'U1' },
          { userId: 'user-2', slackUserId: 'U2' },
        ],
        memberships: [{ userId: 'user-1' }, { userId: 'user-2' }],
        prefs: [
          { userId: 'user-1', slackEnabled: true },
          { userId: 'user-2', slackEnabled: false },
        ],
        onCreate: (d: Record<string, unknown>) => created.push(d),
      }),
      logger: silentLogger(),
    });

    await service.enqueueTaskAssigned(baseInput);

    const dmJobs = created.filter((j) => (j.payload as Record<string, unknown>)?.delivery === 'dm');
    assert.equal(dmJobs.length, 1);
    assert.equal((dmJobs[0]!.payload as Record<string, unknown>).userId, 'user-1');
    assert.equal((dmJobs[0]!.payload as Record<string, unknown>).slackUserId, 'U1');
  });

  test('dedupe key stable and per-user', async () => {
    const created: Array<Record<string, unknown>> = [];
    const service = createSlackNotificationService({
      prisma: fakePrisma({
        integration: { id: 'int-1', config: { slackChannelId: 'C123' } },
        links: [{ userId: 'user-1', slackUserId: 'U1' }],
        onCreate: (d: Record<string, unknown>) => created.push(d),
      }),
      logger: silentLogger(),
    });

    await service.enqueueTaskAssigned(baseInput);
    await service.enqueueTaskAssigned(baseInput);

    const dmJobs = created.filter((j) => (j.payload as Record<string, unknown>)?.delivery === 'dm');
    assert.equal(dmJobs.length, 2); // fake prisma doesn't enforce unique; key should be same
    assert.equal(dmJobs[0]!.dedupeKey, dmJobs[1]!.dedupeKey);
    assert.equal(dmJobs[0]!.dedupeKey, 'task.assigned:task-1:user-1:2026-11-17T09:00:00.000Z:dm:user-1');
  });

  test('revoked token on DM marks link revoked and stops retries', async () => {
    process.env.INTEGRATION_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64url');
    const updates: unknown[] = [];
    const service = createSlackNotificationService({
      prisma: {
        integrationSyncJob: {
          updateMany: async (args: unknown) => { updates.push(args); return { count: 1 }; },
        },
        integration: {
          updateMany: async () => ({ count: 1 }),
          update: async () => ({}),
        },
        slackUserLink: {
          updateMany: async (args: unknown) => { updates.push({ slackUserLink: args }); return { count: 1 }; },
        },
        workspaceMembership: { findMany: async () => [] },
      } as unknown as PrismaClient,
      logger: silentLogger(),
      fetchImpl: (async () => jsonResponse({ ok: false, error: 'token_revoked' })) as unknown as typeof fetch,
    });

    const outcome = await service.processJob({
      id: 'job-1',
      integrationId: 'int-1',
      type: 'OUTBOUND_EVENT',
      dedupeKey: 'k:dm:user-1',
      payload: { kind: 'TASK_ASSIGNED', text: 'hello', metadata: {}, delivery: 'dm', slackUserId: 'U1', userId: 'user-1' },
      status: 'RUNNING',
      attempts: 0,
      maxRetries: 5,
      lastError: null,
      nextAttemptAt: new Date(),
      startedAt: new Date(),
      completedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      integration: {
        id: 'int-1', workspaceId: 'ws-1', provider: 'SLACK', status: 'ACTIVE', enabled: true,
        accessTokenCiphertext: encryptIntegrationToken('xoxb-test-token'), config: {}, needsReconnect: false,
      } as unknown,
    } as unknown as Parameters<typeof service.processJob>[0], new Date());

    assert.equal(outcome, 'revoked');
    assert.ok(updates.some((u) => (u as { slackUserLink?: { data?: { revokedAt?: unknown } } }).slackUserLink?.data?.revokedAt));
  });

  test('no token or secret-like value in enqueue result', async () => {
    const created: Array<Record<string, unknown>> = [];
    const service = createSlackNotificationService({
      prisma: fakePrisma({
        integration: { id: 'int-1', config: { slackChannelId: 'C123' } },
        links: [{ userId: 'user-1', slackUserId: 'U1' }],
        onCreate: (d: Record<string, unknown>) => created.push(d),
      }),
      logger: silentLogger(),
    });
    const result = await service.enqueueTaskAssigned(baseInput);
    const raw = JSON.stringify(result);
    assert.ok(!raw.includes('xoxb-'));
    assert.ok(!raw.includes('xoxp-'));
    assert.ok(!raw.includes('accessToken'));
  });
});
