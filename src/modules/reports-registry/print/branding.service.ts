import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';

import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import {
  publicUploadsRoot,
  savePublicFile,
} from '../../../common/uploads/public-uploads';
import type { UpdateBrandingDto } from '../dto/report-engine.dto';

import type { PrintBranding } from './report-print.types';

const APP = 'app';
const MAX_LOGO_BYTES = 1024 * 1024;
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export interface PrintProfileRow {
  id: string;
  branch_id: string | null;
  org_name: string | null;
  org_name_ar: string | null;
  address: string | null;
  address_ar: string | null;
  phone: string | null;
  email: string | null;
  tax_number: string | null;
  logo_path: string | null;
  footer_note: string | null;
  copyright_text: string | null;
  accent_color: string;
  paper_size: 'A4' | 'A5' | 'Letter';
  show_printed_by: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

interface TemplateRow {
  org_name: string | null;
  org_name_ar: string | null;
  address: string | null;
  phone: string | null;
  tax_number: string | null;
  footer_text: string | null;
}

interface ProfileRow {
  name: string;
  timezone: string;
  email: string | null;
  phone: string | null;
  tax_number: string | null;
}

export interface UploadedLogo {
  originalname: string;
  size: number;
  buffer: Buffer;
}

function sniff(buffer: Buffer): '.png' | '.jpg' | '.webp' | null {
  if (
    buffer.length > 12 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e
  ) {
    return '.png';
  }

  if (
    buffer.length > 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return '.jpg';
  }

  if (
    buffer.length > 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return '.webp';
  }

  return null;
}

/*
 * Letterhead resolution: branch profile > company profile > report
 * template (wave 1) > restaurant_profile; logo: profile logo > the published
 * menu branding logo. Everything is read per print, so a change shows up
 * on the next report without a restart.
 */
@Injectable()
export class BrandingService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async list(): Promise<PrintProfileRow[]> {
    const rows = await this.db()('rpt_print_profiles')
      .withSchema(APP)
      .select<PrintProfileRow[]>('*')
      .orderByRaw('branch_id NULLS FIRST');

    return rows;
  }

  private async profileFor(
    branchId: string | null,
  ): Promise<PrintProfileRow | undefined> {
    const query = this.db()('rpt_print_profiles').withSchema(APP);

    if (branchId === null) {
      void query.whereNull('branch_id');
    } else {
      void query.where({ branch_id: branchId });
    }

    const row = await query.select<PrintProfileRow[]>('*').first();

    return row;
  }

  async update(
    dto: UpdateBrandingDto,
    userId: string,
  ): Promise<{ before: PrintProfileRow | null; after: PrintProfileRow }> {
    const branchId = dto.branch_id ?? null;

    if (branchId !== null) {
      const branch = await this.db()('branches')
        .withSchema(APP)
        .where({ id: branchId })
        .select<{ id: string }[]>('id')
        .first();

      if (!branch) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch was not found.',
        });
      }
    }

    const before = (await this.profileFor(branchId)) ?? null;
    const patch: Record<string, unknown> = {};
    const fields = [
      'org_name',
      'org_name_ar',
      'address',
      'address_ar',
      'phone',
      'email',
      'tax_number',
      'footer_note',
      'copyright_text',
      'accent_color',
      'paper_size',
      'show_printed_by',
    ] as const;

    for (const field of fields) {
      if (dto[field] !== undefined) {
        patch[field] = dto[field];
      }
    }

    if (dto.clear_logo === true) {
      patch.logo_path = null;
    }

    patch.updated_at = new Date();
    patch.updated_by = userId;

    if (before) {
      await this.db()('rpt_print_profiles')
        .withSchema(APP)
        .where({ id: before.id })
        .update(patch);
    } else {
      await this.db()('rpt_print_profiles')
        .withSchema(APP)
        .insert({ branch_id: branchId, ...patch });
    }

    const after = await this.profileFor(branchId);

    if (!after) {
      throw new NotFoundException({
        code: 'PRINT_PROFILE_MISSING',
        message: 'Print profile was not saved.',
      });
    }

    return { before, after };
  }

  async uploadLogo(
    file: UploadedLogo | undefined,
    branchId: string | null,
    userId: string,
  ): Promise<PrintProfileRow> {
    if (!file || file.size === 0) {
      throw new UnprocessableEntityException({
        code: 'LOGO_FILE_REQUIRED',
        message:
          "Send the image in the multipart field 'file' (png, jpg or webp).",
      });
    }

    if (file.size > MAX_LOGO_BYTES) {
      throw new UnprocessableEntityException({
        code: 'LOGO_TOO_LARGE',
        message: 'The logo may be at most 1 MB.',
      });
    }

    const ext = sniff(file.buffer);

    if (!ext) {
      throw new UnprocessableEntityException({
        code: 'LOGO_FORMAT_INVALID',
        message: 'The logo must be a png, jpg or webp image.',
      });
    }

    const path = await savePublicFile(file.buffer, 'reports/branding', ext);

    if (!(await this.profileFor(branchId))) {
      await this.db()('rpt_print_profiles')
        .withSchema(APP)
        .insert({ branch_id: branchId });
    }

    const query = this.db()('rpt_print_profiles').withSchema(APP);

    if (branchId === null) {
      void query.whereNull('branch_id');
    } else {
      void query.where({ branch_id: branchId });
    }

    await query.update({
      logo_path: path,
      updated_at: new Date(),
      updated_by: userId,
    });

    const after = await this.profileFor(branchId);

    if (!after) {
      throw new NotFoundException({
        code: 'PRINT_PROFILE_MISSING',
        message: 'Print profile was not saved.',
      });
    }

    return after;
  }

  /* the logo file as a data: URI (null when missing / too large / unsafe path) */
  private async logoData(path: string | null): Promise<string | null> {
    if (!path) {
      return null;
    }

    try {
      const root = publicUploadsRoot();
      const absolute = resolve(root, path);
      const fromRoot = relative(root, absolute);

      if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
        return null;
      }

      const mime = MIME_BY_EXT[extname(absolute).toLowerCase()];

      if (!mime) {
        return null;
      }

      const data = await readFile(absolute);

      if (data.length > MAX_LOGO_BYTES) {
        return null;
      }

      return `data:${mime};base64,${data.toString('base64')}`;
    } catch {
      return null;
    }
  }

  async resolve(
    branchId: string | null,
    lang: 'ar' | 'en',
  ): Promise<PrintBranding> {
    const knex = this.db();
    const [company, branch, template, profile, menu] = await Promise.all([
      this.profileFor(null),
      branchId ? this.profileFor(branchId) : Promise.resolve(undefined),
      knex('rpt_template')
        .withSchema(APP)
        .where({ id: 1 })
        .select<TemplateRow[]>('*')
        .first(),
      knex('restaurant_profile')
        .withSchema(APP)
        .select<ProfileRow[]>(
          'name',
          'timezone',
          'email',
          'phone',
          'tax_number',
        )
        .orderBy('created_at')
        .first(),
      knex('mnu_branding')
        .withSchema(APP)
        .where({ status: 'published' })
        .select<{ logo_path: string | null }[]>('logo_path')
        .first(),
    ]);

    const pick = (...values: (string | null | undefined)[]): string | null => {
      for (const value of values) {
        if (value !== null && value !== undefined && value.trim() !== '') {
          return value;
        }
      }

      return null;
    };
    const orgName =
      lang === 'ar'
        ? pick(
            branch?.org_name_ar,
            company?.org_name_ar,
            branch?.org_name,
            company?.org_name,
            template?.org_name_ar,
            template?.org_name,
            profile?.name,
          )
        : pick(
            branch?.org_name,
            company?.org_name,
            template?.org_name,
            profile?.name,
          );
    const address =
      lang === 'ar'
        ? pick(
            branch?.address_ar,
            branch?.address,
            company?.address_ar,
            company?.address,
            template?.address,
          )
        : pick(branch?.address, company?.address, template?.address);
    const paper = branch?.paper_size ?? company?.paper_size ?? 'A4';
    const logoPath = pick(
      branch?.logo_path,
      company?.logo_path,
      menu?.logo_path,
    );

    return {
      org_name: orgName ?? '',
      address,
      phone: pick(
        branch?.phone,
        company?.phone,
        template?.phone,
        profile?.phone,
      ),
      email: pick(branch?.email, company?.email, profile?.email),
      tax_number: pick(
        branch?.tax_number,
        company?.tax_number,
        template?.tax_number,
        profile?.tax_number,
      ),
      logo_data_uri: await this.logoData(logoPath),
      footer_note: pick(
        branch?.footer_note,
        company?.footer_note,
        template?.footer_text,
      ),
      copyright_text:
        pick(branch?.copyright_text, company?.copyright_text) ?? 'onsetwayLLC',
      accent_color: branch?.accent_color ?? company?.accent_color ?? '#111111',
      paper_size: paper,
      show_printed_by:
        branch?.show_printed_by ?? company?.show_printed_by ?? true,
      timezone: profile?.timezone ?? 'Asia/Amman',
    };
  }
}
