import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import type { ReadStream } from 'node:fs';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CreateDocumentDto } from './dto/create-document.dto';
import { ExpiringDocumentsQueryDto } from './dto/expiring-documents-query.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';

import { DocumentsRepository } from './documents.repository';
import type {
  DocumentEmployeeRow,
  DocumentRowWithDays,
  ExpiringDocumentRow,
  ExpiringDocumentView,
  ExpiryStatus,
  HrEmployeeDocumentView,
  UpdateDocumentRecord,
  UploadedHrFile,
} from './documents.types';
import { removeHrFile, resolveHrFile, saveHrFile } from './hr-file-storage';

function toDateString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');

    return `${y}-${m}-${d}`;
  }

  return typeof value === 'string' ? value.slice(0, 10) : null;
}

/*
 * FR-HRM-002 — 30 / 15 / 7 days: warning up to 30, critical at 7 or
 * less, expired after the date. No scheduler yet: computed on read.
 */
export function expiryStatusOf(days: number | null): ExpiryStatus | null {
  if (days === null) return null;
  if (days < 0) return 'expired';
  if (days <= 7) return 'critical';
  if (days <= 30) return 'warning';

  return 'valid';
}

@Injectable()
export class DocumentsService {
  constructor(private readonly documentsRepository: DocumentsRepository) {}

  async createDocument(
    employeeId: string,
    dto: CreateDocumentDto,
    file: UploadedHrFile | undefined,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrEmployeeDocumentView> {
    await this.getEmployee(employeeId, scope);
    this.assertDates(dto.issue_date ?? null, dto.expiry_date ?? null);

    const stored = file ? await saveHrFile(employeeId, file) : null;

    try {
      const created = await this.documentsRepository.create({
        employee_id: employeeId,
        document_type: dto.document_type,
        document_number: dto.document_number?.trim() || null,
        issue_date: dto.issue_date ?? null,
        expiry_date: dto.expiry_date ?? null,
        notes: dto.notes?.trim() || null,
        file_path: stored?.path ?? null,
        file_name: stored?.name ?? null,
        file_mime: stored?.mime ?? null,
        file_size: stored?.size ?? null,
        created_by: actorUserId,
      });

      return this.getDocument(created.id, scope);
    } catch (error) {
      await removeHrFile(stored?.path ?? null);
      throw error;
    }
  }

  async getEmployeeDocuments(
    employeeId: string,
    includeArchived: boolean,
    scope: DataScope,
  ): Promise<HrEmployeeDocumentView[]> {
    await this.getEmployee(employeeId, scope);

    const rows = await this.documentsRepository.findByEmployee(
      employeeId,
      includeArchived,
    );

    return rows.map((row) => this.toView(row));
  }

  async getDocument(
    id: string,
    scope: DataScope,
  ): Promise<HrEmployeeDocumentView> {
    return this.toView(await this.getScopedRow(id, scope));
  }

  async updateDocument(
    id: string,
    dto: UpdateDocumentDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrEmployeeDocumentView> {
    const current = await this.getScopedRow(id, scope);
    this.assertActive(current);

    const record: UpdateDocumentRecord = {};

    if (dto.document_type !== undefined) {
      record.document_type = dto.document_type;
    }

    if (dto.document_number !== undefined) {
      record.document_number = dto.document_number?.trim() || null;
    }

    if (dto.issue_date !== undefined) record.issue_date = dto.issue_date;
    if (dto.expiry_date !== undefined) record.expiry_date = dto.expiry_date;

    if (dto.notes !== undefined) {
      record.notes = dto.notes?.trim() || null;
    }

    if (Object.keys(record).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    this.assertDates(
      record.issue_date !== undefined
        ? record.issue_date
        : toDateString(current.issue_date),
      record.expiry_date !== undefined
        ? record.expiry_date
        : toDateString(current.expiry_date),
    );

    record.updated_by = actorUserId;
    record.updated_at = new Date();

    await this.documentsRepository.update(id, record);

    return this.getDocument(id, scope);
  }

  /*
   * Replace (or add) the attachment. The old file is removed after
   * the row points to the new one.
   */
  async replaceFile(
    id: string,
    file: UploadedHrFile | undefined,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrEmployeeDocumentView> {
    if (!file) {
      throw new UnprocessableEntityException({
        code: 'FILE_REQUIRED',
        message: 'Send the file in the "file" field.',
      });
    }

    const current = await this.getScopedRow(id, scope);
    this.assertActive(current);

    const stored = await saveHrFile(current.employee_id, file);

    try {
      await this.documentsRepository.update(id, {
        file_path: stored.path,
        file_name: stored.name,
        file_mime: stored.mime,
        file_size: stored.size,
        updated_by: actorUserId,
        updated_at: new Date(),
      });
    } catch (error) {
      await removeHrFile(stored.path);
      throw error;
    }

    await removeHrFile(current.file_path);

    return this.getDocument(id, scope);
  }

  /*
   * No hard delete: archived documents leave the alerts and the
   * default list, the file is kept.
   */
  async archiveDocument(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrEmployeeDocumentView> {
    const current = await this.getScopedRow(id, scope);
    this.assertActive(current);

    await this.documentsRepository.update(id, {
      status: 'archived',
      updated_by: actorUserId,
      updated_at: new Date(),
    });

    return this.getDocument(id, scope);
  }

  async openFile(
    id: string,
    scope: DataScope,
  ): Promise<{ stream: ReadStream; name: string; mime: string; size: number }> {
    const row = await this.getScopedRow(id, scope);

    if (!row.file_path) {
      throw this.fileNotFound();
    }

    const absolutePath = resolveHrFile(row.file_path);

    try {
      await access(absolutePath);
    } catch {
      throw this.fileNotFound();
    }

    return {
      stream: createReadStream(absolutePath),
      name: row.file_name ?? 'document',
      mime: row.file_mime ?? 'application/octet-stream',
      size: row.file_size ?? 0,
    };
  }

  async getExpiring(
    query: ExpiringDocumentsQueryDto,
    scope: DataScope,
  ): Promise<{
    items: ExpiringDocumentView[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const filters = {
      within_days: query.within_days ?? 30,
      include_expired: query.include_expired ?? true,
      branch_id: query.branch_id,
      limit,
      offset: (page - 1) * limit,
    };

    const [rows, total] = await Promise.all([
      this.documentsRepository.findExpiring(filters, scope),
      this.documentsRepository.countExpiring(filters, scope),
    ]);

    return {
      items: rows.map((row: ExpiringDocumentRow) => ({
        ...this.toView(row),
        employee_code: row.employee_code,
        employee_full_name: row.employee_full_name,
        branch_id: row.branch_id,
      })),
      total,
      page,
      limit,
    };
  }

  private toView(row: DocumentRowWithDays): HrEmployeeDocumentView {
    const days =
      row.expiry_date === null || row.days_to_expiry === null
        ? null
        : Number(row.days_to_expiry);

    return {
      id: row.id,
      employee_id: row.employee_id,
      document_type: row.document_type,
      document_number: row.document_number,
      issue_date: toDateString(row.issue_date),
      expiry_date: toDateString(row.expiry_date),
      notes: row.notes,
      has_file: row.file_path !== null,
      file_name: row.file_name,
      file_mime: row.file_mime,
      file_size: row.file_size,
      status: row.status,
      days_to_expiry: days,
      expiry_status: expiryStatusOf(days),
      created_by: row.created_by,
      updated_by: row.updated_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private async getScopedRow(
    id: string,
    scope: DataScope,
  ): Promise<DocumentRowWithDays> {
    const row = await this.documentsRepository.findById(id);

    if (!row) {
      throw new NotFoundException({
        code: 'DOCUMENT_NOT_FOUND',
        message: 'Document was not found.',
      });
    }

    await this.getEmployee(row.employee_id, scope);

    return row;
  }

  private async getEmployee(
    employeeId: string,
    scope: DataScope,
  ): Promise<DocumentEmployeeRow> {
    const employee = await this.documentsRepository.findEmployee(employeeId);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    assertBranchInScope(scope, employee.branch_id);

    return employee;
  }

  private assertActive(row: DocumentRowWithDays): void {
    if (row.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'DOCUMENT_ARCHIVED',
        message: 'An archived document cannot be changed.',
      });
    }
  }

  private assertDates(issue: string | null, expiry: string | null): void {
    if (issue && expiry && expiry < issue) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DOCUMENT_DATES',
        message: 'expiry_date cannot be before issue_date.',
      });
    }
  }

  private fileNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'FILE_NOT_FOUND',
      message: 'This document has no file.',
    });
  }
}
