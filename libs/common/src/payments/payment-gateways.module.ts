import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '@lib/prisma';
import { PaymentGatewaysService } from './payment-gateways.service';

@Global()
@Module({
  imports:   [PrismaModule],
  providers: [PaymentGatewaysService],
  exports:   [PaymentGatewaysService],
})
export class PaymentGatewaysModule {}
