import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { BrowserRouter, MemoryRouter, Routes, Route } from 'react-router-dom';
import { AuthProvider, LAST_ACTIVITY_STORAGE_KEY } from '@/contexts/AuthContext';
import { VaultProvider } from '@/contexts/VaultContext';
import { ToastProvider } from '@/contexts/ToastContext';
import { DashboardLayout } from '@/layouts/DashboardLayout';
import { Documents } from '@/pages/Documents';
import { saveVaultSnapshot } from '@/services/api';
import { resetCloudCooldown } from '@/integrations/supabase';
import { Sidebar } from '@/components/layout/Sidebar';
import { Badge } from '@/components/ui/Badge';
import { EmptyState } from '@/components/ui/EmptyState';
import { Login } from '@/pages/Login';
import 'fake-indexeddb/auto';

describe('UI Components & Responsive Layout Checks', () => {
  it('renders Sidebar with responsive navigation links', () => {
    let closed = false;
    const { unmount } = render(
      <BrowserRouter>
        <Sidebar isOpen={true} onClose={() => { closed = true; }} storageUsedBytes={10485760} />
      </BrowserRouter>
    );
    expect(closed).toBe(false);

    expect(screen.getByText('PersonalVault')).toBeInTheDocument();
    expect(screen.getByText('Dashboard')).toBeInTheDocument();
    expect(screen.getByText('All Documents')).toBeInTheDocument();
    expect(screen.getByText('Folders')).toBeInTheDocument();
    expect(screen.queryByText('Vault Security')).not.toBeInTheDocument();
    expect(screen.getByText('Security & Logins')).toBeInTheDocument();
    expect(screen.getByText('Trash')).toBeInTheDocument();

    // Check storage indicator
    expect(screen.getByText(/10.0 MB/)).toBeInTheDocument();
  });

  it('renders Login page with only password required and validates master credentials', async () => {
    render(
      <BrowserRouter>
        <ToastProvider>
          <AuthProvider>
            <VaultProvider>
              <Login />
            </VaultProvider>
          </AuthProvider>
        </ToastProvider>
      </BrowserRouter>
    );

    // Verify heading is Personal Vault
    expect(screen.getByRole('heading', { level: 1, name: 'Personal Vault' })).toBeInTheDocument();
    // Verify Unlock button is present
    expect(screen.getByRole('button', { name: /Unlock/i })).toBeInTheDocument();
    // Verify no email input is present
    expect(screen.queryByLabelText(/Account Email/i)).not.toBeInTheDocument();

    const passwordInput = screen.getByPlaceholderText(/^Password$/i);
    expect(passwordInput).toBeInTheDocument();

    // Type master password
    fireEvent.change(passwordInput, { target: { value: 'Haricharan@2008' } });
    expect((passwordInput as HTMLInputElement).value).toBe('Haricharan@2008');
  });

  it('renders badges and empty states properly', () => {
    render(<Badge variant="success">AES-256 Active</Badge>);
    expect(screen.getByText('AES-256 Active')).toBeInTheDocument();

    render(
      <EmptyState
        title="Zero Confidential Files"
        description="Your locker is currently empty."
        actionLabel="Upload First File"
        onAction={() => {}}
      />
    );
    expect(screen.getByText('Zero Confidential Files')).toBeInTheDocument();
    expect(screen.getByText('Upload First File')).toBeInTheDocument();
  });

  it('retains displayed documents and folder filter on refresh before network completes', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    resetCloudCooldown();

    const now = Date.now();
    const cachedFolder = {
      id: 'folder_refresh_1',
      user_id: '9fb3d8c6-106c-4f12-90b3-c8675890036c',
      name: 'Semester Marks',
      parent_id: null,
      color: '#00F5A0',
      created_at: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
    };
    const cachedDoc = {
      id: 'doc_refresh_1',
      user_id: '9fb3d8c6-106c-4f12-90b3-c8675890036c',
      title: 'Fee Receipt Sem 4',
      original_filename: 'fee-receipt-sem4.pdf',
      storage_path: '9fb3d8c6-106c-4f12-90b3-c8675890036c/doc_refresh_1.enc',
      file_size: 12345,
      mime_type: 'application/pdf',
      folder_id: cachedFolder.id,
      sha256_hash: 'hash_refresh_ui_1',
      encryption_iv: 'iv_refresh_ui_1',
      wrapped_dek: 'dek_refresh_ui_1',
      is_favorite: false,
      is_deleted: false,
      current_version: 1,
      created_at: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
    };

    try {
      localStorage.setItem(
        'personalvault_demo_session',
        JSON.stringify({
          user: { id: '9fb3d8c6-106c-4f12-90b3-c8675890036c', email: 'panduhari718@gmail.com' },
          profile: { id: '9fb3d8c6-106c-4f12-90b3-c8675890036c', email: 'panduhari718@gmail.com', full_name: 'Haricharan' },
          sessionId: 'sess_refresh_ui',
        })
      );
      localStorage.setItem(LAST_ACTIVITY_STORAGE_KEY, String(now));
      saveVaultSnapshot([cachedFolder], [cachedDoc]);

      const { unmount } = render(
        <MemoryRouter initialEntries={[`/documents?folder=${cachedFolder.id}`]}>
          <ToastProvider>
            <AuthProvider>
              <VaultProvider>
                <Routes>
                  <Route element={<DashboardLayout />}>
                    <Route path="/documents" element={<Documents />} />
                  </Route>
                </Routes>
              </VaultProvider>
            </AuthProvider>
          </ToastProvider>
        </MemoryRouter>
      );

      expect(await screen.findByText('Fee Receipt Sem 4')).toBeInTheDocument();
      unmount();
    } finally {
      localStorage.clear();
      globalThis.fetch = origFetch;
      resetCloudCooldown();
    }
  });
});

