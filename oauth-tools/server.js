import express from 'express';
import open from 'open';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DEFAULT_PORT = 38400;
const PORT = Number.parseInt(process.env.SMARTTHINGS_OAUTH_PORT ?? '', 10) || DEFAULT_PORT;

function wizardUrl(port) {
  return `http://127.0.0.1:${port}/`;
}

function printInstructions(port) {
  const url = wizardUrl(port);
  console.log(`
================================================================================
  SmartThings OAuth helper
================================================================================

  Web form (start here):  ${url}
    Follow the wizard in the browser: ngrok URL, CLI app values, authorize URL,
    then "Exchange code (via this server)" for access + refresh tokens.

  Routes (this server):
    GET  ${url.replace(/\/$/, '')}     OAuth wizard (HTML)
    POST /oauth/exchange   Your browser → this server → SmartThings /oauth/token (no CORS)
    POST /smartthings      SmartThings webhook during app registration
    GET  /callback         Browser returns here after Samsung OAuth (code in query)

  1) In another terminal, expose this port with ngrok (HTTPS required):
       ngrok http ${port}

  2) Paste ngrok HTTPS into the web form; use the form’s copy-paste blocks for the CLI.

  3) Create the OAuth app:
       npx --yes @smartthings/cli apps:create
     Choose "OAuth-In App". Target / Redirect / scopes from the web form (step 2).

  4) Watch this terminal for POST /smartthings. Open confirmationUrl if shown.
     JSON like {"targetUrl":...} means webhook OK (not OAuth consent).

  5) In the web form (step 3), open the OAuth authorize URL ("Open in new tab").
     After Samsung login, this terminal logs GET /callback with ?code=.

  6) In the web form (step 5), click "Exchange code (via this server)" to get tokens.
     Optional: copy the curl from the form if you prefer the terminal.

  7) Paste client id, secret, access_token, refresh_token (and expires_in) into
     Homebridge plugin settings — see README.

  Env: SMARTTHINGS_OAUTH_PORT=${port}   Set OPEN_OAUTH_BROWSER=0 to skip auto-opening the web form.
================================================================================
`);
}

const TOKEN_URL = 'https://api.smartthings.com/oauth/token';

const app = express();
app.use(express.json({ limit: '32kb' }));

app.post('/oauth/exchange', async (req, res) => {
  const { clientId, clientSecret, code, redirectUri } = req.body ?? {};
  if (
    typeof clientId !== 'string' ||
    typeof clientSecret !== 'string' ||
    typeof code !== 'string' ||
    typeof redirectUri !== 'string' ||
    !clientId.trim() ||
    !clientSecret.trim() ||
    !code.trim() ||
    !redirectUri.trim()
  ) {
    res.status(400).json({ ok: false, error: 'Missing clientId, clientSecret, code, or redirectUri' });
    return;
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: code.trim(),
    redirect_uri: redirectUri.trim(),
  });
  const auth = Buffer.from(`${clientId.trim()}:${clientSecret}`).toString('base64');

  try {
    const tokenRes = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    const raw = await tokenRes.text();
    res.json({ ok: tokenRes.ok, httpStatus: tokenRes.status, raw });
  } catch (err) {
    console.error('POST /oauth/exchange → SmartThings token error:', err);
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get('/', (_req, res) => {
  const html = readFileSync(join(__dirname, 'wizard.html'), 'utf-8');
  res.type('html').send(html);
});

app.post('/smartthings', async (req, res) => {
  const body = req.body ?? {};
  console.log('POST /smartthings body:', JSON.stringify(body, null, 2));

  const isConfirmation =
    body.messageType === 'CONFIRMATION' ||
    body.lifecycle === 'CONFIRMATION' ||
    body.lifecycle === 'confirmation';

  if (isConfirmation) {
    const confirmationUrl =
      body.confirmationData?.confirmationUrl ?? body.confirmationData?.confirmationURL;
    if (confirmationUrl) {
      console.log('\n→ Open this URL in your browser (SmartThings account):');
      console.log(confirmationUrl, '\n');
      try {
        const response = await fetch(confirmationUrl);
        console.log('Confirmation URL fetch status:', response.status);
      } catch (err) {
        console.error('Confirmation fetch error:', err);
      }
    } else {
      console.warn('CONFIRMATION received but no confirmationUrl in payload.');
    }
  }

  res.json({ statusCode: 200 });
});

app.get('/callback', (req, res) => {
  const queryParams = req.query;
  console.log('GET /callback query params:', queryParams);
  const code = queryParams.code;
  const err = queryParams.error;
  if (err) {
    console.error('OAuth error from callback:', err, queryParams.error_description ?? '');
  }
  if (code) {
    console.log(
      '\n→ Authorization code received. In the web form, step 5 — use "Exchange code (via this server)".\n',
    );
  }
  res.status(200).json(queryParams);
});

const server = app.listen(PORT, '0.0.0.0', async () => {
  printInstructions(PORT);
  console.log(`Listening on http://0.0.0.0:${PORT}\n`);

  const shouldOpen =
    process.env.OPEN_OAUTH_BROWSER !== '0' && process.env.CI !== 'true';
  if (shouldOpen) {
    try {
      await open(wizardUrl(PORT));
      console.log('Opened the OAuth wizard in your default browser.\n');
    } catch (err) {
      console.warn(
        'Could not open a browser automatically:',
        err instanceof Error ? err.message : err,
      );
      console.warn(`Open manually: ${wizardUrl(PORT)}\n`);
    }
  } else {
    console.log(`Open the wizard: ${wizardUrl(PORT)}\n`);
  }
});

server.on('error', (err) => {
  if (err && 'code' in err && err.code === 'EADDRINUSE') {
    console.error(
      `Port ${PORT} is already in use. Stop the other process or set SMARTTHINGS_OAUTH_PORT to a free port.\n`,
    );
  }
  throw err;
});
