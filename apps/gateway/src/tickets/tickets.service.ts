import { Injectable, NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '@lib/prisma';
import { TenantScope, NotificationsService, MANAGER_ROLES, recordAudit } from '@lib/common';

const COMMENT_MAX = 5000;

@Injectable()
export class TicketsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(
    scope: TenantScope,
    query: {
      page?: number; limit?: number; status?: string; priority?: string;
      assignedToId?: string; conversationId?: string;
    },
  ) {
    const page  = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, query.limit ?? 20);
    const skip  = (page - 1) * limit;

    const where: any = { tenantId: scope.tenantId, businessId: scope.businessId };
    if (query.status)       where.status       = query.status;
    if (query.priority)     where.priority     = query.priority;
    if (query.assignedToId) where.assignedToId = query.assignedToId;
    // So a chat can show its own tickets. Without it the inbox panel asked for one
    // conversation's tickets and was handed the whole workspace's.
    if (query.conversationId) where.conversationId = query.conversationId;

    const [tickets, total] = await Promise.all([
      this.prisma.ticket.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          assignedTo:   { select: { name: true } },
          conversation: {
            select: {
              id:      true,
              contact: { select: { name: true, phone: true } },
            },
          },
        },
      }),
      this.prisma.ticket.count({ where }),
    ]);

    return { tickets, total, page, limit };
  }

  async create(
    scope: TenantScope,
    data: {
      subject: string;
      conversationId?: string;
      contactId?:      string;
      assignedToId?:   string;
      priority?:       string;
      department?:     string;
      slaDeadline?:    string;
      details?:        string;
    },
  ) {
    let conversationId = data.conversationId;
    // The new-ticket form sends the contact. The ticket itself only stores a
    // conversation, so the chat tab can find it. Without this lookup the row was
    // saved with no conversation and both the chat and the detail lost the person.
    if (!conversationId && data.contactId) {
      const conv = await this.prisma.conversation.findFirst({
        where:   { tenantId: scope.tenantId, businessId: scope.businessId, contactId: data.contactId },
        orderBy: { lastMessageAt: 'desc' },
        select:  { id: true },
      });
      if (!conv) throw new BadRequestException('That contact has no conversation to attach this ticket to.');
      conversationId = conv.id;
    }

    const ticket = await this.prisma.ticket.create({
      data: {
        tenantId:       scope.tenantId,
        businessId:     scope.businessId,
        subject:        data.subject,
        conversationId,
        assignedToId:   data.assignedToId,
        priority:       (data.priority ?? 'MEDIUM') as any,
        department:     data.department,
        slaDeadline:    data.slaDeadline ? new Date(data.slaDeadline) : undefined,
        status:         'OPEN',
        // The form has always asked what went wrong and the answer was dropped here. It
        // opens the ticket's comments, which is where the reply to it will be written.
        ...(data.details?.trim() ? {
          comments: { create: {
            tenantId: scope.tenantId,
            authorId: scope.userId,
            body:     data.details.trim().slice(0, COMMENT_MAX),
          } },
        } : {}),
      },
    });

    // Whoever it lands on, or the managers when it lands on nobody — an unassigned
    // ticket that notifies no one is how a ticket sits open for a week. The person who
    // raised it is skipped: they were there.
    const recipients = ticket.assignedToId
      ? { userIds: [ticket.assignedToId] }
      : { roles: MANAGER_ROLES, excludeUserIds: [scope.userId] };
    void this.notifications.notify({
      tenantId:   scope.tenantId,
      businessId: scope.businessId,
      recipients,
      type:       'TICKET_CREATED',
      title:      ticket.assignedToId === scope.userId
        ? `Ticket: ${ticket.subject}`
        : ticket.assignedToId
          ? `Ticket assigned to you: ${ticket.subject}`
          : `New ticket: ${ticket.subject}`,
      body:       `${ticket.priority} priority`,
      href:       `/tickets?t=${ticket.id}`,
      data:       { ticketId: ticket.id, conversationId: ticket.conversationId },
    });

    recordAudit(this.prisma, scope, {
      action:     'CREATE',
      resource:   'ticket',
      resourceId: ticket.id,
      metadata:   { subject: ticket.subject, conversationId: ticket.conversationId },
    });

    return ticket;
  }

  async get(scope: TenantScope, id: string) {
    const ticket = await this.prisma.ticket.findFirst({
      where: { id, tenantId: scope.tenantId, businessId: scope.businessId },
      include: {
        assignedTo:   { select: { id: true, name: true, email: true } },
        conversation: {
          select: {
            id:       true,
            status:   true,
            contact:  { select: { id: true, name: true, phone: true, email: true } },
          },
        },
      },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    return ticket;
  }

  async update(
    scope: TenantScope,
    id: string,
    data: {
      status?:       string;
      priority?:     string;
      assignedToId?: string;
      department?:   string;
      slaDeadline?:  string;
      subject?:      string;
    },
  ) {
    await this.get(scope, id); // 404 guard

    const updateData: any = {};
    if (data.subject      !== undefined) updateData.subject      = data.subject;
    if (data.priority     !== undefined) updateData.priority     = data.priority;
    if (data.assignedToId !== undefined) updateData.assignedToId = data.assignedToId;
    if (data.department   !== undefined) updateData.department   = data.department;
    if (data.slaDeadline  !== undefined) updateData.slaDeadline  = new Date(data.slaDeadline);

    if (data.status !== undefined) {
      updateData.status = data.status;
      if (data.status === 'RESOLVED') updateData.resolvedAt = new Date();
      if (data.status === 'CLOSED')   updateData.closedAt   = new Date();
    }

    return this.prisma.ticket.update({ where: { id }, data: updateData });
  }

  // ── Comments ───────────────────────────────────────────────────────────────

  async listComments(scope: TenantScope, ticketId: string) {
    await this.get(scope, ticketId); // 404 guard
    return this.prisma.ticketComment.findMany({
      where:   { ticketId },
      orderBy: { createdAt: 'asc' },
      select:  { id: true, body: true, createdAt: true, author: { select: { id: true, name: true, avatar: true } } },
    });
  }

  async addComment(scope: TenantScope, ticketId: string, rawBody: unknown) {
    const body = typeof rawBody === 'string' ? rawBody.trim() : '';
    if (!body) throw new BadRequestException('Write a comment first.');
    if (body.length > COMMENT_MAX) throw new BadRequestException(`Keep the comment under ${COMMENT_MAX} characters.`);
    await this.get(scope, ticketId); // 404 guard

    const comment = await this.prisma.ticketComment.create({
      data:   { tenantId: scope.tenantId, ticketId, authorId: scope.userId, body },
      select: { id: true, body: true, createdAt: true, author: { select: { id: true, name: true, avatar: true } } },
    });
    recordAudit(this.prisma, scope, { action: 'COMMENT', resource: 'ticket', resourceId: ticketId });
    return comment;
  }

  async remove(scope: TenantScope, id: string) {
    const ticket = await this.prisma.ticket.findFirst({
      where: { id, tenantId: scope.tenantId, businessId: scope.businessId },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    await this.prisma.ticket.delete({ where: { id } });
    return { deleted: true };
  }
}
