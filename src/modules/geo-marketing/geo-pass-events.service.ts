import { Injectable, Logger } from '@nestjs/common';

export type PassRevokedHandler = (
  subscriberId: string,
  reason: string,
) => Promise<void>;

/*
 * A tiny in-process event hub. The consent service (which must not depend on
 * the wallet services: they depend on it) tells it "this person withdrew the
 * wallet consent / was erased"; the pass sync service listens and voids the
 * person's passes. A failing handler never breaks the consent change.
 */
@Injectable()
export class GeoPassEvents {
  private readonly logger = new Logger(GeoPassEvents.name);
  private readonly handlers: PassRevokedHandler[] = [];

  onRevoked(handler: PassRevokedHandler): void {
    this.handlers.push(handler);
  }

  async revoked(subscriberId: string, reason: string): Promise<void> {
    for (const handler of this.handlers) {
      try {
        await handler(subscriberId, reason);
      } catch (error: unknown) {
        this.logger.warn(
          `pass revoke handler failed: ${error instanceof Error ? error.name : 'error'}`,
        );
      }
    }
  }
}
