import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { tryHardDelete } from '../../../common/database/hard-delete';
import type { DeleteOutcome } from '../../../common/database/hard-delete';
import { normalizePhone } from '../../../common/validation/phone';
import { SupplierAccountsService } from '../../accounting/inventory-posting/supplier-accounts.service';

import type { CreateSupplierDto } from './dto/create-supplier.dto';
import type { ListSuppliersQueryDto } from './dto/list-suppliers-query.dto';
import type { UpdateSupplierDto } from './dto/update-supplier.dto';

import { SuppliersRepository } from './suppliers.repository';

import type { PaginatedSuppliers, SupplierView } from './suppliers.types';

function hasPostgresCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();

  return trimmed ? trimmed : null;
}

/*
 * FR-PUR-001 (minimal) — suppliers, restaurant-wide (the parent buys).
 * Every supplier gets its own payable account (team lead decision).
 */
@Injectable()
export class SuppliersService {
  constructor(
    private readonly suppliersRepository: SuppliersRepository,
    private readonly supplierAccountsService: SupplierAccountsService,
  ) {}

  async listSuppliers(
    query: ListSuppliersQueryDto,
  ): Promise<PaginatedSuppliers> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      search: clean(query.search) ?? undefined,
      status: query.status,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total] = await Promise.all([
      this.suppliersRepository.findMany(filters),
      this.suppliersRepository.count(filters),
    ]);

    return { items, total, page, limit };
  }

  async getSupplier(id: string): Promise<SupplierView> {
    const supplier = await this.suppliersRepository.findViewById(id);

    if (!supplier) {
      throw this.supplierNotFound();
    }

    return supplier;
  }

  /*
   * The payable account is created in the same transaction when the
   * accounts_payable mapping exists; otherwise on the first receipt.
   */
  async createSupplier(
    dto: CreateSupplierDto,
    actorUserId: string,
  ): Promise<SupplierView> {
    try {
      const supplier = await this.suppliersRepository.transaction(
        async (trx) => {
          const created = await this.suppliersRepository.insert(trx, {
            code: await this.suppliersRepository.nextCode(trx),
            name: dto.name.trim(),
            tax_registration_no: clean(dto.tax_registration_no),
            phone: normalizePhone(dto.phone) ?? null,
            email: clean(dto.email),
            payment_terms_days: dto.payment_terms_days ?? 0,
            category: clean(dto.category),
            created_by: actorUserId,
          });

          await this.supplierAccountsService.ensureSupplierAccount(
            trx,
            created,
            actorUserId,
          );

          return created;
        },
      );

      return this.getSupplier(supplier.id);
    } catch (error) {
      throw this.mapUniqueError(error);
    }
  }

  async updateSupplier(
    id: string,
    dto: UpdateSupplierDto,
    actorUserId: string,
  ): Promise<SupplierView> {
    if (dto.phone !== undefined) {
      dto.phone = normalizePhone(dto.phone);
    }

    try {
      await this.suppliersRepository.transaction(async (trx) => {
        const supplier = await this.suppliersRepository.lockById(trx, id);

        if (!supplier) {
          throw this.supplierNotFound();
        }

        if (supplier.archived_at) {
          throw new ConflictException({
            code: 'SUPPLIER_ARCHIVED',
            message: 'This supplier is archived.',
          });
        }

        const changes: Record<string, unknown> = {};

        if (dto.name !== undefined && dto.name.trim() !== supplier.name) {
          changes.name = dto.name.trim();
        }

        for (const field of [
          'tax_registration_no',
          'phone',
          'email',
          'category',
        ] as const) {
          if (
            dto[field] !== undefined &&
            clean(dto[field]) !== supplier[field]
          ) {
            changes[field] = clean(dto[field]);
          }
        }

        if (
          dto.payment_terms_days !== undefined &&
          dto.payment_terms_days !== supplier.payment_terms_days
        ) {
          changes.payment_terms_days = dto.payment_terms_days;
        }

        const status = dto.status ?? supplier.status;

        if (status === 'blacklisted') {
          const reason =
            clean(dto.blacklist_reason) ?? supplier.blacklist_reason;

          if (!reason) {
            throw new UnprocessableEntityException({
              code: 'BLACKLIST_REASON_REQUIRED',
              message: 'A reason is required to blacklist a supplier.',
            });
          }

          if (reason !== supplier.blacklist_reason) {
            changes.blacklist_reason = reason;
          }
        } else if (supplier.blacklist_reason !== null) {
          changes.blacklist_reason = null;
        }

        if (status !== supplier.status) {
          changes.status = status;
        }

        if (Object.keys(changes).length === 0) {
          throw new BadRequestException({
            code: 'NOTHING_TO_UPDATE',
            message: 'No changes were provided.',
          });
        }

        await this.suppliersRepository.update(trx, id, {
          ...changes,
          updated_at: trx.fn.now(),
          updated_by: actorUserId,
        });

        /*
         * The payable account keeps the supplier's name.
         */
        if (typeof changes.name === 'string') {
          await this.supplierAccountsService.renameSupplierAccount(
            trx,
            supplier.id,
            changes.name,
            actorUserId,
          );
        }
      });
    } catch (error) {
      throw this.mapUniqueError(error);
    }

    return this.getSupplier(id);
  }

  /*
   * Pending_Changes A — DELETE /purchasing/suppliers/:id.
   * Never used → deleted (with its unused payable sub-account and its
   * supply links); has receipts / vouchers → archived (status inactive,
   * hidden from lists, its supply links removed).
   */
  deleteSupplier(id: string, actorUserId: string): Promise<DeleteOutcome> {
    return this.suppliersRepository.transaction(async (trx) => {
      const supplier = await this.suppliersRepository.lockById(trx, id);

      if (!supplier) {
        throw this.supplierNotFound();
      }

      if (supplier.archived_at) {
        return { archived: true as const };
      }

      /* ACC-ENT: its payable account in every book */
      const accountIds = await this.supplierAccountsService.accountIdsOf(
        trx,
        id,
      );

      if (await tryHardDelete(trx, 'pur_suppliers', id)) {
        for (const accountId of accountIds) {
          await tryHardDelete(trx, 'acc_accounts', accountId);
        }

        return { deleted: true as const };
      }

      await this.suppliersRepository.update(trx, id, {
        status: 'inactive',
        archived_at: trx.fn.now(),
        updated_at: trx.fn.now(),
        updated_by: actorUserId,
      });

      await this.suppliersRepository.deleteSupplyLinks(trx, id);

      return { archived: true as const };
    });
  }

  /*
   * POST /purchasing/suppliers/:id/restore (A11). Archived → active again.
   * Its supply links, removed at archive time, are NOT brought back.
   */
  async restoreSupplier(
    id: string,
    actorUserId: string,
  ): Promise<SupplierView> {
    await this.suppliersRepository.transaction(async (trx) => {
      const supplier = await this.suppliersRepository.lockById(trx, id);

      if (!supplier) {
        throw this.supplierNotFound();
      }

      if (!supplier.archived_at) {
        throw new ConflictException({
          code: 'NOT_ARCHIVED',
          message: 'This supplier is not archived.',
        });
      }

      if (await this.suppliersRepository.findLiveClash(supplier)) {
        throw new ConflictException({
          code: 'CODE_TAKEN',
          message:
            'An active supplier with the same name or tax number already exists.',
        });
      }

      try {
        await this.suppliersRepository.update(trx, id, {
          status: 'active',
          archived_at: null,
          updated_at: trx.fn.now(),
          updated_by: actorUserId,
        });
      } catch (error) {
        if (hasPostgresCode(error, '23505')) {
          throw new ConflictException({
            code: 'CODE_TAKEN',
            message:
              'An active supplier with the same name or tax number already exists.',
          });
        }

        throw error;
      }
    });

    return this.getSupplier(id);
  }

  private mapUniqueError(error: unknown): unknown {
    if (
      hasPostgresCode(error, '23505') &&
      (error as { constraint?: unknown }).constraint === 'uq_pur_suppliers_tax'
    ) {
      return new ConflictException({
        code: 'SUPPLIER_TAX_NO_DUPLICATE',
        message: 'This tax registration number is used by another supplier.',
      });
    }

    return error;
  }

  private supplierNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'SUPPLIER_NOT_FOUND',
      message: 'Supplier was not found.',
    });
  }
}
