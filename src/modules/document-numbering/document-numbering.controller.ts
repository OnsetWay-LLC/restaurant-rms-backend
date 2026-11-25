import {
  Body,
  Controller,
  Get,
  Param,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  NumberingQueryDto,
  UpdateNumberingDto,
} from './document-numbering.dto';
import { DocumentNumberingService } from './document-numbering.service';
import type {
  NumberingEvent,
  NumberingItem,
} from './document-numbering.service';

/* R2_REPORT_COVERAGE: the "document numbering" settings screen */
@Controller('document-numbering')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DocumentNumberingController {
  constructor(private readonly service: DocumentNumberingService) {}

  @Get('settings')
  @RequirePermission('doc.numbering.view', { scope: 'tenant' })
  list(@Query() query: NumberingQueryDto): Promise<NumberingItem[]> {
    return this.service.list(query);
  }

  @Get('settings/:docType/history')
  @RequirePermission('doc.numbering.view', { scope: 'tenant' })
  history(@Param('docType') docType: string): Promise<NumberingEvent[]> {
    return this.service.history(docType);
  }

  @Get('settings/:docType')
  @RequirePermission('doc.numbering.view', { scope: 'tenant' })
  get(
    @Param('docType') docType: string,
    @Query() query: NumberingQueryDto,
  ): Promise<NumberingItem> {
    return this.service.get(docType, query);
  }

  @Put('settings/:docType')
  @RequirePermission('doc.numbering.manage', { scope: 'tenant' })
  update(
    @Param('docType') docType: string,
    @Body() dto: UpdateNumberingDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Query() query: NumberingQueryDto,
  ): Promise<NumberingItem> {
    return this.service.update(docType, dto, user, query);
  }
}
