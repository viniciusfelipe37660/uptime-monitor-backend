import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AlertsService } from '../alerts/alerts.service.js';
import type { Project } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CreateProjectDto } from './dto/create-project.dto.js';

/** What the API returns: whether alerts are on, never the webhook itself. */
function toView({ discordWebhookUrl, ...project }: Project) {
  return { ...project, discordAlerts: discordWebhookUrl !== null };
}

@Injectable()
export class ProjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly alerts: AlertsService,
  ) {}

  async create(userId: string, dto: CreateProjectDto) {
    const existing = await this.prisma.project.findUnique({
      where: { slug: dto.slug },
    });
    if (existing) {
      throw new ConflictException('Slug already in use');
    }

    const project = await this.prisma.project.create({
      data: { name: dto.name, slug: dto.slug, userId },
    });
    return toView(project);
  }

  async findAllForUser(userId: string) {
    const projects = await this.prisma.project.findMany({ where: { userId } });
    return projects.map(toView);
  }

  async findOneForUser(userId: string, id: string) {
    const project = await this.prisma.project.findFirst({
      where: { id, userId },
    });
    if (!project) {
      throw new NotFoundException('Project not found');
    }
    return toView(project);
  }

  async remove(userId: string, id: string) {
    await this.findOneForUser(userId, id);
    return toView(await this.prisma.project.delete({ where: { id } }));
  }

  /** Only saves a webhook that has just delivered a test message. */
  async enableAlerts(userId: string, id: string, discordWebhookUrl: string) {
    const project = await this.findOneForUser(userId, id);
    if (!(await this.alerts.sendTest(discordWebhookUrl, project.name))) {
      throw new BadRequestException('Discord did not accept this webhook');
    }
    return toView(
      await this.prisma.project.update({
        where: { id },
        data: { discordWebhookUrl },
      }),
    );
  }

  async disableAlerts(userId: string, id: string) {
    await this.findOneForUser(userId, id);
    return toView(
      await this.prisma.project.update({
        where: { id },
        data: { discordWebhookUrl: null },
      }),
    );
  }
}
