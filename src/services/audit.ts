import { prisma } from '../lib/db.js';

type AuditAction =
  | 'SUBMISSION_CREATED'
  | 'SUBMISSION_APPROVED'
  | 'SUBMISSION_REJECTED'
  | 'FEE_SCHEDULE_SET'
  | 'USER_LOGIN'
  | 'USER_PASSWORD_CHANGED'
  | 'RECEIPT_APPROVAL_SET'
  | 'RECEIPT_FEE_TYPE_SET'
  | 'ADMIN_NOTIFICATION_EMAIL_SET';

export async function writeAudit(params: {
  action: AuditAction;
  actorId: string | null;
  entityType: string;
  entityId: string | null;
  details?: Record<string, unknown>;
  ip?: string | null;
}): Promise<void> {
  await prisma.auditLog.create({
    data: {
      action: params.action,
      actorId: params.actorId,
      entityType: params.entityType,
      entityId: params.entityId,
      details: params.details != null ? JSON.stringify(params.details) : undefined,
      ip: params.ip ?? undefined,
    },
  });
}
