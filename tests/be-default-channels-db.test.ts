/**
 * BE Default Channels DB Tests
 *
 * Covers all acceptance criteria from the be-default-channels feature:
 *  1. New workspace has #announcement (MANAGERS_ONLY) and #general (ALL_MEMBERS); owner is member of both.
 *  2. addMember adds user to both system channels.
 *  3. invitation.accept (simulated via service layer) adds user to both system channels.
 *  4. join-request.approve via API adds user to both system channels.
 *  5. removeMember drops channel memberships.
 *  6. Backfill (ensureDefaultChannels) is idempotent.
 *  7. Member gets 403 posting to #announcement; owner/PM succeed.
 *  8. All members can post in #general.
 *  9. System channels reject rename, delete, archive, self-leave (each with correct error code).
 * 10. SELECTED channel is hidden from non-members.
 * 11. Duplicate-safe upsert under concurrent joins.
 * 12. channel.get / channel.list responses include systemKey, isSystem, canPost, postPolicy.
 */

import assert from 'node:assert/strict';
import test, { after, before, describe } from 'node:test';
import { createApp } from '../src/app';
import { connectRedis, disconnectRedis } from '../src/db/redis';
import { connectTestDatabase, resolveTestDatabaseUrl } from './helpers/test-database';
import { loadTestConfig } from './helpers/test-config';
import { CookieJar, jsonRequest, startServer, type RunningServer } from './helpers/test-server';
import { ensureDefaultChannels, ensureSystemChannelMembership } from '../src/modules/channels/default-channels';
import type { PrismaClient } from '@prisma/client';

const DB_FLAG = 'RUN_BE_DEFAULT_CHANNELS_DB_TESTS';
const databaseUrl = resolveTestDatabaseUrl(DB_FLAG);

if (!databaseUrl) {
  describe('BE default channels tests', () =>
    test('skipped — set RUN_BE_DEFAULT_CHANNELS_DB_TESTS=true to run', () => {}));
} else {
  runTests(databaseUrl);
}

interface TestUser {
  id: string;
  email: string;
  token: string;
  jar: CookieJar;
}

function runTests(rawDbUrl: string): void {
  let server: RunningServer;
  let baseUrl: string;
  let prisma: PrismaClient;
  const tag = `${process.pid}-${Date.now()}`;

  // Shared users registered once in before() and reused across all tests.
  let owner: TestUser;
  let member: TestUser;
  let outsider: TestUser;

  // ---- helpers ----

  async function register(name: string, suffix: string): Promise<TestUser> {
    const email = `bdc-${suffix}-${tag}@test.example`;
    const password = 'TestPass123!';
    const jar = new CookieJar();
    await jsonRequest(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: JSON.stringify({ name, email, password }),
      jar,
    });
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    await prisma.user.update({
      where: { id: user.id },
      data: { status: 'ACTIVE', emailVerifiedAt: new Date() },
    });
    await prisma.authToken.updateMany({
      where: { userId: user.id, purpose: 'EMAIL_VERIFICATION', usedAt: null },
      data: { usedAt: new Date() },
    });
    const loginRes = await jsonRequest<{ accessToken: string }>(
      `${baseUrl}/api/v1/auth/login`,
      { method: 'POST', body: JSON.stringify({ email, password }), jar },
    );
    const token = (loginRes.body.data as { accessToken: string })?.accessToken ?? '';
    return { id: user.id, email, token, jar };
  }

  function authHeaders(u: TestUser) {
    return {
      Authorization: `Bearer ${u.token}`,
      'x-csrf-token': u.jar.get('nexus_csrf') ?? '',
    };
  }

  async function createWorkspace(owner: TestUser, suffix: string) {
    const res = await jsonRequest<{ id: string }>(
      `${baseUrl}/api/v1/workspaces`,
      {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ name: `BDC WS ${suffix}`, type: 'COMPANY', visibility: 'PUBLIC' }),
        jar: owner.jar,
      },
    );
    assert.equal(res.status, 201, `create workspace: ${JSON.stringify(res.body.error)}`);
    return res.body.data!.id;
  }

  async function getSystemChannels(workspaceId: string) {
    return prisma.channel.findMany({
      where: { workspaceId, isSystem: true, deletedAt: null },
      orderBy: { name: 'asc' },
    });
  }

  // ---- setup ----

  before(async () => {
    const db = await connectTestDatabase(rawDbUrl);
    const { getPrismaClient } = await import('../src/db/prisma');
    prisma = getPrismaClient(db.url);
    const config = loadTestConfig({
      RATE_LIMIT_NAMESPACE: `bdc-${tag}`,
      RATE_LIMIT_MAX: '100000',
      AUTH_REGISTER_RATE_LIMIT_MAX: '1000',
    });
    await connectRedis(config);
    server = await startServer(createApp({ config }));
    baseUrl = server.baseUrl;

    // Register shared users once so describe-block concurrency does not race on login.
    owner = await register('BDC Owner', 'owner');
    member = await register('BDC Member', 'member');
    outsider = await register('BDC Outsider', 'outsider');
  });

  after(async () => {
    await server.close();
    await disconnectRedis();
    await prisma.$disconnect();
  });

  // ----------------------------------------------------------------
  // Test 1: New workspace has both system channels; owner is member
  // ----------------------------------------------------------------
  describe('1. new workspace creates system channels', { concurrency: false }, () => {
    test('owner has #announcement and #general after workspace creation', async () => {
      const wsId = await createWorkspace(owner, '1');

      const channels = await getSystemChannels(wsId);
      assert.equal(channels.length, 2, 'expected exactly 2 system channels');

      const ann = channels.find((c) => c.systemKey === 'ANNOUNCEMENT');
      const gen = channels.find((c) => c.systemKey === 'GENERAL');

      assert.ok(ann, 'ANNOUNCEMENT channel missing');
      assert.ok(gen, 'GENERAL channel missing');
      assert.equal(ann!.postPolicy, 'MANAGERS_ONLY');
      assert.equal(gen!.postPolicy, 'ALL_MEMBERS');
      assert.equal(ann!.isDefault, true);
      assert.equal(ann!.isSystem, true);
      assert.equal(gen!.isDefault, true);
      assert.equal(gen!.isSystem, true);

      for (const ch of [ann!, gen!]) {
        const m = await prisma.channelMembership.findUnique({
          where: { channelId_userId: { channelId: ch.id, userId: owner.id } },
        });
        assert.ok(m, `owner should be member of ${ch.systemKey}`);
      }
    });
  });

  // ----------------------------------------------------------------
  // Test 2: addMember via workspace service
  // ----------------------------------------------------------------
  describe('2. addMember adds user to system channels', { concurrency: false }, () => {
    test('directly added member joins both system channels', async () => {
      const wsId = await createWorkspace(owner, '2');

      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      const channels = await getSystemChannels(wsId);
      for (const ch of channels) {
        const m = await prisma.channelMembership.findUnique({
          where: { channelId_userId: { channelId: ch.id, userId: member.id } },
        });
        assert.ok(m, `member should be in ${ch.systemKey} after addMember`);
      }
    });
  });

  // ----------------------------------------------------------------
  // Test 3: ensureSystemChannelMembership (service-layer test of invitation path)
  // ----------------------------------------------------------------
  describe('3. invitation accept path adds user to system channels', { concurrency: false }, () => {
    test('ensureSystemChannelMembership adds user to both system channels', async () => {
      const wsId = await createWorkspace(owner, '3');
      const channels = await getSystemChannels(wsId);

      // Simulate what invitation.service.ts accept() does inside its transaction:
      // create workspace membership then call ensureSystemChannelMembership.
      await prisma.$transaction(async (tx) => {
        await tx.workspaceMembership.upsert({
          where: { workspaceId_userId: { workspaceId: wsId, userId: outsider.id } },
          create: { workspaceId: wsId, userId: outsider.id, role: 'MEMBER', status: 'ACTIVE' },
          update: { status: 'ACTIVE' },
        });
        await ensureSystemChannelMembership(tx, wsId, outsider.id);
      });

      for (const ch of channels) {
        const m = await prisma.channelMembership.findUnique({
          where: { channelId_userId: { channelId: ch.id, userId: outsider.id } },
        });
        assert.ok(m, `outsider should be in ${ch.systemKey} after simulated accept`);
      }

      // Cleanup: remove outsider from workspace so later tests are clean
      await prisma.workspaceMembership.deleteMany({
        where: { workspaceId: wsId, userId: outsider.id },
      });
    });
  });

  // ----------------------------------------------------------------
  // Test 4: join-request.approve adds user to system channels
  // ----------------------------------------------------------------
  describe('4. join-request.approve via API', { concurrency: false }, () => {
    test('approved join request adds user to system channels', async () => {
      const wsId = await createWorkspace(owner, '4');

      const jrRes = await jsonRequest<{ id: string }>(
        `${baseUrl}/api/v1/workspaces/${wsId}/join-requests`,
        {
          method: 'POST',
          headers: authHeaders(outsider),
          body: JSON.stringify({}),
          jar: outsider.jar,
        },
      );
      assert.equal(jrRes.status, 201, `create join request: ${JSON.stringify(jrRes.body.error)}`);
      const jrId = jrRes.body.data!.id;

      const approveRes = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/join-requests/${jrId}/approve`,
        {
          method: 'POST',
          headers: authHeaders(owner),
          body: JSON.stringify({ role: 'MEMBER' }),
          jar: owner.jar,
        },
      );
      assert.equal(approveRes.status, 200, `approve join request: ${JSON.stringify(approveRes.body.error)}`);

      const channels = await getSystemChannels(wsId);
      for (const ch of channels) {
        const m = await prisma.channelMembership.findUnique({
          where: { channelId_userId: { channelId: ch.id, userId: outsider.id } },
        });
        assert.ok(m, `applicant should be in ${ch.systemKey} after approval`);
      }
    });
  });

  // ----------------------------------------------------------------
  // Test 5: removeMember drops channel memberships
  // ----------------------------------------------------------------
  describe('5. removeMember drops channel memberships', { concurrency: false }, () => {
    test('removed workspace member loses channel memberships', async () => {
      const wsId = await createWorkspace(owner, '5');

      // Add member
      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      const channels = await getSystemChannels(wsId);
      for (const ch of channels) {
        const m = await prisma.channelMembership.findUnique({
          where: { channelId_userId: { channelId: ch.id, userId: member.id } },
        });
        assert.ok(m, `member should be in ${ch.systemKey}`);
      }

      // Remove member
      const removeRes = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/members/${member.id}`,
        { method: 'DELETE', headers: authHeaders(owner), jar: owner.jar },
      );
      assert.equal(removeRes.status, 200, `remove member: ${JSON.stringify(removeRes.body.error)}`);

      for (const ch of channels) {
        const m = await prisma.channelMembership.findUnique({
          where: { channelId_userId: { channelId: ch.id, userId: member.id } },
        });
        assert.equal(m, null, `member should NOT be in ${ch.systemKey} after removal`);
      }
    });
  });

  // ----------------------------------------------------------------
  // Test 6: Backfill (ensureDefaultChannels) is idempotent
  // ----------------------------------------------------------------
  describe('6. ensureDefaultChannels is idempotent', { concurrency: false }, () => {
    test('running ensureDefaultChannels twice does not duplicate channels', async () => {
      const wsId = await createWorkspace(owner, '6');
      const before = await getSystemChannels(wsId);
      assert.equal(before.length, 2, 'should have 2 system channels');

      await prisma.$transaction((tx) => ensureDefaultChannels(tx, wsId, owner.id));

      const after = await getSystemChannels(wsId);
      assert.equal(after.length, 2, 'idempotent: still 2 system channels');
      const beforeIds = new Set(before.map((c) => c.id));
      for (const ch of after) {
        assert.ok(beforeIds.has(ch.id), `channel id should be stable: ${ch.id}`);
      }
    });

    test('ensureSystemChannelMembership is idempotent', async () => {
      const wsId = await createWorkspace(owner, '6b');

      await prisma.$transaction((tx) => ensureSystemChannelMembership(tx, wsId, owner.id));
      await prisma.$transaction((tx) => ensureSystemChannelMembership(tx, wsId, owner.id));

      const channels = await getSystemChannels(wsId);
      for (const ch of channels) {
        const memberships = await prisma.channelMembership.findMany({
          where: { channelId: ch.id, userId: owner.id },
        });
        assert.equal(memberships.length, 1, `exactly one membership in ${ch.systemKey}`);
      }
    });
  });

  // ----------------------------------------------------------------
  // Test 7: Member gets 403 posting to #announcement
  // ----------------------------------------------------------------
  describe('7. postPolicy enforcement on #announcement', { concurrency: false }, () => {
    test('member cannot post to MANAGERS_ONLY channel', async () => {
      const wsId = await createWorkspace(owner, '7');

      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      const channels = await getSystemChannels(wsId);
      const ann = channels.find((c) => c.systemKey === 'ANNOUNCEMENT')!;

      const memberPost = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${ann.id}/messages`,
        {
          method: 'POST',
          headers: authHeaders(member),
          body: JSON.stringify({ body: 'Hello from member!' }),
          jar: member.jar,
        },
      );
      assert.equal(memberPost.status, 403, `member should be blocked: ${JSON.stringify(memberPost.body.error)}`);
    });

    test('owner can post to MANAGERS_ONLY channel', async () => {
      const wsId = await createWorkspace(owner, '7b');

      const channels = await getSystemChannels(wsId);
      const ann = channels.find((c) => c.systemKey === 'ANNOUNCEMENT')!;

      const ownerPost = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${ann.id}/messages`,
        {
          method: 'POST',
          headers: authHeaders(owner),
          body: JSON.stringify({ body: 'Important announcement!' }),
          jar: owner.jar,
        },
      );
      assert.equal(ownerPost.status, 201, `owner should be able to post: ${JSON.stringify(ownerPost.body.error)}`);
    });
  });

  // ----------------------------------------------------------------
  // Test 8: All members can post in #general
  // ----------------------------------------------------------------
  describe('8. all members can post in #general', { concurrency: false }, () => {
    test('member can post to ALL_MEMBERS channel', async () => {
      const wsId = await createWorkspace(owner, '8');

      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      const channels = await getSystemChannels(wsId);
      const gen = channels.find((c) => c.systemKey === 'GENERAL')!;

      const memberPost = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${gen.id}/messages`,
        {
          method: 'POST',
          headers: authHeaders(member),
          body: JSON.stringify({ body: 'Hey everyone!' }),
          jar: member.jar,
        },
      );
      assert.equal(memberPost.status, 201, `member should post in general: ${JSON.stringify(memberPost.body.error)}`);
    });
  });

  // ----------------------------------------------------------------
  // Test 9: System channels reject rename, delete, archive, and self-leave
  // ----------------------------------------------------------------
  describe('9. system channels are protected from all mutating operations', { concurrency: false }, () => {
    test('owner cannot rename a system channel (DEFAULT_CHANNEL_PROTECTED)', async () => {
      const wsId = await createWorkspace(owner, '9');
      const channels = await getSystemChannels(wsId);
      const ann = channels.find((c) => c.systemKey === 'ANNOUNCEMENT')!;

      const renameRes = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${ann.id}`,
        {
          method: 'PATCH',
          headers: authHeaders(owner),
          body: JSON.stringify({ name: 'hacked-name' }),
          jar: owner.jar,
        },
      );
      assert.equal(renameRes.status, 403, `should block rename: ${JSON.stringify(renameRes.body.error)}`);
      assert.equal(renameRes.body.error?.code, 'DEFAULT_CHANNEL_PROTECTED');
    });

    test('owner cannot delete a system channel (DEFAULT_CHANNEL_PROTECTED)', async () => {
      const wsId = await createWorkspace(owner, '9b');
      const channels = await getSystemChannels(wsId);
      const gen = channels.find((c) => c.systemKey === 'GENERAL')!;

      const deleteRes = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${gen.id}`,
        {
          method: 'DELETE',
          headers: authHeaders(owner),
          jar: owner.jar,
        },
      );
      assert.equal(deleteRes.status, 403, `should block delete: ${JSON.stringify(deleteRes.body.error)}`);
      assert.equal(deleteRes.body.error?.code, 'DEFAULT_CHANNEL_PROTECTED');
    });

    test('owner cannot archive a system channel (DEFAULT_CHANNEL_PROTECTED)', async () => {
      const wsId = await createWorkspace(owner, '9c');
      const channels = await getSystemChannels(wsId);
      const ann = channels.find((c) => c.systemKey === 'ANNOUNCEMENT')!;

      const archiveRes = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${ann.id}/archive`,
        {
          method: 'POST',
          headers: authHeaders(owner),
          jar: owner.jar,
        },
      );
      assert.equal(archiveRes.status, 403, `should block archive: ${JSON.stringify(archiveRes.body.error)}`);
      assert.equal(archiveRes.body.error?.code, 'DEFAULT_CHANNEL_PROTECTED');
    });

    test('member cannot leave (self-remove from) a system channel (SYSTEM_CHANNEL_PROTECTED)', async () => {
      const wsId = await createWorkspace(owner, '9d');
      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      const channels = await getSystemChannels(wsId);
      const gen = channels.find((c) => c.systemKey === 'GENERAL')!;

      const leaveRes = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${gen.id}/members/${member.id}`,
        {
          method: 'DELETE',
          headers: authHeaders(member),
          jar: member.jar,
        },
      );
      assert.equal(leaveRes.status, 403, `member self-leave should be blocked: ${JSON.stringify(leaveRes.body.error)}`);
      assert.equal(leaveRes.body.error?.code, 'SYSTEM_CHANNEL_PROTECTED');
    });

    test('owner cannot remove a member from a system channel (SYSTEM_CHANNEL_PROTECTED or PRIVATE_CHANNEL_REQUIRED)', async () => {
      const wsId = await createWorkspace(owner, '9e');
      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      const channels = await getSystemChannels(wsId);
      const gen = channels.find((c) => c.systemKey === 'GENERAL')!;

      // System channels are PUBLIC workspace channels, so RemoveMember should be blocked
      // by PRIVATE_CHANNEL_REQUIRED (not PRIVATE or SELECTED).
      const removeRes = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${gen.id}/members/${member.id}`,
        {
          method: 'DELETE',
          headers: authHeaders(owner),
          jar: owner.jar,
        },
      );
      assert.equal(removeRes.status, 400, `owner remove-member on system channel should be blocked: ${JSON.stringify(removeRes.body.error)}`);
      assert.equal(removeRes.body.error?.code, 'PRIVATE_CHANNEL_REQUIRED');
    });
  });

  // ----------------------------------------------------------------
  // Test 10: SELECTED channel is hidden from non-members
  // ----------------------------------------------------------------
  describe('10. SELECTED visibility channel hidden from non-members', { concurrency: false }, () => {
    test('non-member cannot view a SELECTED channel', async () => {
      const wsId = await createWorkspace(owner, '10');

      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      const createRes = await jsonRequest<{ id: string }>(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels`,
        {
          method: 'POST',
          headers: authHeaders(owner),
          body: JSON.stringify({ type: 'WORKSPACE', name: `selected-${tag}`, visibility: 'SELECTED' }),
          jar: owner.jar,
        },
      );
      assert.equal(createRes.status, 201, `create SELECTED: ${JSON.stringify(createRes.body.error)}`);
      const selectedChannelId = createRes.body.data!.id;

      const viewRes = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${selectedChannelId}`,
        {
          method: 'GET',
          headers: authHeaders(member),
          jar: member.jar,
        },
      );
      assert.equal(viewRes.status, 404, `non-member should get 404: ${JSON.stringify(viewRes.body)}`);
    });

    test('SELECTED channel appears in list only for owner/admin', async () => {
      const wsId = await createWorkspace(owner, '10b');

      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      const createRes = await jsonRequest<{ id: string }>(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels`,
        {
          method: 'POST',
          headers: authHeaders(owner),
          body: JSON.stringify({ type: 'WORKSPACE', name: `sel-list-${tag}`, visibility: 'SELECTED' }),
          jar: owner.jar,
        },
      );
      const selectedChannelId = createRes.body.data!.id;

      // Owner (manager) sees SELECTED channel
      const ownerList = await jsonRequest<{ items: Array<{ id: string }> }>(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels`,
        { method: 'GET', headers: authHeaders(owner), jar: owner.jar },
      );
      const ownerHas = ownerList.body.data!.items.some((c) => c.id === selectedChannelId);
      assert.ok(ownerHas, 'owner should see the SELECTED channel');

      // Member (not in SELECTED channel) should NOT see it
      const memberList = await jsonRequest<{ items: Array<{ id: string }> }>(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels`,
        { method: 'GET', headers: authHeaders(member), jar: member.jar },
      );
      const memberHas = memberList.body.data!.items.some((c) => c.id === selectedChannelId);
      assert.equal(memberHas, false, 'non-member should NOT see the SELECTED channel');
    });
  });

  // ----------------------------------------------------------------
  // Test 11: Duplicates impossible under concurrent joins (upsert)
  // ----------------------------------------------------------------
  describe('11. concurrent upserts produce only one membership', { concurrency: false }, () => {
    test('running ensureSystemChannelMembership concurrently is safe', async () => {
      const wsId = await createWorkspace(owner, '11');

      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      await Promise.all([
        prisma.$transaction((tx) => ensureSystemChannelMembership(tx, wsId, member.id)),
        prisma.$transaction((tx) => ensureSystemChannelMembership(tx, wsId, member.id)),
      ]);

      const channels = await getSystemChannels(wsId);
      for (const ch of channels) {
        const memberships = await prisma.channelMembership.findMany({
          where: { channelId: ch.id, userId: member.id },
        });
        assert.equal(memberships.length, 1, `exactly one membership in ${ch.systemKey}`);
      }
    });
  });

  // ----------------------------------------------------------------
  // Test 12: channel.get response includes systemKey, isSystem, canPost, postPolicy
  // ----------------------------------------------------------------
  describe('12. channel.get and channel.list include new fields', { concurrency: false }, () => {
    test('channel.get includes systemKey, isSystem, postPolicy, canPost, visibility', async () => {
      const wsId = await createWorkspace(owner, '12');

      await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/members`, {
        method: 'POST',
        headers: authHeaders(owner),
        body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
        jar: owner.jar,
      });

      const channels = await getSystemChannels(wsId);
      const ann = channels.find((c) => c.systemKey === 'ANNOUNCEMENT')!;

      // Owner canPost=true
      const ownerGet = await jsonRequest<{
        id: string; systemKey: string | null; isSystem: boolean; postPolicy: string; canPost: boolean; visibility: string;
      }>(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${ann.id}`,
        { method: 'GET', headers: authHeaders(owner), jar: owner.jar },
      );
      assert.equal(ownerGet.status, 200);
      const ownerData = ownerGet.body.data!;
      assert.equal(ownerData.systemKey, 'ANNOUNCEMENT');
      assert.equal(ownerData.isSystem, true);
      assert.equal(ownerData.postPolicy, 'MANAGERS_ONLY');
      assert.equal(ownerData.canPost, true, 'owner canPost should be true');
      assert.equal(ownerData.visibility, 'PUBLIC');

      // Member canPost=false
      const memberGet = await jsonRequest<{
        id: string; systemKey: string | null; isSystem: boolean; postPolicy: string; canPost: boolean;
      }>(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels/${ann.id}`,
        { method: 'GET', headers: authHeaders(member), jar: member.jar },
      );
      assert.equal(memberGet.status, 200);
      assert.equal(memberGet.body.data!.canPost, false, 'member canPost should be false');
    });

    test('channel.list includes isSystem and systemKey fields', async () => {
      const wsId = await createWorkspace(owner, '12b');

      const listRes = await jsonRequest<{ items: Array<{ id: string; systemKey: string | null; isSystem: boolean; postPolicy: string }> }>(
        `${baseUrl}/api/v1/workspaces/${wsId}/channels`,
        { method: 'GET', headers: authHeaders(owner), jar: owner.jar },
      );
      assert.equal(listRes.status, 200);
      const items = listRes.body.data!.items;

      const ann = items.find((c) => c.systemKey === 'ANNOUNCEMENT');
      const gen = items.find((c) => c.systemKey === 'GENERAL');
      assert.ok(ann, 'ANNOUNCEMENT should appear in list');
      assert.ok(gen, 'GENERAL should appear in list');
      assert.equal(ann!.isSystem, true);
      assert.equal(gen!.isSystem, true);
      assert.equal(ann!.postPolicy, 'MANAGERS_ONLY');
      assert.equal(gen!.postPolicy, 'ALL_MEMBERS');
    });
  });
}
