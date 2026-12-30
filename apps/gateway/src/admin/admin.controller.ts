import {
  Controller, Get, Post, Patch, Put, Delete, Body, Param, Query, UseGuards, Res, HttpCode, HttpStatus,
  UseInterceptors, UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiConsumes } from '@nestjs/swagger';
import { JwtAuthGuard, CurrentTenant, TenantScope } from '@lib/common';
import { Response } from 'express';
import { AdminService } from './admin.service';

@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('admin')
export class AdminController {
  constructor(private readonly svc: AdminService) {}

  @Get('stats')
  @ApiOperation({ summary: 'Platform-wide stats (super admin)' })
  stats(@CurrentTenant() scope: TenantScope) {
    return this.svc.getStats(scope);
  }

  @Get('revenue')
  @ApiOperation({ summary: 'Revenue summary (super admin)' })
  revenue(@CurrentTenant() scope: TenantScope, @Query('range') range?: string) {
    return this.svc.getRevenue(scope, { range });
  }

  @Get('reports')
  @ApiOperation({ summary: 'Detailed platform reports with date range (super admin)' })
  reports(
    @CurrentTenant() scope: TenantScope,
    @Query('from') from?: string,
    @Query('to')   to?: string,
  ) {
    return this.svc.getReports(scope, { from, to });
  }

  @Get('reports/export')
  @ApiOperation({ summary: 'Download platform report as CSV' })
  async reportsExport(
    @CurrentTenant() scope: TenantScope,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to')   to?: string,
  ) {
    const csv = await this.svc.getReportsCsv(scope, { from, to });
    const filename = `platform-report-${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  }

  @Get('revenue/export')
  @ApiOperation({ summary: 'Revenue CSV export (super admin)' })
  async revenueExport(
    @CurrentTenant() scope: TenantScope,
    @Res() res: Response,
    @Query('days') days?: string,
  ) {
    const csv = await this.svc.getRevenueExport(scope, { days: days ? Number(days) : undefined });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="revenue-export.csv"');
    res.send(csv);
  }

  @Get('tenants')
  @ApiOperation({ summary: 'List all tenants (super admin)' })
  listTenants(
    @CurrentTenant() scope: TenantScope,
    @Query('page')        page?: string,
    @Query('limit')       limit?: string,
    @Query('search')      search?: string,
    @Query('accountType') accountType?: string,
    @Query('planId')      planId?: string,
    @Query('isActive')    isActive?: string,
  ) {
    return this.svc.listTenants(scope, {
      page:   page  ? Number(page)  : undefined,
      limit:  limit ? Number(limit) : undefined,
      search,
      accountType,
      planId,
      isActive,
    });
  }

  /**
   * Create a customer by hand.
   *
   * The Add customer button in the admin panel has always posted here and there has
   * never been a handler, so it answered 404 and the only way into the platform was
   * public sign-up.
   */
  @Post('tenants')
  @ApiOperation({ summary: 'Provision a customer or reseller workspace (super admin)' })
  provisionTenant(
    @CurrentTenant() scope: TenantScope,
    @Body() body: {
      name?: string; slug?: string; ownerEmail?: string; plan?: string;
      trialDays?: number; accountType?: string; resellerType?: string;
      commissionRate?: number; resellerId?: string | null;
    },
  ) {
    return this.svc.provisionTenant(scope, body);
  }

  @Get('tenants/:id')
  @ApiOperation({ summary: 'Get a tenant with full details (super admin)' })
  getTenant(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.getTenant(scope, id);
  }

  @Patch('tenants/:id')
  @ApiOperation({ summary: 'Update a tenant (super admin)' })
  updateTenant(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Body() body: {
      isActive?: boolean; name?: string; categoryId?: string;
      accountType?: string; resellerType?: string | null; commissionRate?: number | null;
    },
  ) {
    return this.svc.updateTenant(scope, id, body);
  }

  @Get('tenants/:id/contacts')
  @ApiOperation({ summary: 'List contacts for a tenant (super admin)' })
  getTenantContacts(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Query('page')   page?: string,
    @Query('limit')  limit?: string,
    @Query('search') search?: string,
  ) {
    return this.svc.adminGetTenantContacts(scope, id, {
      page:   page  ? Number(page)  : undefined,
      limit:  limit ? Number(limit) : undefined,
      search,
    });
  }

  @Post('tenants/:id/reset-password')
  @ApiOperation({ summary: 'Reset a user password (super admin)' })
  resetPassword(
    @CurrentTenant() scope: TenantScope,
    @Param('id') userId: string,
    @Body('newPassword') newPassword: string,
  ) {
    return this.svc.adminResetPassword(scope, userId, newPassword);
  }

  @Get('tenants/:id/wallet')
  @ApiOperation({ summary: 'Get wallet for a tenant (super admin)' })
  getTenantWallet(@CurrentTenant() scope: TenantScope, @Param('id') tenantId: string) {
    return this.svc.adminGetTenantWallet(scope, tenantId);
  }

  @Post('tenants/:id/wallet')
  @ApiOperation({ summary: 'Add or deduct wallet credit for a tenant — signed paise (super admin)' })
  adjustWallet(
    @CurrentTenant() scope: TenantScope,
    @Param('id') tenantId: string,
    @Body('amountMinor') amountMinor: number | undefined,
    @Body('amount') amount: number | undefined,
    @Body('note') note: string,
  ) {
    // The panel sends `amountMinor`; `amount` is accepted for older callers.
    return this.svc.adminAdjustWallet(scope, tenantId, amountMinor ?? amount ?? NaN, note);
  }

  @Post('tenants/:id/plan')
  @ApiOperation({ summary: 'Assign a plan to a tenant (super admin)' })
  assignPlan(
    @CurrentTenant() scope: TenantScope,
    @Param('id')           tenantId: string,
    @Body('planId')        planId: string,
    @Body('billingCycle')  billingCycle: string,
  ) {
    return this.svc.assignPlan(scope, tenantId, planId, billingCycle ?? 'MONTHLY');
  }

  @Get('audit-logs/export')
  @ApiOperation({ summary: 'Audit log CSV export (super admin)' })
  async exportAuditLogs(
    @CurrentTenant() scope: TenantScope,
    @Res() res: Response,
    @Query('tenantId') tenantId?: string,
    @Query('q')        q?: string,
  ) {
    const csv = await this.svc.exportAuditLogs(scope, { tenantId, q });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.csv"');
    res.send(csv);
  }

  @Get('audit-logs')
  @ApiOperation({ summary: 'List audit logs (super admin)' })
  listAuditLogs(
    @CurrentTenant() scope: TenantScope,
    @Query('tenantId') tenantId?: string,
    @Query('page')     page?: string,
    @Query('limit')    limit?: string,
    @Query('q')        q?: string,
  ) {
    return this.svc.listAuditLogs(scope, {
      tenantId,
      page:  page  ? Number(page)  : undefined,
      limit: limit ? Number(limit) : undefined,
      q,
    });
  }

  @Get('plans')
  @ApiOperation({ summary: 'List all plans (super admin)' })
  listPlans(@CurrentTenant() scope: TenantScope) {
    return this.svc.listPlans(scope);
  }

  @Post('plans')
  @ApiOperation({ summary: 'Create a plan (super admin)' })
  createPlan(@CurrentTenant() scope: TenantScope, @Body() body: any) {
    return this.svc.createPlan(scope, body);
  }

  @Patch('plans/:id')
  @ApiOperation({ summary: 'Update a plan (super admin)' })
  updatePlan(@CurrentTenant() scope: TenantScope, @Param('id') id: string, @Body() body: any) {
    return this.svc.updatePlan(scope, id, body);
  }

  @Get('ai-credit-packs')
  @ApiOperation({ summary: 'Packs of extra AI replies on sale (super admin)' })
  listAiCreditPacks(@CurrentTenant() scope: TenantScope) {
    return this.svc.listAiCreditPacks(scope);
  }

  @Post('ai-credit-packs')
  @ApiOperation({ summary: 'Put a pack of extra AI replies on sale (super admin)' })
  createAiCreditPack(@CurrentTenant() scope: TenantScope, @Body() body: any) {
    return this.svc.createAiCreditPack(scope, body ?? {});
  }

  @Patch('ai-credit-packs/:id')
  @ApiOperation({ summary: 'Change a pack of extra AI replies (super admin)' })
  updateAiCreditPack(@CurrentTenant() scope: TenantScope, @Param('id') id: string, @Body() body: any) {
    return this.svc.updateAiCreditPack(scope, id, body ?? {});
  }

  @Delete('ai-credit-packs/:id')
  @ApiOperation({ summary: 'Take a pack of extra AI replies off sale (super admin)' })
  deleteAiCreditPack(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.deleteAiCreditPack(scope, id);
  }

  @Get('categories')
  @ApiOperation({ summary: 'List business categories (super admin)' })
  listCategories(@CurrentTenant() scope: TenantScope) {
    return this.svc.listCategories(scope);
  }

  @Post('categories')
  @ApiOperation({ summary: 'Create a business category (super admin)' })
  createCategory(
    @CurrentTenant() scope: TenantScope,
    @Body() body: { name: string; isActive?: boolean; sortOrder?: number },
  ) {
    return this.svc.createCategory(scope, body);
  }

  @Patch('categories/:id')
  @ApiOperation({ summary: 'Update a business category (super admin)' })
  updateCategory(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Body() body: { name?: string; isActive?: boolean; sortOrder?: number },
  ) {
    return this.svc.updateCategory(scope, id, body);
  }

  @Delete('categories/:id')
  @ApiOperation({ summary: 'Delete a business category (super admin)' })
  deleteCategory(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.deleteCategory(scope, id);
  }

  @Get('rates')
  @ApiOperation({ summary: 'List platform message rates (super admin)' })
  listRates(@CurrentTenant() scope: TenantScope) {
    return this.svc.listRates(scope);
  }

  @Put('rates')
  @ApiOperation({ summary: 'Set a message price — platform, a reseller, or one customer (super admin)' })
  updateRate(
    @CurrentTenant() scope: TenantScope,
    @Body('category')   category: string,
    @Body('resellerId') resellerId: string | undefined,
    @Body('priceMinor') priceMinor: number | null | undefined,
    @Body('tenantId')   tenantId: string | undefined,
  ) {
    return this.svc.updateRate(scope, category, resellerId, priceMinor, tenantId);
  }

  @Get('tenants/:id/rates')
  @ApiOperation({ summary: 'Effective message prices for one account (super admin)' })
  getTenantRates(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.getTenantRates(scope, id);
  }

  @Put('tenants/:id/rates')
  @ApiOperation({ summary: 'Set or clear one account\'s own message price (super admin)' })
  setTenantRate(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Body('category')   category: string,
    @Body('priceMinor') priceMinor: number | null | undefined,
  ) {
    return this.svc.updateRate(scope, category, null, priceMinor, id);
  }

  // ── View-as ─────────────────────────────────────────────────────────────────

  @Post('view-as')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Open a client/reseller account, optionally as one of its users (super admin)' })
  viewAs(
    @CurrentTenant() scope: TenantScope,
    @Body('tenantId') tenantId: string,
    /** Omit to open the account as the Super Admin; name someone to sign in as them. */
    @Body('userId') userId?: string,
  ) {
    return this.svc.startViewAs(scope, tenantId, userId);
  }

  @Get('tenants/:id/users')
  @ApiOperation({ summary: 'People in an account who can be signed in as (super admin)' })
  tenantUsers(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.listTenantUsers(scope, id);
  }

  @Get('tenants/:id/users/:userId/access')
  @ApiOperation({ summary: "A customer's user: their role and what they may do" })
  tenantUserAccess(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ) {
    return this.svc.getTenantUserAccess(scope, id, userId);
  }

  @Put('tenants/:id/users/:userId/access')
  @ApiOperation({ summary: "Change a customer's user's role, or grant and withhold parts of the app" })
  setTenantUserAccess(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Body() body: { role?: string; permissions?: Record<string, boolean | null> },
  ) {
    return this.svc.setTenantUserAccess(scope, id, userId, body ?? {});
  }

  // ── Platform staff ───────────────────────────────────────────────────────────

  @Get('staff')
  @ApiOperation({ summary: 'People who help run the platform' })
  listStaff(@CurrentTenant() scope: TenantScope) {
    return this.svc.listStaff(scope);
  }

  @Post('staff')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Take on an admin, who starts able to look and change nothing' })
  createStaff(@CurrentTenant() scope: TenantScope, @Body() body: any) {
    return this.svc.createStaff(scope, body);
  }

  @Patch('staff/:id')
  @ApiOperation({ summary: "Change an admin's name, role, or whether they can sign in" })
  updateStaff(@CurrentTenant() scope: TenantScope, @Param('id') id: string, @Body() body: any) {
    return this.svc.updateStaff(scope, id, body);
  }

  @Get('staff/:id/permissions')
  @ApiOperation({ summary: 'What this admin may do, and what came from their role' })
  staffPermissions(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.getStaffPermissions(scope, id);
  }

  @Put('staff/:id/permissions')
  @ApiOperation({ summary: 'Grant or withhold parts of the admin panel' })
  setStaffPermissions(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Body('permissions') permissions: Record<string, boolean | null>,
  ) {
    return this.svc.setStaffPermissions(scope, id, permissions ?? {});
  }

  @Delete('view-as')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Stop impersonating and return to admin panel (super admin)' })
  stopViewAs(@CurrentTenant() scope: TenantScope) {
    return this.svc.stopViewAs(scope);
  }

  // ── White-label ──────────────────────────────────────────────────────────────

  @Get('white-label')
  @ApiOperation({ summary: 'White-label resellers and fee config (super admin)' })
  getWhiteLabel(@CurrentTenant() scope: TenantScope) {
    return this.svc.getWhiteLabel(scope);
  }

  @Put('white-label')
  @ApiOperation({ summary: 'Update white-label fee settings (super admin)' })
  updateWhiteLabel(
    @CurrentTenant() scope: TenantScope,
    @Body() body: { whiteLabelFeeMinor?: number; whiteLabelGraceDays?: number },
  ) {
    return this.svc.updateWhiteLabel(scope, body);
  }

  @Patch('white-label/:tenantId')
  @ApiOperation({ summary: 'Per-reseller white-label override (address, suspend, reactivate, fee override)' })
  patchTenantWhiteLabel(
    @CurrentTenant() scope: TenantScope,
    @Param('tenantId') tenantId: string,
    @Body() body: {
      action?: string; feeOverrideMinor?: number | null; reason?: string;
      domain?: string | null; subdomain?: string | null;
    },
  ) {
    return this.svc.patchTenantWhiteLabel(scope, tenantId, body);
  }

  // ── CMS ──────────────────────────────────────────────────────────────────────

  @Get('cms/newsletter')
  @ApiOperation({ summary: 'Newsletter subscriber count and recent emails (super admin)' })
  cmsNewsletter(@CurrentTenant() scope: TenantScope) {
    return this.svc.getCmsNewsletter(scope);
  }

  @Get('cms/sections')
  @ApiOperation({ summary: 'List all CMS sections (super admin)' })
  cmsSections(@CurrentTenant() scope: TenantScope) {
    return this.svc.getCmsSections(scope);
  }

  @Get('cms/sections/:key')
  @ApiOperation({ summary: 'Get a CMS section (super admin)' })
  getCmsSection(@CurrentTenant() scope: TenantScope, @Param('key') key: string) {
    return this.svc.getCmsSection(scope, key);
  }

  @Put('cms/sections/:key')
  @ApiOperation({ summary: 'Save a CMS section (super admin)' })
  updateCmsSection(
    @CurrentTenant() scope: TenantScope,
    @Param('key') key: string,
    @Body() body: any,
  ) {
    return this.svc.updateCmsSection(scope, key, body);
  }

  @Delete('cms/sections/:key')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset a CMS section to defaults (super admin)' })
  deleteCmsSection(@CurrentTenant() scope: TenantScope, @Param('key') key: string) {
    return this.svc.deleteCmsSection(scope, key);
  }

  @Get('platform-brand')
  @ApiOperation({ summary: "The platform's own name, logo and icons" })
  platformBranding(@CurrentTenant() scope: TenantScope) {
    return this.svc.getPlatformBranding(scope);
  }

  @Put('platform-brand')
  @ApiOperation({ summary: "Change the platform's own name, logo and icons" })
  savePlatformBranding(@CurrentTenant() scope: TenantScope, @Body() body: any) {
    return this.svc.updatePlatformBranding(scope, body);
  }

  @Post('cms/assets')
  @HttpCode(HttpStatus.OK)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload a logo, favicon or CMS image and get its URL' })
  @UseInterceptors(FileInterceptor('file'))
  uploadAsset(@CurrentTenant() scope: TenantScope, @UploadedFile() file: any) {
    return this.svc.uploadAsset(scope, file);
  }

  // ── Commissions ──────────────────────────────────────────────────────────────

  @Get('commissions')
  @ApiOperation({ summary: 'List reseller commissions (super admin)' })
  listCommissions(
    @CurrentTenant() scope: TenantScope,
    @Query('status')     status?: string,
    @Query('resellerId') resellerId?: string,
    @Query('page')       page?: string,
    @Query('limit')      limit?: string,
  ) {
    return this.svc.listCommissions(scope, {
      status,
      resellerId,
      page:  page  ? Number(page)  : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  // ── Platform permissions matrix ───────────────────────────────────────────────

  @Get('permissions')
  @ApiOperation({ summary: 'Role/permission matrix (super admin)' })
  getPermissions(@CurrentTenant() scope: TenantScope) {
    return this.svc.getPermissionsMatrix(scope);
  }

  @Put('permissions')
  @ApiOperation({ summary: 'Save role permission overrides in one write (super admin)' })
  setPermission(
    @CurrentTenant() scope: TenantScope,
    @Body() body: {
      accountType: string;
      role?: string;
      permission?: string;
      allowed?: boolean | null;
      changes?: { role: string; permission: string; allowed: boolean | null }[];
    },
  ) {
    if (Array.isArray(body.changes)) return this.svc.setPermissionOverrides(scope, body as any);
    return this.svc.setPermissionOverride(scope, body as any);
  }

  // ── Tenant Subscription ───────────────────────────────────────────────────────

  @Post('rates/bulk')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Move every platform price at once (dryRun previews it)' })
  bulkPriceChange(
    @CurrentTenant() scope: TenantScope,
    @Body() body: {
      percent?: number; flatMinor?: number; dryRun?: boolean;
      rounding?: 'nearest' | 'up' | 'down'; target?: 'rates' | 'plans' | 'both';
    },
  ) {
    return this.svc.bulkPriceChange(scope, body);
  }

  @Get('plan-end-policy')
  @ApiOperation({ summary: 'What happens when a trial or paid period runs out (super admin)' })
  getPlanEndPolicy(@CurrentTenant() scope: TenantScope) {
    return this.svc.getPlanEndPolicy(scope);
  }

  @Put('plan-end-policy')
  @ApiOperation({ summary: 'Set what happens when a trial or paid period runs out (super admin)' })
  setPlanEndPolicy(
    @CurrentTenant() scope: TenantScope,
    @Body() body: { behaviour?: string; graceDays?: number; walletEnabled?: boolean },
  ) {
    return this.svc.setPlanEndPolicy(scope, body);
  }

  @Get('tenants/:id/subscription')
  @ApiOperation({ summary: 'Get subscription + plan + usage for a tenant (super admin)' })
  getTenantSubscription(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.getTenantSubscription(scope, id);
  }

  @Put('tenants/:id/subscription')
  @ApiOperation({ summary: 'Override plan/status for a tenant subscription (super admin)' })
  updateTenantSubscription(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Body() body: {
      planId?: string; status?: string; billingCycle?: string;
      currentPeriodStart?: string; currentPeriodEnd?: string;
      trialEndsAt?: string | null; resetUsage?: boolean;
      aiTokensUnlimited?: boolean; aiTokensGranted?: number;
    },
  ) {
    return this.svc.updateTenantSubscription(scope, id, body);
  }

  // ── Tenant WhatsApp ───────────────────────────────────────────────────────────

  @Get('tenants/:id/whatsapp')
  @ApiOperation({ summary: 'List WhatsApp integrations for a tenant (super admin)' })
  getTenantWhatsApp(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.getTenantWhatsApp(scope, id);
  }

  @Post('tenants/:id/whatsapp/:integrationId/reveal-token')
  @ApiOperation({ summary: "Reveal one WhatsApp access token (super admin, audited)" })
  revealWhatsAppToken(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Param('integrationId') integrationId: string,
  ) {
    return this.svc.revealWhatsAppToken(scope, id, integrationId);
  }

  @Post('tenants/:id/whatsapp')
  @ApiOperation({ summary: 'Admin WhatsApp action for a tenant (super admin)' })
  adminWhatsAppAction(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Body('action') action: string,
  ) {
    return this.svc.adminWhatsAppAction(scope, id, action);
  }

  // ── Commissions (update) ──────────────────────────────────────────────────────

  @Patch('commissions/:id')
  @ApiOperation({ summary: 'Mark a commission paid or cancelled (super admin)' })
  updateCommission(
    @CurrentTenant() scope: TenantScope,
    @Param('id') id: string,
    @Body() body: { status: string; note?: string },
  ) {
    return this.svc.updateCommission(scope, id, body);
  }

  // ── Plans (deactivate) ────────────────────────────────────────────────────────

  @Delete('plans/:id')
  @ApiOperation({ summary: 'Deactivate (soft-delete) a plan (super admin)' })
  deactivatePlan(@CurrentTenant() scope: TenantScope, @Param('id') id: string) {
    return this.svc.deactivatePlan(scope, id);
  }

  // ── Health ────────────────────────────────────────────────────────────────────

  @Get('health')
  @ApiOperation({ summary: 'Admin service health check' })
  getHealth() {
    return this.svc.getHealth();
  }
}
