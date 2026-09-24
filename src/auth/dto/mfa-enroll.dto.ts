import { IsIn } from 'class-validator';

export class MfaEnrollDto {
  @IsIn(['totp'])
  method!: 'totp';
}
