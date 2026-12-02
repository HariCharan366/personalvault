import { createClient, SupabaseClient } from '@supabase/supabase-js';

const rawUrl = (import.meta.env.VITE_SUPABASE_URL || '').trim();
// Clean base URL: strip /rest/v1 or trailing slashes if present
const supabaseUrl = rawUrl.replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
const supabaseAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

const CLOUD_OFFLINE_COOLDOWN_MS = 3000;
let lastCloudFailureAt = 0;

export function resetCloudCooldown(): void {
  lastCloudFailureAt = 0;
}

function isCloudCooldownActive(): boolean {
  return lastCloudFailureAt > 0 && Date.now() - lastCloudFailureAt < CLOUD_OFFLINE_COOLDOWN_MS;
}

function clearStaleSupabaseTokens(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('sb-') && key.endsWith('-auth-token')) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // ignore storage access errors
  }
}

function getHeaderValue(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === lower);
    return found ? found[1] : null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v);
  }
  return null;
}

const resilientFetch: typeof fetch = async (input, init) => {
  if (isCloudCooldownActive()) {
    throw new TypeError('Failed to fetch: cloud server recently unreachable');
  }

  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const isStorageTransfer = urlStr.includes('/storage/v1/object');
  const timeoutMs = isStorageTransfer ? 30000 : 8000;

  const controller = new AbortController();
  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timerId = setTimeout(() => {
      timedOut = true;
      lastCloudFailureAt = Date.now();
      controller.abort();
      reject(new TypeError(`Failed to fetch: request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  // Merge caller abort signal if provided
  if (init?.signal) {
    if (init.signal.aborted) {
      clearTimeout(timerId);
      throw new DOMException('Aborted', 'AbortError');
    }
    init.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  try {
    const response = await Promise.race([
      fetch(input, { ...init, signal: controller.signal }),
      timeoutPromise,
    ]);

    // Recover transparently if an inactive session left an expired/revoked user JWT in Authorization
    if (
      response.status === 401 &&
      !urlStr.includes('/auth/v1/') &&
      isSupabaseConfigured()
    ) {
      const authHeader =
        getHeaderValue(init?.headers, 'Authorization') ||
        (input instanceof Request ? input.headers.get('Authorization') : null);
      const anonBearer = `Bearer ${supabaseAnonKey}`;
      if (authHeader && authHeader !== anonBearer) {
        clearStaleSupabaseTokens();
        const retryHeaders = new Headers(
          init?.headers || (input instanceof Request ? input.headers : undefined)
        );
        retryHeaders.set('Authorization', anonBearer);
        retryHeaders.set('apikey', supabaseAnonKey);
        const retryResponse = await Promise.race([
          fetch(input, { ...init, headers: retryHeaders, signal: controller.signal }),
          timeoutPromise,
        ]);
        lastCloudFailureAt = 0;
        return retryResponse;
      }
    }

    lastCloudFailureAt = 0;
    return response;
  } catch (err) {
    if (!timedOut && isNetworkOrDnsError(err)) {
      lastCloudFailureAt = Date.now();
    }
    throw err;
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
};

export const isSupabaseConfigured = (): boolean => {
  return (
    typeof supabaseUrl === 'string' &&
    supabaseUrl.startsWith('https://') &&
    !supabaseUrl.includes('your-project') &&
    typeof supabaseAnonKey === 'string' &&
    supabaseAnonKey.length > 20 &&
    !supabaseAnonKey.includes('your-anon-key')
  );
};

// Initialize Supabase Client
export const supabase: SupabaseClient = createClient(
  isSupabaseConfigured() ? supabaseUrl : 'https://mock.supabase.co',
  isSupabaseConfigured() ? supabaseAnonKey : 'mock-anon-key',
  {
    db: {
      retry: false,
      timeout: 8000,
    },
    global: {
      fetch: resilientFetch,
    },
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  }
);

export const STORAGE_BUCKET = import.meta.env.VITE_STORAGE_BUCKET || 'vault-documents';

export type CloudSyncState = 'connected' | 'not_configured' | 'unreachable' | 'error';

export interface CloudHealthResult {
  state: CloudSyncState;
  success: boolean;
  message: string;
  hostname?: string;
}

export function getSupabaseHostname(): string {
  try {
    return supabaseUrl ? new URL(supabaseUrl).hostname : '';
  } catch {
    return supabaseUrl;
  }
}

export function isNetworkOrDnsError(err: unknown): boolean {
  const msg = String((err as any)?.message || (err as any)?.details || err || '').toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('enotfound') ||
    msg.includes('err_name_not_resolved') ||
    msg.includes('load failed') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('timed out')
  );
}

/**
 * Inspects real live connectivity to Supabase Cloud (config, DNS/network, schema).
 */
export async function checkCloudHealth(forceFresh = false): Promise<CloudHealthResult> {
  if (forceFresh) {
    resetCloudCooldown();
  }
  const hostname = getSupabaseHostname();

  if (!isSupabaseConfigured()) {
    return {
      state: 'not_configured',
      success: false,
      hostname,
      message:
        'Supabase environment variables (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY) are missing in this deployment. Add them in Vercel Project Settings so files sync across devices.',
    };
  }

  try {
    const { error } = await supabase.from('documents').select('id').limit(1);
    if (error) {
      if (isNetworkOrDnsError(error)) {
        return {
          state: 'unreachable',
          success: false,
          hostname,
          message: `Cannot reach Supabase server (${hostname}). Your Supabase project may be paused after inactivity — open Supabase Dashboard, click Resume/Restore project, then tap Retry Sync.`,
        };
      }
      if (error.message?.includes('does not exist') || error.code === '42P01') {
        return {
          state: 'error',
          success: false,
          hostname,
          message: 'Connected to Supabase, but SQL migrations have not been applied yet. Run the SQL migration in supabase/migrations.',
        };
      }
      if (error.code !== 'PGRST116') {
        return {
          state: 'error',
          success: false,
          hostname,
          message: `Supabase error (${error.code || 'unknown'}): ${error.message}`,
        };
      }
    }

    return {
      state: 'connected',
      success: true,
      hostname,
      message: 'Successfully connected to Supabase Cloud & PostgreSQL Database!',
    };
  } catch (err: any) {
    if (isNetworkOrDnsError(err)) {
      return {
        state: 'unreachable',
        success: false,
        hostname,
        message: `Cannot reach Supabase server (${hostname}). Your Supabase project may be paused after inactivity — open Supabase Dashboard and click Resume/Restore project.`,
      };
    }
    return {
      state: 'error',
      success: false,
      hostname,
      message: err?.message || 'Failed to connect to Supabase.',
    };
  }
}

/**
 * Test connectivity to Supabase Cloud
 */
export async function testSupabaseConnection(): Promise<{ success: boolean; message: string }> {
  const result = await checkCloudHealth();
  return { success: result.success, message: result.message };
}

