import {
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

import { DOCUMENT_TYPES } from '../documents.types';
import type { DocumentType } from '../documents.types';

/*
 * FR-HRM-002 — POST /hr/employees/:id/documents (multipart/form-data).
 * Fields as form fields + optional "file" (PDF/JPG/PNG ≤ 10 MB).
 * expiry_date is optional (e.g. a birth certificate): no alerts then.
 */
export class CreateDocumentDto {
  @IsIn(DOCUMENT_TYPES)
  document_type!: DocumentType;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  document_number?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  issue_date?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  expiry_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
