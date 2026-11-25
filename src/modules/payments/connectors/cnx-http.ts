import { Injectable } from '@nestjs/common';

export const CNX_HTTP = Symbol('CNX_HTTP');

export interface CnxHttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeout_ms: number;
}

export interface CnxHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface CnxHttpClient {
  /* rejects on network errors / timeouts; resolves for ANY http status */
  request(req: CnxHttpRequest): Promise<CnxHttpResponse>;
}

const MAX_BODY_CHARS = 2_000_000;

@Injectable()
export class FetchCnxHttp implements CnxHttpClient {
  async request(req: CnxHttpRequest): Promise<CnxHttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, req.timeout_ms);

    try {
      /* redirect "manual": a redirect to a private address must not be followed silently */
      const response = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
        redirect: 'manual',
      });
      const text = await response.text();
      const headers: Record<string, string> = {};

      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });

      return {
        status: response.status,
        headers,
        body:
          text.length > MAX_BODY_CHARS ? text.slice(0, MAX_BODY_CHARS) : text,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
