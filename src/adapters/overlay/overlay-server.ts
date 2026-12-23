import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { isLocalHostname } from '../../core/config.js';
import { AppError } from '../../core/errors.js';
import type { OverlayState } from '../../core/types.js';

export interface OverlayServerOptions {
  host: string;
  port: number;
  htmlPath: string;
  iconPath: string;
  getState: () => OverlayState;
}

/**
 * Strictly localhost HTTP server for the OBS Browser Source AI music icon overlay.
 */
export class OverlayServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly htmlPath: string;
  private readonly iconPath: string;
  private readonly getState: () => OverlayState;

  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(options: OverlayServerOptions) {
    if (!isLocalHostname(options.host)) {
      throw new AppError(
        'OBS_REMOTE_FORBIDDEN',
        `Overlay server must bind to localhost only, got ${options.host}`,
        { status: 403 }
      );
    }
    this.host = options.host;
    this.requestedPort = options.port;
    this.htmlPath = resolve(options.htmlPath);
    this.iconPath = resolve(options.iconPath);
    this.getState = options.getState;
  }

  get url(): string | null {
    if (this.boundPort === null) return null;
    const hostPart = this.host.includes(':') ? `[${this.host}]` : this.host;
    return `http://${hostPart}:${this.boundPort}/`;
  }

  async start(): Promise<string> {
    if (this.server && this.url) {
      return this.url;
    }

    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', `http://${this.host}`);

      if (reqUrl.pathname === '/api/state') {
        const state = this.getState();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify(state));
        return;
      }

      if (reqUrl.pathname === '/assets/ai-music-icon.png') {
        if (!existsSync(this.iconPath)) {
          res.writeHead(404);
          res.end('Icon not found');
          return;
        }
        const data = readFileSync(this.iconPath);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=300'
        });
        res.end(data);
        return;
      }

      if (reqUrl.pathname === '/' || reqUrl.pathname === '/overlay.html') {
        if (!existsSync(this.htmlPath)) {
          res.writeHead(404);
          res.end('Overlay HTML not found');
          return;
        }
        const html = readFileSync(this.htmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(html);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', rejectPromise);
        resolvePromise();
      });
    });

    const address = server.address();
    this.boundPort = typeof address === 'object' && address ? address.port : this.requestedPort;
    this.server = server;
    return this.url ?? `http://${this.host}:${this.boundPort}/`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    await new Promise<void>((resolvePromise, rejectPromise) => {
      srv.close((err) => (err ? rejectPromise(err) : resolvePromise()));
    });
  }
}
