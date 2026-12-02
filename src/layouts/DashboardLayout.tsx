import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Outlet, Navigate, useLocation, Link } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/contexts/ToastContext';
import { Sidebar } from '@/components/layout/Sidebar';
import { TopNav } from '@/components/layout/TopNav';
import { DocumentUploadModal } from '@/components/documents/DocumentUploadModal';
import { api, getCachedVaultSnapshot, saveVaultSnapshot } from '@/services/api';
import { syncLocalFilesToCloud } from '@/services/storage';
import {
  supabase,
  isSupabaseConfigured,
  checkCloudHealth,
  resetCloudCooldown,
  type CloudHealthResult,
} from '@/integrations/supabase';
import { CloudOff, RefreshCw } from 'lucide-react';
import type { Folder, DocumentItem } from '@/types';

const VAULT_LIVE_SYNC_INTERVAL_MS = 15000;

export const DashboardLayout: React.FC = () => {
  const { user, isLoading } = useAuth();
  const { showToast } = useToast();
  const location = useLocation();

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [folders, setFolders] = useState<Folder[]>(() => getCachedVaultSnapshot(user?.id, true).folders);
  const [documents, setDocuments] = useState<DocumentItem[]>(() => getCachedVaultSnapshot(user?.id, true).documents);
  const [storageUsedBytes, setStorageUsedBytes] = useState<number>(() =>
    getCachedVaultSnapshot(user?.id, true).documents.reduce((acc, d) => acc + (d.file_size || 0), 0)
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [cloudHealth, setCloudHealth] = useState<CloudHealthResult | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const hasHydratedForUserRef = useRef<string | null>(null);
  const cloudRetryCountRef = useRef(0);

  const applyVaultData = useCallback((flds: Folder[], docs: DocumentItem[]) => {
    setFolders(flds);
    setDocuments(docs);
    setStorageUsedBytes(docs.reduce((acc, d) => acc + (d.file_size || 0), 0));
    saveVaultSnapshot(flds, docs);
  }, []);

  const loadData = useCallback(
    async (options?: { silent?: boolean; forceFresh?: boolean }) => {
      if (!user) return;

      // Immediately hydrate cached vault state for this user before async network calls
      if (hasHydratedForUserRef.current !== user.id) {
        hasHydratedForUserRef.current = user.id;
        const snapshot = getCachedVaultSnapshot(user.id, true);
        if (snapshot.folders.length > 0 || snapshot.documents.length > 0) {
          applyVaultData(snapshot.folders, snapshot.documents);
        }
      }

      if (options?.forceFresh) {
        resetCloudCooldown();
      }
      if (!options?.silent) {
        setIsSyncing(true);
      }

      try {
        const [flds, docs, health] = await Promise.all([
          api.getFolders(user.id, true),
          api.getDocuments(user.id, false, true),
          checkCloudHealth(),
        ]);
        const cloudReachable = health.success || api.getCloudSyncStatus().reachable;
        if (flds.length > 0 || docs.length > 0 || cloudReachable) {
          applyVaultData(flds, docs);
        }
        setCloudHealth(health);

        if (health.success) {
          syncLocalFilesToCloud().catch(() => {});
        }
      } catch (e) {
        console.error('Error loading vault data:', e);
      } finally {
        if (!options?.silent) {
          setIsSyncing(false);
        }
      }
    },
    [user, applyVaultData]
  );

  const handleRetrySync = async () => {
    if (!user || isSyncing) return;
    setIsSyncing(true);
    try {
      const res = await api.syncVaultNow(user.id, true);
      setCloudHealth(res.cloudHealth);
      const [flds, docs] = await Promise.all([
        api.getFolders(user.id, true),
        api.getDocuments(user.id, false, true),
      ]);
      applyVaultData(flds, docs);

      if (res.cloudHealth.success) {
        showToast('success', 'Cloud Synced', `Loaded ${docs.length} file(s) and ${flds.length} folder(s) from Supabase.`);
      } else {
        showToast('warning', 'Cloud Still Unreachable', res.cloudHealth.message);
      }
    } finally {
      setIsSyncing(false);
    }
  };

  useEffect(() => {
    if (!user) {
      hasHydratedForUserRef.current = null;
      return;
    }
    loadData({ forceFresh: true });
  }, [user, loadData, location.pathname]);

  // Live cross-device & multi-session synchronization while logged in
  useEffect(() => {
    if (!user) return;

    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleSilentSync = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        loadData({ silent: true, forceFresh: true });
      }, 250);
    };

    const handleVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      loadData({ silent: true, forceFresh: true });
    };

    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('online', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    const pollId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      loadData({ silent: true });
    }, VAULT_LIVE_SYNC_INTERVAL_MS);

    let realtimeChannel: any = null;
    if (isSupabaseConfigured() && typeof supabase.channel === 'function') {
      try {
        realtimeChannel = supabase
          .channel('personalvault-live-sync')
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'documents' },
            scheduleSilentSync
          )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'folders' },
            scheduleSilentSync
          )
          .subscribe();
      } catch (err) {
        console.warn('Realtime subscription unavailable, falling back to background polling:', err);
      }
    }

    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('online', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.clearInterval(pollId);
      if (realtimeChannel && typeof supabase.removeChannel === 'function') {
        try {
          supabase.removeChannel(realtimeChannel);
        } catch {
          // ignore cleanup failure
        }
      }
    };
  }, [user, loadData]);

  // Automatic quick retry when waking up after inactivity if initial cloud check hit transient failure
  useEffect(() => {
    if (!user || !cloudHealth || cloudHealth.success || cloudHealth.state === 'not_configured') {
      cloudRetryCountRef.current = 0;
      return;
    }
    if (cloudRetryCountRef.current >= 3) return;

    cloudRetryCountRef.current += 1;
    const retryTimer = window.setTimeout(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      loadData({ silent: true, forceFresh: true });
    }, 2500);

    return () => window.clearTimeout(retryTimer);
  }, [user, cloudHealth, loadData]);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-obsidian-950 flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="w-10 h-10 border-4 border-emerald-500/20 border-t-neon-mint rounded-full animate-spin" />
          <p className="text-xs text-neon-mint font-mono tracking-wider">INITIALIZING PERSONALVAULT...</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" replace state={{ from: location }} />;
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-obsidian-950 flex text-slate-900 dark:text-slate-100 selection:bg-neon-mint selection:text-obsidian-950">
      {/* Sidebar */}
      <Sidebar
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        storageUsedBytes={storageUsedBytes}
        storageQuotaBytes={5368709120}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 lg:pl-64">
        <TopNav
          onMenuToggle={() => setSidebarOpen(true)}
          onOpenUpload={() => setUploadModalOpen(true)}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
        />

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto w-full">
          {cloudHealth && cloudHealth.state !== 'connected' && (
            <div className="mb-5 p-3.5 sm:p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-200">
              <div className="flex items-start gap-2.5">
                <CloudOff className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold text-amber-300 block">
                    Cloud Sync Offline — Showing this device's local cache only
                  </span>
                  <span className="text-amber-200/90">{cloudHealth.message}</span>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={handleRetrySync}
                  disabled={isSyncing}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 font-semibold transition-colors disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                  <span>{isSyncing ? 'Syncing...' : 'Retry Sync'}</span>
                </button>
                <Link
                  to="/settings/storage"
                  className="px-2.5 py-1.5 rounded-xl border border-amber-500/30 text-amber-200 hover:bg-amber-500/15 font-semibold"
                >
                  Storage
                </Link>
              </div>
            </div>
          )}
          <Outlet context={{ refreshData: () => loadData({ forceFresh: true }), isSyncing, searchQuery, folders, documents, onOpenUpload: () => setUploadModalOpen(true) }} />
        </main>
      </div>

      {/* Document Upload Modal */}
      <DocumentUploadModal
        isOpen={uploadModalOpen}
        onClose={() => setUploadModalOpen(false)}
        folders={folders}
        currentFolderId={location.pathname.startsWith('/folders') ? new URLSearchParams(location.search).get('id') : null}
        onUploadComplete={() => loadData({ forceFresh: true })}
      />
    </div>
  );
};
