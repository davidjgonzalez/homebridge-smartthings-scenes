import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import { randomBytes } from 'node:crypto';

import { RoutineAccessory } from './platformAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import {
  loadTokens,
  saveTokens,
  refreshAccessToken,
  exchangeCodeForTokens,
  getAuthorizationUrl,
  startOAuthCallbackServer,
  openAuthorizationUrl,
  getTokensPath,
} from './auth.js';
import {
  listScenes,
  getSceneIdByName,
  type ListScenesOptions,
  type Scene,
} from './smartthings.js';

export interface RoutineConfig {
  /** Display name; must match the SmartThings scene name unless sceneId is set. */
  name: string;
  /** If set, skip name lookup and use this id for POST /v1/scenes/{sceneId}/execute. */
  sceneId?: string;
}

/**
 * All settings that affect SmartThings REST + OAuth behavior.
 * API base URL (https://api.smartthings.com/v1) and token URL are fixed in code.
 *
 * Typical: clientId + clientSecret + accessToken + refreshToken + tokenExpiresInSeconds + routines.
 * Alternative: redirectUri for in-plugin browser OAuth (no pasted tokens).
 */
export interface SmartThingsRoutinesConfig extends PlatformConfig {
  /** OAuth app client id — required for refresh_token grant. */
  clientId?: string;
  /** OAuth app client secret — required for refresh. */
  clientSecret?: string;
  /** HTTPS redirect URI — only for in-plugin browser OAuth when accessToken/refreshToken are not used. */
  redirectUri?: string;
  /** Bearer token for SmartThings REST — seed from curl or leave unset if token file exists. */
  accessToken?: string;
  /** Used with clientId/clientSecret to refresh accessToken — seed from curl or token file. */
  refreshToken?: string;
  /** OAuth expires_in (seconds) from token response — recommended when pasting tokens from config. */
  tokenExpiresInSeconds?: number;
  /** Scenes to expose as switches; each routine name matches a scene name from the API. */
  routines?: RoutineConfig[];
}

export class SmartThingsRoutinesPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  private discoveredCacheUUIDs: string[] = [];
  private accessToken: string | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    public readonly log: Logging,
    public readonly config: SmartThingsRoutinesConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.log.debug('SmartThings Routines platform initializing');

    this.api.on('didFinishLaunching', () => {
      this.initialize().catch((err) => {
        this.log.error('Initialization failed:', err instanceof Error ? err.message : String(err));
      });
    });
  }

  get clientId(): string {
    return this.config.clientId ?? '';
  }

  get clientSecret(): string {
    return this.config.clientSecret ?? '';
  }

  private computeTokenExpiresAtFromConfig(): number {
    const sec = this.config.tokenExpiresInSeconds;
    if (typeof sec === 'number' && sec > 0) {
      return Date.now() + (sec - 60) * 1000;
    }
    return Date.now() + 86300 * 1000;
  }

  get storagePath(): string {
    return this.api.user.storagePath();
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  private async initialize(): Promise<void> {
    const routines = this.config.routines;
    if (!routines?.length) {
      this.log.warn('No routines configured. Add routines to your config.');
      return;
    }

    if (!this.clientId || !this.clientSecret) {
      this.log.error(
        'Missing OAuth credentials. Set clientId and clientSecret in config. ' +
          'See README for creating an OAuth app via CLI or API.',
      );
      return;
    }

    let tokens = await loadTokens(this.storagePath);

    if (!tokens && this.config.accessToken && this.config.refreshToken) {
      const expiresAt = this.computeTokenExpiresAtFromConfig();
      tokens = {
        accessToken: this.config.accessToken,
        refreshToken: this.config.refreshToken,
        expiresAt,
      };
      await saveTokens(this.storagePath, tokens);
      this.log.info(
        'Loaded OAuth tokens from config and saved to',
        getTokensPath(this.storagePath),
        '(you can remove accessToken/refreshToken from config if you prefer).',
      );
    }

    if (!tokens) {
      const redirectUri = this.config.redirectUri;
      if (!redirectUri || !redirectUri.startsWith('https://')) {
        this.log.error(
          'Missing redirectUri in config. SmartThings requires HTTPS. ' +
            'Run ngrok http 38521 and set redirectUri to https://YOUR-NGROK-URL/callback',
        );
        return;
      }
      this.log.info('No SmartThings tokens found. Starting OAuth flow...');
      const code = await this.runOAuthFlow(redirectUri);
      const data = await exchangeCodeForTokens(
        this.clientId,
        this.clientSecret,
        redirectUri,
        code,
      );
      const expiresAt = Date.now() + (data.expires_in - 60) * 1000;
      tokens = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt,
      };
      await saveTokens(this.storagePath, tokens);
      this.log.info('SmartThings linked successfully. Please restart Homebridge.');
      return;
    }

    // Refresh if expired or expiring within 6h (avoids stale accessToken when expiresAt drifted)
    if (tokens.expiresAt <= Date.now() + 6 * 60 * 60 * 1000) {
      try {
        const data = await refreshAccessToken(this.clientId, this.clientSecret, tokens.refreshToken);
        tokens = {
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresAt: Date.now() + (data.expires_in - 60) * 1000,
        };
        await saveTokens(this.storagePath, tokens);
        this.log.debug('Access token refreshed');
      } catch (err) {
        this.log.error('Token refresh failed:', err instanceof Error ? err.message : String(err));
        this.log.info(
          'Please remove',
          getTokensPath(this.storagePath),
          'and restart to re-link your account.',
        );
        return;
      }
    }

    this.accessToken = tokens.accessToken;
    this.scheduleTokenRefresh(tokens);

    let scenes: Scene[];
    try {
      scenes = await listScenes(this.accessToken, this.sceneListDebugOptions());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const looksLikeAuth =
        /\b401\b/.test(msg) || /\b403\b/.test(msg) || /Authorization Required/i.test(msg);
      if (looksLikeAuth && (await this.forceRefreshTokens())) {
        try {
          scenes = await listScenes(this.accessToken!, this.sceneListDebugOptions());
        } catch (err2) {
          this.log.error(
            'Failed to list scenes after refresh:',
            err2 instanceof Error ? err2.message : String(err2),
          );
          this.logAuthRejectedHelp();
          return;
        }
      } else {
        this.log.error('Failed to list scenes:', msg);
        if (looksLikeAuth) {
          this.logAuthRejectedHelp();
        }
        return;
      }
    }

    if (scenes.length === 0) {
      this.log.warn(
        'SmartThings: GET /v1/scenes returned no scenes. Manually-run routines must exist as Scenes in the app ' +
          '(tap-to-run). Confirm OAuth scopes include r:scenes:* and x:scenes:* (see auth.ts).',
      );
    } else {
      this.log.info(`SmartThings: ${scenes.length} scene(s):`);
      for (const s of scenes) {
        const label = (s.sceneName ?? '').trim() || '(unnamed)';
        this.log.info(`  [scene] ${label} — ${s.sceneId}`);
      }
    }

    this.discoverRoutines(routines, scenes);
  }

  /** Refresh using refresh_token on disk (e.g. after SmartThings returns 401 on API calls). */
  private async forceRefreshTokens(): Promise<boolean> {
    const t = await loadTokens(this.storagePath);
    if (!t?.refreshToken) {
      return false;
    }
    try {
      const data = await refreshAccessToken(this.clientId, this.clientSecret, t.refreshToken);
      const next = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: Date.now() + (data.expires_in - 60) * 1000,
      };
      await saveTokens(this.storagePath, next);
      this.accessToken = next.accessToken;
      this.scheduleTokenRefresh(next);
      this.log.info('Access token refreshed (previous token was rejected by SmartThings).');
      return true;
    } catch (err) {
      this.log.error('Token refresh failed:', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private logAuthRejectedHelp(): void {
    this.log.error(
      'SmartThings rejected the Bearer token. Fix: delete',
      getTokensPath(this.storagePath),
      'paste new accessToken + refreshToken from OAuth (curl), ensure clientId/clientSecret match your app, then restart.',
    );
  }

  /** Logs each paginated JSON body from GET /v1/scenes (enable Homebridge debug with `-D`). */
  private sceneListDebugOptions(): ListScenesOptions {
    return {
      onRawPage: ({ url, body }) => {
        this.log.debug(
          `[SmartThings raw scenes] ${url}\n${JSON.stringify(body, null, 2)}`,
        );
      },
    };
  }

  private async runOAuthFlow(redirectUri: string): Promise<string> {
    const state = randomBytes(16).toString('hex');
    const authUrl = getAuthorizationUrl(this.clientId, redirectUri, state);

    const serverPromise = startOAuthCallbackServer(redirectUri);
    await openAuthorizationUrl(authUrl);

    const code = await serverPromise;
    return code;
  }

  private scheduleTokenRefresh(tokens: { expiresAt: number; refreshToken: string }): void {
    const delay = Math.max(0, tokens.expiresAt - Date.now() - 60 * 60 * 1000);
    this.refreshTimer = setTimeout(async () => {
      try {
        const data = await refreshAccessToken(this.clientId, this.clientSecret, tokens.refreshToken);
        const newTokens = {
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresAt: Date.now() + (data.expires_in - 60) * 1000,
        };
        await saveTokens(this.storagePath, newTokens);
        this.accessToken = newTokens.accessToken;
        this.log.debug('Access token refreshed proactively');
        this.scheduleTokenRefresh(newTokens);
      } catch (err) {
        this.log.error(
          'Proactive token refresh failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }, delay);
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.debug('Loading accessory from cache:', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);
  }

  private discoverRoutines(routines: RoutineConfig[], scenes: Scene[]): void {
    for (const routine of routines) {
      const sceneId = routine.sceneId || getSceneIdByName(routine.name, scenes);
      if (!sceneId) {
        this.log.warn(
          `Routine "${routine.name}" not found. Available scenes: ${scenes.map((s) => s.sceneName).join(', ') || '(none)'}`,
        );
        continue;
      }

      const uniqueId = `routine-${sceneId}`;
      const uuid = this.api.hap.uuid.generate(uniqueId);
      const existingAccessory = this.accessories.get(uuid);

      const device = { name: routine.name, sceneId, uniqueId };

      if (existingAccessory) {
        this.log.debug('Restoring accessory:', routine.name);
        existingAccessory.context.routine = device;
        new RoutineAccessory(this, existingAccessory);
      } else {
        this.log.info('Adding accessory:', routine.name);
        const accessory = new this.api.platformAccessory(routine.name, uuid);
        accessory.context.routine = device;
        new RoutineAccessory(this, accessory);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }

      this.discoveredCacheUUIDs.push(uuid);
    }

    for (const [uuid, accessory] of this.accessories) {
      if (!this.discoveredCacheUUIDs.includes(uuid)) {
        this.log.info('Removing accessory:', accessory.displayName);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
    }
  }
}
