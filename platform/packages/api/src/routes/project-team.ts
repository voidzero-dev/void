import { Hono } from 'hono';
import type { Context } from 'hono';
import { apiError } from '../api-error.ts';
import {
  createOrRefreshProjectInvitation,
  getPendingProjectInvitationsByUserId,
  getProjectInvitations,
  getProjectMembers,
  getProjectsByIds,
  getUser,
  getUsersByIds,
  ProjectTeamMutationError,
  removeProjectMember,
  resendProjectInvitation,
  respondToProjectInvitation,
  revokeProjectInvitation,
  setProjectMemberRole,
} from '../db.ts';
import { sendProjectInvitationEmail } from '../email.ts';
import type { ApiEnv } from '../env.ts';
import { cancelContainerBuildDos } from '../github/cancel-builds.ts';
import { projectAccess } from '../middleware/project-access.ts';
import { PROJECT_PERMISSION_MESSAGES } from '../project-access.ts';
import { proxyTokenRotationWarnings } from '../proxy-token-rotation.ts';
import type {
  ProjectInvitation,
  ProjectInvitationStatus,
  ProjectMember,
  ProjectMemberRole,
  User,
} from '../types.ts';
import { dayBucket, minuteBucket, parseCounter } from './email.ts';

const MEMBER_ROLES = new Set<ProjectMemberRole>(['reader', 'collaborator', 'admin']);
const INVITATION_EMAILS_PER_MINUTE = 5;
const INVITATION_EMAILS_PER_DAY = 50;

type MemberJson = Readonly<{
  user: Readonly<Pick<User, 'id' | 'login'>>;
  role: ProjectMemberRole | 'owner';
  created_at: string;
}>;

type InvitationJson = Readonly<{
  id: string;
  target: Readonly<Pick<User, 'id' | 'login' | 'email'>>;
  target_email: string;
  role: ProjectMemberRole;
  status: ProjectInvitationStatus;
  created_at: string;
  expires_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
}>;

function userSummary(user: User): Pick<User, 'id' | 'login'> {
  return { id: user.id, login: user.login };
}

function memberJson(member: ProjectMember, user: User): MemberJson {
  return {
    user: userSummary(user),
    role: member.role,
    created_at: member.created_at,
  };
}

function effectiveInvitationStatus(invitation: ProjectInvitation): ProjectInvitationStatus {
  if (invitation.status === 'pending' && Date.parse(invitation.expires_at) <= Date.now()) {
    return 'expired';
  }
  return invitation.status;
}

function invitationJson(invitation: ProjectInvitation, target: User): InvitationJson {
  return {
    id: invitation.id,
    target: { ...userSummary(target), email: target.email },
    target_email: invitation.target_email_snapshot,
    role: invitation.role,
    status: effectiveInvitationStatus(invitation),
    created_at: invitation.created_at,
    expires_at: invitation.expires_at,
    accepted_at: invitation.accepted_at,
    revoked_at: invitation.revoked_at,
  };
}

async function readJsonObject(context: Context<ApiEnv>): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await context.req.json();
    return body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseRole(value: unknown): ProjectMemberRole | null {
  return typeof value === 'string' && MEMBER_ROLES.has(value as ProjectMemberRole)
    ? (value as ProjectMemberRole)
    : null;
}

function mutationErrorResponse(context: Context<ApiEnv>, error: unknown): Response {
  if (!(error instanceof ProjectTeamMutationError)) {
    throw error;
  }
  const codes = {
    'project-not-found': 'project_not_found',
    'project-deleting': 'project_deleting',
    'target-user-not-found': 'registered_user_not_found',
    'owner-conflict': 'project_owner_not_member',
    'member-conflict': 'project_member_exists',
    'member-not-found': 'project_member_not_found',
    'invitation-not-found': 'project_invitation_not_found',
    'invitation-not-pending': 'project_invitation_not_pending',
    'invitation-not-target': 'forbidden',
    'invitation-expired': 'project_invitation_expired',
    'pending-invitation-limit': 'too_many_pending_invitations',
    'owner-suspended': 'project_owner_suspended',
    forbidden: 'forbidden',
  } as const satisfies Record<ProjectTeamMutationError['reason'], string>;
  const messages: Record<ProjectTeamMutationError['reason'], string> = {
    'project-not-found': PROJECT_PERMISSION_MESSAGES['not-found'],
    'project-deleting':
      'This project is being deleted. Wait for deletion to finish and select another project.',
    'target-user-not-found':
      'No eligible registered account matches that email. Check the address and ask the person to sign in to this platform before inviting them.',
    'owner-conflict':
      'The project owner already has full access and cannot be managed as a team member. Manage other members instead.',
    'member-conflict':
      'This account is already a project member. Refresh the member list to review its access.',
    'member-not-found':
      'This project member could not be found. Refresh the member list and send a new invitation if access is still needed.',
    'invitation-not-found':
      'This invitation could not be found. Check your pending invitations or ask a project admin or owner to send a new one.',
    'invitation-not-pending':
      'This invitation is no longer pending. If you still need access, ask a project admin or owner to send a new invitation.',
    'invitation-not-target':
      'This invitation belongs to a different account. Sign in with the account that received it, or ask a project admin or owner to invite your current account.',
    'invitation-expired':
      'This invitation has expired. Ask a project admin or owner to resend it, then accept the renewed invitation.',
    'pending-invitation-limit':
      'This project has reached its pending invitation limit. Revoke unused invitations or wait for them to expire, then try again.',
    'owner-suspended': PROJECT_PERMISSION_MESSAGES['owner-suspended'],
    forbidden: PROJECT_PERMISSION_MESSAGES.members,
  };
  return apiError(context, error.status, codes[error.reason], messages[error.reason]);
}

export async function deliverInvitation(
  context: Context<ApiEnv>,
  invitation: ProjectInvitation,
  target: User,
  projectSlug: string,
): Promise<{ status: 'sent' | 'not_configured' | 'rate_limited' | 'failed' }> {
  if (!context.env.EMAIL || !target.email) {
    return { status: 'not_configured' };
  }
  try {
    if (!(await consumeInvitationEmailDelivery(context.env.ROUTING, invitation.project_id))) {
      return { status: 'rate_limited' };
    }
    await sendProjectInvitationEmail(context.env, {
      to: target.email,
      invitationId: invitation.id,
      projectSlug,
      inviterLogin: context.get('user').login,
      role: invitation.role,
    });
    return { status: 'sent' };
  } catch (error) {
    console.error('[api] project invitation email delivery failed', {
      invitationId: invitation.id,
      error,
    });
    return { status: 'failed' };
  }
}

/**
 * Approximate per-project delivery limit. KV can briefly undercount concurrent
 * requests across colos, which is acceptable for an email abuse guard. The
 * counter is consumed before sending so provider failures cannot be retried to
 * generate unlimited delivery attempts.
 */
async function consumeInvitationEmailDelivery(
  kv: KVNamespace,
  projectId: string,
): Promise<boolean> {
  const now = new Date();
  const minuteKey = `project-invitation-email-rate:${projectId}:${minuteBucket(now)}`;
  const dayKey = `project-invitation-email-rate:${projectId}:${dayBucket(now)}`;
  const [minuteRaw, dayRaw] = await Promise.all([kv.get(minuteKey), kv.get(dayKey)]);
  const minuteCount = parseCounter(minuteRaw);
  const dayCount = parseCounter(dayRaw);

  if (minuteCount >= INVITATION_EMAILS_PER_MINUTE || dayCount >= INVITATION_EMAILS_PER_DAY) {
    return false;
  }
  await Promise.all([
    kv.put(minuteKey, String(minuteCount + 1), { expirationTtl: 5 * 60 }),
    kv.put(dayKey, String(dayCount + 1), { expirationTtl: 25 * 60 * 60 }),
  ]);
  return true;
}

function invalidRole(context: Context) {
  return apiError(context, 400, 'invalid_role', 'The role must be reader, collaborator or admin.');
}

export const projectTeamRoutes = new Hono<ApiEnv>()
  .get('/:id/members', projectAccess('read'), async (context) => {
    const access = context.get('projectAccess');
    const projectId = access.project.id;
    const members = await getProjectMembers(context.get('db'), projectId);
    const warnings = await proxyTokenRotationWarnings(
      context.get('db'),
      projectId,
      access.role,
      !!context.get('deployScope'),
    );
    return context.json({
      members: [
        {
          user: userSummary(access.owner),
          role: 'owner' as const,
          created_at: access.project.created_at,
        },
        ...members.map(({ member, user }) => memberJson(member, user)),
      ],
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  })

  .get('/:id/invitations', projectAccess('members'), async (context) => {
    const projectId = context.get('projectAccess').project.id;
    const invitations = await getProjectInvitations(context.get('db'), projectId);
    const targets = await getUsersByIds(
      context.get('db'),
      invitations.map((invitation) => invitation.target_user_id),
    );
    const targetsById = new Map(targets.map((target) => [target.id, target]));
    return context.json({
      invitations: invitations.flatMap((invitation) => {
        const target = targetsById.get(invitation.target_user_id);
        return target ? [invitationJson(invitation, target)] : [];
      }),
    });
  })

  .post('/:id/invitations', projectAccess('members'), async (context) => {
    const access = context.get('projectAccess');
    const projectId = access.project.id;
    const body = await readJsonObject(context);
    const role = parseRole(body?.role);
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      return apiError(
        context,
        400,
        'invalid_email',
        'Enter the email address of a registered account.',
      );
    }
    if (!role) {
      return invalidRole(context);
    }
    try {
      const result = await createOrRefreshProjectInvitation(context.get('db'), {
        projectId,
        email,
        role,
        actorUserId: context.get('user').id,
      });
      const delivery = await deliverInvitation(
        context,
        result.invitation,
        result.target,
        access.project.slug,
      );
      return context.json(
        {
          invitation: invitationJson(result.invitation, result.target),
          refreshed: result.refreshed,
          delivery,
        },
        result.refreshed ? 200 : 201,
      );
    } catch (error) {
      return mutationErrorResponse(context, error);
    }
  })

  .post('/:id/invitations/:invitationId/resend', projectAccess('members'), async (context) => {
    const access = context.get('projectAccess');
    const projectId = access.project.id;
    try {
      const result = await resendProjectInvitation(context.get('db'), {
        projectId,
        invitationId: context.req.param('invitationId'),
        actorUserId: context.get('user').id,
      });
      return context.json({
        invitation: invitationJson(result.invitation, result.target),
        delivery: await deliverInvitation(
          context,
          result.invitation,
          result.target,
          access.project.slug,
        ),
      });
    } catch (error) {
      return mutationErrorResponse(context, error);
    }
  })

  .delete('/:id/invitations/:invitationId', projectAccess('members'), async (context) => {
    const projectId = context.get('projectAccess').project.id;
    try {
      await revokeProjectInvitation(context.get('db'), {
        projectId,
        invitationId: context.req.param('invitationId'),
        actorUserId: context.get('user').id,
      });
      return context.body(null, 204);
    } catch (error) {
      return mutationErrorResponse(context, error);
    }
  })

  .patch('/:id/members/:userId', projectAccess('members'), async (context) => {
    const projectId = context.get('projectAccess').project.id;
    const body = await readJsonObject(context);
    const role = parseRole(body?.role);
    if (!role) {
      return invalidRole(context);
    }
    try {
      const { member, cancelledBuilds } = await setProjectMemberRole(context.get('db'), {
        projectId,
        subjectUserId: context.req.param('userId'),
        role,
        actorUserId: context.get('user').id,
      });
      await cancelContainerBuildDos(
        context.env,
        cancelledBuilds,
        'github connection authorizer lost admin access',
      );
      const user = await getUser(context.get('db'), member.user_id);
      if (!user) {
        return apiError(
          context,
          404,
          'project_member_not_found',
          'This project member could not be found. Refresh the member list and send a new invitation if access is still needed.',
        );
      }
      return context.json({ member: memberJson(member, user) });
    } catch (error) {
      return mutationErrorResponse(context, error);
    }
  })

  .delete('/:id/members/:userId', projectAccess('members'), async (context) => {
    const projectId = context.get('projectAccess').project.id;
    try {
      const { cancelledBuilds } = await removeProjectMember(context.get('db'), {
        projectId,
        subjectUserId: context.req.param('userId'),
        actorUserId: context.get('user').id,
      });
      await cancelContainerBuildDos(
        context.env,
        cancelledBuilds,
        'github connection authorizer removed from project',
      );
      return context.body(null, 204);
    } catch (error) {
      return mutationErrorResponse(context, error);
    }
  })

  .post('/:id/leave', projectAccess('read'), async (context) => {
    const access = context.get('projectAccess');
    const projectId = access.project.id;
    if (access.role === 'owner') {
      return apiError(
        context,
        409,
        'project_owner_cannot_leave',
        'The project owner cannot leave. Ask a platform administrator to transfer ownership before leaving the project.',
      );
    }
    try {
      const { cancelledBuilds } = await removeProjectMember(context.get('db'), {
        projectId,
        subjectUserId: context.get('user').id,
        actorUserId: context.get('user').id,
      });
      await cancelContainerBuildDos(
        context.env,
        cancelledBuilds,
        'github connection authorizer removed from project',
      );
      return context.body(null, 204);
    } catch (error) {
      return mutationErrorResponse(context, error);
    }
  });

export const myProjectInvitationRoutes = new Hono<ApiEnv>().get(
  '/project-invitations',
  async (context) => {
    const invitations = await getPendingProjectInvitationsByUserId(
      context.get('db'),
      context.get('user').id,
    );
    const projectIds = Array.from(new Set(invitations.map((invitation) => invitation.project_id)));
    const projects = await getProjectsByIds(context.get('db'), projectIds);
    const projectsById = new Map(projects.map((project) => [project.id, project]));
    const users = await getUsersByIds(
      context.get('db'),
      Array.from(
        new Set([
          ...projects.map((project) => project.user_id),
          ...invitations.map((invitation) => invitation.invited_by_user_id),
        ]),
      ),
    );
    const usersById = new Map(users.map((user) => [user.id, user]));

    return context.json({
      invitations: invitations.flatMap((invitation) => {
        const project = projectsById.get(invitation.project_id);
        if (!project) {
          return [];
        }
        const owner = usersById.get(project.user_id);
        const inviter = usersById.get(invitation.invited_by_user_id);
        return [
          {
            id: invitation.id,
            project: {
              id: project.id,
              slug: project.slug,
              owner: owner ? userSummary(owner) : { id: project.user_id, login: null },
            },
            invited_by: inviter
              ? userSummary(inviter)
              : { id: invitation.invited_by_user_id, login: null },
            role: invitation.role,
            created_at: invitation.created_at,
            expires_at: invitation.expires_at,
          },
        ];
      }),
    });
  },
);

async function respond(
  context: Context<ApiEnv, '/:invitationId/accept' | '/:invitationId/decline'>,
  response: 'accept' | 'decline',
) {
  try {
    const result = await respondToProjectInvitation(context.get('db'), {
      invitationId: context.req.param('invitationId'),
      actorUserId: context.get('user').id,
      response,
    });
    if (response === 'decline') {
      return context.body(null, 204);
    }
    if (!result.member) {
      throw new Error('accepted project invitation has no membership');
    }
    return context.json({ member: memberJson(result.member, context.get('user')) });
  } catch (error) {
    return mutationErrorResponse(context, error);
  }
}

export const projectInvitationResponseRoutes = new Hono<ApiEnv>()
  .post('/:invitationId/accept', (context) => respond(context, 'accept'))
  .post('/:invitationId/decline', (context) => respond(context, 'decline'));
