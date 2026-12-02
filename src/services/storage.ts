import { supabase, isSupabaseConfigured, STORAGE_BUCKET } from '@/integrations/supabase';

// Local IndexedDB cache/storage for mock/offline fallback
const DB_NAME = 'personalvault_local_storage';
const STORE_NAME = 'encrypted_files';

function toUploadBytes(rawData: ArrayBuffer | Uint8Array | Blob | any): Uint8Array | Blob {
  if (rawData instanceof Uint8Array) return rawData;
  if (rawData instanceof ArrayBuffer) return new Uint8Array(rawData);
  if (typeof Blob !== 'undefined' && rawData instanceof Blob) return rawData;
  return new Uint8Array(rawData);
}

function openLocalDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export interface StorageUploadResult {
  storagePath: string;
  cloudSynced: boolean;
  cloudError?: string;
  error?: string;
}

/**
 * Uploads an encrypted file (Blob/ArrayBuffer) to Supabase Storage or local secure blobstore.
 * Storage path format: {userId}/{documentId}.enc
 */
export async function uploadEncryptedFile(
  userId: string,
  documentId: string,
  encryptedData: ArrayBuffer | Blob
): Promise<StorageUploadResult> {
  const storagePath = `${userId}/${documentId}.enc`;

  // Always write to local encrypted object store for offline resilience and fast caching
  try {
    const rawBytes = encryptedData instanceof Blob
      ? new Uint8Array(await encryptedData.arrayBuffer())
      : new Uint8Array(encryptedData);

    const db = await openLocalDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(rawBytes, storagePath);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('Local cache write failed:', err);
  }

  if (isSupabaseConfigured()) {
    try {
      const payload = toUploadBytes(encryptedData);

      const { error } = await supabase.storage
        .from(STORAGE_BUCKET)
        .upload(storagePath, payload, {
          contentType: 'application/octet-stream',
          upsert: true,
        });

      if (error) {
        console.warn('Supabase storage upload error, relying on local copy:', error);
        return { storagePath, cloudSynced: false, cloudError: error.message || 'Cloud storage upload error' };
      }

      return { storagePath, cloudSynced: true };
    } catch (err: any) {
      console.warn('Supabase upload exception, relying on local copy:', err);
      return { storagePath, cloudSynced: false, cloudError: err?.message || 'Cloud storage unreachable' };
    }
  }

  return { storagePath, cloudSynced: false, cloudError: 'Cloud storage not configured' };
}

/**
 * Downloads the encrypted file ciphertext as an ArrayBuffer from Supabase Storage or local blobstore.
 */
export async function downloadEncryptedFile(storagePath: string): Promise<{ data: ArrayBuffer | null; error?: string }> {
  if (isSupabaseConfigured()) {
    try {
      const { data, error } = await supabase.storage
        .from(STORAGE_BUCKET)
        .download(storagePath);

      if (!error && data) {
        const buffer = await data.arrayBuffer();
        // Cache to local IndexedDB for future instant offline access
        try {
          const db = await openLocalDb();
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).put(new Uint8Array(buffer), storagePath);
        } catch {}
        return { data: buffer };
      }
    } catch (err: any) {
      console.warn('Supabase download error, checking local store:', err);
    }
  }

  // Fallback to local encrypted object store
  try {
    const db = await openLocalDb();
    const data = await new Promise<Blob | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(storagePath);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });

    if (!data) {
      return { data: null, error: 'Encrypted object not found in storage' };
    }

    let buffer: ArrayBuffer;
    if (data instanceof Uint8Array || (data && (data as any).buffer instanceof ArrayBuffer)) {
      const u = data as unknown as Uint8Array;
      buffer = (u.buffer as ArrayBuffer).slice(u.byteOffset, u.byteOffset + u.byteLength);
    } else if (data instanceof ArrayBuffer) {
      buffer = data;
    } else if (data && typeof (data as any).arrayBuffer === 'function') {
      buffer = await (data as Blob).arrayBuffer();
    } else if (data && (data as any).length !== undefined) {
      buffer = new Uint8Array(data as any).buffer as ArrayBuffer;
    } else {
      buffer = new ArrayBuffer(0);
    }
    return { data: buffer };
  } catch (err: any) {
    return { data: null, error: err?.message || 'Local storage read failed' };
  }
}

export interface BlobSyncSummary {
  synced: number;
  failed: number;
  unreachable: boolean;
}

/**
 * Syncs locally stored encrypted ciphertext blobs up to Supabase Storage when missing remotely.
 */
export async function syncLocalFilesToCloud(): Promise<BlobSyncSummary> {
  if (!isSupabaseConfigured()) {
    return { synced: 0, failed: 0, unreachable: true };
  }

  let synced = 0;
  let failed = 0;

  try {
    const db = await openLocalDb();
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAllKeys();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    if (keys.length === 0) {
      return { synced: 0, failed: 0, unreachable: false };
    }

    // Check which remote objects already exist by folder prefix so we avoid redundant multi-MB uploads
    const remoteExisting = new Set<string>();
    const prefixes = Array.from(
      new Set(
        keys
          .map((k) => String(k).split('/'))
          .filter((parts) => parts.length >= 2)
          .map((parts) => parts.slice(0, -1).join('/'))
      )
    );

    for (const prefix of prefixes) {
      const { data: listed, error: listErr } = await supabase.storage
        .from(STORAGE_BUCKET)
        .list(prefix, { limit: 1000 });
      if (listErr) {
        return { synced: 0, failed: keys.length, unreachable: true };
      }
      if (listed) {
        for (const item of listed) {
          remoteExisting.add(`${prefix}/${item.name}`);
        }
      }
    }

    for (const key of keys) {
      const storagePath = String(key);
      if (remoteExisting.has(storagePath)) {
        continue;
      }

      const rawData = await new Promise<any>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(storagePath);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      if (rawData) {
        const payload = toUploadBytes(rawData);
        const { error: upErr } = await supabase.storage.from(STORAGE_BUCKET).upload(storagePath, payload, {
          contentType: 'application/octet-stream',
          upsert: true,
        });
        if (upErr) {
          failed++;
        } else {
          synced++;
        }
      }
    }

    return { synced, failed, unreachable: false };
  } catch (e) {
    console.warn('Sync local files to cloud fallback:', e);
    return { synced, failed: failed || 1, unreachable: true };
  }
}

/**
 * Permanently deletes an encrypted file from cloud storage.
 */
export async function deleteEncryptedFile(storagePath: string): Promise<{ success: boolean; error?: string }> {
  try {
    const db = await openLocalDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(storagePath);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('Local storage delete error:', err);
  }

  if (isSupabaseConfigured()) {
    try {
      await supabase.storage.from(STORAGE_BUCKET).remove([storagePath]);
    } catch (err: any) {
      console.warn('Supabase storage delete error:', err);
    }
  }

  return { success: true };
}
