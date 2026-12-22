import { Module } from '@nestjs/common';
import { AlertsModule } from '../alerts/alerts.module.js';
import { ProjectsController } from './projects.controller.js';
import { StatusController } from './status.controller.js';
import { ProjectsService } from './projects.service.js';

@Module({
  imports: [AlertsModule],
  controllers: [ProjectsController, StatusController],
  providers: [ProjectsService],
  exports: [ProjectsService],
})
export class ProjectsModule {}
