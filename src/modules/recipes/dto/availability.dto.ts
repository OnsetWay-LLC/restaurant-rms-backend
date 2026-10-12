import { IsBoolean } from 'class-validator';

/*
 * RCP B-4b — PATCH /recipes/:id/auto-86-settings
 */
export class Auto86SettingsDto {
  @IsBoolean()
  enabled!: boolean;
}
