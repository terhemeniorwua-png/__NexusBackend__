/**
 * Versioned static PITERON product guide for AI context.
 *
 * This content is trusted product documentation authored in-repo. It is NOT
 * user data and must never be mixed with untrusted workspace content.
 */
export const PRODUCT_GUIDE_VERSION = '2026-11-28';

export interface ProductGuideSection {
  id: string;
  title: string;
  tags: string[];
  /** Workspace roles that can perform the primary action, when applicable. */
  allowedRoles?: string[];
  body: string;
}

export const PRODUCT_GUIDE_SECTIONS: ProductGuideSection[] = [
  {
    id: 'creating-a-project',
    title: 'Creating a project',
    tags: ['project', 'create project', 'new project', 'project key', 'workspace project'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER'],
    body: [
      'Who can create projects: Workspace Owners and Project Managers. In Company and Institution workspaces, organization admins/project managers who have the effective Project Manager workspace role can also create projects. Members, collaborators, and viewers cannot create projects.',
      'How to create a project in PITERON:',
      '1. Open the workspace where the project should live.',
      '2. Go to Projects and choose Create project/New project.',
      '3. Enter a Project name (required).',
      '4. Enter a Project key (required). The key must be 2-16 characters and can contain letters, numbers, underscores, or hyphens. Example: NEXUS or NEXUS_WEB.',
      '5. Optionally add description, objectives, category, labels, project type, visibility, team/department scope, and start/due dates.',
      '6. Save/Create the project. PITERON creates the project and assigns the creator as a Project Manager on that project.',
      'API: POST /api/v1/workspaces/:workspaceId/projects with body fields including name (required) and key (required).',
      'If a user does not have permission, explain that they need a Workspace Owner or Project Manager to create the project.',
    ].join('\n'),
  },
  {
    id: 'adding-tasks',
    title: 'Adding tasks',
    tags: ['task', 'tasks', 'create task', 'add task', 'subtask', 'assign task'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER', 'MEMBER'],
    body: [
      'Who can add tasks: Users with task create permission in the project (typically project managers and members with project task access; viewers/collaborators may be limited by project role).',
      'How to add a task:',
      '1. Open the project.',
      '2. Go to Tasks and choose Create task/New task.',
      '3. Enter a task title (required). Optionally add description, assignees, due date, start date, priority, labels, and parent task for subtasks.',
      '4. Save the task. PITERON creates the task in the project and records activity/audit events.',
      'API: POST /api/v1/workspaces/:workspaceId/projects/:projectId/tasks.',
      'Subtasks can be created under a parent task when you have task create access in the same project.',
    ].join('\n'),
  },
  {
    id: 'members-and-roles',
    title: 'Members and roles',
    tags: ['member', 'members', 'invite', 'role', 'roles', 'permission', 'owner', 'admin', 'project manager'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER'],
    body: [
      'Workspace roles in PITERON: OWNER, PROJECT_MANAGER, MEMBER, COLLABORATOR, VIEWER. Organization workspaces also have organization-specific roles mapped to effective workspace roles.',
      'Role mapping highlights: Company/Institution Owners have Owner access. Company/Institution Admins and Company Project Managers have Project Manager effective access. Other organization roles map to Member/Collaborator/Viewer depending on role.',
      'Inviting/managing members:',
      '1. Open Workspace settings or Members.',
      '2. Use Invite member to send an invitation (Owners/Project Managers can manage invitations).',
      '3. Assign the appropriate role. Only owners can perform owner-only actions such as ownership transfer or destructive workspace actions.',
      '4. Project membership is managed inside the project; workspace membership does not automatically grant project access beyond visibility rules.',
      'APIs: workspace member/invitation routes under /api/v1/workspaces/:workspaceId/... and project member routes under /api/v1/workspaces/:workspaceId/projects/:projectId/members.',
    ].join('\n'),
  },
  {
    id: 'reviews',
    title: 'Reviews',
    tags: ['review', 'reviews', 'approval', 'approve', 'request changes', 'submit', 'under review'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER', 'MEMBER'],
    body: [
      'Task reviews are used when a task requires approval or submission review.',
      'How task review works:',
      '1. Assignee completes work and submits the task with a work summary when required. API: POST /api/v1/workspaces/:workspaceId/projects/:projectId/tasks/:taskId/submit.',
      '2. A reviewer starts review, approves, or requests changes. API: POST /api/v1/workspaces/:workspaceId/projects/:projectId/tasks/:taskId/review with decision START_REVIEW, APPROVE, or REQUEST_CHANGES.',
      '3. Requesting changes requires feedback. Self-review of your own submission is not allowed.',
      '4. Approved subtasks contribute to task progress; progress is server-computed.',
      'Permissions: submit/review/approve/request revision depend on project task permissions and review roles.',
    ].join('\n'),
  },
  {
    id: 'channels',
    title: 'Channels',
    tags: ['channel', 'channels', 'chat', 'message', 'messaging', 'announcement', 'general'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER', 'MEMBER'],
    body: [
      'Channels are workspace communication spaces. PITERON can include system channels such as #announcement and #general depending on workspace setup.',
      'How to use channels:',
      '1. Open Messages/Channels in the workspace.',
      '2. Select a channel to read messages. Posting may be restricted by channel policy; if you cannot post, PITERON shows who can post.',
      '3. Workspace managers can create/manage channels based on permissions. API: POST /api/v1/workspaces/:workspaceId/channels, GET /api/v1/workspaces/:workspaceId/channels.',
      '4. Channel members can be managed by authorized users through channel member endpoints.',
      'Respect channel permissions: do not attempt actions you are not authorized to perform.',
    ].join('\n'),
  },
  {
    id: 'forms',
    title: 'Forms',
    tags: ['form', 'forms', 'survey', 'response', 'submit form'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER', 'MEMBER'],
    body: [
      'Forms collect structured responses in a workspace.',
      'How to create and use forms:',
      '1. Open Forms in the workspace.',
      '2. Create a form and add fields. API: POST /api/v1/workspaces/:workspaceId/forms and POST /api/v1/workspaces/:workspaceId/forms/:formId/fields.',
      '3. Share/publish as configured by the form settings and permissions.',
      '4. Users submit responses through the form response endpoint. API: POST /api/v1/workspaces/:workspaceId/forms/:formId/responses.',
      '5. Authorized users can view responses. API: GET /api/v1/workspaces/:workspaceId/forms/:formId/responses.',
    ].join('\n'),
  },
  {
    id: 'automations',
    title: 'Automations',
    tags: ['automation', 'automations', 'workflow', 'rule', 'trigger'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER'],
    body: [
      'Automations run configured workflow rules when supported triggers/events occur.',
      'How to manage automations:',
      '1. Open Automations in the workspace/project area where automation is configured.',
      '2. Create an automation rule with a trigger and action as supported by PITERON.',
      '3. Review permissions before enabling automations that affect shared resources.',
      '4. Monitor automation runs/logs where available.',
      'Only authorized workspace/project managers should configure automations that change project data.',
    ].join('\n'),
  },
  {
    id: 'calendar',
    title: 'Calendar',
    tags: ['calendar', 'event', 'meeting', 'schedule', 'schedule event'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER', 'MEMBER'],
    body: [
      'Calendar helps schedule and track events/meetings in a workspace.',
      'How to create a calendar event:',
      '1. Open Calendar in the workspace.',
      '2. Choose Create event/New event.',
      '3. Enter title, start/end time, and optional description, location, attendees, project, and visibility.',
      '4. Save the event. PITERON stores it in the calendar and applies normal access controls.',
      'AI can propose scheduling an event through the AI Actions proposal flow; it is created only after explicit approval and execution.',
    ].join('\n'),
  },
  {
    id: 'documents',
    title: 'Documents',
    tags: ['document', 'documents', 'doc', 'file doc', 'write document'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER', 'MEMBER'],
    body: [
      'Documents are workspace/project content records in PITERON.',
      'How to create a document:',
      '1. Open Documents in the workspace or project.',
      '2. Choose Create document/New document.',
      '3. Enter a title and content. Optionally associate it with a project/task if supported.',
      '4. Save. PITERON applies workspace/project visibility and permissions.',
      'AI can propose document creation through the AI Actions proposal flow; it is created only after explicit approval and execution.',
    ].join('\n'),
  },
  {
    id: 'files',
    title: 'Files',
    tags: ['file', 'files', 'upload', 'attachment', 'download'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER', 'MEMBER', 'COLLABORATOR'],
    body: [
      'Files can be attached to supported PITERON resources such as tasks/projects depending on permissions.',
      'How to work with files:',
      '1. Open the task/project/resource that supports attachments.',
      '2. Use Upload/Attach file and select the file.',
      '3. PITERON validates file access and stores file metadata securely.',
      '4. Download or view files only when you have permission; private files are never publicly exposed by default.',
    ].join('\n'),
  },
  {
    id: 'insights',
    title: 'Insights',
    tags: ['insight', 'insights', 'analytics', 'report', 'dashboard', 'progress'],
    allowedRoles: ['OWNER', 'PROJECT_MANAGER', 'MEMBER'],
    body: [
      'Insights and reports help teams understand project progress, workload, and activity.',
      'How to use insights:',
      '1. Open Insights, Reports, or Project dashboards in the workspace/project.',
      '2. Review metrics such as task status, progress, workload, and recent activity.',
      '3. Use filters for project/date/team where available.',
      '4. Remember that progress and analytics are computed from PITERON data and permissions; users only see data they are authorized to access.',
    ].join('\n'),
  },
];
