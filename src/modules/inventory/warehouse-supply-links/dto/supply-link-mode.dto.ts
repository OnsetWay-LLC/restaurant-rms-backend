import { IsBoolean, IsIn, IsOptional } from 'class-validator';

/*
 * D4 — switching automatic → manual: remove_auto_links = true deletes
 * the automatic links; false keeps them and the owner adds to them.
 */
export class SupplyLinkModeDto {
  @IsIn(['automatic', 'manual'])
  mode!: 'automatic' | 'manual';

  @IsOptional()
  @IsBoolean()
  remove_auto_links?: boolean;
}
