/**
 * Static seed data for the OPERATIONS project starter pack.
 *
 * All values are plain objects — no Prisma types imported here so the module
 * stays unit-testable without a database connection.
 */

export const OPS_FORM_TITLE_SUFFIX = ' - Operations request';

/** Fields seeded onto the request form, in display order. */
export const OPS_FORM_FIELDS = [
  {
    label: 'Requester name',
    type: 'TEXT' as const,
    required: true,
    options: [] as string[],
    placeholder: 'Your full name',
    position: 0,
  },
  {
    label: 'Request type',
    type: 'SELECT' as const,
    required: false,
    options: ['General', 'Access', 'Purchase', 'Incident'],
    placeholder: null as null | string,
    position: 1,
  },
  {
    label: 'Priority',
    type: 'SELECT' as const,
    required: false,
    options: ['Low', 'Medium', 'High', 'Urgent'],
    placeholder: null as null | string,
    position: 2,
  },
  {
    label: 'Details',
    type: 'TEXTAREA' as const,
    required: true,
    options: [] as string[],
    placeholder: 'Describe your request in detail',
    position: 3,
  },
  {
    label: 'Needed by',
    type: 'DATE' as const,
    required: false,
    options: [] as string[],
    placeholder: null as null | string,
    position: 4,
  },
] as const;

/** Task template definitions seeded into the project. */
export const OPS_TASK_TEMPLATES = [
  {
    name: 'Operational request',
    description: 'Standard template for processing an incoming operational request.',
    data: {
      version: 1 as const,
      title: 'Process request: ',
      priority: 'MEDIUM',
      labels: ['ops-request'],
      subtasks: [
        { title: 'Triage and assess' },
        { title: 'Assign to responsible owner' },
        { title: 'Resolve and confirm' },
      ],
    },
  },
  {
    name: 'Process update',
    description: 'Template for documenting and rolling out a process change.',
    data: {
      version: 1 as const,
      title: 'Process update: ',
      priority: 'LOW',
      labels: ['process'],
      subtasks: [
        { title: 'Draft change description' },
        { title: 'Get approval' },
        { title: 'Communicate to team' },
      ],
    },
  },
  {
    name: 'Weekly report',
    description: 'Recurring weekly operations status report.',
    data: {
      version: 1 as const,
      title: 'Weekly ops report',
      priority: 'LOW',
      labels: ['report'],
      recurrence: { frequency: 'WEEKLY' as const, interval: 1 },
      subtasks: [
        { title: 'Collect status from team' },
        { title: 'Summarise blockers' },
        { title: 'Distribute report' },
      ],
    },
  },
  {
    name: 'Monthly review',
    description: 'Recurring monthly operations review meeting.',
    data: {
      version: 1 as const,
      title: 'Monthly ops review',
      priority: 'MEDIUM',
      labels: ['review'],
      recurrence: { frequency: 'MONTHLY' as const, interval: 1 },
      subtasks: [
        { title: 'Prepare metrics' },
        { title: 'Run review meeting' },
        { title: 'Action items logged' },
      ],
    },
  },
] as const;

/** Build the three automation definitions. All seeded as disabled. */
export function buildOpsAutomations(
  projectId: string,
  projectKey: string,
  formId: string,
  callerUserId: string,
): Array<{
  name: string;
  trigger: string;
  condition: Record<string, string>;
  action: string;
  actionConfig: Record<string, string>;
  enabled: false;
  maxRetries: number;
}> {
  return [
    {
      name: `[${projectKey}] Overdue alert`,
      trigger: 'EVENT_TASK_DUE_DATE_PASSED',
      condition: { projectId },
      action: 'SEND_NOTIFICATION',
      actionConfig: {
        userId: callerUserId,
        title: 'Task overdue in your operations project',
        body: 'A task in your operations project has passed its due date.',
      },
      enabled: false as const,
      maxRetries: 3,
    },
    {
      name: `[${projectKey}] Request intake`,
      trigger: 'EVENT_FORM_SUBMITTED',
      condition: { formId },
      action: 'CREATE_TASK',
      actionConfig: {
        projectId,
        title: 'New operations request',
        description: 'Created automatically from a form submission.',
        priority: 'MEDIUM',
      },
      enabled: false as const,
      maxRetries: 3,
    },
    {
      name: `[${projectKey}] Status change alert`,
      trigger: 'EVENT_TASK_STATUS_CHANGED',
      condition: { projectId },
      action: 'SEND_NOTIFICATION',
      actionConfig: {
        userId: callerUserId,
        title: 'Task status changed in your operations project',
      },
      enabled: false as const,
      maxRetries: 3,
    },
  ];
}
