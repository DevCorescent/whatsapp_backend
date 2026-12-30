import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpStatus, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  CurrentTenant, JwtAuthGuard, PaymentGatewaysService, PermissionGuard, RequiresPermission, TenantScope,
  recordAudit, type GatewayInput,
} from '@lib/common';
import { PrismaService } from '@lib/prisma';
import { BillingService } from '../../../../apps/billing/src/billing.service';

/** A white-label reseller's own Razorpay / Stripe accounts, and what clients paid into them. */
@ApiTags('reseller')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionGuard)
@RequiresPermission('whitelabel.manage')
@Controller('reseller/payments')
export class ResellerPaymentsController {
  constructor(
    private readonly gateways: PaymentGatewaysService,
    private readonly billing:  BillingService,
    private readonly prisma:   PrismaService,
  ) {}

  private async guard(scope: TenantScope) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: scope.tenantId }, select: { accountType: true, resellerType: true },
    });
    if (tenant?.accountType !== 'RESELLER' || tenant.resellerType !== 'WHITE_LABEL') {
      throw new ForbiddenException('White-label resellers only');
    }
  }

  @Get('gateways')
  @ApiOperation({ summary: 'Connected payment gateways (secrets are never returned)' })
  async list(@CurrentTenant() scope: TenantScope) {
    await this.guard(scope);
    return this.gateways.listSettings(scope.tenantId);
  }

  @Put('gateways/:provider')
  @ApiOperation({ summary: 'Connect or update a payment gateway' })
  async save(@CurrentTenant() scope: TenantScope, @Param('provider') provider: string, @Body() body: GatewayInput) {
    await this.guard(scope);
    await this.gateways.saveSettings(scope.tenantId, provider, body);
    recordAudit(this.prisma, scope, {
      action: 'UPDATE', resource: 'paymentGateway', resourceId: provider,
      metadata: { keysChanged: Boolean(body.secret), ...(body.isActive !== undefined ? { isActive: body.isActive } : {}) },
    });
    return this.gateways.listSettings(scope.tenantId);
  }

  @Delete('gateways/:provider')
  @ApiOperation({ summary: 'Disconnect a payment gateway' })
  async remove(@CurrentTenant() scope: TenantScope, @Param('provider') provider: string) {
    await this.guard(scope);
    await this.gateways.removeSettings(scope.tenantId, provider);
    recordAudit(this.prisma, scope, { action: 'DELETE', resource: 'paymentGateway', resourceId: provider });
    return { ok: true };
  }

  @Get()
  @ApiOperation({ summary: 'Payments received from clients' })
  async received(@CurrentTenant() scope: TenantScope, @Query('page') page?: number, @Query('limit') limit?: number) {
    await this.guard(scope);
    return this.billing.receivedPayments(scope.tenantId, { page, limit });
  }

  @Post(':id/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Hand over a payment that was held because the reseller wallet was short' })
  async release(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    await this.guard(scope);
    return this.billing.releaseHeldPayment(scope.tenantId, id);
  }
}
