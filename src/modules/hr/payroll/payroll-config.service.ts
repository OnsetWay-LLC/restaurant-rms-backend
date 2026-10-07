import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { CreateSsRateDto } from './dto/create-ss-rate.dto';
import { UpdatePayrollSettingsDto } from './dto/update-payroll-settings.dto';

import { PayrollRepository } from './payroll.repository';
import type { PayrollSettings, SocialSecurityRate } from './payroll.types';

/*
 * Payroll settings and social security rates (FR-HRM-011 / 020).
 */
@Injectable()
export class PayrollConfigService {
  constructor(private readonly payrollRepository: PayrollRepository) {}

  getSettings(): Promise<PayrollSettings> {
    return this.payrollRepository.getSettings();
  }

  async updateSettings(
    dto: UpdatePayrollSettingsDto,
    actorUserId: string,
  ): Promise<PayrollSettings> {
    const data: Record<string, unknown> = {};

    if (dto.day_divisor !== undefined) data.day_divisor = dto.day_divisor;
    if (dto.hours_per_day !== undefined) data.hours_per_day = dto.hours_per_day;
    if (dto.eos_basis !== undefined) data.eos_basis = dto.eos_basis;
    if (dto.eos_days_per_year !== undefined) {
      data.eos_days_per_year = dto.eos_days_per_year;
    }
    if (dto.eos_min_service_months !== undefined) {
      data.eos_min_service_months = dto.eos_min_service_months;
    }
    if (dto.eos_prorate_partial_year !== undefined) {
      data.eos_prorate_partial_year = dto.eos_prorate_partial_year;
    }

    if (Object.keys(data).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    await this.payrollRepository.updateSettings({
      ...data,
      updated_by: actorUserId,
      updated_at: new Date(),
    });

    return this.payrollRepository.getSettings();
  }

  async getRates(): Promise<{
    current: SocialSecurityRate | null;
    history: SocialSecurityRate[];
  }> {
    const today = new Date().toISOString().slice(0, 10);

    return {
      current: (await this.payrollRepository.findRateOn(today)) ?? null,
      history: await this.payrollRepository.listRates(),
    };
  }

  async addRate(
    dto: CreateSsRateDto,
    actorUserId: string,
  ): Promise<SocialSecurityRate> {
    if (await this.payrollRepository.findRateByDate(dto.effective_from)) {
      throw new ConflictException({
        code: 'EFFECTIVE_DATE_EXISTS',
        message: 'A rate already starts on this date; add a new date instead.',
      });
    }

    await this.payrollRepository.insertRate({
      effective_from: dto.effective_from,
      employee_rate: new Decimal(dto.employee_rate).toFixed(4),
      employer_rate: new Decimal(dto.employer_rate).toFixed(4),
      notes: dto.notes?.trim() || null,
      created_by: actorUserId,
    });

    return (await this.payrollRepository.findRateByDate(
      dto.effective_from,
    )) as SocialSecurityRate;
  }
}
