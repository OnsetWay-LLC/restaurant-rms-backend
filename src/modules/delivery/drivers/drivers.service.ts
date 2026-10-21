import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import {
  assertBranchInScope,
  isBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type { DeleteOutcome } from '../../../common/database/hard-delete';
import { normalizePhone } from '../../../common/validation/phone';

import { findBranches } from '../delivery.db';
import { isUniqueViolation } from '../delivery.helpers';

import {
  AvailabilityDto,
  CloseShiftDto,
  CreateDriverDto,
  ListDriversQueryDto,
  ListShiftsQueryDto,
  StartShiftDto,
  UpdateDriverDto,
} from './dto/driver.dto';
import { DriversRepository } from './drivers.repository';
import type {
  DriverList,
  DriverRow,
  DriverShift,
  DriverView,
} from './drivers.types';

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/*
 * FR-DLV-003 — the restaurant drivers (decision 2026-10-21: the link to
 * an employee is optional). Availability by hand and shifts now;
 * on_delivery / capacity / cash custody come with dispatch and the POS.
 */
@Injectable()
export class DriversService {
  constructor(private readonly repository: DriversRepository) {}

  async list(
    query: ListDriversQueryDto,
    scope: DataScope,
  ): Promise<DriverList> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const filters = {
      branch_id: query.branch_id,
      availability_status: query.availability_status,
      status: query.status ?? 'active',
      license_expired:
        query.license_expired === undefined
          ? undefined
          : query.license_expired === 'true',
      search: query.search?.trim() || undefined,
      scope,
      limit,
      offset: (page - 1) * limit,
    } as const;
    const [rows, total] = await Promise.all([
      this.repository.list(filters),
      this.repository.count(filters),
    ]);

    return { items: await this.views(rows), total, page, limit };
  }

  async get(id: string, scope: DataScope): Promise<DriverView> {
    const driver = await this.load(id);
    const [view] = await this.views([driver]);

    this.assertVisible(view, scope);

    return view;
  }

  async create(
    dto: CreateDriverDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<DriverView> {
    await this.assertBranches(dto.branch_ids, scope);

    const employee = dto.employee_id
      ? await this.loadEmployee(dto.employee_id)
      : null;
    const name = dto.name?.trim() || employee?.full_name;

    if (!name) {
      throw new UnprocessableEntityException({
        code: 'DLV_DRIVER_NAME_REQUIRED',
        message: 'Send the driver name (or link an employee).',
      });
    }

    const id = await this.save(() =>
      this.repository.knex.transaction(async (trx) => {
        const driverId = await this.repository.insert(trx, {
          employee_id: employee?.id ?? null,
          name,
          phone: normalizePhone(dto.phone),
          vehicle_type: dto.vehicle_type ?? 'motorcycle',
          vehicle_plate: dto.vehicle_plate?.trim() || null,
          license_no: dto.license_no?.trim() || null,
          license_expiry: dto.license_expiry ?? null,
          max_concurrent_orders: dto.max_concurrent_orders ?? 3,
          notes: dto.notes?.trim() || null,
          created_by: actorUserId,
        });

        await this.repository.replaceBranches(trx, driverId, dto.branch_ids);

        return driverId;
      }),
    );

    return this.get(id, scope);
  }

  async update(
    id: string,
    dto: UpdateDriverDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<DriverView> {
    const current = await this.get(id, scope);

    this.assertNotArchived(current);

    const data: Record<string, unknown> = { updated_by: actorUserId };

    if (dto.employee_id !== undefined) {
      data.employee_id = dto.employee_id
        ? (await this.loadEmployee(dto.employee_id)).id
        : null;
    }

    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.phone !== undefined) data.phone = normalizePhone(dto.phone);
    if (dto.vehicle_type !== undefined) data.vehicle_type = dto.vehicle_type;
    if (dto.vehicle_plate !== undefined)
      data.vehicle_plate = dto.vehicle_plate?.trim() || null;
    if (dto.license_no !== undefined)
      data.license_no = dto.license_no?.trim() || null;
    if (dto.license_expiry !== undefined)
      data.license_expiry = dto.license_expiry;
    if (dto.max_concurrent_orders !== undefined)
      data.max_concurrent_orders = dto.max_concurrent_orders;
    if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;

    if (dto.branch_ids) {
      /* the branches removed and added must both be in scope */
      await this.assertBranches(dto.branch_ids, scope);

      for (const branch of current.branches) {
        if (!dto.branch_ids.includes(branch.id))
          assertBranchInScope(scope, branch.id);
      }

      if (
        current.open_shift &&
        !dto.branch_ids.includes(current.open_shift.branch_id)
      ) {
        throw new ConflictException({
          code: 'DLV_DRIVER_ON_SHIFT',
          message:
            'The driver is on a shift in a branch you are removing; close it first.',
          shift_id: current.open_shift.id,
        });
      }
    }

    await this.save(() =>
      this.repository.knex.transaction(async (trx) => {
        await this.repository.update(trx, id, data);

        if (dto.branch_ids) {
          await this.repository.replaceBranches(trx, id, dto.branch_ids);
        }

        return id;
      }),
    );

    return this.get(id, scope);
  }

  /*
   * Never worked a shift → deleted; otherwise archived (kept for
   * history). Not while on a shift.
   */
  async remove(
    id: string,
    scope: DataScope,
    actorUserId: string,
  ): Promise<DeleteOutcome> {
    const driver = await this.get(id, scope);

    for (const branch of driver.branches) assertBranchInScope(scope, branch.id);

    if (driver.archived_at) return { archived: true };

    if (driver.open_shift) {
      throw new ConflictException({
        code: 'DLV_DRIVER_ON_SHIFT',
        message: 'Close the driver shift first.',
        shift_id: driver.open_shift.id,
      });
    }

    return this.repository.knex.transaction(async (trx) => {
      if (!(await this.repository.hasShifts(trx, id))) {
        await this.repository.delete(trx, id);

        return { deleted: true as const };
      }

      await this.repository.update(trx, id, {
        archived_at: trx.fn.now(),
        is_active: false,
        availability_status: 'off_shift',
        updated_by: actorUserId,
      });

      return { archived: true as const };
    });
  }

  async restore(
    id: string,
    scope: DataScope,
    actorUserId: string,
  ): Promise<DriverView> {
    const driver = await this.get(id, scope);

    if (!driver.archived_at) {
      throw new ConflictException({
        code: 'DLV_DRIVER_NOT_ARCHIVED',
        message: 'The driver is not archived.',
      });
    }

    await this.save(async () => {
      await this.repository.update(this.repository.knex, id, {
        archived_at: null,
        is_active: true,
        updated_by: actorUserId,
      });

      return id;
    });

    return this.get(id, scope);
  }

  /* ------------------------------ shifts ---------------------------- */

  async shifts(
    id: string,
    query: ListShiftsQueryDto,
    scope: DataScope,
  ): Promise<DriverShift[]> {
    await this.get(id, scope);

    return (await this.repository.listShifts(id, query.from, query.to)).filter(
      (shift) => isBranchInScope(scope, shift.branch_id),
    );
  }

  async startShift(
    id: string,
    dto: StartShiftDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<DriverView> {
    assertBranchInScope(scope, dto.branch_id);

    await this.repository.knex.transaction(async (trx) => {
      const driver = await this.lock(trx, id);
      const [view] = await this.views([driver]);

      this.assertNotArchived(view);

      if (driver.availability_status === 'suspended') {
        throw new UnprocessableEntityException({
          code: 'DLV_DRIVER_SUSPENDED',
          message: 'The driver is suspended.',
          reason: driver.status_reason,
        });
      }

      if (!view.branches.some((branch) => branch.id === dto.branch_id)) {
        throw new UnprocessableEntityException({
          code: 'DLV_DRIVER_BRANCH_NOT_ALLOWED',
          message: 'The driver does not work for this branch.',
        });
      }

      if ((await this.repository.openShifts([id], trx)).length > 0) {
        throw new ConflictException({
          code: 'DLV_SHIFT_ALREADY_OPEN',
          message: 'The driver already has an open shift.',
        });
      }

      await this.repository.insertShift(trx, {
        driver_id: id,
        branch_id: dto.branch_id,
        started_by: actorUserId,
        notes: dto.notes?.trim() || null,
      });
      await this.repository.update(trx, id, {
        availability_status: 'available',
        status_reason: null,
        status_changed_at: trx.fn.now(),
        updated_by: actorUserId,
      });
    });

    return this.get(id, scope);
  }

  /*
   * Cash custody (DLV_UNSETTLED_FLOAT) is checked here when cash on
   * delivery comes with the POS.
   */
  async closeShift(
    id: string,
    shiftId: string,
    dto: CloseShiftDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<DriverView> {
    await this.repository.knex.transaction(async (trx) => {
      const driver = await this.lock(trx, id);
      const shift = await this.repository.findShift(trx, id, shiftId);

      if (!shift) {
        throw new NotFoundException({
          code: 'DLV_SHIFT_NOT_FOUND',
          message: 'Shift was not found.',
        });
      }

      assertBranchInScope(scope, shift.branch_id);

      if (shift.status !== 'open') {
        throw new ConflictException({
          code: 'DLV_SHIFT_NOT_OPEN',
          message: 'The shift is already closed.',
        });
      }

      await this.repository.closeShift(
        trx,
        shiftId,
        actorUserId,
        dto.notes?.trim() || null,
      );

      if (driver.availability_status !== 'suspended') {
        await this.repository.update(trx, id, {
          availability_status: 'off_shift',
          status_reason: null,
          status_changed_at: trx.fn.now(),
          updated_by: actorUserId,
        });
      }
    });

    return this.get(id, scope);
  }

  /*
   * available / on_break need an open shift; suspended needs a reason;
   * off_shift only without an open shift (e.g. lifting a suspension).
   */
  async setAvailability(
    id: string,
    dto: AvailabilityDto,
    scope: DataScope,
    actorUserId: string,
  ): Promise<DriverView> {
    const view = await this.get(id, scope);

    this.assertNotArchived(view);

    const target = dto.availability_status;
    const reason = dto.reason?.trim() || null;

    if (target === 'suspended' && !reason) {
      throw new UnprocessableEntityException({
        code: 'DLV_REASON_REQUIRED',
        message: 'Say why the driver is suspended.',
      });
    }

    if ((target === 'available' || target === 'on_break') && !view.open_shift) {
      throw new UnprocessableEntityException({
        code: 'DLV_DRIVER_NOT_ON_SHIFT',
        message: 'Start a shift first.',
      });
    }

    if (target === 'off_shift' && view.open_shift) {
      throw new UnprocessableEntityException({
        code: 'DLV_DRIVER_ON_SHIFT',
        message: 'Close the shift to set the driver off shift.',
        shift_id: view.open_shift.id,
      });
    }

    await this.repository.update(this.repository.knex, id, {
      availability_status: target,
      status_reason: reason,
      status_changed_at: this.repository.knex.fn.now(),
      updated_by: actorUserId,
    });

    return this.get(id, scope);
  }

  /* ------------------------------ helpers --------------------------- */

  private async views(rows: DriverRow[]): Promise<DriverView[]> {
    const ids = rows.map((row) => row.id);
    const [branches, employees, shifts] = await Promise.all([
      this.repository.branchesOf(ids),
      this.repository.employees(
        rows.flatMap((row) => (row.employee_id ? [row.employee_id] : [])),
      ),
      this.repository.openShifts(ids),
    ]);
    const now = today();

    return rows.map((row) => {
      const employee = employees.find((e) => e.id === row.employee_id);

      return {
        ...row,
        license_expiry: row.license_expiry
          ? String(row.license_expiry).slice(0, 10)
          : null,
        employee: employee
          ? {
              id: employee.id,
              employee_code: employee.employee_code,
              full_name: employee.full_name,
            }
          : null,
        branches: branches
          .filter((b) => b.driver_id === row.id)
          .map((b) => ({ id: b.id, name: b.name })),
        license_expired:
          row.license_expiry !== null &&
          String(row.license_expiry).slice(0, 10) < now,
        open_shift: shifts.find((s) => s.driver_id === row.id) ?? null,
        active_orders: 0,
      };
    });
  }

  private assertVisible(view: DriverView, scope: DataScope): void {
    if (scope.all_branches) return;

    if (!view.branches.some((branch) => isBranchInScope(scope, branch.id))) {
      throw new NotFoundException({
        code: 'DLV_DRIVER_NOT_FOUND',
        message: 'Driver was not found.',
      });
    }
  }

  private assertNotArchived(view: DriverRow): void {
    if (view.archived_at) {
      throw new ConflictException({
        code: 'DLV_DRIVER_ARCHIVED',
        message: 'The driver is archived.',
      });
    }
  }

  private async assertBranches(ids: string[], scope: DataScope): Promise<void> {
    for (const id of ids) assertBranchInScope(scope, id);

    const found = await findBranches(this.repository.knex, ids);
    const missing = ids.filter(
      (id) => !found.some((branch) => branch.id === id && !branch.archived_at),
    );

    if (missing.length > 0) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'A branch was not found or is archived.',
        branch_ids: missing,
      });
    }
  }

  private async loadEmployee(id: string) {
    const [employee] = await this.repository.employees([id]);

    if (!employee || employee.employment_status === 'terminated') {
      throw new UnprocessableEntityException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found or has left.',
      });
    }

    return employee;
  }

  private async load(id: string): Promise<DriverRow> {
    const driver = await this.repository.findById(this.repository.knex, id);

    if (!driver) {
      throw new NotFoundException({
        code: 'DLV_DRIVER_NOT_FOUND',
        message: 'Driver was not found.',
      });
    }

    return driver;
  }

  private async lock(
    trx: Parameters<DriversRepository['lock']>[0],
    id: string,
  ) {
    const driver = await this.repository.lock(trx, id);

    if (!driver) {
      throw new NotFoundException({
        code: 'DLV_DRIVER_NOT_FOUND',
        message: 'Driver was not found.',
      });
    }

    return driver;
  }

  private async save(run: () => Promise<string>): Promise<string> {
    try {
      return await run();
    } catch (error) {
      if (isUniqueViolation(error, 'uq_dlv_drivers_phone')) {
        throw new ConflictException({
          code: 'DLV_DRIVER_PHONE_DUPLICATE',
          message: 'Another active driver has this phone number.',
        });
      }

      if (isUniqueViolation(error, 'uq_dlv_drivers_employee')) {
        throw new ConflictException({
          code: 'DLV_DRIVER_EMPLOYEE_DUPLICATE',
          message: 'This employee is already a driver.',
        });
      }

      throw error;
    }
  }
}
