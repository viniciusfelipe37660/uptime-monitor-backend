import { Module } from '@nestjs/common';
import { AlertsModule } from '../alerts/alerts.module.js';
import { MonitorsModule } from '../monitors/monitors.module.js';
import { ChecksService } from './checks.service.js';
import { ChecksController } from './checks.controller.js';

@Module({
  imports: [MonitorsModule, AlertsModule],
  controllers: [ChecksController],
  providers: [ChecksService],
})
export class ChecksModule {}
