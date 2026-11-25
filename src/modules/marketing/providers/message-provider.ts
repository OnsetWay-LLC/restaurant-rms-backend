import type { MessageChannel } from '../marketing.constants';

/* what the sender hands to a provider */
export interface ProviderSendRequest {
  messageId: string;
  channel: MessageChannel;
  /* E.164 phone, e-mail address, or the customer id for push */
  destination: string;
  customerId: string;
  senderId: string | null;
  subject: string | null;
  body: string;
  segments: number;
  /* the provider row's non-secret options (e.g. auto_deliver) */
  config: Record<string, unknown>;
  /* decrypted credentials, null when none are stored */
  credentials: string | null;
}

export interface ProviderSendResult {
  ok: boolean;
  /* 'delivered' only when the provider confirms delivery synchronously */
  status?: 'sent' | 'delivered';
  providerMessageId?: string;
  /* a failure worth retrying (timeout, 5xx, throttled) */
  retryable?: boolean;
  /* invalid or expired credentials: the whole campaign must pause */
  authError?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

/*
 * A real SMS / WhatsApp / e-mail / push provider plugs in by implementing
 * this interface and calling MessageProviderRegistry.register() on startup
 * (see NOTES.md). The sender never talks to a vendor directly.
 */
export interface MessageProvider {
  readonly code: string;
  readonly channels: readonly MessageChannel[];
  send(request: ProviderSendRequest): Promise<ProviderSendResult>;
}
