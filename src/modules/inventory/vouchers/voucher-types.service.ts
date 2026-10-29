import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { CreateVoucherTypeDto } from './dto/create-voucher-type.dto';
import type { UpdateVoucherTypeDto } from './dto/update-voucher-type.dto';

import { VouchersRepository } from './vouchers.repository';

import { IN_EFFECTS, OUT_EFFECTS } from './vouchers.types';
import type {
  BaseEffect,
  VoucherDirection,
  VoucherType,
} from './vouchers.types';

function hasPostgresCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/*
 * Voucher types — the drop-down list of the in / out vouchers. Seeded
 * defaults (is_system) + owner additions. The base effect decides the
 * stock movement and the accounts (no own account per type).
 */
@Injectable()
export class VoucherTypesService {
  constructor(private readonly vouchersRepository: VouchersRepository) {}

  listTypes(
    direction: VoucherDirection | undefined,
    includeInactive: boolean,
  ): Promise<VoucherType[]> {
    return this.vouchersRepository.findTypes(direction, includeInactive);
  }

  async createType(
    dto: CreateVoucherTypeDto,
    actorUserId: string,
  ): Promise<VoucherType> {
    this.assertEffect(dto.direction, dto.base_effect);

    const code = dto.code
      ? dto.code.trim().toUpperCase()
      : `CUSTOM_${await this.vouchersRepository.nextCustomTypeNo()}`;

    if (await this.vouchersRepository.findTypeByCode(code)) {
      throw this.duplicateCode();
    }

    try {
      return await this.vouchersRepository.insertType({
        code,
        name: dto.name.trim(),
        direction: dto.direction,
        base_effect: dto.base_effect,
        sort_order: dto.sort_order ?? 100,
        number_prefix: dto.number_prefix
          ? dto.number_prefix.trim().toUpperCase()
          : null,
        is_system: false,
        is_active: true,
        created_by: actorUserId,
      });
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        throw this.duplicateCode();
      }

      throw error;
    }
  }

  async updateType(
    id: string,
    dto: UpdateVoucherTypeDto,
    actorUserId: string,
  ): Promise<VoucherType> {
    const type = await this.getType(id);
    const changes: Record<string, unknown> = {};

    if (dto.name !== undefined) {
      changes.name = dto.name.trim();
    }

    if (dto.is_active !== undefined) {
      changes.is_active = dto.is_active;
    }

    if (dto.sort_order !== undefined) {
      changes.sort_order = dto.sort_order;
    }

    if (dto.number_prefix !== undefined) {
      changes.number_prefix = dto.number_prefix
        ? dto.number_prefix.trim().toUpperCase()
        : null;
    }

    if (dto.base_effect !== undefined && dto.base_effect !== type.base_effect) {
      if (type.is_system) {
        throw new UnprocessableEntityException({
          code: 'SYSTEM_VOUCHER_TYPE_LOCKED',
          message: 'The effect of a default voucher type cannot change.',
        });
      }

      if (await this.vouchersRepository.isTypeUsed(type.id)) {
        throw new ConflictException({
          code: 'VOUCHER_TYPE_IN_USE',
          message:
            'This type is used by vouchers; its effect cannot change. Create a new type.',
        });
      }

      this.assertEffect(type.direction, dto.base_effect);
      changes.base_effect = dto.base_effect;
    }

    if (Object.keys(changes).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'No field to update was sent.',
      });
    }

    return this.vouchersRepository.updateType(type.id, {
      ...changes,
      updated_at: new Date(),
      updated_by: actorUserId,
    });
  }

  async getType(id: string): Promise<VoucherType> {
    const type = await this.vouchersRepository.findType(id);

    if (!type) {
      throw new NotFoundException({
        code: 'VOUCHER_TYPE_NOT_FOUND',
        message: 'Voucher type not found.',
      });
    }

    return type;
  }

  private assertEffect(direction: VoucherDirection, effect: BaseEffect): void {
    const allowed: readonly string[] =
      direction === 'out' ? OUT_EFFECTS : IN_EFFECTS;

    if (!allowed.includes(effect)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_BASE_EFFECT',
        message: `base_effect for "${direction}" must be one of: ${allowed.join(', ')}.`,
        allowed,
      });
    }
  }

  private duplicateCode(): ConflictException {
    return new ConflictException({
      code: 'VOUCHER_TYPE_CODE_DUPLICATE',
      message: 'A voucher type with this code already exists.',
    });
  }
}
