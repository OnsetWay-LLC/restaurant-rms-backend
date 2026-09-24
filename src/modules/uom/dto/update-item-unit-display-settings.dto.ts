import { IsBoolean, IsOptional, IsUUID } from 'class-validator';

export class UpdateItemUnitDisplaySettingsDto {
  @IsBoolean()
  show_dual_display!: boolean;

  @IsOptional()
  @IsUUID()
  dual_display_unit_id?: string | null;
}
