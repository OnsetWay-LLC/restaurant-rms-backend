import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { APP, errorMessage } from '../payments.constants';

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_DAYS = 30;

/* plain timer (no queue): once a day drop connector request logs older than 30 days */
@Injectable()
export class CnxJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(CnxJobsService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly databaseService: DatabaseService) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      void this.purge();
    }, DAY_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async purge(): Promise<number> {
    try {
      return await this.databaseService
        .getConnection()('cnx_request_log')
        .withSchema(APP)
        .where(
          'created_at',
          '<',
          new Date(Date.now() - RETENTION_DAYS * DAY_MS),
        )
        .del();
    } catch (error) {
      this.logger.warn(`cnx log purge failed: ${errorMessage(error)}`);

      return 0;
    }
  }
}
