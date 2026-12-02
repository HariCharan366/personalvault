import React, { useState, useEffect, useRef } from 'react';
import { useOutletContext } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/contexts/ToastContext';
import { checkCloudHealth, type CloudHealthResult } from '@/integrations/supabase';
import { api } from '@/services/api';
import { exportEncryptedVaultBackup, importEncryptedVaultBackup } from '@/services/backup';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import {
  HardDrive,
  Cloud,
  RefreshCw,
  Download,
  Upload,
  Activity,
} from 'lucide-react';

interface SettingsOutletContext {
  refreshData?: () => void;
}

export const StorageSettings: React.FC = () => {
  const { user, profile } = useAuth();
  const { showToast } = useToast();
  const outletCtx = useOutletContext<SettingsOutletContext | null>();

  const [isTesting, setIsTesting] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [testResult, setTestResult] = useState<CloudHealthResult | null>(null);
  const backupInputRef = useRef<HTMLInputElement>(null);

  const quotaBytes = profile?.storage_quota_bytes || 5368709120;
  const quotaGB = (quotaBytes / (1024 * 1024 * 1024)).toFixed(1);

  useEffect(() => {
    checkCloudHealth().then(setTestResult).catch(() => {});
  }, []);

  const handleTestConnection = async () => {
    setIsTesting(true);
    const res = await checkCloudHealth(true);
    setTestResult(res);
    setIsTesting(false);

    if (res.success) {
      showToast('success', 'Connection Verified', res.message);
    } else {
      showToast('warning', 'Connection Check', res.message);
    }
  };

  const handleSyncNow = async () => {
    if (!user) return;
    setIsSyncing(true);
    const res = await api.syncVaultNow(user.id);
    setTestResult(res.cloudHealth);
    setIsSyncing(false);
    outletCtx?.refreshData?.();

    if (res.cloudHealth.success) {
      showToast(
        'success',
        'Vault Synced',
        `Synced ${res.documentsCount} file(s), ${res.foldersCount} folder(s), and ${res.blobSync.synced} new encrypted object(s).`
      );
    } else {
      showToast('warning', 'Sync Unreachable', res.cloudHealth.message);
    }
  };

  const handleExportBackup = async () => {
    if (!user) return;
    setIsBackingUp(true);
    try {
      const { payload, serializedJson, missingBlobs } = await exportEncryptedVaultBackup(user.id, true);
      const blob = new Blob([serializedJson], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `personalvault-encrypted-backup-${new Date().toISOString().slice(0, 10)}.pvault`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      if (missingBlobs > 0) {
        showToast(
          'warning',
          'Backup Created (Partial)',
          `Exported ${payload.documents.length} doc(s), but ${missingBlobs} encrypted file(s) could not be fetched on this device.`
        );
      } else {
        showToast(
          'success',
          'Encrypted Backup Downloaded',
          `Saved ${payload.documents.length} encrypted file(s) and ${payload.folders.length} folder(s).`
        );
      }
    } catch (err: any) {
      showToast('error', 'Backup Failed', err?.message || 'Could not export encrypted backup.');
    } finally {
      setIsBackingUp(false);
    }
  };

  const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !user) return;

    setIsRestoring(true);
    try {
      const text = await file.text();
      const res = await importEncryptedVaultBackup(user.id, text);
      outletCtx?.refreshData?.();
      if (res.cloudSynced) {
        showToast(
          'success',
          'Backup Restored & Cloud Synced',
          `Restored ${res.documentsImported} file(s) and ${res.foldersImported} folder(s) across devices.`
        );
      } else {
        showToast(
          'warning',
          'Backup Restored Locally',
          `Restored ${res.documentsImported} file(s) and ${res.foldersImported} folder(s) to this device. Click Sync Vault Now once cloud is online.`
        );
      }
    } catch (err: any) {
      showToast('error', 'Restore Failed', err?.message || 'Invalid backup file.');
    } finally {
      setIsRestoring(false);
    }
  };

  const badgeVariant = testResult?.success ? 'success' : testResult ? 'warning' : 'info';
  const badgeLabel = testResult?.success
    ? 'Connected'
    : testResult?.state === 'not_configured'
      ? 'Local Mode'
      : testResult
        ? 'Unreachable'
        : 'Checking...';

  return (
    <div className="space-y-6">
      {/* Cloud Storage Status */}
      <Card className="p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-3 rounded-2xl bg-emerald-500/10 text-emerald-500 dark:text-neon-mint">
              <Cloud className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  Cloud Storage
                </h3>
                <Badge variant={badgeVariant}>
                  {badgeLabel}
                </Badge>
              </div>
              {testResult?.hostname && (
                <p className="text-[11px] font-mono text-slate-400 mt-0.5">{testResult.hostname}</p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <Button
              variant="outline"
              size="sm"
              onClick={handleTestConnection}
              isLoading={isTesting}
              leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
            >
              Test Connection
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={handleSyncNow}
              isLoading={isSyncing}
              leftIcon={<Cloud className="w-3.5 h-3.5" />}
            >
              Sync Vault Now
            </Button>
          </div>
        </div>

        {testResult && (
          <div
            className={`p-4 rounded-xl border text-xs ${
              testResult.success
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
            }`}
          >
            <p className="font-semibold mb-1">
              {testResult.success ? '✓ Connected' : '⚠️ Cloud Sync Offline'}
            </p>
            <p>{testResult.message}</p>
          </div>
        )}
      </Card>

      {/* Auto Cloud Keep-Alive & Encrypted Backup */}
      <Card className="p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Activity className="w-4 h-4 text-emerald-500 dark:text-neon-mint" /> Long-Term Retention & Backup
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Daily Vercel Cron (<span className="font-mono text-emerald-500 dark:text-neon-mint">/api/keepalive</span>) pings Supabase every day at 08:00 UTC so your database stays awake automatically even when unused. You can also save an encrypted <span className="font-mono">.pvault</span> backup anytime.
            </p>
          </div>
          <Badge variant="success">Daily Cron Active</Badge>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap pt-1">
          <Button
            variant="outline"
            size="sm"
            onClick={handleExportBackup}
            isLoading={isBackingUp}
            leftIcon={<Download className="w-3.5 h-3.5 text-emerald-500 dark:text-neon-mint" />}
          >
            Download Encrypted Backup
          </Button>

          <input
            ref={backupInputRef}
            type="file"
            accept=".pvault,.json"
            className="hidden"
            onChange={handleImportBackup}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => backupInputRef.current?.click()}
            isLoading={isRestoring}
            leftIcon={<Upload className="w-3.5 h-3.5 text-cyan-400" />}
          >
            Restore Backup File
          </Button>
        </div>
      </Card>

      {/* Storage Quota Information */}
      <Card className="p-6 space-y-4">
        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
          <HardDrive className="w-4 h-4 text-cyan-400" /> Storage Quota
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
          <div className="p-4 rounded-xl bg-slate-50 dark:bg-obsidian-900/60 border border-slate-200 dark:border-white/[0.08]">
            <span className="text-slate-500 block mb-1">Plan</span>
            <p className="text-base font-bold text-slate-900 dark:text-slate-100">Personal Vault Pro</p>
          </div>

          <div className="p-4 rounded-xl bg-slate-50 dark:bg-obsidian-900/60 border border-slate-200 dark:border-white/[0.08]">
            <span className="text-slate-500 block mb-1">Quota</span>
            <p className="text-base font-bold text-slate-900 dark:text-slate-100">{quotaGB} GB</p>
          </div>
        </div>
      </Card>
    </div>
  );
};

