import { Module } from '@nestjs/common';
import { PrismaModule } from '@lib/prisma';
import { ResellerController } from './reseller.controller';
import { ResellerPaymentsController } from './reseller-payments.controller';
import { ResellerService } from './reseller.service';
import { WithdrawalsController } from './withdrawals.controller';
import { WithdrawalsService } from './withdrawals.service';
import { BillingService } from '../../../../apps/billing/src/billing.service';

@Module({
  imports:     [PrismaModule],
  controllers: [ResellerController, ResellerPaymentsController, WithdrawalsController],
  providers:   [ResellerService, BillingService, WithdrawalsService],
})
export class ResellerModule {}
