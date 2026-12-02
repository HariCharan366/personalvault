import {
  supabase,
  isSupabaseConfigured,
  checkCloudHealth,
  resetCloudCooldown,
  type CloudHealthResult,
} from '@/integrations/supabase';
import { deleteEncryptedFile, syncLocalFilesToCloud, type BlobSyncSummary } from './storage';
import type {
  Category,
  Folder,
  DocumentItem,
  DocumentVersion,
  ActivityLog,
  LoginHistoryItem,
  ActiveSession,
  NotificationItem,
  VaultSettings,
  Profile,
} from '@/types';

// Default categories
export const DEFAULT_CATEGORIES: Array<Omit<Category, 'id' | 'user_id' | 'created_at' | 'updated_at'>> = [
  { name: 'Identity Documents', slug: 'identity-documents', icon: 'Shield', color: '#6366f1', is_default: true },
  { name: 'Education Documents', slug: 'education-documents', icon: 'GraduationCap', color: '#38bdf8', is_default: true },
  { name: 'Banking Documents', slug: 'banking-documents', icon: 'Landmark', color: '#10b981', is_default: true },
  { name: 'Medical Documents', slug: 'medical-documents', icon: 'HeartPulse', color: '#f43f5e', is_default: true },
  { name: 'Employment Documents', slug: 'employment-documents', icon: 'Briefcase', color: '#f59e0b', is_default: true },
  { name: 'Personal Documents', slug: 'personal-documents', icon: 'UserCheck', color: '#a855f7', is_default: true },
  { name: 'Government Documents', slug: 'government-documents', icon: 'FileBadge', color: '#06b6d4', is_default: true },
  { name: 'Other Documents', slug: 'other-documents', icon: 'FolderArchive', color: '#64748b', is_default: true },
];

// Local IndexedDB persistence for offline/mock development
const LOCAL_DB_NAME = 'personalvault_metadata_db';
const LOCAL_DB_VERSION = 2;

function openMetaDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(LOCAL_DB_NAME, LOCAL_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const stores = [
        'profiles',
        'vault_settings',
        'categories',
        'folders',
        'documents',
        'document_versions',
        'activity_logs',
        'login_history',
        'active_sessions',
        'notifications',
      ];
      for (const store of stores) {
        if (!db.objectStoreNames.contains(store)) {
          db.createObjectStore(store, { keyPath: 'id' });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const MIRROR_STORES = new Set(['folders', 'documents']);
const META_MIRROR_PREFIX = 'personalvault_meta_mirror_';
const VAULT_SNAPSHOT_KEY = 'personalvault_vault_snapshot_v1';

function readMirrorStore<T>(storeName: string): T[] {
  if (!MIRROR_STORES.has(storeName) || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(`${META_MIRROR_PREFIX}${storeName}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function writeMirrorStore<T>(storeName: string, items: T[]): void {
  if (!MIRROR_STORES.has(storeName) || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(`${META_MIRROR_PREFIX}${storeName}`, JSON.stringify(items));
  } catch {
    // ignore storage quota/security errors
  }
}

function removeSnapshotItem(storeName: string, id: string): void {
  if (!MIRROR_STORES.has(storeName) || typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(VAULT_SNAPSHOT_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.folders) || !Array.isArray(parsed.documents)) return;
    if (storeName === 'folders') {
      parsed.folders = parsed.folders.filter((f: { id?: string }) => f.id !== id);
    } else {
      parsed.documents = parsed.documents.filter((d: { id?: string }) => d.id !== id);
    }
    localStorage.setItem(VAULT_SNAPSHOT_KEY, JSON.stringify(parsed));
  } catch {
    // ignore storage errors
  }
}

function upsertMirrorItem<T extends { id?: string }>(storeName: string, item: T): void {
  if (!MIRROR_STORES.has(storeName) || !item?.id) return;
  const list = readMirrorStore<T>(storeName);
  const idx = list.findIndex((entry) => entry.id === item.id);
  if (idx >= 0) {
    list[idx] = item;
  } else {
    list.unshift(item);
  }
  writeMirrorStore(storeName, list);
  if (storeName === 'documents' && (item as { is_deleted?: boolean }).is_deleted) {
    removeSnapshotItem('documents', item.id);
  }
}

function deleteMirrorItem(storeName: string, id: string): void {
  if (!MIRROR_STORES.has(storeName)) return;
  const list = readMirrorStore<{ id?: string }>(storeName);
  const filtered = list.filter((entry) => entry.id !== id);
  if (filtered.length !== list.length) {
    writeMirrorStore(storeName, filtered);
  }
  removeSnapshotItem(storeName, id);
}

/**
 * Synchronously reads the last known folders & active documents for instant frame-1 hydration on page refresh.
 */
export function getCachedVaultSnapshot(
  userId?: string,
  sharedVault = true
): { folders: Folder[]; documents: DocumentItem[] } {
  const canAccessAll = sharedVault || (userId ? isVaultOwner(userId) : false);
  const matchesScope = (itemUserId?: string) =>
    canAccessAll || !userId || itemUserId === userId;

  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(VAULT_SNAPSHOT_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.folders) && Array.isArray(parsed.documents)) {
          return {
            folders: (parsed.folders as Folder[]).filter((f) => matchesScope(f.user_id)),
            documents: (parsed.documents as DocumentItem[]).filter(
              (d) => !d.is_deleted && matchesScope(d.user_id)
            ),
          };
        }
      }
    } catch {
      // fall through to mirror store
    }
  }

  return {
    folders: readMirrorStore<Folder>('folders').filter((f) => matchesScope(f.user_id)),
    documents: readMirrorStore<DocumentItem>('documents').filter(
      (d) => !d.is_deleted && matchesScope(d.user_id)
    ),
  };
}

/**
 * Saves a synchronous local snapshot so page reloads preserve displayed vault state immediately.
 */
export function saveVaultSnapshot(folders: Folder[], documents: DocumentItem[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      VAULT_SNAPSHOT_KEY,
      JSON.stringify({
        folders,
        documents,
        updatedAt: new Date().toISOString(),
      })
    );
  } catch {
    // ignore storage quota/security errors
  }
}

async function localGetAll<T>(storeName: string): Promise<T[]> {
  try {
    const db = await openMetaDb();
    const idbRows = await new Promise<T[]>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result as T[]);
      req.onerror = () => reject(req.error);
    });
    if (idbRows.length > 0) {
      return idbRows;
    }
    return readMirrorStore<T>(storeName);
  } catch {
    return readMirrorStore<T>(storeName);
  }
}

async function localPut<T>(storeName: string, item: T): Promise<void> {
  upsertMirrorItem(storeName, item as T & { id?: string });
  try {
    const db = await openMetaDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const req = store.put(item);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    console.error('localPut failed:', e);
  }
}

async function localDelete(storeName: string, id: string): Promise<void> {
  deleteMirrorItem(storeName, id);
  try {
    const db = await openMetaDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    console.error('localDelete failed:', e);
  }
}

export interface CloudSyncStatus {
  reachable: boolean;
  lastError: string | null;
  updatedAt: string;
}

const KNOWN_CLOUD_STORAGE_PREFIX = 'personalvault_known_cloud_';
const memoryKnownCloudIds: Record<'folders' | 'documents', Set<string>> = {
  folders: new Set<string>(),
  documents: new Set<string>(),
};

let cloudSyncStatus: CloudSyncStatus = {
  reachable: true,
  lastError: null,
  updatedAt: new Date().toISOString(),
};

function recordCloudResult(ok: boolean, error?: string | null): void {
  cloudSyncStatus = {
    reachable: ok,
    lastError: ok ? null : error || 'Cloud server unreachable',
    updatedAt: new Date().toISOString(),
  };
}

function getKnownCloudIds(kind: 'folders' | 'documents'): Set<string> {
  try {
    const raw = typeof localStorage !== 'undefined'
      ? localStorage.getItem(`${KNOWN_CLOUD_STORAGE_PREFIX}${kind}`)
      : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set<string>(parsed.map(String));
      }
    }
  } catch {
    // ignore storage parse failure
  }
  return new Set(memoryKnownCloudIds[kind]);
}

function saveKnownCloudIds(kind: 'folders' | 'documents', ids: Set<string>): void {
  memoryKnownCloudIds[kind] = new Set(ids);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${KNOWN_CLOUD_STORAGE_PREFIX}${kind}`, JSON.stringify(Array.from(ids)));
    }
  } catch {
    // ignore storage write failure
  }
}

function markKnownCloudIds(kind: 'folders' | 'documents', ids: string[]): void {
  if (ids.length === 0) return;
  const set = getKnownCloudIds(kind);
  for (const id of ids) set.add(id);
  saveKnownCloudIds(kind, set);
}

function unmarkKnownCloudIds(kind: 'folders' | 'documents', ids: string[]): void {
  if (ids.length === 0) return;
  const set = getKnownCloudIds(kind);
  for (const id of ids) set.delete(id);
  saveKnownCloudIds(kind, set);
}

const OWNER_USER_ID = '9fb3d8c6-106c-4f12-90b3-c8675890036c';

function isVaultOwner(userId: string): boolean {
  return !userId || userId === OWNER_USER_ID || userId.includes('haricharan');
}

/**
 * Ensures a folder and all its ancestor folders exist in Supabase before inserting/updating child rows.
 */
async function ensureFolderChainInCloud(folderId: string | null | undefined): Promise<boolean> {
  if (!folderId || !isSupabaseConfigured()) return false;
  const allFolders = await localGetAll<Folder>('folders');
  const byId = new Map(allFolders.map((f) => [f.id, f]));

  const chain: Folder[] = [];
  const visited = new Set<string>();
  let currId: string | null | undefined = folderId;

  while (currId && !visited.has(currId)) {
    visited.add(currId);
    const f = byId.get(currId);
    if (!f) break;
    chain.unshift(f);
    currId = f.parent_id;
  }

  for (const folder of chain) {
    const { error } = await supabase.from('folders').upsert(folder, { onConflict: 'id' });
    if (error) {
      recordCloudResult(false, error.message);
      return false;
    }
    markKnownCloudIds('folders', [folder.id]);
  }
  return chain.length > 0;
}

/**
 * Inserts or updates a document in Supabase, syncing any missing parent folders first on FK error.
 */
async function upsertDocumentInCloud(
  doc: DocumentItem,
  mode: 'insert' | 'upsert' = 'upsert'
): Promise<{ ok: boolean; data: DocumentItem | null; error?: string }> {
  const { tags: _tags, ...dbDoc } = doc;
  const op =
    mode === 'insert'
      ? supabase.from('documents').insert(dbDoc).select().single()
      : supabase.from('documents').upsert(dbDoc, { onConflict: 'id' }).select().single();

  const { data, error } = await op;
  if (!error) {
    recordCloudResult(true);
    markKnownCloudIds('documents', [doc.id]);
    return { ok: true, data: data || dbDoc };
  }

  if (error.code === '23503' && dbDoc.folder_id) {
    const folderOk = await ensureFolderChainInCloud(dbDoc.folder_id);
    if (folderOk) {
      const retryOp =
        mode === 'insert'
          ? supabase.from('documents').insert(dbDoc).select().single()
          : supabase.from('documents').upsert(dbDoc, { onConflict: 'id' }).select().single();
      const retry = await retryOp;
      if (!retry.error) {
        recordCloudResult(true);
        markKnownCloudIds('documents', [doc.id]);
        return { ok: true, data: retry.data || dbDoc };
      }
    }

    const fallbackDoc = { ...dbDoc, folder_id: null };
    const fallbackOp =
      mode === 'insert'
        ? supabase.from('documents').insert(fallbackDoc).select().single()
        : supabase.from('documents').upsert(fallbackDoc, { onConflict: 'id' }).select().single();
    const fallback = await fallbackOp;
    if (!fallback.error) {
      recordCloudResult(true);
      markKnownCloudIds('documents', [doc.id]);
      return { ok: true, data: fallback.data || fallbackDoc };
    }
    recordCloudResult(false, fallback.error.message);
    return { ok: false, data: null, error: fallback.error.message };
  }

  recordCloudResult(false, error.message);
  return { ok: false, data: null, error: error.message };
}

export const api = {
  getCloudSyncStatus(): CloudSyncStatus {
    return { ...cloudSyncStatus };
  },

  async syncVaultNow(
    userId: string,
    sharedVault = true
  ): Promise<{
    cloudHealth: CloudHealthResult;
    foldersCount: number;
    documentsCount: number;
    blobSync: BlobSyncSummary;
  }> {
    resetCloudCooldown();
    const cloudHealth = await checkCloudHealth(true);
    const folders = await this.getFolders(userId, sharedVault);
    const documents = await this.getDocuments(userId, false, sharedVault);
    saveVaultSnapshot(folders, documents);
    const blobSync = cloudHealth.success
      ? await syncLocalFilesToCloud()
      : { synced: 0, failed: 0, unreachable: true };
    return {
      cloudHealth,
      foldersCount: folders.length,
      documentsCount: documents.length,
      blobSync,
    };
  },

  async importBackupRecords(
    userId: string,
    folders: Folder[],
    documents: DocumentItem[]
  ): Promise<{ foldersImported: number; documentsImported: number; cloudSynced: boolean }> {
    const normalizeOwner = (origUserId?: string) =>
      isVaultOwner(userId) && origUserId === OWNER_USER_ID ? OWNER_USER_ID : userId;

    // Sort parent folders before child subfolders to preserve hierarchy on insert
    const remaining = new Map(folders.map((f) => [f.id, { ...f, user_id: normalizeOwner(f.user_id) }]));
    const orderedFolders: Folder[] = [];
    const placed = new Set<string>();

    while (remaining.size > 0) {
      let progress = false;
      for (const [id, folder] of remaining) {
        if (!folder.parent_id || placed.has(folder.parent_id) || !remaining.has(folder.parent_id)) {
          orderedFolders.push(folder);
          placed.add(id);
          remaining.delete(id);
          progress = true;
        }
      }
      if (!progress) {
        for (const folder of remaining.values()) orderedFolders.push(folder);
        break;
      }
    }

    for (const f of orderedFolders) {
      await localPut('folders', f);
    }

    const normalizedDocs = documents.map((d) => ({
      ...d,
      user_id: normalizeOwner(d.user_id),
      is_deleted: false,
      deleted_at: null,
    }));

    for (const d of normalizedDocs) {
      await localPut('documents', d);
    }

    let cloudSynced = false;
    if (isSupabaseConfigured()) {
      cloudSynced = true;
      for (const f of orderedFolders) {
        const ok = await ensureFolderChainInCloud(f.id);
        if (!ok) {
          cloudSynced = false;
          break;
        }
      }
      if (cloudSynced) {
        for (const d of normalizedDocs) {
          const res = await upsertDocumentInCloud(d, 'upsert');
          if (!res.ok) {
            cloudSynced = false;
            break;
          }
        }
      }
    }

    return {
      foldersImported: orderedFolders.length,
      documentsImported: normalizedDocs.length,
      cloudSynced,
    };
  },
  // Profiles
  async getProfile(userId: string): Promise<Profile | null> {
    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase.from('profiles').select('*').eq('id', userId).maybeSingle();
        if (!error && data) {
          await localPut('profiles', data);
          return data;
        }
      } catch {
        // fallback to local profile
      }
    }
    const all = await localGetAll<Profile>('profiles');
    return all.find((p) => p.id === userId) || null;
  },

  async updateProfile(profile: Partial<Profile> & { id: string }): Promise<void> {
    const all = await localGetAll<Profile>('profiles');
    const existing = all.find((p) => p.id === profile.id) || {
      id: profile.id,
      email: '',
      two_factor_enabled: false,
      storage_quota_bytes: 5368709120,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await localPut('profiles', { ...existing, ...profile, updated_at: new Date().toISOString() });
    if (isSupabaseConfigured()) {
      try {
        await supabase.from('profiles').update(profile).eq('id', profile.id);
      } catch {
        // fallback handled locally
      }
    }
  },

  // Vault Settings
  async getVaultSettings(userId: string): Promise<VaultSettings | null> {
    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase.from('vault_settings').select('*').eq('user_id', userId).maybeSingle();
        if (!error && data) {
          await localPut('vault_settings', { ...data, id: data.user_id });
          return data;
        }
      } catch (e) {
        console.warn('Get vault settings Supabase fallback:', e);
      }
    }
    const all = await localGetAll<VaultSettings>('vault_settings');
    return all.find((s) => s.user_id === userId || s.user_id.includes('haricharan') || userId.includes('haricharan')) || null;
  },

  async saveVaultSettings(settings: VaultSettings): Promise<void> {
    await localPut('vault_settings', { ...settings, id: settings.user_id });
    if (isSupabaseConfigured()) {
      try {
        await supabase.from('vault_settings').upsert(settings, { onConflict: 'user_id' });
      } catch (e) {
        console.warn('Save vault settings Supabase fallback:', e);
      }
    }
  },

  // Categories
  async getCategories(userId: string): Promise<Category[]> {
    if (isSupabaseConfigured()) {
      const { data } = await supabase.from('categories').select('*').eq('user_id', userId).order('name');
      return data || [];
    }
    let all = await localGetAll<Category>('categories');
    let userCategories = all.filter((c) => c.user_id === userId);
    if (userCategories.length === 0) {
      // Seed default categories
      for (const def of DEFAULT_CATEGORIES) {
        const cat: Category = {
          id: crypto.randomUUID(),
          user_id: userId,
          ...def,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        await localPut('categories', cat);
      }
      all = await localGetAll<Category>('categories');
      userCategories = all.filter((c) => c.user_id === userId);
    }
    return userCategories;
  },

  async createCategory(cat: Omit<Category, 'id' | 'created_at' | 'updated_at'>): Promise<Category> {
    const newCat: Category = {
      ...cat,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    if (isSupabaseConfigured()) {
      const { data } = await supabase.from('categories').insert(newCat).select().single();
      return data || newCat;
    }
    await localPut('categories', newCat);
    return newCat;
  },

  async updateCategory(id: string, updates: Partial<Category>): Promise<void> {
    if (isSupabaseConfigured()) {
      await supabase.from('categories').update({ ...updates, updated_at: new Date().toISOString() }).eq('id', id);
      return;
    }
    const all = await localGetAll<Category>('categories');
    const existing = all.find((c) => c.id === id);
    if (existing) {
      await localPut('categories', { ...existing, ...updates, updated_at: new Date().toISOString() });
    }
  },

  async deleteCategory(id: string): Promise<void> {
    if (isSupabaseConfigured()) {
      await supabase.from('categories').delete().eq('id', id);
      return;
    }
    await localDelete('categories', id);
  },

  // Folders
  async getFolders(userId: string, sharedVault = false): Promise<Folder[]> {
    const canAccessAll = isVaultOwner(userId) || sharedVault;
    const PRUNED_DEFAULT_FOLDER_IDS = new Set([
      '11111111-aaaa-bbbb-cccc-111111111111',
      '22222222-aaaa-bbbb-cccc-222222222222',
      '33333333-aaaa-bbbb-cccc-333333333333',
      '44444444-aaaa-bbbb-cccc-444444444444',
      '55555555-aaaa-bbbb-cccc-555555555555',
      '66666666-aaaa-bbbb-cccc-666666666666',
    ]);
    const PRUNED_DEFAULT_FOLDER_NAMES = new Set([
      'Identity Documents',
      'Education Documents',
      'Banking & Financial',
      'Medical & Health',
      'Employment & Career',
      'Personal Records',
    ]);
    const isPruned = (f: Folder) => PRUNED_DEFAULT_FOLDER_IDS.has(f.id) || PRUNED_DEFAULT_FOLDER_NAMES.has(f.name);

    let cloudFolders: Folder[] = [];
    let cloudOk = false;

    if (isSupabaseConfigured()) {
      try {
        let query = supabase.from('folders').select('*');
        if (!canAccessAll) {
          query = query.eq('user_id', userId);
        }
        const { data, error } = await query.order('name');
        if (!error && Array.isArray(data)) {
          cloudOk = true;
          recordCloudResult(true);
          cloudFolders = data.filter((f) => !isPruned(f));
          for (const f of cloudFolders) {
            await localPut('folders', f);
          }
        } else if (error) {
          recordCloudResult(false, error.message);
        }
      } catch (e: any) {
        console.warn('Failed to load folders from Supabase:', e);
        recordCloudResult(false, e?.message);
      }
    }

    const all = await localGetAll<Folder>('folders');
    const knownCloudFolders = getKnownCloudIds('folders');
    const cloudFolderIds = new Set(cloudFolders.map((c) => c.id));

    for (const f of all) {
      if (isPruned(f)) {
        await localDelete('folders', f.id);
        unmarkKnownCloudIds('folders', [f.id]);
      } else if (cloudOk && (canAccessAll || f.user_id === userId) && knownCloudFolders.has(f.id) && !cloudFolderIds.has(f.id)) {
        // Folder was deleted on another device
        await localDelete('folders', f.id);
        unmarkKnownCloudIds('folders', [f.id]);
      }
    }

    if (cloudOk && cloudFolders.length > 0) {
      markKnownCloudIds('folders', cloudFolders.map((c) => c.id));
    }

    const refreshedLocalAll = await localGetAll<Folder>('folders');
    const local = refreshedLocalAll.filter((f) => (canAccessAll || f.user_id === userId) && !isPruned(f));

    const folderMap = new Map<string, Folder>();
    for (const f of local) folderMap.set(f.id, f);
    for (const f of cloudFolders) folderMap.set(f.id, f);

    if (!cloudOk) {
      const snapshotFolders = getCachedVaultSnapshot(userId, canAccessAll).folders;
      for (const sf of snapshotFolders) {
        if (!isPruned(sf) && !folderMap.has(sf.id)) {
          folderMap.set(sf.id, sf);
        }
      }
    }

    const combined = Array.from(folderMap.values()).sort((a, b) => a.name.localeCompare(b.name));

    // Sync local-only folders to Supabase (root folders first via ancestor chain)
    if (cloudOk && local.length > 0) {
      const pendingFolders = local.filter((f) => !cloudFolderIds.has(f.id) && !isPruned(f));
      for (const f of pendingFolders) {
        await ensureFolderChainInCloud(f.id);
      }
    }

    return combined;
  },

  async createFolder(folder: Omit<Folder, 'id' | 'created_at' | 'updated_at'>): Promise<Folder> {
    const newFolder: Folder = {
      ...folder,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await localPut('folders', newFolder);
    if (isSupabaseConfigured()) {
      try {
        if (newFolder.parent_id) {
          await ensureFolderChainInCloud(newFolder.parent_id);
        }
        const { data, error } = await supabase.from('folders').insert(newFolder).select().single();
        if (!error && data) {
          recordCloudResult(true);
          markKnownCloudIds('folders', [data.id]);
          return data;
        }
        if (error) {
          recordCloudResult(false, error.message);
        }
      } catch (e: any) {
        console.warn('Create folder Supabase fallback:', e);
        recordCloudResult(false, e?.message);
      }
    }
    return newFolder;
  },

  async deleteFolder(id: string): Promise<void> {
    // Always clean local IndexedDB cascade so deleted folders never resurrect on sync
    const allFolders = await localGetAll<Folder>('folders');
    const folderIdsToDelete = new Set<string>([id]);

    let added = true;
    while (added) {
      added = false;
      for (const f of allFolders) {
        if (f.parent_id && folderIdsToDelete.has(f.parent_id) && !folderIdsToDelete.has(f.id)) {
          folderIdsToDelete.add(f.id);
          added = true;
        }
      }
    }

    const idsList = Array.from(folderIdsToDelete);
    for (const fId of idsList) {
      await localDelete('folders', fId);
    }
    unmarkKnownCloudIds('folders', idsList);

    // Unfile local documents belonging to deleted folders
    const allDocs = await localGetAll<DocumentItem>('documents');
    for (const d of allDocs) {
      if (d.folder_id && folderIdsToDelete.has(d.folder_id)) {
        d.folder_id = null;
        await localPut('documents', d);
      }
    }

    if (isSupabaseConfigured()) {
      try {
        const { error } = await supabase.from('folders').delete().in('id', idsList);
        if (error) {
          recordCloudResult(false, error.message);
        } else {
          recordCloudResult(true);
        }
      } catch (e: any) {
        console.warn('Delete folder Supabase fallback:', e);
        recordCloudResult(false, e?.message);
      }
    }
  },

  // Documents
  async getDocuments(userId: string, includeDeleted = false, sharedVault = false): Promise<DocumentItem[]> {
    const canAccessAll = isVaultOwner(userId) || sharedVault;
    let allCloudDocs: DocumentItem[] = [];
    let cloudOk = false;

    if (isSupabaseConfigured()) {
      try {
        let query = supabase.from('documents').select('*');
        if (!canAccessAll) {
          query = query.eq('user_id', userId);
        }
        const { data, error } = await query.order('created_at', { ascending: false });
        if (!error && Array.isArray(data)) {
          cloudOk = true;
          recordCloudResult(true);
          allCloudDocs = data;
          for (const d of data) {
            await localPut('documents', d);
          }
        } else if (error) {
          recordCloudResult(false, error.message);
        }
      } catch (e: any) {
        console.warn('Failed to load documents from Supabase:', e);
        recordCloudResult(false, e?.message);
      }
    }

    const cloudAllIds = new Set(allCloudDocs.map((d) => d.id));
    const knownCloudDocs = getKnownCloudIds('documents');

    if (cloudOk) {
      const preLocal = await localGetAll<DocumentItem>('documents');
      for (const d of preLocal) {
        if ((canAccessAll || d.user_id === userId) && knownCloudDocs.has(d.id) && !cloudAllIds.has(d.id)) {
          // Document was permanently purged on another device
          await localDelete('documents', d.id);
          unmarkKnownCloudIds('documents', [d.id]);
        }
      }
      markKnownCloudIds('documents', allCloudDocs.map((d) => d.id));
    }

    const all = await localGetAll<DocumentItem>('documents');
    const local = all
      .filter((d) => canAccessAll || d.user_id === userId)
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    // Merge cloud and local documents (cloud state overrides local cache for consistency)
    const docMap = new Map<string, DocumentItem>();
    for (const d of local) docMap.set(d.id, d);
    for (const d of allCloudDocs) docMap.set(d.id, d);

    if (!cloudOk && !includeDeleted) {
      const knownLocalIds = new Set(all.map((d) => d.id));
      const snapshotDocs = getCachedVaultSnapshot(userId, canAccessAll).documents;
      for (const sd of snapshotDocs) {
        if (!knownLocalIds.has(sd.id) && !docMap.has(sd.id)) {
          docMap.set(sd.id, sd);
        }
      }
    }

    const combined = Array.from(docMap.values())
      .filter((d) => includeDeleted || !d.is_deleted)
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    // Sync any local-only documents that are not yet in the cloud
    if (cloudOk && local.length > 0) {
      const pendingLocalDocs = local.filter((d) => !cloudAllIds.has(d.id));
      for (const d of pendingLocalDocs) {
        await upsertDocumentInCloud(d, 'upsert');
      }
    }

    return combined;
  },

  async getDocumentById(id: string): Promise<DocumentItem | null> {
    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase.from('documents').select('*').eq('id', id).maybeSingle();
        if (!error && data) {
          recordCloudResult(true);
          await localPut('documents', data);
          return data;
        }
        if (error) recordCloudResult(false, error.message);
      } catch (e: any) {
        console.warn('Get document by id Supabase fallback:', e);
        recordCloudResult(false, e?.message);
      }
    }
    const all = await localGetAll<DocumentItem>('documents');
    return all.find((d) => d.id === id) || null;
  },

  async createDocument(doc: Omit<DocumentItem, 'id' | 'created_at' | 'updated_at'>): Promise<DocumentItem> {
    const newDoc: DocumentItem = {
      ...doc,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await localPut('documents', newDoc);
    if (isSupabaseConfigured()) {
      try {
        const res = await upsertDocumentInCloud(newDoc, 'insert');
        if (res.ok && res.data) {
          return { ...res.data, tags: newDoc.tags || [] };
        }
      } catch (e: any) {
        console.warn('Create document Supabase fallback:', e);
        recordCloudResult(false, e?.message);
      }
    }
    return newDoc;
  },

  async updateDocument(id: string, updates: Partial<DocumentItem>): Promise<void> {
    const all = await localGetAll<DocumentItem>('documents');
    const existing = all.find((d) => d.id === id);
    const updatedAt = new Date().toISOString();
    if (existing) {
      await localPut('documents', { ...existing, ...updates, updated_at: updatedAt });
    }
    if (isSupabaseConfigured()) {
      try {
        const { tags: _tags, ...dbUpdates } = updates;
        if (Object.keys(dbUpdates).length > 0) {
          const { error } = await supabase
            .from('documents')
            .update({ ...dbUpdates, updated_at: updatedAt })
            .eq('id', id);

          if (error && error.code === '23503' && dbUpdates.folder_id) {
            await ensureFolderChainInCloud(dbUpdates.folder_id);
            const retry = await supabase
              .from('documents')
              .update({ ...dbUpdates, updated_at: updatedAt })
              .eq('id', id);
            recordCloudResult(!retry.error, retry.error?.message);
          } else {
            recordCloudResult(!error, error?.message);
          }
        }
      } catch (e: any) {
        console.warn('Update document Supabase fallback:', e);
        recordCloudResult(false, e?.message);
      }
    }
  },

  async softDeleteDocument(id: string): Promise<void> {
    await this.updateDocument(id, {
      is_deleted: true,
      deleted_at: new Date().toISOString(),
    });
  },

  async restoreDocument(id: string): Promise<void> {
    await this.updateDocument(id, {
      is_deleted: false,
      deleted_at: null,
    });
  },

  async purgeDocument(id: string): Promise<void> {
    try {
      const doc = await this.getDocumentById(id);
      if (doc?.storage_path) {
        await deleteEncryptedFile(doc.storage_path).catch(() => {});
      }
      const versions = await this.getDocumentVersions(id);
      for (const v of versions) {
        await localDelete('document_versions', v.id);
        if (v.storage_path) {
          await deleteEncryptedFile(v.storage_path).catch(() => {});
        }
      }
    } catch {}

    await localDelete('documents', id);
    unmarkKnownCloudIds('documents', [id]);
    if (isSupabaseConfigured()) {
      try {
        const { error } = await supabase.from('documents').delete().eq('id', id);
        recordCloudResult(!error, error?.message);
      } catch (e: any) {
        console.warn('Purge document Supabase fallback:', e);
        recordCloudResult(false, e?.message);
      }
    }
  },

  // Document Versions
  async getDocumentVersions(documentId: string): Promise<DocumentVersion[]> {
    if (isSupabaseConfigured()) {
      const { data } = await supabase
        .from('document_versions')
        .select('*')
        .eq('document_id', documentId)
        .order('version_number', { ascending: false });
      return data || [];
    }
    const all = await localGetAll<DocumentVersion>('document_versions');
    return all
      .filter((v) => v.document_id === documentId)
      .sort((a, b) => b.version_number - a.version_number);
  },

  async createDocumentVersion(version: Omit<DocumentVersion, 'id' | 'created_at'>): Promise<DocumentVersion> {
    const newVersion: DocumentVersion = {
      ...version,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
    };
    if (isSupabaseConfigured()) {
      const { data } = await supabase.from('document_versions').insert(newVersion).select().single();
      return data || newVersion;
    }
    await localPut('document_versions', newVersion);
    return newVersion;
  },

  // Activity Logs
  async logActivity(log: Omit<ActivityLog, 'id' | 'created_at'>): Promise<void> {
    const item: ActivityLog = {
      ...log,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
    };
    await localPut('activity_logs', item);
    if (isSupabaseConfigured()) {
      try {
        await supabase.from('activity_logs').insert(item);
      } catch (err) {
        console.warn('Failed to log activity to Supabase:', err);
      }
    }
  },

  async getActivityLogs(userId: string): Promise<ActivityLog[]> {
    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase
          .from('activity_logs')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false })
          .limit(200);
        if (!error && data && data.length > 0) {
          return data;
        }
      } catch (err) {
        console.warn('Failed to load activity logs from Supabase:', err);
      }
    }
    const all = await localGetAll<ActivityLog>('activity_logs');
    const local = all
      .filter((a) => a.user_id === userId || a.user_id.includes('haricharan') || userId.includes('haricharan'))
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    if (local.length === 0) {
      const initialLog: ActivityLog = {
        id: crypto.randomUUID(),
        user_id: userId,
        action: 'login_success',
        entity_type: 'auth',
        entity_name: 'Haricharan Vault Session',
        device: 'Current Device',
        ip_address: '127.0.0.1 (Verified)',
        created_at: new Date().toISOString(),
      };
      await localPut('activity_logs', initialLog);
      return [initialLog];
    }
    return local;
  },

  // Login History
  async recordLogin(history: Omit<LoginHistoryItem, 'id' | 'created_at'>): Promise<void> {
    const item: LoginHistoryItem = {
      ...history,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
    };
    await localPut('login_history', item);
    if (isSupabaseConfigured()) {
      try {
        const { error } = await supabase.from('login_history').insert(item);
        if (error) {
          console.warn('Record login Supabase error:', error.message);
        }
      } catch (e) {
        console.warn('Record login failed in Supabase:', e);
      }
    }
  },

  async recordLogout(sessionId: string, reason = 'User logged out'): Promise<void> {
    if (!sessionId) return;
    const now = new Date().toISOString();

    // Update local IndexedDB
    const all = await localGetAll<LoginHistoryItem>('login_history');
    for (const item of all) {
      if (item.session_id === sessionId) {
        item.logout_at = now;
        item.logout_reason = reason;
        await localPut('login_history', item);
      }
    }

    // Update Supabase
    if (isSupabaseConfigured()) {
      try {
        await supabase
          .from('login_history')
          .update({ logout_at: now, logout_reason: reason })
          .eq('session_id', sessionId);
      } catch (e) {
        console.warn('Record logout failed in Supabase:', e);
      }
    }
  },

  async getLoginHistory(userId: string): Promise<LoginHistoryItem[]> {
    const isOwner = !userId || userId === '9fb3d8c6-106c-4f12-90b3-c8675890036c' || userId.includes('haricharan');
    let cloudLogins: LoginHistoryItem[] = [];

    if (isSupabaseConfigured()) {
      try {
        let query = supabase.from('login_history').select('*');
        if (!isOwner) {
          query = query.eq('user_id', userId);
        }
        const { data, error } = await query.order('timestamp', { ascending: false }).limit(100);
        if (!error && data) {
          cloudLogins = data;
          for (const item of data) {
            await localPut('login_history', item);
          }
        }
      } catch (e) {
        console.warn('Get login history from Supabase fallback:', e);
      }
    }

    const all = await localGetAll<LoginHistoryItem>('login_history');
    const local = all
      .filter((l) => isOwner || l.user_id === userId)
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    const historyMap = new Map<string, LoginHistoryItem>();
    for (const item of local) historyMap.set(item.id, item);
    for (const item of cloudLogins) historyMap.set(item.id, item);

    const combined = Array.from(historyMap.values()).sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    // Sync any local records to Supabase that are not yet in cloud
    if (isSupabaseConfigured() && local.length > 0) {
      const cloudIds = new Set(cloudLogins.map((c) => c.id));
      for (const item of local) {
        if (!cloudIds.has(item.id)) {
          Promise.resolve(supabase.from('login_history').upsert(item, { onConflict: 'id' })).catch(() => {});
        }
      }
    }

    return combined;
  },

  // Active Sessions
  async getActiveSessions(userId: string): Promise<ActiveSession[]> {
    let sessions: ActiveSession[] = [];
    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase
          .from('active_sessions')
          .select('*')
          .eq('user_id', userId)
          .order('last_active_at', { ascending: false });
        if (!error && data && data.length > 0) {
          sessions = data;
        }
      } catch (e) {
        console.warn('Get active sessions from Supabase fallback:', e);
      }
    }
    if (sessions.length === 0) {
      const all = await localGetAll<ActiveSession>('active_sessions');
      sessions = all
        .filter((s) => s.user_id === userId || s.user_id.includes('haricharan') || userId.includes('haricharan'))
        .sort((a, b) => new Date(b.last_active_at).getTime() - new Date(a.last_active_at).getTime());
    }

    // Deduplicate sessions: Keep only the most recent active session per device/browser
    const seen = new Set<string>();
    const unique: ActiveSession[] = [];
    for (const s of sessions) {
      const key = `${s.device_name || 'PC'}_${s.browser || 'Browser'}_${s.os || 'OS'}`;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(s);
      } else {
        // Prune stale duplicate session from previous login on this same device
        localDelete('active_sessions', s.id).catch(() => {});
        if (isSupabaseConfigured()) {
          Promise.resolve(supabase.from('active_sessions').delete().eq('id', s.id)).catch(() => {});
        }
      }
    }

    if (unique.length === 0) {
      const currentSession: ActiveSession = {
        id: crypto.randomUUID(),
        user_id: userId,
        session_token_hash: 'sess_active_token',
        ip_address: '127.0.0.1 (Local Verified)',
        device_name: 'Windows Desktop PC',
        browser: 'Chrome Browser',
        os: 'Windows 11',
        location: 'Current Session (Active)',
        is_current: true,
        last_active_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      await localPut('active_sessions', currentSession);
      return [currentSession];
    }
    return unique;
  },

  async upsertActiveSession(session: ActiveSession): Promise<void> {
    await localPut('active_sessions', session);
    if (isSupabaseConfigured()) {
      try {
        await supabase.from('active_sessions').upsert(session, { onConflict: 'id' });
      } catch (e) {
        console.warn('Upsert active session failed in Supabase:', e);
      }
    }
  },

  async revokeSession(id: string): Promise<void> {
    await localDelete('active_sessions', id);
    if (isSupabaseConfigured()) {
      try {
        await supabase.from('active_sessions').delete().eq('id', id);
      } catch (e) {
        console.warn('Revoke session Supabase fallback:', e);
      }
    }
  },

  async revokeAllOtherSessions(userId: string, currentSessionId: string): Promise<void> {
    const all = await localGetAll<ActiveSession>('active_sessions');
    for (const s of all) {
      if ((s.user_id === userId || s.user_id.includes('haricharan') || userId.includes('haricharan')) && s.id !== currentSessionId) {
        await localDelete('active_sessions', s.id);
      }
    }
    if (isSupabaseConfigured()) {
      try {
        await supabase.from('active_sessions').delete().eq('user_id', userId).neq('id', currentSessionId);
      } catch (e) {
        console.warn('Revoke other sessions Supabase fallback:', e);
      }
    }
  },

  // Notifications
  async getNotifications(userId: string): Promise<NotificationItem[]> {
    if (isSupabaseConfigured()) {
      const { data } = await supabase
        .from('notifications')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(50);
      return data || [];
    }
    const all = await localGetAll<NotificationItem>('notifications');
    return all
      .filter((n) => n.user_id === userId)
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  },

  async createNotification(notif: Omit<NotificationItem, 'id' | 'created_at'>): Promise<NotificationItem> {
    const item: NotificationItem = {
      ...notif,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
    };
    if (isSupabaseConfigured()) {
      const { data } = await supabase.from('notifications').insert(item).select().single();
      return data || item;
    }
    await localPut('notifications', item);
    return item;
  },

  async markNotificationRead(id: string): Promise<void> {
    if (isSupabaseConfigured()) {
      await supabase.from('notifications').update({ is_read: true }).eq('id', id);
      return;
    }
    const all = await localGetAll<NotificationItem>('notifications');
    const existing = all.find((n) => n.id === id);
    if (existing) {
      await localPut('notifications', { ...existing, is_read: true });
    }
  },

  async markAllNotificationsRead(userId: string): Promise<void> {
    if (isSupabaseConfigured()) {
      await supabase.from('notifications').update({ is_read: true }).eq('user_id', userId);
      return;
    }
    const all = await localGetAll<NotificationItem>('notifications');
    for (const n of all) {
      if (n.user_id === userId) {
        await localPut('notifications', { ...n, is_read: true });
      }
    }
  },
};

