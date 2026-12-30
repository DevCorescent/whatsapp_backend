import { PrismaService } from '@lib/prisma';

/**
 * One row in the activity log.
 *
 * Not awaited and never thrown: the log records work that already happened, so failing to
 * write it must not undo or slow down the work itself.
 */
export function recordAudit(
  prisma: PrismaService,
  scope: { tenantId: string; userId?: string | null },
  row: { action: string; resource: string; resourceId?: string; metadata?: Record<string, unknown> },
): void {
  void prisma.auditLog.create({
    data: {
      tenantId:   scope.tenantId,
      userId:     scope.userId || null,
      action:     row.action,
      resource:   row.resource,
      resourceId: row.resourceId,
      metadata:   row.metadata as any,
    },
  }).catch(() => undefined);
}
