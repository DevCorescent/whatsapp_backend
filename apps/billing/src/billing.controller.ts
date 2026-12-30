import {
  Controller, Get, Post, Patch, Body, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard, CurrentTenant, TenantScope } from '@lib/common';
import { BillingService, type PayWith, type PaymentResult } from './billing.service';

@ApiTags('billing')
@Controller('billing')
export class BillingController {
  constructor(private readonly svc: BillingService) {}

  // ── Public: plans list ─────────────────────────────────────────────────────

  @Get('plans')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'List available plans' })
  getPlans(@CurrentTenant() scope: TenantScope) {
    return this.svc.getPlans(scope);
  }

  // ── Authenticated endpoints ────────────────────────────────────────────────

  /**
   * GET /billing — unified billing status matching Next.js /api/billing shape.
   * Returns subscription info + usage for the current tenant.
   */
  @Get()
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get full billing status (plan, usage, invoices)' })
  getBilling(@CurrentTenant() scope: TenantScope) {
    return this.svc.getBillingStatus(scope);
  }

  @Get('subscription')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get current subscription' })
  getSubscription(@CurrentTenant() scope: TenantScope) {
    return this.svc.getSubscription(scope);
  }

  /**
   * POST /billing/checkout — unified checkout.
   * Free plan: assigns directly. Paid plan: creates Razorpay order.
   */
  @Post('checkout')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Checkout a plan (free assignment or Razorpay order)' })
  checkout(
    @CurrentTenant() scope: TenantScope,
    @Body('planId') planId: string,
    @Body() pay: PayWith,
  ) {
    return this.svc.checkout(scope, planId, pay);
  }

  @Post('renew')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Create a payment order to renew the current plan early' })
  renewSubscription(@CurrentTenant() scope: TenantScope, @Body() pay: PayWith) {
    return this.svc.createRenewalOrder(scope, pay);
  }

  /**
   * POST /billing/verify-payment — verify a Razorpay payment signature and
   * activate the subscription or apply a plan change.
   */

  @Get('ai-credits')
  @ApiOperation({ summary: 'AI credits left, and the packs on offer' })
  aiCredits(@CurrentTenant() scope: TenantScope) {
    return this.svc.aiCredits(scope);
  }

  @Post('ai-credits/order')
  @ApiOperation({ summary: 'Start paying for a pack of extra AI credits' })
  createAiCreditOrder(@CurrentTenant() scope: TenantScope, @Body('packId') packId: string, @Body() pay: PayWith) {
    return this.svc.createAiCreditOrder(scope, packId, pay);
  }

  @Get('methods')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'How this account can pay (Razorpay, Stripe, or neither)' })
  paymentMethods(@CurrentTenant() scope: TenantScope) {
    return this.svc.paymentMethods(scope);
  }

  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Confirm a payment with the provider and hand over what was bought' })
  confirmPayment(@CurrentTenant() scope: TenantScope, @Body() body: PaymentResult) {
    return this.svc.confirmPayment(scope, body);
  }

  @Post('cancel')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Cancel subscription at period end' })
  cancelSubscription(
    @CurrentTenant() scope: TenantScope,
    @Body('reason') reason?: string,
  ) {
    return this.svc.cancelSubscription(scope, reason);
  }

  @Post('resume')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Resume a subscription scheduled for cancellation' })
  resumeSubscription(@CurrentTenant() scope: TenantScope) {
    return this.svc.resumeSubscription(scope);
  }

  @Get('change')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get a proration quote for a plan change' })
  getPlanChangeQuote(
    @CurrentTenant() scope: TenantScope,
    @Query('planId') planId: string,
  ) {
    return this.svc.getPlanChangeQuote(scope, planId);
  }

  @Post('change')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Checkout / apply a pending plan change' })
  changePlan(
    @CurrentTenant() scope: TenantScope,
    @Body('planId') planId: string,
    @Body() pay: PayWith,
  ) {
    return this.svc.changePlan(scope, planId, pay);
  }

  @Post('portal')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Create a Stripe billing portal session' })
  getBillingPortal(@CurrentTenant() scope: TenantScope) {
    return this.svc.getBillingPortal(scope);
  }

  @Get('wallet')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get wallet balance' })
  getWallet(@CurrentTenant() scope: TenantScope) {
    return this.svc.getWallet(scope);
  }

  @Get('wallet/transactions')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'List wallet transactions' })
  getWalletTransactions(
    @CurrentTenant() scope: TenantScope,
    @Query('page')  page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.svc.getWalletTransactions(scope, {
      page:  page  ? Number(page)  : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Patch('wallet')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Update wallet low-balance alert threshold' })
  updateWalletThreshold(
    @CurrentTenant() scope: TenantScope,
    @Body('thresholdMinor') thresholdMinor: number,
  ) {
    return this.svc.updateWalletThreshold(scope, thresholdMinor);
  }
}
