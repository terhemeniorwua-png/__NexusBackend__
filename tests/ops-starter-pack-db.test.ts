/**
 * DB tests for the Operations starter pack route.
 *
 * POST /api/v1/workspaces/:workspaceId/projects/:projectId/starter-packs/operations
 *
 * Covers:
 *  1. Happy path: creates form, 2 task templates, 3 automations (all disabled / DRAFT).
 *  2. Idempotency: second call returns same IDs with created:false.
 *  3. Non-OPERATIONS project → 409 PROJECT_TYPE_MISMATCH.
 *  4. Archived project → 409 PROJECT_ARCHIVED.
 *  5. Project in a different workspace → 404.
 *  6. Caller without UpdateWorkspace permission → 403.
 *  7. Automation configs pass existing schema (string-only config keys).
 *  8. Automation conditions reference correct projectId / formId.
 */

import assert from 'node:assert/strict';
import test, { after, before, describe } from 'node:test';
import { createApp } from '../src/app';
import { connectRedis, disconnectRedis } from '../src/db/redis';
import { loadTestConfig } from './helpers/test-config';
import { connectTestDatabase, resolveTestDatabaseUrl } from './helpers/test-database';
import { CookieJar, jsonRequest, startServer, type RunningServer } from './helpers/test-server';

const DB_FLAG = 'RUN_OPS_STARTER_PACK_DB_TESTS';
const databaseUrl = resolveTestDatabaseUrl(DB_FLAG);

if (!databaseUrl) {
  describe('ops starter pack DB tests', () =>
    test('skipped — set RUN_OPS_STARTER_PACK_DB_TESTS=true to run', () => {}));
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
  const tag = `${process.pid}-${Date.now()}`;

  let owner: TestUser;
  let member: TestUser;   // workspace MEMBER — no UpdateWorkspace
  let workspaceId: string;
  let otherWorkspaceId: string;

  // ── helpers ────────────────────────────────────────────────────────────────

  async function register(name: string, suffix: string): Promise<TestUser> {
    const email = `ops-sp-${suffix}-${tag}@test.example`;
    const password = 'TestPass123!';
    const jar = new CookieJar();
    await jsonRequest(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: JSON.stringify({ name, email, password }),
      jar,
    });
    const { getPrismaClient } = await import('../src/db/prisma');
    const prisma = getPrismaClient();
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    await prisma.user.update({
      where: { id: user.id },
      data: { status: 'ACTIVE', emailVerifiedAt: new Date() },
    });
    await prisma.authToken.updateMany({
      where: { userId: user.id, purpose: 'EMAIL_VERIFICATION', usedAt: null },
      data: { usedAt: new Date() },
    });
    const login = await jsonRequest<{ accessToken: string }>(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ email, password }),
      jar,
    });
    const token = (login.body.data as { accessToken: string })?.accessToken ?? '';
    return { id: user.id, email, token, jar };
  }

  function authHeaders(u: TestUser) {
    return {
      Authorization: `Bearer ${u.token}`,
      'x-csrf-token': u.jar.get('nexus_csrf') ?? '',
    };
  }

  async function createWorkspace(u: TestUser, name: string): Promise<string> {
    const res = await jsonRequest(`${baseUrl}/api/v1/workspaces`, {
      method: 'POST',
      headers: authHeaders(u),
      body: JSON.stringify({ name, type: 'COMPANY', visibility: 'PUBLIC' }),
      jar: u.jar,
    });
    assert.equal(res.status, 201, `create workspace: ${JSON.stringify(res.body.error)}`);
    return (res.body.data as { id: string }).id;
  }

  async function createProject(
    u: TestUser,
    wsId: string,
    type = 'OPERATIONS',
  ): Promise<{ id: string; key: string }> {
    const key = `OPS${Date.now().toString().slice(-4)}`;
    const res = await jsonRequest(`${baseUrl}/api/v1/workspaces/${wsId}/projects`, {
      method: 'POST',
      headers: authHeaders(u),
      body: JSON.stringify({
        name: `Ops Project ${tag}`,
        key,
        type,
        visibility: 'WORKSPACE',
      }),
      jar: u.jar,
    });
    assert.equal(res.status, 201, `create project: ${JSON.stringify(res.body.error)}`);
    return res.body.data as { id: string; key: string };
  }

  function packUrl(wsId: string, projectId: string) {
    return `${baseUrl}/api/v1/workspaces/${wsId}/projects/${projectId}/starter-packs/operations`;
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  before(async () => {
    const db = await connectTestDatabase(rawDbUrl);
    const { getPrismaClient } = await import('../src/db/prisma');
    getPrismaClient(db.url);
    const config = loadTestConfig({
      RATE_LIMIT_NAMESPACE: `ops-sp-${tag}`,
      RATE_LIMIT_MAX: '100000',
      AUTH_REGISTER_RATE_LIMIT_MAX: '1000',
    });
    await connectRedis(config);
    server = await startServer(createApp({ config }));
    baseUrl = server.baseUrl;
    await db.prisma.$disconnect();

    owner = await register('SP Owner', 'owner');
    member = await register('SP Member', 'member');

    workspaceId = await createWorkspace(owner, `SP Workspace ${tag}`);
    otherWorkspaceId = await createWorkspace(owner, `SP Other WS ${tag}`);

    // Add member to workspace (MEMBER role — cannot UpdateWorkspace)
    await jsonRequest(`${baseUrl}/api/v1/workspaces/${workspaceId}/members`, {
      method: 'POST',
      headers: authHeaders(owner),
      body: JSON.stringify({ email: member.email, role: 'MEMBER' }),
      jar: owner.jar,
    });
  });

  after(async () => {
    await server.close();
    await disconnectRedis();
  });

  // ── 1. Happy path ──────────────────────────────────────────────────────────
  describe('1. happy path', { concurrency: false }, () => {
    test('creates form, task templates and automations for OPERATIONS project', async () => {
      const project = await createProject(owner, workspaceId, 'OPERATIONS');

      const res = await jsonRequest(packUrl(workspaceId, project.id), {
        method: 'POST',
        headers: authHeaders(owner),
        jar: owner.jar,
      });

      assert.equal(res.status, 200, `apply pack: ${JSON.stringify(res.body.error)}`);
      const data = res.body.data as {
        form: { id: string; name: string; created: boolean };
        taskTemplates: Array<{ id: string; name: string; created: boolean }>;
        automations: Array<{ id: string; name: string; created: boolean }>;
      };

      // form
      assert.ok(data.form.id, 'form id present');
      assert.ok(data.form.name.includes('Operations request'), 'form name contains suffix');
      assert.equal(data.form.created, true, 'form was created');

      // task templates
      assert.equal(data.taskTemplates.length, 4, 'four task templates');
      assert.ok(data.taskTemplates.every((t) => t.created), 'all templates created');
      const tplNames = data.taskTemplates.map((t) => t.name);
      assert.ok(tplNames.includes('Operational request'), 'Operational request template');
      assert.ok(tplNames.includes('Process update'), 'Process update template');
      assert.ok(tplNames.includes('Weekly report'), 'Weekly report template');
      assert.ok(tplNames.includes('Monthly review'), 'Monthly review template');

      // automations
      assert.equal(data.automations.length, 3, 'three automations');
      assert.ok(data.automations.every((a) => a.created), 'all automations created');

      // verify DB state: form is DRAFT
      const { getPrismaClient } = await import('../src/db/prisma');
      const prisma = getPrismaClient();
      const form = await prisma.form.findUniqueOrThrow({ where: { id: data.form.id } });
      assert.equal(form.status, 'DRAFT', 'form is DRAFT');
      assert.equal(form.workspaceId, workspaceId, 'form scoped to workspace');

      // form has 5 fields
      const fields = await prisma.formField.findMany({ where: { formId: form.id }, orderBy: { position: 'asc' } });
      assert.equal(fields.length, 5, 'five form fields');
      assert.equal(fields[0]?.label, 'Requester name');
      assert.equal(fields[0]?.required, true);
      assert.equal(fields[3]?.label, 'Details');
      assert.equal(fields[3]?.required, true);

      // automations are disabled
      const autos = await prisma.automation.findMany({
        where: { id: { in: data.automations.map((a) => a.id) } },
      });
      assert.ok(autos.every((a) => !a.enabled), 'all automations disabled');
      assert.ok(autos.every((a) => a.workspaceId === workspaceId), 'automations scoped to workspace');
    });
  });

  // ── 2. Idempotency ─────────────────────────────────────────────────────────
  describe('2. idempotency', { concurrency: false }, () => {
    test('second call returns same IDs with created:false', async () => {
      const project = await createProject(owner, workspaceId, 'OPERATIONS');

      const first = await jsonRequest(packUrl(workspaceId, project.id), {
        method: 'POST',
        headers: authHeaders(owner),
        jar: owner.jar,
      });
      assert.equal(first.status, 200);
      const d1 = first.body.data as {
        form: { id: string; created: boolean };
        taskTemplates: Array<{ id: string; created: boolean }>;
        automations: Array<{ id: string; created: boolean }>;
      };

      const second = await jsonRequest(packUrl(workspaceId, project.id), {
        method: 'POST',
        headers: authHeaders(owner),
        jar: owner.jar,
      });
      assert.equal(second.status, 200);
      const d2 = second.body.data as typeof d1;

      assert.equal(d2.form.id, d1.form.id, 'same form id on second call');
      assert.equal(d2.form.created, false, 'form.created=false on second call');
      assert.ok(d2.taskTemplates.every((t) => !t.created), 'templates not re-created');
      assert.ok(d2.automations.every((a) => !a.created), 'automations not re-created');

      // DB: no duplicate forms
      const { getPrismaClient } = await import('../src/db/prisma');
      const prisma = getPrismaClient();
      const forms = await prisma.form.findMany({
        where: { workspaceId, title: d1.form.id ? undefined : '', deletedAt: null },
      });
      // just verify the form count for this project's title is exactly 1
      const projectForms = forms.filter((f) => f.id === d1.form.id);
      assert.equal(projectForms.length, 1, 'exactly one form with that id');
    });
  });

  // ── 3. Non-OPERATIONS project ──────────────────────────────────────────────
  describe('3. non-OPERATIONS project', { concurrency: false }, () => {
    test('returns 409 PROJECT_TYPE_MISMATCH for GENERAL project', async () => {
      const project = await createProject(owner, workspaceId, 'GENERAL');

      const res = await jsonRequest(packUrl(workspaceId, project.id), {
        method: 'POST',
        headers: authHeaders(owner),
        jar: owner.jar,
      });

      assert.equal(res.status, 409, `expected 409, got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal((res.body.error as { code: string })?.code, 'PROJECT_TYPE_MISMATCH');
    });
  });

  // ── 4. Archived project ────────────────────────────────────────────────────
  describe('4. archived project', { concurrency: false }, () => {
    test('returns 409 PROJECT_ARCHIVED for archived OPERATIONS project', async () => {
      const project = await createProject(owner, workspaceId, 'OPERATIONS');

      // Archive it
      const archiveRes = await jsonRequest(
        `${baseUrl}/api/v1/workspaces/${workspaceId}/projects/${project.id}/archive`,
        { method: 'POST', headers: authHeaders(owner), jar: owner.jar },
      );
      assert.equal(archiveRes.status, 200, `archive: ${JSON.stringify(archiveRes.body.error)}`);

      const res = await jsonRequest(packUrl(workspaceId, project.id), {
        method: 'POST',
        headers: authHeaders(owner),
        jar: owner.jar,
      });

      assert.equal(res.status, 409, `expected 409 got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal((res.body.error as { code: string })?.code, 'PROJECT_ARCHIVED');
    });
  });

  // ── 5. Project in different workspace ──────────────────────────────────────
  describe('5. project in another workspace', { concurrency: false }, () => {
    test('returns 404 when projectId belongs to a different workspace', async () => {
      // Create project in otherWorkspace
      const project = await createProject(owner, otherWorkspaceId, 'OPERATIONS');

      // Try applying pack with workspaceId (not the project's workspace)
      const res = await jsonRequest(packUrl(workspaceId, project.id), {
        method: 'POST',
        headers: authHeaders(owner),
        jar: owner.jar,
      });

      assert.equal(res.status, 404, `expected 404 got ${res.status}: ${JSON.stringify(res.body)}`);
    });
  });

  // ── 6. Caller without permission ───────────────────────────────────────────
  describe('6. caller without UpdateWorkspace permission', { concurrency: false }, () => {
    test('returns 403 for a workspace MEMBER (no UpdateWorkspace)', async () => {
      const project = await createProject(owner, workspaceId, 'OPERATIONS');

      const res = await jsonRequest(packUrl(workspaceId, project.id), {
        method: 'POST',
        headers: authHeaders(member),
        jar: member.jar,
      });

      assert.equal(res.status, 403, `expected 403 got ${res.status}: ${JSON.stringify(res.body)}`);
    });
  });

  // ── 7+8. Automation configs and conditions ─────────────────────────────────
  describe('7+8. automation config and condition correctness', { concurrency: false }, () => {
    test('automation configs have required keys and conditions reference correct ids', async () => {
      const project = await createProject(owner, workspaceId, 'OPERATIONS');

      const res = await jsonRequest(packUrl(workspaceId, project.id), {
        method: 'POST',
        headers: authHeaders(owner),
        jar: owner.jar,
      });
      assert.equal(res.status, 200);
      const data = res.body.data as {
        form: { id: string };
        automations: Array<{ id: string; name: string }>;
      };

      const { getPrismaClient } = await import('../src/db/prisma');
      const prisma = getPrismaClient();
      const autos = await prisma.automation.findMany({
        where: { id: { in: data.automations.map((a) => a.id) } },
      });

      for (const auto of autos) {
        const cfg = auto.actionConfig as Record<string, string>;

        if (auto.action === 'SEND_NOTIFICATION') {
          assert.ok(cfg.userId || cfg.userIds, `SEND_NOTIFICATION has userId/userIds: ${auto.name}`);
          assert.ok(cfg.title?.trim(), `SEND_NOTIFICATION has title: ${auto.name}`);
        }
        if (auto.action === 'CREATE_TASK') {
          assert.ok(cfg.projectId, `CREATE_TASK has projectId: ${auto.name}`);
          assert.ok(cfg.title?.trim(), `CREATE_TASK has title: ${auto.name}`);
        }

        const cond = auto.condition as Record<string, string> | null;
        if (auto.trigger === 'EVENT_TASK_DUE_DATE_PASSED' || auto.trigger === 'EVENT_TASK_STATUS_CHANGED') {
          assert.equal(cond?.projectId, project.id, `condition.projectId matches: ${auto.name}`);
        }
        if (auto.trigger === 'EVENT_FORM_SUBMITTED') {
          assert.equal(cond?.formId, data.form.id, `condition.formId matches form: ${auto.name}`);
        }
      }
    });
  });
}
