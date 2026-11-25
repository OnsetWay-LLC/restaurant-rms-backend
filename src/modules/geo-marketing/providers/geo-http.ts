export interface GeoHttpRequest {
  url: string;
  method: 'GET' | 'POST' | 'PATCH';
  headers: Record<string, string>;
  body?: string;
  timeout_ms: number;
}

export interface GeoHttpResponse {
  status: number;
  body: string;
}

/*
 * The only way the adapters reach the network. Rejects on network errors and
 * timeouts, resolves for ANY http status. Tests can pass a fake.
 */
export interface GeoHttpClient {
  request(req: GeoHttpRequest): Promise<GeoHttpResponse>;
}

export class FetchGeoHttpClient implements GeoHttpClient {
  async request(req: GeoHttpRequest): Promise<GeoHttpResponse> {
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
