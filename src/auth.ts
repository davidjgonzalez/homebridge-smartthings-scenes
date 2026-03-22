import { createServer } from 'http';
import open from 'open';
import fetch from 'node-fetch';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const AUTH_BASE = 'https://api.smartthings.com/oauth';
/** Space-separated OAuth scopes — keep `oauth-tools/wizard.html` (SCOPES) in sync. */
const SCOPES = 'r:locations:* x:locations:* r:scenes:* x:scenes:*';
const TOKENS_FILE = 'smartthings-tokens.json';

export interface TokenData {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope?: string;
}

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export function getTokensPath(storagePath: string): string {
  return join(storagePath, TOKENS_FILE);
}

export async function loadTokens(storagePath: string): Promise<StoredTokens | null> {
  try {
    const path = getTokensPath(storagePath);
    const data = await readFile(path, 'utf-8');
    const parsed = JSON.parse(data) as StoredTokens;
    if (!parsed.accessToken || !parsed.refreshToken || !parsed.expiresAt) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function saveTokens(storagePath: string, tokens: StoredTokens): Promise<void> {
  const path = getTokensPath(storagePath);
  await mkdir(storagePath, { recursive: true });
  await writeFile(path, JSON.stringify(tokens, null, 2), 'utf-8');
}

export async function exchangeCodeForTokens(
  clientId: string,
  clientSecret: string,
  redirectUri: string,
  code: string,
): Promise<TokenData> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  const res = await fetch(`${AUTH_BASE}/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token exchange failed (${res.status}): ${text}`);
  }

  return (await res.json()) as TokenData;
}

export async function refreshAccessToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string,
): Promise<TokenData> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  const res = await fetch(`${AUTH_BASE}/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token refresh failed (${res.status}): ${text}`);
  }

  return (await res.json()) as TokenData;
}

export function getAuthorizationUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPES,
    state,
  });
  return `${AUTH_BASE}/authorize?${params.toString()}`;
}

const CALLBACK_PORT = 38521;

export function startOAuthCallbackServer(redirectUri: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = new URL(redirectUri);
    const path = url.pathname || '/callback';

    const server = createServer((req, res) => {
      if (!req.url?.startsWith(path)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const searchParams = new URL(req.url, `http://${req.headers.host}`).searchParams;
      const code = searchParams.get('code');
      const error = searchParams.get('error');

      if (error) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<h1>Authorization failed</h1><p>${error}</p>`);
        server.close();
        reject(new Error(`OAuth error: ${error}`));
        return;
      }

      if (code) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          '<h1>Authorization successful</h1><p>You can close this window and return to Homebridge.</p>',
        );
        server.close();
        resolve(code);
      } else {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end('<h1>Missing authorization code</h1>');
      }
    });

    server.listen(CALLBACK_PORT, '0.0.0.0', () => {
      // Server is ready - caller will open browser
    });

    server.on('error', reject);
  });
}

export async function openAuthorizationUrl(url: string): Promise<void> {
  await open(url, { wait: false });
}
