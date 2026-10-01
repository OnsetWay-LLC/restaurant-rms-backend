import { IsIn } from 'class-validator';

/*
 * POST /accounting/accounts/initialize
 * template → ready restaurant chart + mappings.
 * empty    → the 5 root accounts only; the owner builds the rest
 *            and sets the mappings.
 */
export class InitializeChartDto {
  @IsIn(['template', 'empty'])
  mode!: 'template' | 'empty';
}
