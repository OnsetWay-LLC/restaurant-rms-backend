import { IsOptional, IsUUID } from 'class-validator';

/*
 * FR-ACC-003 — PUT /accounting/account-mappings/:mappingKey
 * branch_id empty → default mapping; value → branch override.
 */
export class SetAccountMappingDto {
  @IsUUID()
  account_id!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}
