import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CnxConnectorsService } from './cnx-connectors.service';
import { CnxExecutorService } from './cnx-executor.service';
import {
  CallEndpointDto,
  CreateConnectorDto,
  CreateEndpointDto,
  ListLogsQueryDto,
  SetCredentialsDto,
  TestEndpointDto,
  UpdateConnectorDto,
  UpdateEndpointDto,
} from './dto/cnx.dto';

/* generic connectors to external HTTP APIs (definition, mapping, retries, log, test call) */
@Controller('connectors')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CnxController {
  constructor(
    private readonly connectors: CnxConnectorsService,
    private readonly executor: CnxExecutorService,
  ) {}

  /* ---- request log (static paths before ":id") ---- */

  @Get('logs')
  @RequirePermission('cnx.log.view', { scope: 'any' })
  logs(@Query() query: ListLogsQueryDto) {
    return this.executor.logs(query);
  }

  @Get('logs/:logId')
  @RequirePermission('cnx.log.view', { scope: 'any' })
  log(@Param('logId', ParseUUIDPipe) logId: string) {
    return this.executor.logById(logId);
  }

  /* ---- connectors ---- */

  @Get()
  @RequirePermission('cnx.connector.view', { scope: 'any' })
  list() {
    return this.connectors.list();
  }

  @Post()
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  create(
    @Body() dto: CreateConnectorDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.connectors.create(dto, user.claims.sub);
  }

  @Get(':id')
  @RequirePermission('cnx.connector.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.connectors.get(id);
  }

  @Patch(':id')
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateConnectorDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.connectors.update(id, dto, user.claims.sub);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  async remove(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.connectors.remove(id);
  }

  @Put(':id/credentials')
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  setCredentials(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetCredentialsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.connectors.setCredentials(id, dto.values, user.claims.sub);
  }

  @Post(':id/actions/enable')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  enable(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.connectors.setEnabled(id, true, user.claims.sub);
  }

  @Post(':id/actions/disable')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  disable(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.connectors.setEnabled(id, false, user.claims.sub);
  }

  /* runs an endpoint through an ENABLED connector (always HTTP 200: read ok/status/error in the body) */
  @Post(':id/actions/call')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('cnx.connector.call', { scope: 'any' })
  call(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CallEndpointDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.executor.callById(id, dto.endpoint_code, dto.input ?? {}, {
      trigger: 'api',
      userId: user.claims.sub,
      correlationId: dto.correlation_id ?? null,
    });
  }

  /* ---- endpoints ---- */

  @Get(':id/endpoints')
  @RequirePermission('cnx.connector.view', { scope: 'any' })
  async endpoints(@Param('id', ParseUUIDPipe) id: string) {
    await this.connectors.getRow(id);

    return { items: await this.connectors.listEndpoints(id) };
  }

  @Post(':id/endpoints')
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  createEndpoint(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateEndpointDto,
  ) {
    return this.connectors.createEndpoint(id, dto);
  }

  @Patch(':id/endpoints/:endpointId')
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  updateEndpoint(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
    @Body() dto: UpdateEndpointDto,
  ) {
    return this.connectors.updateEndpoint(id, endpointId, dto);
  }

  @Delete(':id/endpoints/:endpointId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  async removeEndpoint(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
  ): Promise<void> {
    await this.connectors.removeEndpoint(id, endpointId);
  }

  /* test-call: works while the connector is still disabled; dry_run only shows the request */
  @Post(':id/endpoints/:endpointId/actions/test')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('cnx.connector.manage', { scope: 'any' })
  async test(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
    @Body() dto: TestEndpointDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const endpoint = await this.connectors.getEndpoint(id, endpointId);

    return this.executor.callById(id, endpoint.code, dto.input ?? {}, {
      trigger: 'test',
      userId: user.claims.sub,
      dryRun: dto.dry_run ?? false,
    });
  }
}
