import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { contentDisposition } from '../../system-tools/common/send-file';

import { ReturnOutputQueryDto } from './dto/tax-filing.dto';
import { TaxReturnOutputService } from './tax-return-output.service';

/* GET /accounting/tax-returns/:id/output — the return as PDF / Excel / Word / CSV / print preview */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxReturnOutputController {
  constructor(private readonly service: TaxReturnOutputService) {}

  @Get('tax-returns/:id/output')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  async output(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReturnOutputQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    const format = query.format ?? 'pdf';
    const file = await this.service.render(
      id,
      format,
      {
        lang: query.lang ?? 'ar',
        orientation: query.orientation,
        detail: query.detail ?? 'form',
        autoprint: query.autoprint,
        allowHtmlFallback: query.allow_html_fallback,
      },
      user,
    );
    const disposition = contentDisposition(file.filename);

    res.setHeader('Content-Type', file.contentType);
    res.setHeader(
      'Content-Disposition',
      file.format === 'html'
        ? disposition.replace('attachment;', 'inline;')
        : disposition,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Report-Export-Id', file.id);
    res.setHeader('X-Report-Sha256', file.sha256);
    res.setHeader('X-Report-Engine', file.engine);
    res.setHeader('X-Report-Format', file.format);
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, X-Report-Export-Id, X-Report-Sha256, X-Report-Engine, X-Report-Format',
    );
    res.setHeader('Content-Length', String(file.data.length));
    res.end(file.data);
  }
}
