import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '@lib/prisma';
import { MessageRatesModule, PaymentGatewaysModule } from '@lib/common';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env' }),
    PrismaModule,
    MessageRatesModule,
    PaymentGatewaysModule,
  ],
  controllers: [BillingController],
  providers:   [BillingService],
})
export class BillingModule {}
