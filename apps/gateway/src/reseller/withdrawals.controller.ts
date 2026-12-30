import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentTenant, JwtAuthGuard, PermissionGuard, RequiresPermission, TenantScope } from '@lib/common';
import { WithdrawalsService, type PayTo } from './withdrawals.service';

@ApiTags('reseller')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionGuard)
@RequiresPermission('reseller.commissions.view')
@Controller('reseller/withdrawals')
export class WithdrawalsController {
  constructor(private readonly svc: WithdrawalsService) {}

  @Get()
  @ApiOperation({ summary: 'Wallet balance, what can be withdrawn, and past requests' })
  overview(@CurrentTenant() scope: TenantScope) {
    return this.svc.overview(scope);
  }

  @Post()
  @RequiresPermission('billing.manage')
  @ApiOperation({ summary: 'Ask for earned commission to be paid out' })
  request(@CurrentTenant() scope: TenantScope, @Body() body: { amountMinor?: number; payTo?: PayTo }) {
    return this.svc.request(scope, body);
  }
}
