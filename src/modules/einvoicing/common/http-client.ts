import { Injectable } from '@nestjs/common';

/*
 * The only way adapters reach the network. The default implementation uses
 * the global fetch (Node 18+) with a timeout; tests inject a fake.
 */
export const EIN_HTTP_CLIENT = Symbol('EIN_HTTP_CLIENT');

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeout_ms: number;
}

export interface HttpResponse {
  status: number;
  body: string;
}

export interface HttpClient {
  /* rejects on network errors and timeouts; resolves for ANY http status */
  request(req: HttpRequest): Promise<HttpResponse>;
}

@Injectable()
export class FetchHttpClient implements HttpClient {
  async request(req: HttpRequest): Promise<HttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, req.timeout_ms);

    try {
      const response = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
      });
      const body = await response.text();

      return { status: response.status, body };
    } finally {
      clearTimeout(timer);
    }
  }
}
