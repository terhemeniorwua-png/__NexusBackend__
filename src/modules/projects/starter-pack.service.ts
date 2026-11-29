import type { AutomationActionType, AutomationTrigger, Prisma, PrismaClient } from '@prisma/client';
import { getPrismaClient } from '../../db/prisma';
import { recordAuditEvent } from '../../services/audit';
import { AppError } from '../../utils/errors';
import { WorkspaceCapability, requireWorkspaceAccess } from '../workspaces/authorization';
import { ProjectCapability, requireProjectAccess } from '../authorization/project.policy';
import { assertProjectWritable } from './project-archive';
import {
  OPS_FORM_FIELDS,
  OPS_FORM_TITLE_SUFFIX,
  OPS_TASK_TEMPLATES,
  buildOpsAutomations,
} from './operations-starter';

export interface StarterPackResult {
  form: { id: string; name: string; created: boolean };
  taskTemplates: Array<{ id: string; name: string; created: boolean }>;
  automations: Array<{ id: string; name: string; created: boolean }>;
}

export function createStarterPackService(prisma: PrismaClient = getPrismaClient()) {
  return {
    async applyOperationsPack(
      input: { userId: string; workspaceId: string; projectId: string },
      ctx: { ip?: string; userAgent?: string },
    ): Promise<StarterPackResult> {
      // ── 1. Permission checks ────────────────────────────────────────────
      // Automation creation requires UpdateWorkspace; check that first so we
      // surface the most restrictive failure before touching the DB further.
      const wsAccess = await requireWorkspaceAccess(prisma, {
        userId: input.userId,
        workspaceId: input.workspaceId,
        capability: WorkspaceCapability.UpdateWorkspace,
      });

      // Project update permission is also required for task-template creation.
      await requireProjectAccess(prisma, {
        userId: input.userId,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        workspaceRole: wsAccess.effectiveRole,
        capability: ProjectCapability.UpdateProject,
      });

      // ── 2. Load and validate the project ───────────────────────────────
      const project = await prisma.project.findFirst({
        where: { id: input.projectId, workspaceId: input.workspaceId, deletedAt: null },
        select: { id: true, name: true, key: true, type: true, status: true },
      });
      if (!project) {
        throw new AppError(404, 'PROJECT_NOT_FOUND', 'That project does not exist');
      }
      // assertProjectWritable throws 404 for ARCHIVED; we want 409 so we check
      // ourselves first to give a clearer error.
      if (project.status === 'ARCHIVED') {
        throw new AppError(409, 'PROJECT_ARCHIVED', 'The project is archived and cannot be modified');
      }
      assertProjectWritable(project);
      if (project.type !== 'OPERATIONS') {
        throw new AppError(409, 'PROJECT_TYPE_MISMATCH', 'The starter pack only applies to OPERATIONS projects');
      }

      // ── 3. Idempotency probes ────────────────────────────────────────────
      const formTitle = `${project.name}${OPS_FORM_TITLE_SUFFIX}`;
      const automationNamePrefix = `[${project.key}]`;

      const [existingForm, existingTemplates, existingAutomations] = await Promise.all([
        prisma.form.findFirst({
          where: { workspaceId: input.workspaceId, title: formTitle, deletedAt: null },
          select: { id: true, title: true },
        }),
        prisma.taskTemplate.findMany({
          where: {
            projectId: input.projectId,
            name: { in: OPS_TASK_TEMPLATES.map((t) => t.name) },
          },
          select: { id: true, name: true },
        }),
        prisma.automation.findMany({
          where: {
            workspaceId: input.workspaceId,
            name: { startsWith: automationNamePrefix },
            deletedAt: null,
          },
          select: { id: true, name: true },
        }),
      ]);

      const existingTemplateNames = new Set(existingTemplates.map((t) => t.name));
      const existingAutomationNames = new Set(existingAutomations.map((a) => a.name));

      // ── 4. Create missing rows ───────────────────────────────────────────
      return prisma.$transaction(async (tx) => {
        // 4a. Form
        let formId: string;
        let formCreated: boolean;
        if (existingForm) {
          formId = existingForm.id;
          formCreated = false;
        } else {
          const form = await tx.form.create({
            data: {
              workspaceId: input.workspaceId,
              createdById: input.userId,
              title: formTitle,
              description: 'Request form for this operations project.',
              isPublic: false,
            },
          });
          formId = form.id;
          formCreated = true;

          // Create the form fields
          for (const field of OPS_FORM_FIELDS) {
            await tx.formField.create({
              data: {
                formId,
                label: field.label,
                type: field.type,
                required: field.required,
                options: (field.options as readonly string[]).slice() as string[],
                placeholder: field.placeholder ?? null,
                position: field.position,
              },
            });
          }

          await recordAuditEvent(tx, {
            workspaceId: input.workspaceId,
            actorId: input.userId,
            action: 'form.created',
            targetType: 'Form',
            targetId: formId,
            metadata: { title: formTitle, source: 'ops_starter_pack', projectId: input.projectId },
          });
        }

        // 4b. Task templates
        const templateResults: Array<{ id: string; name: string; created: boolean }> = [];
        for (const tplDef of OPS_TASK_TEMPLATES) {
          const existing = existingTemplates.find((t) => t.name === tplDef.name);
          if (existing) {
            templateResults.push({ id: existing.id, name: existing.name, created: false });
            continue;
          }
          if (existingTemplateNames.has(tplDef.name)) {
            // Already found above; skip.
            continue;
          }
          const tpl = await tx.taskTemplate.create({
            data: {
              workspaceId: input.workspaceId,
              projectId: input.projectId,
              name: tplDef.name,
              description: tplDef.description,
              data: tplDef.data as unknown as Prisma.InputJsonValue,
              createdById: input.userId,
            },
          });
          await recordAuditEvent(tx, {
            workspaceId: input.workspaceId,
            actorId: input.userId,
            action: 'project.task_template_created',
            targetType: 'TaskTemplate',
            targetId: tpl.id,
            metadata: { projectId: input.projectId, source: 'ops_starter_pack' },
          });
          templateResults.push({ id: tpl.id, name: tpl.name, created: true });
        }

        // 4c. Automations
        const automationDefs = buildOpsAutomations(
          input.projectId,
          project.key,
          formId,
          input.userId,
        );
        const automationResults: Array<{ id: string; name: string; created: boolean }> = [];
        for (const def of automationDefs) {
          const existing = existingAutomations.find((a) => a.name === def.name);
          if (existing) {
            automationResults.push({ id: existing.id, name: existing.name, created: false });
            continue;
          }
          if (existingAutomationNames.has(def.name)) {
            continue;
          }
          const auto = await tx.automation.create({
            data: {
              workspaceId: input.workspaceId,
              createdById: input.userId,
              name: def.name,
              trigger: def.trigger as AutomationTrigger,
              condition: def.condition as Prisma.InputJsonValue,
              action: def.action as AutomationActionType,
              actionConfig: def.actionConfig as Prisma.InputJsonValue,
              enabled: false,
              maxRetries: def.maxRetries,
            },
          });
          await recordAuditEvent(tx, {
            workspaceId: input.workspaceId,
            actorId: input.userId,
            action: 'automation.created',
            targetType: 'Automation',
            targetId: auto.id,
            metadata: {
              name: def.name,
              trigger: def.trigger,
              source: 'ops_starter_pack',
              projectId: input.projectId,
            },
          });
          automationResults.push({ id: auto.id, name: auto.name, created: true });
        }

        // 4d. Audit the pack application itself
        await recordAuditEvent(tx, {
          workspaceId: input.workspaceId,
          actorId: input.userId,
          action: 'project.ops_starter_pack_applied',
          targetType: 'Project',
          targetId: input.projectId,
          metadata: {
            formId,
            formCreated,
            templateCount: templateResults.length,
            automationCount: automationResults.length,
          },
          ...ctx,
        });

        return {
          form: { id: formId, name: formTitle, created: formCreated },
          taskTemplates: templateResults,
          automations: automationResults,
        };
      });
    },
  };
}
