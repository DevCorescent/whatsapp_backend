import {
  Controller, Get, Post, Body, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard, CurrentTenant, TenantScope, PermissionGuard, RequiresPermission } from '@lib/common';
import { BillingService, type PayWith, type PaymentResult } from '../../../../apps/billing/src/billing.service';

/**
 * Gateway billing proxy — forwards all /billing/* routes to BillingService
 * so the frontend can reach billing without switching ports.
 */
@ApiTags('billing')
@RequiresPermission('billing.manage')
@Controller('billing')
export class GatewayBillingController {
  constructor(private readonly svc: BillingService) {}

  @Get('plans/public')
  @ApiOperation({ summary: 'List public plans for landing page (no auth)' })
  getPublicPlans(@Query('resellerId') resellerId?: string) {
    return this.svc.getPublicPlans(resellerId);
  }

  @Get('plans')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'List available plans' })
  getPlans(@CurrentTenant() scope: TenantScope) {
    return this.svc.getPlans(scope);
  }

  @Get()
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'Get billing status (plan, usage, invoices)' })
  getBilling(@CurrentTenant() scope: TenantScope) {
    return this.svc.getBillingStatus(scope);
  }

  @Get('subscription')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'Get current subscription' })
  getSubscription(@CurrentTenant() scope: TenantScope) {
    return this.svc.getSubscription(scope);
  }

  @Post('checkout')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'Checkout a plan' })
  checkout(@CurrentTenant() scope: TenantScope, @Body('planId') planId: string, @Body() pay: PayWith) {
    return this.svc.checkout(scope, planId, pay);
  }

  @Post('renew')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'Create a payment order to renew the current plan early' })
  renewSubscription(@CurrentTenant() scope: TenantScope, @Body() pay: PayWith) {
    return this.svc.createRenewalOrder(scope, pay);
  }

  @Get('methods')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'How this account can pay (Razorpay, Stripe, or neither)' })
  paymentMethods(@CurrentTenant() scope: TenantScope) {
    return this.svc.paymentMethods(scope);
  }

  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'Confirm a payment with the provider and hand over what was bought' })
  confirmPayment(@CurrentTenant() scope: TenantScope, @Body() body: PaymentResult) {
    return this.svc.confirmPayment(scope, body);
  }

  @Post('cancel')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  cancelSubscription(@CurrentTenant() scope: TenantScope, @Body('reason') reason?: string) {
    return this.svc.cancelSubscription(scope, reason);
  }

  @Post('resume')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  resumeSubscription(@CurrentTenant() scope: TenantScope) {
    return this.svc.resumeSubscription(scope);
  }

  @Get('change')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  getPlanChangeQuote(
    @CurrentTenant() scope: TenantScope,
    @Query('planId') planId: string,
  ) {
    return this.svc.getPlanChangeQuote(scope, planId);
  }

  @Post('change')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  changePlan(@CurrentTenant() scope: TenantScope, @Body('planId') planId: string, @Body() pay: PayWith) {
    return this.svc.changePlan(scope, planId, pay);
  }

  @Get('ai-credits')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'AI credits left, and the packs on offer' })
  aiCredits(@CurrentTenant() scope: TenantScope) {
    return this.svc.aiCredits(scope);
  }

  @Post('ai-credits/order')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'Start paying for a pack of extra AI credits' })
  createAiCreditOrder(@CurrentTenant() scope: TenantScope, @Body('packId') packId: string, @Body() pay: PayWith) {
    return this.svc.createAiCreditOrder(scope, packId, pay);
  }

  @Post('portal')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @ApiOperation({ summary: 'Get billing portal URL' })
  getBillingPortal(@CurrentTenant() scope: TenantScope) {
    return this.svc.getBillingPortal(scope);
  }
}
