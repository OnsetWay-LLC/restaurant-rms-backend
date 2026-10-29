import { IsUUID } from 'class-validator';

/*
 * FR-ACC-003 — PUT /accounting/account-mappings/:mappingKey
 * ACC-ENT: a book built from scratch maps its own accounts (auto /
 * semi charts use the fixed template accounts).
 */
export class SetAccountMappingDto {
  @IsUUID()
  book_branch_id!: string;

  @IsUUID()
  account_id!: string;
}
