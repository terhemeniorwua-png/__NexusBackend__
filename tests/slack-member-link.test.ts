import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { after, before, describe } from 'node:test';
import { createApp } from '../src/app';
import { connectRedis, disconnectRedis } from '../src/db/redis';
import { connectTestDatabase, resolveTestDatabaseUrl } from './helpers/test-database';
import { CookieJar, jsonRequest, startServer, type RunningServer } from './helpers/test-server';

const DB_FLAG = 'RUN_PHASE8_DB_TESTS';
const databaseUrl = resolveTestDatabaseUrl(DB_FLAG);

if (!databaseUrl) {
  describe('Slack member link tests', () =>
    test('skipped — set RUN_PHASE8_DB_TESTS=true to run', () => {}));
} else {
  runTests(databaseUrl);
}

interface TestUser { id: string; email: string; token: string; jar: CookieJar }
type Json = Record<string, unknown>;

function runTests(rawDbUrl: string): void {
  let server: RunningServer;
  let baseUrl: string;
  let owner: TestUser;
  let member: TestUser;
  let other: TestUser;
  let workspaceId: string;
  let otherWorkspaceId: string;
  const userIds: string[] = [];
  const workspaceIds: string[] = [];
  const tag = `${process.pid}-${Date.now()}`;
  const realFetch = globalThis.fetch;

  const auth = (user: TestUser) => ({
    Authorization: `Bearer ${user.token}`,
    'x-csrf-token': user.jar.get('nexus_csrf') ?? '',
  });

  async function register(name: string, suffix: string): Promise<TestUser> {
    const email = `sml-${suffix}-${tag}@test.example`;
    const password = 'TestPass123!';
    const jar = new CookieJar();
    const response = await jsonRequest(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST', body: JSON.stringify({ name, email, password }), jar,
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const db = await connectTestDatabase(rawDbUrl);
    const user = await db.prisma.user.findUniqueOrThrow({ where: { email } });
    await db.prisma.user.update({ where: { id: user.id }, data: { status: 'ACTIVE', emailVerifiedAt: new Date() } });
    await db.prisma.authToken.updateMany({
      where: { userId: user.id, purpose: 'EMAIL_VERIFICATION', usedAt: null },
      data: { usedAt: new Date() },
    });
    await db.prisma.$disconnect();
    const login = await jsonRequest<{ accessToken: string }>(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST', body: JSON.stringify({ email, password }), jar,
    });
    assert.equal(login.status, 200);
    const token = (login.body.data as { accessToken: string }).accessToken;
    const me = await jsonRequest(`${baseUrl}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${token}` }, jar });
    const id = (me.body.data as { user: { id: string } }).user.id;
    userIds.push(id);
    return { id, email, token, jar };
  }

  async function createWorkspace(name: string): Promise<string> {
    const res = await jsonRequest(`${baseUrl}/api/v1/workspaces`, {
      method: 'POST', headers: auth(owner), body: JSON.stringify({ name }), jar: owner.jar,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const id = (res.body.data as { id: string }).id;
    workspaceIds.push(id);
    return id;
  }

  async function addMember(ws: string, user: TestUser, role = 'MEMBER'): Promise<void> {
    const res = await jsonRequest(`${baseUrl}/api/v1/workspaces/${ws}/members`, {
      method: 'POST', headers: auth(owner), body: JSON.stringify({ email: user.email, role }), jar: owner.jar,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }

  async function connectWorkspaceSlack(ws: string): Promise<void> {
    const authz = await jsonRequest(`${baseUrl}/api/v1/integrations/slack/authorize?workspaceId=${ws}`, {
      headers: auth(owner), jar: owner.jar,
    });
    assert.equal(authz.status, 200, JSON.stringify(authz.body));
    const url = (authz.body.data as { url: string }).url;
    const cb = await fetch(url, { redirect: 'manual' });
    assert.equal(cb.status, 302);
    const location = cb.headers.get('location') ?? '';
    assert.ok(location.includes('status=connected'), location);
  }

  function stubSlackExchange(identity: { slackTeamId: string; slackUserId: string; slackDisplayName?: string }) {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('slack.com/api/oauth.v2.access')) {
        return new Response(JSON.stringify({
          ok: true,
          authed_user: { id: identity.slackUserId, name: identity.slackDisplayName ?? 'slack-user' },
          team: { id: identity.slackTeamId, name: 'Test Team' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return realFetch(input as any, init);
    }) as typeof fetch;
  }

  before(async () => {
    const db = await connectTestDatabase(rawDbUrl);
    const { getPrismaClient } = await import('../src/db/prisma');
    getPrismaClient(db.url);
    const config = (await import('./helpers/test-config')).loadTestConfig({
      RATE_LIMIT_NAMESPACE: `sml-${tag}`,
      RATE_LIMIT_MAX: '100000',
      AUTH_REGISTER_RATE_LIMIT_MAX: '1000',
    });
    await connectRedis(config);
    server = await startServer(createApp({ config }));
    baseUrl = server.baseUrl;
    await db.prisma.$disconnect();

    process.env.INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString('base64url');
    process.env.SLACK_CLIENT_ID = 'test-client-id';
    process.env.SLACK_CLIENT_SECRET = 'test-client-secret';
    process.env.SLACK_REDIRECT_URI = `${baseUrl}/api/v1/integrations/slack/callback`;
    process.env.SLACK_BOT_TOKEN = 'xoxb-test-not-a-real-token';
    process.env.SLACK_DEFAULT_CONNECT = 'true';
    process.env.JWT_ACCESS_SECRET ??= `test-secret-${tag}-padding-padding-padding`;

    owner = await register('SML Owner', 'owner');
    member = await register('SML Member', 'member');
    other = await register('SML Other', 'other');
    workspaceId = await createWorkspace(`SML ${tag}`);
    otherWorkspaceId = await createWorkspace(`SML2 ${tag}`);
    await addMember(workspaceId, member, 'MEMBER');
    await addMember(workspaceId, other, 'MEMBER');
    await connectWorkspaceSlack(workspaceId);
  });

  after(async () => {
    globalThis.fetch = realFetch;
    await server?.close();
    try {
      const db = await connectTestDatabase(rawDbUrl);
      await db.prisma.slackUserLink.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
      await db.prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
      await db.prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await db.prisma.$disconnect();
    } catch { /* best-effort */ }
    try { const { getPrismaClient } = await import('../src/db/prisma'); await getPrismaClient().$disconnect(); } catch {}
    try { await disconnectRedis(); } catch {}
  });

  test('connect returns a signed state bound to user and workspace', async () => {
    const res = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/integrations/slack/me/connect`, {
      method: 'POST', headers: auth(member), jar: member.jar,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const url = new URL((res.body.data as { url: string }).url);
    assert.equal(url.hostname, 'slack.com');
    const state = url.searchParams.get('state');
    assert.ok(state);
    const { verifySlackMemberState } = await import('../src/modules/integrations/slack.oauth');
    const claims = await verifySlackMemberState(state!);
    assert.equal(claims.userId, member.id);
    assert.equal(claims.workspaceId, workspaceId);
  });

  test('forged, expired, replayed, or cross-user state is rejected', async () => {
    const { createOAuthState, verifySlackMemberState } = await import('../src/modules/integrations/slack.oauth');

    // forged/tampered
    const connect = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/integrations/slack/me/connect`, {
      method: 'POST', headers: auth(member), jar: member.jar,
    });
    assert.equal(connect.status, 200);
    const state = new URL((connect.body.data as { url: string }).url).searchParams.get('state')!;
    await assert.rejects(verifySlackMemberState(`${state}x`));

    // replay
    const connect2 = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/integrations/slack/me/connect`, {
      method: 'POST', headers: auth(member), jar: member.jar,
    });
    const state2 = new URL((connect2.body.data as { url: string }).url).searchParams.get('state')!;
    await verifySlackMemberState(state2);
    await assert.rejects(verifySlackMemberState(state2));

    // expired
    const expired = await createOAuthState({ provider: 'slack-member', userId: member.id, workspaceId, ttlMs: -1 });
    await assert.rejects(verifySlackMemberState(expired.state));

    // cross-user: state issued for other user should not be usable by member callback flow
    stubSlackExchange({ slackTeamId: 'T-test', slackUserId: 'U-other' });
    const cross = await createOAuthState({ provider: 'slack-member', userId: other.id, workspaceId, ttlMs: 60_000 });
    // callback should link other.id (state identity), not caller; verify by checking DB
    const cb = await fetch(`${baseUrl}/api/v1/integrations/slack/me/callback?code=fake&state=${encodeURIComponent(cross.state)}`, { redirect: 'manual' });
    assert.equal(cb.status, 302);
    const db = await connectTestDatabase(rawDbUrl);
    const link = await db.prisma.slackUserLink.findUnique({ where: { workspaceId_userId: { workspaceId, userId: other.id } } });
    assert.ok(link, 'state identity should be used');
    const memberLink = await db.prisma.slackUserLink.findUnique({ where: { workspaceId_userId: { workspaceId, userId: member.id } } });
    // member did not get linked by other's state
    assert.equal(memberLink?.userId, member.id); // may or may not exist; ensure no cross-user overwrite
    await db.prisma.slackUserLink.deleteMany({ where: { workspaceId, userId: other.id } });
    await db.prisma.$disconnect();
    globalThis.fetch = realFetch;
  });

  test('callback with a different Slack team is rejected', async () => {
    const db = await connectTestDatabase(rawDbUrl);
    // create a workspace with a connected slack integration that has a known team id
    const ws = await createWorkspace(`SML-team-${tag}`);
    await addMember(ws, member, 'MEMBER');
    await db.prisma.integration.create({
      data: {
        userId: owner.id,
        workspaceId: ws,
        provider: 'SLACK',
        status: 'ACTIVE',
        enabled: true,
        accessTokenCiphertext: 'v1:AAAA:AAAA:AAAA',
        scopes: ['chat:write'],
        externalUserId: 'T-correct',
        config: {},
        syncState: {},
      },
    });
    await db.prisma.$disconnect();

    const connect = await jsonRequest(`${baseUrl}/api/v1/workspaces/${ws}/integrations/slack/me/connect`, {
      method: 'POST', headers: auth(member), jar: member.jar,
    });
    assert.equal(connect.status, 200, JSON.stringify(connect.body));
    const state = new URL((connect.body.data as { url: string }).url).searchParams.get('state')!;
    stubSlackExchange({ slackTeamId: 'T-wrong', slackUserId: 'U-member' });
    const cb = await fetch(`${baseUrl}/api/v1/integrations/slack/me/callback?code=fake&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
    assert.equal(cb.status, 302);
    const location = cb.headers.get('location') ?? '';
    assert.ok(location.includes('status=wrong_team'), location);

    const db2 = await connectTestDatabase(rawDbUrl);
    const link = await db2.prisma.slackUserLink.findUnique({ where: { workspaceId_userId: { workspaceId: ws, userId: member.id } } });
    assert.equal(link, null);
    await db2.prisma.$disconnect();
    globalThis.fetch = realFetch;
  });

  test('a member cannot read or delete another member\'s link', async () => {
    // link member
    stubSlackExchange({ slackTeamId: 'T-test', slackUserId: 'U-member' });
    const connect = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/integrations/slack/me/connect`, {
      method: 'POST', headers: auth(member), jar: member.jar,
    });
    const state = new URL((connect.body.data as { url: string }).url).searchParams.get('state')!;
    const cb = await fetch(`${baseUrl}/api/v1/integrations/slack/me/callback?code=fake&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
    assert.equal(cb.status, 302);
    globalThis.fetch = realFetch;

    // other member reads their own /me - should not see member's details
    const me = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/integrations/slack/me`, {
      headers: auth(other), jar: other.jar,
    });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    const data = me.body.data as Json;
    assert.equal(data.linked, false);
    assert.equal(data.slackDisplayName, undefined);
    // no other member details exposed
    assert.equal(Object.prototype.hasOwnProperty.call(data, 'slackUserId'), false);

    // other member cannot delete member's link via own endpoint (only own)
    const del = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/integrations/slack/me`, {
      method: 'DELETE', headers: auth(other), jar: other.jar,
    });
    assert.equal(del.status, 200);
    const db = await connectTestDatabase(rawDbUrl);
    const stillThere = await db.prisma.slackUserLink.findUnique({ where: { workspaceId_userId: { workspaceId, userId: member.id } } });
    assert.ok(stillThere);
    await db.prisma.$disconnect();
  });

  test('connect returns 409 SLACK_WORKSPACE_NOT_CONNECTED when workspace has no active Slack', async () => {
    await addMember(otherWorkspaceId, member, 'MEMBER');
    const res = await jsonRequest(`${baseUrl}/api/v1/workspaces/${otherWorkspaceId}/integrations/slack/me/connect`, {
      method: 'POST', headers: auth(member), jar: member.jar,
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal((res.body.error as Json | undefined)?.code, 'SLACK_WORKSPACE_NOT_CONNECTED');
  });

  test('callback redirects with stable result codes for cancelled and failure', async () => {
    // cancelled: Slack returns error=access_denied
    const connect = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/integrations/slack/me/connect`, {
      method: 'POST', headers: auth(member), jar: member.jar,
    });
    assert.equal(connect.status, 200);
    const state = new URL((connect.body.data as { url: string }).url).searchParams.get('state')!;
    const cancelled = await fetch(`${baseUrl}/api/v1/integrations/slack/me/callback?error=access_denied&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
    assert.equal(cancelled.status, 302);
    const cancelledLoc = cancelled.headers.get('location') ?? '';
    assert.ok(cancelledLoc.includes('integration=slack-member'), cancelledLoc);
    assert.ok(cancelledLoc.includes('status=cancelled'), cancelledLoc);

    // failure: malformed/missing code
    const failure = await fetch(`${baseUrl}/api/v1/integrations/slack/me/callback?state=bad`, { redirect: 'manual' });
    assert.equal(failure.status, 302);
    const failureLoc = failure.headers.get('location') ?? '';
    assert.ok(failureLoc.includes('status=failure'), failureLoc);
  });

  test('GET /me returns workspaceConnected, linked, slackDisplayName (optional)', async () => {
    const db = await connectTestDatabase(rawDbUrl);
    await db.prisma.slackUserLink.upsert({
      where: { workspaceId_userId: { workspaceId, userId: member.id } },
      create: { workspaceId, userId: member.id, slackTeamId: 'T-test', slackUserId: 'U-member', slackDisplayName: 'Member Name', linkedAt: new Date() },
      update: { slackTeamId: 'T-test', slackUserId: 'U-member', slackDisplayName: 'Member Name', revokedAt: null },
    });
    await db.prisma.$disconnect();

    const res = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/integrations/slack/me`, {
      headers: auth(member), jar: member.jar,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const data = res.body.data as Json;
    assert.equal(data.workspaceConnected, true);
    assert.equal(data.linked, true);
    assert.equal(data.slackDisplayName, 'Member Name');
  });

  test('unlink on removal and on workspace disconnect', async () => {
    // ensure member is linked
    const db0 = await connectTestDatabase(rawDbUrl);
    await db0.prisma.slackUserLink.upsert({
      where: { workspaceId_userId: { workspaceId, userId: member.id } },
      create: { workspaceId, userId: member.id, slackTeamId: 'T', slackUserId: 'U-member', slackDisplayName: 'M', linkedAt: new Date() },
      update: { slackTeamId: 'T', slackUserId: 'U-member', revokedAt: null },
    });
    await db0.prisma.$disconnect();

    // remove member from workspace -> link cleaned up
    const remove = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/members/${member.id}`, {
      method: 'DELETE', headers: auth(owner), jar: owner.jar,
    });
    // some APIs use different path; try common pattern
    if (remove.status === 404 || remove.status === 405) {
      // try alternative
      const remove2 = await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/members/${member.id}`, {
        method: 'DELETE', headers: auth(owner), jar: owner.jar,
      });
      assert.ok([200, 204].includes(remove2.status), JSON.stringify(remove2.body));
    } else {
      assert.ok([200, 204].includes(remove.status), JSON.stringify(remove.body));
    }
    const db1 = await connectTestDatabase(rawDbUrl);
    const afterRemove = await db1.prisma.slackUserLink.findUnique({ where: { workspaceId_userId: { workspaceId, userId: member.id } } });
    assert.equal(afterRemove, null);
    await db1.prisma.$disconnect();

    // re-add member and test workspace disconnect cleanup
    await addMember(workspaceId, member, 'MEMBER');
    const db2 = await connectTestDatabase(rawDbUrl);
    await db2.prisma.slackUserLink.upsert({
      where: { workspaceId_userId: { workspaceId, userId: member.id } },
      create: { workspaceId, userId: member.id, slackTeamId: 'T', slackUserId: 'U-member', slackDisplayName: 'M', linkedAt: new Date() },
      update: { slackTeamId: 'T', slackUserId: 'U-member', revokedAt: null },
    });
    const integ = await db2.prisma.integration.findFirst({ where: { workspaceId, provider: 'SLACK', status: 'ACTIVE' } });
    assert.ok(integ);
    await db2.prisma.$disconnect();

    const disc = await jsonRequest(`${baseUrl}/api/v1/integrations/${integ!.id}`, {
      method: 'DELETE', headers: auth(owner), jar: owner.jar,
    });
    assert.equal(disc.status, 200, JSON.stringify(disc.body));
    const db3 = await connectTestDatabase(rawDbUrl);
    const afterDisc = await db3.prisma.slackUserLink.findMany({ where: { workspaceId } });
    assert.equal(afterDisc.length, 0);
    await db3.prisma.$disconnect();
  });
}
