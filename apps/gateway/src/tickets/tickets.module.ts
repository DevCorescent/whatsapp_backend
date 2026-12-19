import { Module } from '@nestjs/common';
import { PrismaModule } from '@lib/prisma';
import { NotificationsCoreModule } from '@lib/common';
import { TicketsController } from './tickets.controller';
import { TicketsService } from './tickets.service';

@Module({
  imports:     [PrismaModule, NotificationsCoreModule],
  controllers: [TicketsController],
  providers:   [TicketsService],
})
export class TicketsModule {}
