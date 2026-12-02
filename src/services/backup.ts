import { api } from './api';
import { bufferToBase64, base64ToBuffer } from './crypto';
import { downloadEncryptedFile, uploadEncryptedFile } from './storage';
import type { Folder, DocumentItem } from '@/types';

export interface VaultBackupDocument {
  metadata: DocumentItem;
  ciphertextBase64: string;
}

export interface VaultBackupPayload {
  version: 1;
  exportedAt: string;
  userId: string;
  folders: Folder[];
  documents: VaultBackupDocument[];
}

export interface BackupExportResult {
  payload: VaultBackupPayload;
  serializedJson: string;
  missingBlobs: number;
}

export interface BackupImportResult {
  foldersImported: number;
  documentsImported: number;
  blobsImported: number;
  cloudSynced: boolean;
}

/**
 * Exports all folders, document metadata, and still-encrypted AES-256-GCM ciphertexts
 * into a single portable `.pvault` JSON backup without decrypting any file contents.
 */
export async function exportEncryptedVaultBackup(
  userId: string,
  sharedVault = false
): Promise<BackupExportResult> {
  const [folders, documents] = await Promise.all([
    api.getFolders(userId, sharedVault),
    api.getDocuments(userId, false, sharedVault),
  ]);

  const backedUpDocs: VaultBackupDocument[] = [];
  let missingBlobs = 0;

  for (const doc of documents) {
    const { data } = await downloadEncryptedFile(doc.storage_path);
    if (!data) {
      missingBlobs++;
      backedUpDocs.push({ metadata: doc, ciphertextBase64: '' });
      continue;
    }
    backedUpDocs.push({
      metadata: doc,
      ciphertextBase64: bufferToBase64(data),
    });
  }

  const payload: VaultBackupPayload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    userId,
    folders,
    documents: backedUpDocs,
  };

  return {
    payload,
    serializedJson: JSON.stringify(payload),
    missingBlobs,
  };
}

/**
 * Restores folders, document metadata, and encrypted ciphertexts from a `.pvault` backup file
 * into both local storage and Supabase Cloud (when reachable).
 */
export async function importEncryptedVaultBackup(
  userId: string,
  serializedJson: string
): Promise<BackupImportResult> {
  const parsed = JSON.parse(serializedJson) as Partial<VaultBackupPayload>;

  if (
    !parsed ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.folders) ||
    !Array.isArray(parsed.documents)
  ) {
    throw new Error('Invalid PersonalVault backup file format.');
  }

  let blobsImported = 0;
  let allBlobsSyncedToCloud = true;
  const restoredDocs: DocumentItem[] = [];

  for (const entry of parsed.documents) {
    if (!entry?.metadata?.id) continue;

    let storagePath = entry.metadata.storage_path;
    if (entry.ciphertextBase64) {
      const bytes = base64ToBuffer(entry.ciphertextBase64);
      const rawBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

      // Preserve exact path format `{ownerId}/{blobId}.enc`
      const parts = (storagePath || '').split('/');
      const pathOwner = parts.length >= 2 && parts[0] ? parts[0] : userId;
      const pathBlobId =
        parts.length >= 2 && parts[1]
          ? parts[1].replace(/\.enc$/i, '')
          : entry.metadata.id;

      const uploadRes = await uploadEncryptedFile(pathOwner, pathBlobId, rawBuffer);
      storagePath = uploadRes.storagePath;
      blobsImported++;
      if (!uploadRes.cloudSynced) {
        allBlobsSyncedToCloud = false;
      }
    }

    restoredDocs.push({
      ...entry.metadata,
      storage_path: storagePath,
    });
  }

  const metaRes = await api.importBackupRecords(userId, parsed.folders, restoredDocs);

  return {
    foldersImported: metaRes.foldersImported,
    documentsImported: metaRes.documentsImported,
    blobsImported,
    cloudSynced: metaRes.cloudSynced && allBlobsSyncedToCloud,
  };
}
