import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';
import { ImageUploadInterceptor } from '../../common/uploads/image-upload.interceptor';

import {
  CaptureProofDto,
  IssueOtpDto,
  ProofStatusQueryDto,
  SetPodPolicyDto,
  VerifyOtpDto,
} from './dto/map.dto';
import type { UploadedMapFile } from './map.types';
import { MAX_POD_FILE_SIZE } from './pod/pod-storage';
import { PodService } from './pod/pod.service';

@Controller('map')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MapPodController {
  constructor(private readonly pod: PodService) {}

  /* ---------- branch policy (BR-MAP-07) ---------- */

  @Get('pod-policies/:branchId')
  @RequirePermission('map.pod.view', { scope: 'any' })
  async getPolicy(@Param('branchId', ParseUUIDPipe) branchId: string) {
    return { branch_id: branchId, policy: await this.pod.getPolicy(branchId) };
  }

  @Put('pod-policies/:branchId')
  @RequirePermission('map.pod.manage', { scope: 'any' })
  setPolicy(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: SetPodPolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.pod.setPolicy(branchId, dto.policy, user.claims.sub, scope);
  }

  /* ---------- capture ---------- */

  @Post('delivery-proofs')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('map.pod.capture', { scope: 'any' })
  @UseInterceptors(ImageUploadInterceptor(MAX_POD_FILE_SIZE))
  capture(
    @Body() dto: CaptureProofDto,
    @UploadedFile() file: UploadedMapFile | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.pod.capture(dto, file, idempotencyKey, user.claims.sub, scope);
  }

  @Post('delivery-proofs/otp/issue')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.pod.capture', { scope: 'any' })
  issueOtp(@Body() dto: IssueOtpDto, @CurrentDataScope() scope: DataScope) {
    return this.pod.issueOtp(dto, scope);
  }

  @Post('delivery-proofs/otp/verify')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.pod.capture', { scope: 'any' })
  verifyOtp(
    @Body() dto: VerifyOtpDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.pod.verifyOtp(dto, user.claims.sub, scope);
  }

  /* ---------- read ---------- */

  /* the same file under the order: /delivery-proofs/:orderId/file/:proofId */
  @Get('delivery-proofs/:deliveryOrderId/file/:proofId')
  @RequirePermission('map.pod.view', { scope: 'any' })
  async downloadOfOrder(
    @Param('deliveryOrderId', ParseUUIDPipe) deliveryOrderId: string,
    @Param('proofId', ParseUUIDPipe) proofId: string,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.download(proofId, scope, res, deliveryOrderId);
  }

  @Get('delivery-proofs/file/:proofId')
  @RequirePermission('map.pod.view', { scope: 'any' })
  async download(
    @Param('proofId', ParseUUIDPipe) proofId: string,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
    deliveryOrderId?: string,
  ): Promise<StreamableFile> {
    const file = await this.pod.openFile(proofId, scope, deliveryOrderId);

    res.setHeader('Content-Type', file.mime);
    res.setHeader(
      'Content-Disposition',
      `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    return new StreamableFile(file.stream);
  }

  @Get('delivery-proofs/:deliveryOrderId/status')
  @RequirePermission('map.pod.view', { scope: 'any' })
  status(
    @Param('deliveryOrderId', ParseUUIDPipe) deliveryOrderId: string,
    @Query() q: ProofStatusQueryDto,
  ) {
    return this.pod.status(deliveryOrderId, q.branch_id);
  }

  @Get('delivery-proofs/:deliveryOrderId')
  @RequirePermission('map.pod.view', { scope: 'any' })
  list(
    @Param('deliveryOrderId', ParseUUIDPipe) deliveryOrderId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.pod.list(deliveryOrderId, scope);
  }
}
