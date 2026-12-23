#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

const ENV_PATH = resolve('.env');
const REDIRECT_URI = 'http://localhost:3000';
const SCOPES = ['user:read:chat', 'user:write:chat'];

function readEnvMap(filePath) {
  const map = new Map();
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    map.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return map;
}

function updateEnvKeys(filePath, updates) {
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  const applied = new Set();
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eq = line.indexOf('=');
    if (eq <= 0) return line;
    const key = line.slice(0, eq).trim();
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      applied.add(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });
  for (const [key, value] of Object.entries(updates)) {
    if (!applied.has(key)) {
      nextLines.push(`${key}=${value}`);
    }
  }
  writeFileSync(filePath, nextLines.join('\n'), 'utf8');
}

const env = readEnvMap(ENV_PATH);
const clientId = env.get('TWITCH_CLIENT_ID');
const clientSecret = env.get('TWITCH_CLIENT_SECRET');

if (!clientId || !clientSecret) {
  process.stderr.write('Missing TWITCH_CLIENT_ID or TWITCH_CLIENT_SECRET in .env\n');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const authorizeUrl = new URL('https://id.twitch.tv/oauth2/authorize');
authorizeUrl.searchParams.set('client_id', clientId);
authorizeUrl.searchParams.set('redirect_uri', REDIRECT_URI);
authorizeUrl.searchParams.set('response_type', 'code');
authorizeUrl.searchParams.set('scope', SCOPES.join(' '));
authorizeUrl.searchParams.set('state', state);

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', REDIRECT_URI);
    const code = url.searchParams.get('code');
    const returnedState = url.searchParams.get('state');
    const oauthError = url.searchParams.get('error');

    if (oauthError) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Twitch OAuth error: ${oauthError}`);
      process.stderr.write(`OAUTH_ERROR=${oauthError}\n`);
      server.close(() => process.exit(1));
      return;
    }

    if (!code) {
      res.writeHead(404);
      res.end('Waiting for Twitch OAuth callback...');
      return;
    }

    if (returnedState !== state) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Invalid OAuth state');
      server.close(() => process.exit(1));
      return;
    }

    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: REDIRECT_URI
      })
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Token exchange failed (HTTP ${tokenRes.status})`);
      process.stderr.write(`TOKEN_EXCHANGE_FAILED=${tokenRes.status} ${errText.slice(0, 200)}\n`);
      server.close(() => process.exit(1));
      return;
    }

    const tokenData = await tokenRes.json();
    const accessToken = tokenData.access_token;
    const refreshToken = tokenData.refresh_token ?? '';

    const userRes = await fetch('https://api.twitch.tv/helix/users', {
      headers: {
        'Client-Id': clientId,
        Authorization: `Bearer ${accessToken}`
      }
    });

    if (!userRes.ok) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Failed to fetch Twitch user (HTTP ${userRes.status})`);
      process.stderr.write(`USER_FETCH_FAILED=${userRes.status}\n`);
      server.close(() => process.exit(1));
      return;
    }

    const userData = await userRes.json();
    const user = Array.isArray(userData.data) ? userData.data[0] : null;
    const userId = user?.id ?? '';
    const login = user?.login ?? 'unknown';

    updateEnvKeys(ENV_PATH, {
      TWITCH_ACCESS_TOKEN: accessToken,
      TWITCH_REFRESH_TOKEN: refreshToken,
      TWITCH_BROADCASTER_ID: userId,
      TWITCH_USER_ID: userId
    });

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html lang="pl"><body style="font-family:sans-serif;padding:2rem;background:#0b0d14;color:#e2e8f0">
      <h2>Autoryzacja Twitch zakończona!</h2>
      <p>Konto: <strong>${login}</strong> (ID: <code>${userId}</code>)</p>
      <p>Tokeny i ID zostały zapisane bezpiecznie do lokalnego pliku <code>.env</code>. Możesz zamknąć tę kartę.</p>
      </body></html>`
    );

    process.stdout.write(
      `OAUTH_SUCCESS=${JSON.stringify({ login, userId, hasAccessToken: Boolean(accessToken), hasRefreshToken: Boolean(refreshToken), scopes: tokenData.scope ?? SCOPES })}\n`
    );
    server.close(() => process.exit(0));
  } catch (err) {
    res.writeHead(500);
    res.end('Internal error');
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    server.close(() => process.exit(1));
  }
});

server.listen(3000, '127.0.0.1', () => {
  process.stdout.write(`AUTHORIZE_URL=${authorizeUrl.toString()}\n`);
});
