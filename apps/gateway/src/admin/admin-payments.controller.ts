import { Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  CurrentTenant, JwtAuthGuard, PaymentGatewaysService, PermissionsService, TenantScope, recordAudit, type GatewayInput,
} from '@lib/common';
import { PrismaService } from '@lib/prisma';
import { WithdrawalsService } from '../reseller/withdrawals.service';

/** The platform's own payment gateways, and resellers' withdrawal requests. */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('admin')
export class AdminPaymentsController {
  constructor(
    private readonly gateways:    PaymentGatewaysService,
    private readonly withdrawals: WithdrawalsService,
    private readonly permissions: PermissionsService,
    private readonly prisma:      PrismaService,
  ) {}

  /** Where all of the platform's money lands, so not something staff can be handed. */
  private async ownerOnly(scope: TenantScope): Promise<string> {
    if (scope.role !== 'SUPER_ADMIN') throw new ForbiddenException('Super admin only');
    return this.gateways.platformId();
  }

  private async canPay(scope: TenantScope) {
    if (scope.role === 'SUPER_ADMIN') return;
    if (!(await this.permissions.can(scope.userId, 'platform.commissions.manage'))) {
      throw new ForbiddenException('You do not have access to this part of the admin panel.');
    }
  }

  @Get('payment-gateways')
  @ApiOperation({ summary: "The platform's payment gateways (secrets are never returned)" })
  async list(@CurrentTenant() scope: TenantScope) {
    return this.gateways.listSettings(await this.ownerOnly(scope));
  }

  @Put('payment-gateways/:provider')
  @ApiOperation({ summary: 'Connect, update or switch a platform gateway' })
  async save(@CurrentTenant() scope: TenantScope, @Param('provider') provider: string, @Body() body: GatewayInput) {
    const platformId = await this.ownerOnly(scope);
    await this.gateways.saveSettings(platformId, provider, body);
    recordAudit(this.prisma, scope, {
      action: 'UPDATE', resource: 'paymentGateway', resourceId: provider,
      metadata: { keysChanged: Boolean(body.secret), ...(body.isActive !== undefined ? { isActive: body.isActive } : {}) },
    });
    return this.gateways.listSettings(platformId);
  }

  @Delete('payment-gateways/:provider')
  @ApiOperation({ summary: 'Disconnect a platform gateway' })
  async remove(@CurrentTenant() scope: TenantScope, @Param('provider') provider: string) {
    await this.gateways.removeSettings(await this.ownerOnly(scope), provider);
    recordAudit(this.prisma, scope, { action: 'DELETE', resource: 'paymentGateway', resourceId: provider });
    return { ok: true };
  }

  @Get('withdrawals')
  @ApiOperation({ summary: 'Reseller withdrawal requests' })
  async listWithdrawals(
    @CurrentTenant() scope: TenantScope,
    @Query('status') status?: string, @Query('page') page?: number, @Query('limit') limit?: number,
  ) {
    await this.canPay(scope);
    return this.withdrawals.list({ status, page, limit });
  }

  @Patch('withdrawals/:id')
  @ApiOperation({ summary: 'Mark a withdrawal paid, or reject it and return the money' })
  async decide(
    @CurrentTenant() scope: TenantScope, @Param('id') id: string,
    @Body() body: { status?: string; reference?: string; note?: string },
  ) {
    await this.canPay(scope);
    return this.withdrawals.decide(scope, id, body);
  }
}
