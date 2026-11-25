import { Injectable } from '@nestjs/common';

import { LogProvider } from './log.provider';
import type { MessageProvider } from './message-provider';

/*
 * Registry of the provider implementations known to the process. The Log
 * provider is always there; another module registers a real one with
 * register() when the application starts.
 */
@Injectable()
export class MessageProviderRegistry {
  private readonly providers = new Map<string, MessageProvider>();

  constructor(logProvider: LogProvider) {
    this.register(logProvider);
  }

  register(provider: MessageProvider): void {
    this.providers.set(provider.code, provider);
  }

  get(code: string): MessageProvider | undefined {
    return this.providers.get(code);
  }

  codes(): string[] {
    return [...this.providers.keys()];
  }
}
