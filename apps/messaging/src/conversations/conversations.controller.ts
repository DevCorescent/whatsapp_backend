import {
  Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard, CurrentTenant, TenantScope, PermissionGuard, RequiresPermission } from '@lib/common';
import { ConversationsService } from './conversations.service';

@ApiTags('conversations')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionGuard)
@RequiresPermission('conversations.view')
@Controller('conversations')
export class ConversationsController {
  constructor(private readonly svc: ConversationsService) {}

  @Get()
  @ApiOperation({ summary: 'List conversations with filters' })
  findAll(
    @CurrentTenant() scope: TenantScope,
    @Query('page')         page?: string,
    @Query('limit')        limit?: string,
    @Query('status')       status?: string,
    @Query('search')       search?: string,
    @Query('assignedToId') assignedToId?: string,
    @Query('isAiActive')   isAiActive?: string,
    @Query('hasAiReply')   hasAiReply?: string,
    @Query('hasAssignee') hasAssignee?: string,
    @Query('whatsappIntegrationId') whatsappIntegrationId?: string,
  ) {
    return this.svc.findAll(scope, {
      page:         page  ? Number(page)  : undefined,
      limit:        limit ? Number(limit) : undefined,
      status,
      search,
      assignedToId,
      isAiActive:   isAiActive != null ? isAiActive === 'true' : undefined,
      hasAiReply:   hasAiReply === 'true' ? true : undefined,
      hasAssignee:  hasAssignee === 'true' ? true : undefined,
      whatsappIntegrationId,
    });
  }

  // Declared before `:id` so "start" is never read as a conversation id.
  @Post('start')
  @RequiresPermission('messages.send')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Open a chat with a number, creating the contact if needed' })
  start(@CurrentTenant() scope: TenantScope, @Body() body: any) {
    return this.svc.startConversation(scope, body);
  }

  // Declared above `:id`, which would otherwise read this as a conversation called
  // "agents". Nest matches in declaration order.
  /**
   * Your own stored Away/Busy, so a reload restores what you chose.
   *
   * The header asked `/api/auth/me` for this, which is not a route — it fell into
   * NextAuth's catch-all and answered 400 on every page load. The fetch swallowed the
   * error, so nothing broke visibly; the override simply never came back after a reload
   * and the console carried a 400 all day.
   */
  @Get('presence')
  @ApiOperation({ summary: 'Your own stored Away/Busy, if any' })
  getPresence(@CurrentTenant() scope: TenantScope) {
    return this.svc.myPresence(scope);
  }

  @Patch('presence')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Set or clear your own Away/Busy' })
  setPresence(@CurrentTenant() scope: TenantScope, @Body() body: { status?: string | null }) {
    return this.svc.setPresence(scope, body?.status ?? null);
  }

  @Get('agents')
  @ApiOperation({ summary: 'Teammates a conversation can be assigned to' })
  agents(@CurrentTenant() scope: TenantScope) {
    return this.svc.assignableAgents(scope);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a conversation by ID' })
  findOne(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Query('page') page?: string,
  ) {
    return this.svc.findOne(scope, id, { page: Number(page) || 1 });
  }

  @Get(':id/notes')
  @ApiOperation({ summary: 'Internal notes on a conversation' })
  notes(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.listNotes(scope, id);
  }

  @Delete(':id/notes/:noteId')
  @RequiresPermission('messages.send')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a note you left — notes only, never a sent message' })
  deleteNote(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Param('noteId') noteId: string,
  ) {
    return this.svc.deleteNote(scope, id, noteId);
  }

  @Post(':id/template')
  @RequiresPermission('messages.send')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Send an approved template — the only message that reaches a closed window' })
  sendTemplate(@CurrentTenant() scope: TenantScope, @Param('id') id: string, @Body() body: any) {
    return this.svc.sendTemplate(scope, id, body);
  }

  @Get(':id/messages')
  @ApiOperation({ summary: 'Get messages in a conversation' })
  getMessages(
    @CurrentTenant() scope: TenantScope,
    @Param('id')    id: string,
    @Query('page')  page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.svc.getMessages(scope, id, {
      page:  page  ? Number(page)  : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update conversation status, assignment or AI toggle' })
  update(@CurrentTenant() scope: TenantScope, @Param('id') id: string, @Body() body: any) {
    return this.svc.update(scope, id, body);
  }

  @Post(':id/messages')
  @RequiresPermission('messages.send')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Send an outbound message (or internal note)' })
  sendMessage(
    @CurrentTenant() scope: TenantScope,
    @Param('id')    id: string,
    @Body()         body: any,
  ) {
    return this.svc.sendMessage(scope, id, body);
  }
}
