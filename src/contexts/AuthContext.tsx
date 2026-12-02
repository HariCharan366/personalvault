import React, { createContext, useContext, useEffect, useState, useRef, useCallback } from 'react';
import { supabase, isSupabaseConfigured } from '@/integrations/supabase';
import { api } from '@/services/api';
import { detectDeviceInfo, fetchIpAndLocation } from '@/utils/device';
import type { Profile, ActiveSession } from '@/types';

interface AuthUser {
  id: string;
  email: string;
  user_metadata?: {
    full_name?: string;
    avatar_url?: string;
  };
}

interface AuthContextType {
  user: AuthUser | null;
  profile: Profile | null;
  isLoading: boolean;
  currentSessionId: string | null;
  sessionExpiredMessage: string | null;
  clearSessionExpiredMessage: () => void;
  signIn: (emailOrPassword: string, maybePassword?: string) => Promise<{ success: boolean; error?: string }>;
  signUp: (email: string, password: string, fullName?: string) => Promise<{ success: boolean; error?: string }>;
  signOut: (reason?: string) => Promise<void>;
  resetPassword: (email: string) => Promise<{ success: boolean; error?: string }>;
  updatePassword: (newPassword: string) => Promise<{ success: boolean; error?: string }>;
  refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const VAULT_MASTER_PASSWORD = 'Haricharan@2008';
export const DEFAULT_VAULT_EMAIL = 'panduhari718@gmail.com';
export const DEFAULT_VAULT_NAME = 'Haricharan';
export const AUTO_LOGOUT_MS = 5 * 60 * 1000; // 5 minutes
export const LAST_ACTIVITY_STORAGE_KEY = 'personalvault_last_activity_at';

const LOCAL_STORAGE_AUTH_KEY = 'personalvault_demo_session';

export function isSessionExpired(
  lastActivityMs: number | null,
  nowMs = Date.now(),
  timeoutMs = AUTO_LOGOUT_MS
): boolean {
  return lastActivityMs !== null && Number.isFinite(lastActivityMs) && nowMs - lastActivityMs >= timeoutMs;
}

function readLastActivityTimestamp(): number | null {
  try {
    const raw = localStorage.getItem(LAST_ACTIVITY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeLastActivityTimestamp(nowMs = Date.now()): void {
  try {
    localStorage.setItem(LAST_ACTIVITY_STORAGE_KEY, String(nowMs));
  } catch {
    // ignore storage write errors
  }
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [sessionExpiredMessage, setSessionExpiredMessage] = useState<string | null>(null);

  const isSigningOutRef = useRef(false);
  const userRef = useRef<AuthUser | null>(null);
  const sessionIdRef = useRef<string | null>(null);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    sessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  const performSignOut = useCallback(async (reason?: string, isAutoLogout = false) => {
    if (isSigningOutRef.current) return;
    isSigningOutRef.current = true;

    try {
      const activeUser = userRef.current;
      const userId = activeUser?.id;
      const sessId = sessionIdRef.current || localStorage.getItem('personalvault_current_session_id');
      const logoutReason = reason || (isAutoLogout ? 'Auto-logout after 5 minutes of inactivity' : 'User logged out');

      // Clear local session state right away so UI navigates immediately
      localStorage.removeItem(LOCAL_STORAGE_AUTH_KEY);
      localStorage.removeItem('personalvault_current_session_id');
      localStorage.removeItem(LAST_ACTIVITY_STORAGE_KEY);
      setUser(null);
      setProfile(null);
      setCurrentSessionId(null);

      if (isAutoLogout) {
        setSessionExpiredMessage('Session ended automatically after 5 minutes of inactivity.');
      } else {
        setSessionExpiredMessage(null);
      }

      if (userId) {
        const device = detectDeviceInfo();
        if (sessId) {
          await api.recordLogout(sessId, logoutReason).catch(() => {});
          await api.logActivity({
            user_id: userId,
            action: isAutoLogout ? 'auto_logout' : 'logout',
            entity_type: 'auth',
            entity_id: sessId,
            entity_name: device.deviceName,
          }).catch(() => {});
          await api.revokeSession(sessId).catch(() => {});
        }
        try {
          const allSessions = await api.getActiveSessions(userId);
          for (const s of allSessions) {
            if (s.id === sessId || s.is_current || s.device_name === device.deviceName) {
              await api.revokeSession(s.id).catch(() => {});
            }
          }
        } catch (e) {
          console.warn('Error cleaning up sessions on logout:', e);
        }
      }

      if (isSupabaseConfigured()) {
        try {
          await supabase.auth.signOut();
        } catch (e) {
          console.error('Sign out error:', e);
        }
      }
    } finally {
      isSigningOutRef.current = false;
    }
  }, []);

  // Initialize Auth
  useEffect(() => {
    let mounted = true;

    async function expireStaleSession(): Promise<boolean> {
      const lastActivity = readLastActivityTimestamp();
      if (isSessionExpired(lastActivity)) {
        localStorage.removeItem(LOCAL_STORAGE_AUTH_KEY);
        localStorage.removeItem('personalvault_current_session_id');
        localStorage.removeItem(LAST_ACTIVITY_STORAGE_KEY);
        if (mounted) {
          setSessionExpiredMessage('Session ended automatically after 5 minutes of inactivity.');
        }
        if (isSupabaseConfigured()) {
          await supabase.auth.signOut().catch(() => {});
        }
        return true;
      }
      return false;
    }

    async function initAuth() {
      const stale = await expireStaleSession();
      if (stale) {
        if (mounted) setIsLoading(false);
        return;
      }

      // Hydrate from cached session immediately so page reloads never wait on slow network calls
      const rawCached = localStorage.getItem(LOCAL_STORAGE_AUTH_KEY);
      let cachedParsed: { user?: AuthUser; profile?: Profile | null; sessionId?: string } | null = null;
      if (rawCached && mounted) {
        try {
          cachedParsed = JSON.parse(rawCached);
          if (cachedParsed?.user) {
            // Active page refresh extends the active idle window cleanly
            writeLastActivityTimestamp();
            if (!cachedParsed.user.email || cachedParsed.user.email === DEFAULT_VAULT_EMAIL) {
              cachedParsed.user.id = '9fb3d8c6-106c-4f12-90b3-c8675890036c';
              cachedParsed.user.email = DEFAULT_VAULT_EMAIL;
              cachedParsed.user.user_metadata = {
                ...cachedParsed.user.user_metadata,
                full_name: DEFAULT_VAULT_NAME,
              };
            }
            if (cachedParsed.profile && cachedParsed.user.id === '9fb3d8c6-106c-4f12-90b3-c8675890036c') {
              cachedParsed.profile.id = '9fb3d8c6-106c-4f12-90b3-c8675890036c';
              cachedParsed.profile.email = DEFAULT_VAULT_EMAIL;
              cachedParsed.profile.full_name = DEFAULT_VAULT_NAME;
            }
            setUser(cachedParsed.user);
            if (cachedParsed.profile) setProfile(cachedParsed.profile);
            const savedSessionId = localStorage.getItem('personalvault_current_session_id');
            setCurrentSessionId(savedSessionId || cachedParsed.sessionId || 'sess_default_active');
            setIsLoading(false);
          }
        } catch {
          localStorage.removeItem(LOCAL_STORAGE_AUTH_KEY);
          cachedParsed = null;
        }
      }

      if (isSupabaseConfigured()) {
        try {
          const { data } = await supabase.auth.getSession();
          if (data?.session?.user && mounted) {
            writeLastActivityTimestamp();
            const u: AuthUser = {
              id: data.session.user.id,
              email: data.session.user.email || '',
              user_metadata: data.session.user.user_metadata,
            };
            setUser(u);
            const savedSessionId =
              localStorage.getItem('personalvault_current_session_id') ||
              data.session.access_token.slice(-16);
            setCurrentSessionId(savedSessionId);
            if (mounted) setIsLoading(false);

            const prof = await api.getProfile(u.id).catch(() => null);
            if (prof && mounted) setProfile(prof);
            try {
              localStorage.setItem(
                LOCAL_STORAGE_AUTH_KEY,
                JSON.stringify({ user: u, profile: prof || cachedParsed?.profile || null, sessionId: savedSessionId })
              );
            } catch {
              // ignore storage write error
            }
            return;
          }
        } catch (e) {
          console.error('Supabase getSession error:', e);
        }
      }

      if (mounted) setIsLoading(false);
    }

    initAuth();

    // Supabase auth state change listener
    let subscription: any = null;
    if (isSupabaseConfigured()) {
      const { data: sub } = supabase.auth.onAuthStateChange(async (event, session) => {
        if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && session?.user) {
          if (isSessionExpired(readLastActivityTimestamp())) {
            return;
          }
          const u: AuthUser = {
            id: session.user.id,
            email: session.user.email || '',
            user_metadata: session.user.user_metadata,
          };
          setUser(u);
          const savedSessionId =
            localStorage.getItem('personalvault_current_session_id') ||
            session.access_token.slice(-16);
          setCurrentSessionId(savedSessionId);
          writeLastActivityTimestamp();
          const prof = await api.getProfile(u.id).catch(() => null);
          if (prof && mounted) setProfile(prof);
          try {
            localStorage.setItem(
              LOCAL_STORAGE_AUTH_KEY,
              JSON.stringify({ user: u, profile: prof, sessionId: savedSessionId })
            );
          } catch {
            // ignore storage write error
          }
        } else if (event === 'SIGNED_OUT') {
          const hasValidCachedSession =
            Boolean(localStorage.getItem(LOCAL_STORAGE_AUTH_KEY)) &&
            !isSessionExpired(readLastActivityTimestamp());
          if (isSigningOutRef.current || !hasValidCachedSession) {
            setUser(null);
            setProfile(null);
            setCurrentSessionId(null);
          }
        }
      });
      subscription = sub.subscription;
    }

    return () => {
      mounted = false;
      if (subscription) subscription.unsubscribe();
    };
  }, []);

  // Enforce automatic logout after 5 minutes of inactivity (across active tabs & sleep/background)
  useEffect(() => {
    if (!user) return;

    if (!readLastActivityTimestamp()) {
      writeLastActivityTimestamp();
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let lastRecordedActivity = readLastActivityTimestamp() || Date.now();

    const checkAndExpire = (): boolean => {
      const last = readLastActivityTimestamp() ?? lastRecordedActivity;
      if (isSessionExpired(last)) {
        void performSignOut('Auto-logout after 5 minutes of inactivity', true);
        return true;
      }
      return false;
    };

    const scheduleTimer = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      const last = readLastActivityTimestamp() ?? lastRecordedActivity;
      const remaining = Math.max(0, AUTO_LOGOUT_MS - (Date.now() - last));
      timeoutHandle = setTimeout(() => {
        checkAndExpire();
      }, remaining + 50);
    };

    const handleUserActivity = () => {
      if (checkAndExpire()) return;
      const now = Date.now();
      // Throttle localStorage writes during rapid events like scroll/touch
      if (now - lastRecordedActivity >= 1000) {
        lastRecordedActivity = now;
        writeLastActivityTimestamp(now);
        scheduleTimer();
      }
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        checkAndExpire();
      }
    };

    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === LOCAL_STORAGE_AUTH_KEY && e.newValue === null && userRef.current) {
        setUser(null);
        setProfile(null);
        setCurrentSessionId(null);
      } else if (e.key === LAST_ACTIVITY_STORAGE_KEY && e.newValue) {
        const ts = Number(e.newValue);
        if (Number.isFinite(ts)) {
          lastRecordedActivity = ts;
          scheduleTimer();
        }
      }
    };

    scheduleTimer();
    const intervalHandle = setInterval(checkAndExpire, 5000);

    const activityEvents = ['mousedown', 'keydown', 'touchstart', 'pointerdown', 'scroll', 'click'] as const;
    for (const evt of activityEvents) {
      window.addEventListener(evt, handleUserActivity, { passive: true });
    }
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('storage', handleStorageChange);

    return () => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      clearInterval(intervalHandle);
      for (const evt of activityEvents) {
        window.removeEventListener(evt, handleUserActivity);
      }
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('storage', handleStorageChange);
    };
  }, [user, performSignOut]);

  const refreshProfile = async () => {
    if (user) {
      const p = await api.getProfile(user.id);
      setProfile(p);
    }
  };

  const signIn = async (
    emailOrPassword: string,
    maybePassword?: string
  ): Promise<{ success: boolean; error?: string }> => {
    const device = detectDeviceInfo();
    const { ip, location } = await fetchIpAndLocation();
    const sessionId = crypto.randomUUID();

    let email = DEFAULT_VAULT_EMAIL;
    let password = emailOrPassword;

    if (typeof maybePassword === 'string') {
      email = emailOrPassword || DEFAULT_VAULT_EMAIL;
      password = maybePassword;
    }

    // Require master password Haricharan@2008
    if (password !== VAULT_MASTER_PASSWORD) {
      await api.recordLogin({
        user_id: '9fb3d8c6-106c-4f12-90b3-c8675890036c',
        status: 'Failed',
        timestamp: new Date().toISOString(),
        ip_address: ip,
        browser: device.browser,
        browser_version: device.browserVersion,
        os: device.os,
        device_type: device.deviceType,
        approximate_location: location,
        session_id: sessionId,
      });
      return { success: false, error: 'Incorrect master password. Access denied.' };
    }

    const finalizeSession = async (
      authUser: AuthUser,
      userProfile: Profile | null
    ): Promise<void> => {
      writeLastActivityTimestamp();
      setSessionExpiredMessage(null);
      setUser(authUser);
      setProfile(userProfile);
      setCurrentSessionId(sessionId);
      localStorage.setItem('personalvault_current_session_id', sessionId);
      localStorage.setItem(
        LOCAL_STORAGE_AUTH_KEY,
        JSON.stringify({ user: authUser, profile: userProfile, sessionId })
      );

      // Invalidate previous session entries for this same device
      try {
        const prev = await api.getActiveSessions(authUser.id);
        for (const s of prev) {
          if (s.device_name === device.deviceName || s.ip_address === ip) {
            await api.revokeSession(s.id);
          }
        }
      } catch {
        // ignore session cleanup error
      }

      await api.recordLogin({
        user_id: authUser.id,
        status: 'Success',
        timestamp: new Date().toISOString(),
        ip_address: ip,
        browser: device.browser,
        browser_version: device.browserVersion,
        os: device.os,
        device_type: device.deviceType,
        approximate_location: location,
        session_id: sessionId,
      });

      const activeSession: ActiveSession = {
        id: sessionId,
        user_id: authUser.id,
        session_token_hash: sessionId,
        ip_address: ip,
        device_name: device.deviceName,
        browser: device.browser,
        os: device.os,
        location,
        is_current: true,
        last_active_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      await api.upsertActiveSession(activeSession);

      await api.logActivity({
        user_id: authUser.id,
        action: 'login_success',
        entity_type: 'auth',
        entity_id: sessionId,
        entity_name: device.deviceName,
        ip_address: ip,
        device: device.deviceName,
      });
    };

    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (!error && data?.user) {
          const u: AuthUser = {
            id: data.user.id,
            email: data.user.email || email,
            user_metadata: data.user.user_metadata,
          };
          const prof = await api.getProfile(u.id);
          await finalizeSession(u, prof);
          return { success: true };
        }
      } catch (err: any) {
        console.warn('Supabase auth fallback to local vault session:', err);
      }
    }

    // Authenticated fallback session for Haricharan when Supabase is offline/unreachable
    const localUserId = '9fb3d8c6-106c-4f12-90b3-c8675890036c';
    const mockUser: AuthUser = {
      id: localUserId,
      email: DEFAULT_VAULT_EMAIL,
      user_metadata: { full_name: DEFAULT_VAULT_NAME },
    };

    let prof = await api.getProfile(localUserId);
    if (!prof) {
      prof = {
        id: localUserId,
        email: DEFAULT_VAULT_EMAIL,
        full_name: DEFAULT_VAULT_NAME,
        avatar_url: null,
        two_factor_enabled: false,
        storage_quota_bytes: 5368709120,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await api.updateProfile(prof);
    } else if (prof.email !== DEFAULT_VAULT_EMAIL || prof.full_name !== DEFAULT_VAULT_NAME) {
      prof.email = DEFAULT_VAULT_EMAIL;
      prof.full_name = DEFAULT_VAULT_NAME;
      await api.updateProfile(prof);
    }

    await finalizeSession(mockUser, prof);
    return { success: true };
  };

  const signUp = async (
    email: string,
    password: string,
    fullName?: string
  ): Promise<{ success: boolean; error?: string }> => {
    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: {
            data: { full_name: fullName },
          },
        });
        if (error) return { success: false, error: error.message };
        if (data.user) {
          writeLastActivityTimestamp();
          if (data.session) {
            const u: AuthUser = {
              id: data.user.id,
              email: data.user.email || email,
              user_metadata: data.user.user_metadata,
            };
            const sessionId = crypto.randomUUID();
            localStorage.setItem('personalvault_current_session_id', sessionId);
            localStorage.setItem(
              LOCAL_STORAGE_AUTH_KEY,
              JSON.stringify({ user: u, profile: null, sessionId })
            );
          }
          return { success: true };
        }
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }

    // Local mode registration
    return await signIn(email, password);
  };

  const signOut = async (reason?: string) => {
    await performSignOut(reason, false);
  };

  const clearSessionExpiredMessage = useCallback(() => {
    setSessionExpiredMessage(null);
  }, []);

  const resetPassword = async (email: string): Promise<{ success: boolean; error?: string }> => {
    if (isSupabaseConfigured()) {
      try {
        const { error } = await supabase.auth.resetPasswordForEmail(email, {
          redirectTo: `${window.location.origin}/reset-password`,
        });
        if (error) return { success: false, error: error.message };
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
    // Local mode reset
    return { success: true };
  };

  const updatePassword = async (newPassword: string): Promise<{ success: boolean; error?: string }> => {
    if (isSupabaseConfigured()) {
      try {
        const { error } = await supabase.auth.updateUser({ password: newPassword });
        if (error) return { success: false, error: error.message };
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    }
    return { success: true };
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        isLoading,
        currentSessionId,
        sessionExpiredMessage,
        clearSessionExpiredMessage,
        signIn,
        signUp,
        signOut,
        resetPassword,
        updatePassword,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

