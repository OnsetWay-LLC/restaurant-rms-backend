import { IsOptional, IsUUID } from 'class-validator';

/*
 * FR-HRM-004 — GET /hr/org-chart?branch_id=
 */
export class OrgChartQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}
