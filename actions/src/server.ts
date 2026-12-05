import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  ACTIONS_CORS_HEADERS,
  type ActionsHandlerOptions,
  MAX_BODY_BYTES,
  handleActionsRequest,
} from './handler.js';

export interface ActionsServerOptions extends ActionsHandlerOptions {
  port?: number;
  host?: string;
}

export class PayloadTooLargeError extends Error {
  public readonly statusCode = 413;
  constructor(limitBytes: number) {
    super(`Request body exceeds ${limitBytes}-byte limit`);
    this.name = 'PayloadTooLargeError';
  }
}

async function readNodeRequestBody(
  req: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<Uint8Array> {
  const declaredHeader = req.headers['content-length'];
  const declaredLen =
    typeof declaredHeader === 'string' ? Number(declaredHeader) : Number.NaN;
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function writeCorsHeaders(res: ServerResponse): void {
  for (const [k, v] of Object.entries(ACTIONS_CORS_HEADERS)) {
    res.setHeader(k, v);
  }
}

/**
 * Zero-dependency Node HTTP server adapter bridging `IncomingMessage` / `ServerResponse`
 * directly to the Web Fetch API `handleActionsRequest` edge handler with 16 KB body protection.
 */
export function createActionsHttpServer(options: ActionsHandlerOptions = {}): http.Server {
  return http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = req.headers.host || '127.0.0.1';
      const proto =
        (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() || 'http';
      const url = `${proto}://${host}${req.url || '/'}`;
      const method = (req.method || 'GET').toUpperCase();

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (typeof v === 'string') {
          headers.set(k, v);
        }
      }

      const init: RequestInit = { method, headers };
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        const bodyBytes = await readNodeRequestBody(req, MAX_BODY_BYTES);
        if (bodyBytes.byteLength > 0) {
          init.body = Buffer.from(bodyBytes);
        }
      }

      const webReq = new Request(url, init);
      const webRes = await handleActionsRequest(webReq, options);

      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      if (method === 'HEAD') {
        res.end();
      } else {
        const arrayBuf = await webRes.arrayBuffer();
        res.end(Buffer.from(arrayBuf));
      }
    } catch (err) {
      writeCorsHeaders(res);
      if (err instanceof PayloadTooLargeError) {
        res.statusCode = 413;
        res.setHeader('Connection', 'close');
        res.end(JSON.stringify({ message: err.message }));
        req.resume();
        return;
      }
      res.statusCode = 500;
      res.end(
        JSON.stringify({
          message: err instanceof Error ? err.message : 'Internal Actions server error',
        }),
      );
    }
  });
}

/** Starts the standalone Solana Actions v2.2+ HTTP server and returns the bound address. */
export async function startActionsServer(
  options: ActionsServerOptions = {},
): Promise<{ server: http.Server; url: string; port: number }> {
  const HOST = process.env.HOST ?? '127.0.0.1';
  const host = options.host ?? HOST;
  const port = options.port ?? Number(process.env.PORT ?? 8787);
  const server = createActionsHttpServer(options);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    url: `http://${host}:${boundPort}`,
    port: boundPort,
  };
}

// Run standalone server when executed directly via `node dist/server.js`
const isDirectMain =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectMain) {
  startActionsServer({
    programId: process.env.PULSEPM_PROGRAM_ID,
    rpcUrl: process.env.PULSEPM_RPC_URL,
    iconUrl: process.env.PULSEPM_BLINK_ICON_URL,
  }).then(({ url }) => {
    console.log(`[PulsePM v2 Actions] Solana Actions v2.2+ Blinks server listening on ${url}`);
  });
}
