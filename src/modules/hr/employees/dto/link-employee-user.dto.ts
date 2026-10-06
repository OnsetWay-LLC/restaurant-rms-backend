import { IsUUID, ValidateIf } from 'class-validator';

/*
 * FR-HRM-001 — PATCH /hr/employees/:id/user
 * Links the employee to a system user (sec_users.employee_id).
 * user_id is required; send null to remove the link.
 * Kitchen staff may have no user at all.
 */
export class LinkEmployeeUserDto {
  @ValidateIf((dto: LinkEmployeeUserDto) => dto.user_id !== null)
  @IsUUID()
  user_id!: string | null;
}
