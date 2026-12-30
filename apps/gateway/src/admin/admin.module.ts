import { Module } from '@nestjs/common';
import { PrismaModule } from '@lib/prisma';
import { AdminController } from './admin.controller';
import { AdminPaymentsController } from './admin-payments.controller';
import { AdminService } from './admin.service';
import { WithdrawalsService } from '../reseller/withdrawals.service';

@Module({
  imports:     [PrismaModule],
  controllers: [AdminController, AdminPaymentsController],
  providers:   [AdminService, WithdrawalsService],
})
export class AdminModule {}
