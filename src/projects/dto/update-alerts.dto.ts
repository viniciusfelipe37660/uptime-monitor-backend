import { IsString, Matches, MaxLength } from 'class-validator';

export class UpdateAlertsDto {
  // Pinning the host also keeps this from being used to reach other servers
  @IsString()
  @MaxLength(300)
  @Matches(
    /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/,
    { message: 'Must be a Discord webhook URL' },
  )
  discordWebhookUrl!: string;
}
