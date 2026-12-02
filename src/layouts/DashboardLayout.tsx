import React, { useState, useEffect, useCallback } from 'react';
import { Outlet, Navigate, useLocation, Link } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/contexts/ToastContext';
import { Sidebar } from '@/components/layout/Sidebar';
import { TopNav } from '@/components/layout/TopNav';
import { DocumentUploadModal } from '@/components/documents/DocumentUploadModal';
import { api } from '@/services/api';
import { syncLocalFilesToCloud } from '@/services/storage';
import { checkCloudHealth, type CloudHealthResult } from '@/integrations/supabase';
import { CloudOff, RefreshCw } from 'lucide-react';
import type { Folder, DocumentItem } from '@/types';

export const DashboardLayout: React.FC = () => {
  const { user, isLoading } = useAuth();
  const { showToast } = useToast();
  const location = useLocation();

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [storageUsedBytes, setStorageUsedBytes] = useState<number>(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [cloudHealth, setCloudHealth] = useState<CloudHealthResult | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);

  const loadData = useCallback(async () => {
    if (!user) return;
    setIsSyncing(true);
    try {
      const [flds, docs, health] = await Promise.all([
        api.getFolders(user.id),
        api.getDocuments(user.id),
        checkCloudHealth(),
      ]);
      setFolders(flds);
      setDocuments(docs);
      setCloudHealth(health);

      const totalBytes = docs.reduce((acc, d) => acc + (d.file_size || 0), 0);
      setStorageUsedBytes(totalBytes);

      if (health.success) {
        syncLocalFilesToCloud().catch(() => {});
      }
    } catch (e) {
      console.error('Error loading vault data:', e);
    } finally {
      setIsSyncing(false);
    }
  }, [user]);

  const handleRetrySync = async () => {
    if (!user || isSyncing) return;
    setIsSyncing(true);
    try {
      const res = await api.syncVaultNow(user.id);
      setCloudHealth(res.cloudHealth);
      const [flds, docs] = await Promise.all([
        api.getFolders(user.id),
        api.getDocuments(user.id),
      ]);
      setFolders(flds);
      setDocuments(docs);
      setStorageUsedBytes(docs.reduce((acc, d) => acc + (d.file_size || 0), 0));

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
    loadData();
  }, [loadData, location.pathname]);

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
          <Outlet context={{ refreshData: loadData, isSyncing, searchQuery, folders, documents, onOpenUpload: () => setUploadModalOpen(true) }} />
        </main>
      </div>

      {/* Document Upload Modal */}
      <DocumentUploadModal
        isOpen={uploadModalOpen}
        onClose={() => setUploadModalOpen(false)}
        folders={folders}
        currentFolderId={location.pathname.startsWith('/folders') ? new URLSearchParams(location.search).get('id') : null}
        onUploadComplete={loadData}
      />
    </div>
  );
};
