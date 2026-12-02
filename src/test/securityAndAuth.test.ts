import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { api } from '@/services/api';
import { detectDeviceInfo } from '@/utils/device';
import {
  AuthProvider,
  useAuth,
  VAULT_MASTER_PASSWORD,
  AUTO_LOGOUT_MS,
  LAST_ACTIVITY_STORAGE_KEY,
  isSessionExpired,
} from '@/contexts/AuthContext';
import 'fake-indexeddb/auto';

describe('Security, Login History & User Isolation', () => {
  const userA = 'user_alpha_111';
  const userB = 'user_beta_222';

  it('records successful and failed login attempts in login history audit', async () => {
    // Record Success
    await api.recordLogin({
      user_id: userA,
      timestamp: new Date().toISOString(),
      status: 'Success',
      ip_address: '192.168.1.50',
      browser: 'Google Chrome',
      browser_version: '130.0',
      os: 'Windows 10/11',
      device_type: 'Desktop',
      approximate_location: 'New York, US',
      session_id: 'sess_success_001',
    });

    // Record Failed attempt
    await api.recordLogin({
      user_id: userA,
      timestamp: new Date().toISOString(),
      status: 'Failed',
      ip_address: '203.0.113.195',
      browser: 'Unknown Browser',
      os: 'Linux',
      device_type: 'Desktop',
      approximate_location: 'Frankfurt, DE',
      session_id: 'sess_failed_002',
    });

    const history = await api.getLoginHistory(userA);
    expect(history.length).toBeGreaterThanOrEqual(2);

    const successItem = history.find((h) => h.status === 'Success');
    const failedItem = history.find((h) => h.status === 'Failed');

    expect(successItem).toBeDefined();
    expect(successItem?.ip_address).toBe('192.168.1.50');
    expect(successItem?.browser).toBe('Google Chrome');

    expect(failedItem).toBeDefined();
    expect(failedItem?.status).toBe('Failed');
  });

  it('correctly tracks active sessions and revokes them', async () => {
    const session1 = {
      id: 'session_device_1',
      user_id: userA,
      session_token_hash: 'hash_token_1',
      device_name: 'Work PC',
      browser: 'Edge',
      os: 'Windows',
      is_current: true,
      last_active_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };

    const session2 = {
      id: 'session_device_2',
      user_id: userA,
      session_token_hash: 'hash_token_2',
      device_name: 'Mobile Phone',
      browser: 'Safari',
      os: 'iOS',
      is_current: false,
      last_active_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };

    await api.upsertActiveSession(session1);
    await api.upsertActiveSession(session2);

    let activeSessions = await api.getActiveSessions(userA);
    expect(activeSessions.length).toBe(2);

    // Revoke session2
    await api.revokeSession('session_device_2');
    activeSessions = await api.getActiveSessions(userA);
    expect(activeSessions.some((s) => s.id === 'session_device_2')).toBe(false);
    expect(activeSessions.some((s) => s.id === 'session_device_1')).toBe(true);
  });

  it('enforces strict cross-user document isolation', async () => {
    // User A creates a document
    const docA = await api.createDocument({
      user_id: userA,
      title: "User A's Medical Report",
      original_filename: 'medical.pdf',
      storage_path: `${userA}/med.enc`,
      file_size: 15000,
      mime_type: 'application/pdf',
      sha256_hash: 'hash_med_a',
      encryption_iv: 'iv_a',
      wrapped_dek: 'dek_a',
      is_favorite: false,
      is_deleted: false,
      current_version: 1,
    });

    // User B creates a document
    const docB = await api.createDocument({
      user_id: userB,
      title: "User B's Tax Return",
      original_filename: 'tax.pdf',
      storage_path: `${userB}/tax.enc`,
      file_size: 25000,
      mime_type: 'application/pdf',
      sha256_hash: 'hash_tax_b',
      encryption_iv: 'iv_b',
      wrapped_dek: 'dek_b',
      is_favorite: false,
      is_deleted: false,
      current_version: 1,
    });

    // User A should only see User A's documents
    const userADocs = await api.getDocuments(userA);
    expect(userADocs.some((d) => d.id === docA.id)).toBe(true);
    expect(userADocs.some((d) => d.id === docB.id)).toBe(false);

    // User B should only see User B's documents
    const userBDocs = await api.getDocuments(userB);
    expect(userBDocs.some((d) => d.id === docB.id)).toBe(true);
    expect(userBDocs.some((d) => d.id === docA.id)).toBe(false);
  });

  it('detects device intelligence from environment', () => {
    const device = detectDeviceInfo();
    expect(device.browser).toBeDefined();
    expect(device.os).toBeDefined();
    expect(['Desktop', 'Mobile', 'Tablet']).toContain(device.deviceType);
  });

  it('enforces Haricharan@2008 as the master vault access password', () => {
    expect(VAULT_MASTER_PASSWORD).toBe('Haricharan@2008');
  });

  it('enforces a strict 5-minute inactivity auto-logout threshold', () => {
    expect(AUTO_LOGOUT_MS).toBe(5 * 60 * 1000);
    const t0 = 1_700_000_000_000;
    expect(isSessionExpired(null, t0)).toBe(false);
    expect(isSessionExpired(t0, t0 + 4 * 60 * 1000 + 59 * 1000)).toBe(false);
    expect(isSessionExpired(t0, t0 + 5 * 60 * 1000)).toBe(true);
  });

  it('expires stale cached session on startup and auto-logs out after 5 minutes of idle time', async () => {
    localStorage.clear();

    const Probe: React.FC = () => {
      const { user, isLoading, sessionExpiredMessage } = useAuth();
      if (isLoading) return React.createElement('div', null, 'loading');
      return React.createElement(
        'div',
        null,
        user ? `signed-in:${user.email}` : 'signed-out',
        sessionExpiredMessage ? `|${sessionExpiredMessage}` : ''
      );
    };

    // 1. Stale cached session (> 5 mins old) should expire immediately on startup
    localStorage.setItem(
      'personalvault_demo_session',
      JSON.stringify({
        user: { id: '9fb3d8c6-106c-4f12-90b3-c8675890036c', email: 'panduhari718@gmail.com' },
        profile: { id: '9fb3d8c6-106c-4f12-90b3-c8675890036c', email: 'panduhari718@gmail.com', full_name: 'Haricharan' },
        sessionId: 'sess_stale_test',
      })
    );
    localStorage.setItem(LAST_ACTIVITY_STORAGE_KEY, String(Date.now() - AUTO_LOGOUT_MS - 1000));

    const first = render(React.createElement(AuthProvider, null, React.createElement(Probe)));
    expect(await screen.findByText(/signed-out\|Session ended automatically after 5 minutes/)).toBeInTheDocument();
    first.unmount();

    // 2. Active session logs out automatically when 5 minutes pass without activity
    localStorage.clear();
    vi.useFakeTimers();
    try {
      const now = Date.now();
      localStorage.setItem(
        'personalvault_demo_session',
        JSON.stringify({
          user: { id: '9fb3d8c6-106c-4f12-90b3-c8675890036c', email: 'panduhari718@gmail.com' },
          profile: { id: '9fb3d8c6-106c-4f12-90b3-c8675890036c', email: 'panduhari718@gmail.com', full_name: 'Haricharan' },
          sessionId: 'sess_live_idle_test',
        })
      );
      localStorage.setItem(LAST_ACTIVITY_STORAGE_KEY, String(now));

      const second = render(React.createElement(AuthProvider, null, React.createElement(Probe)));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(screen.getByText(/signed-in:/)).toBeInTheDocument();

      // User interacts at 3m -> extends timer by another 5m
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
        fireEvent.click(window);
      });
      expect(screen.getByText(/signed-in:/)).toBeInTheDocument();

      // Advance 5m 1s after last interaction -> auto-logout triggers
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_LOGOUT_MS + 1000);
      });
      expect(screen.getByText(/signed-out\|Session ended automatically after 5 minutes/)).toBeInTheDocument();
      second.unmount();
    } finally {
      vi.useRealTimers();
      localStorage.clear();
    }
  });

  it('allows immediate re-login after inactive session expiry without losing the new session', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    localStorage.clear();

    const Probe: React.FC = () => {
      const { user, isLoading, sessionExpiredMessage, signIn } = useAuth();
      if (isLoading) return React.createElement('div', null, 'loading');
      return React.createElement(
        'div',
        null,
        React.createElement(
          'span',
          null,
          user ? `signed-in:${user.email}` : `signed-out:${sessionExpiredMessage || ''}`
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () => {
              void signIn(VAULT_MASTER_PASSWORD);
            },
          },
          'ReUnlock'
        )
      );
    };

    try {
      localStorage.setItem(
        'personalvault_demo_session',
        JSON.stringify({
          user: { id: '9fb3d8c6-106c-4f12-90b3-c8675890036c', email: 'panduhari718@gmail.com' },
          profile: { id: '9fb3d8c6-106c-4f12-90b3-c8675890036c', email: 'panduhari718@gmail.com', full_name: 'Haricharan' },
          sessionId: 'sess_expired_before_relogin',
        })
      );
      localStorage.setItem(LAST_ACTIVITY_STORAGE_KEY, String(Date.now() - AUTO_LOGOUT_MS - 5000));

      const view = render(React.createElement(AuthProvider, null, React.createElement(Probe)));
      expect(await screen.findByText(/signed-out:Session ended automatically after 5 minutes/)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'ReUnlock' }));
      expect(await screen.findByText('signed-in:panduhari718@gmail.com')).toBeInTheDocument();

      view.unmount();
    } finally {
      globalThis.fetch = origFetch;
      localStorage.clear();
    }
  });
});

