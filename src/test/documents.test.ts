import { describe, it, expect } from 'vitest';
import { api, getCachedVaultSnapshot, saveVaultSnapshot } from '@/services/api';
import { uploadEncryptedFile, downloadEncryptedFile, deleteEncryptedFile } from '@/services/storage';
import { calculateSha256 } from '@/services/crypto';
import { exportEncryptedVaultBackup, importEncryptedVaultBackup } from '@/services/backup';
import { checkCloudHealth, resetCloudCooldown } from '@/integrations/supabase';
// @ts-expect-error keepalive.js is plain ESM Vercel serverless handler
import keepaliveHandler from '../../api/keepalive.js';

// Polyfill indexedDB in jsdom environment if needed
import 'fake-indexeddb/auto';

describe('Document Management Lifecycle & Storage Operations', () => {
  const userId = 'usr_test_documents_123';

  it('creates and retrieves user documents', async () => {
    const docData = {
      user_id: userId,
      title: 'Passport Scan 2026',
      original_filename: 'passport.pdf',
      storage_path: `${userId}/doc_001.enc`,
      file_size: 245000,
      mime_type: 'application/pdf',
      sha256_hash: 'a1b2c3d4e5f6',
      encryption_iv: 'iv_base64_test',
      wrapped_dek: 'wrap_iv:wrapped_key_test',
      is_favorite: false,
      is_deleted: false,
      current_version: 1,
    };

    const created = await api.createDocument(docData);
    expect(created.id).toBeDefined();
    expect(created.title).toBe('Passport Scan 2026');

    const list = await api.getDocuments(userId);
    expect(list.some((d) => d.id === created.id)).toBe(true);
  });

  it('renames a document', async () => {
    const doc = await api.createDocument({
      user_id: userId,
      title: 'Old Title',
      original_filename: 'notes.txt',
      storage_path: `${userId}/notes.enc`,
      file_size: 1024,
      mime_type: 'text/plain',
      sha256_hash: 'notes_hash_123',
      encryption_iv: 'iv_123',
      wrapped_dek: 'dek_123',
      is_favorite: false,
      is_deleted: false,
      current_version: 1,
    });

    await api.updateDocument(doc.id, { title: 'Renamed Document Title' });
    const fetched = await api.getDocumentById(doc.id);
    expect(fetched?.title).toBe('Renamed Document Title');
  });

  it('soft-deletes to trash and restores documents', async () => {
    const doc = await api.createDocument({
      user_id: userId,
      title: 'Document to Trash',
      original_filename: 'draft.docx',
      storage_path: `${userId}/draft.enc`,
      file_size: 5000,
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sha256_hash: 'draft_hash_999',
      encryption_iv: 'iv_999',
      wrapped_dek: 'dek_999',
      is_favorite: false,
      is_deleted: false,
      current_version: 1,
    });

    // Soft delete
    await api.softDeleteDocument(doc.id);

    // Should not appear in active documents
    const activeDocs = await api.getDocuments(userId, false);
    expect(activeDocs.some((d) => d.id === doc.id)).toBe(false);

    // Must appear in trash / deleted documents
    const allDocs = await api.getDocuments(userId, true);
    const trashed = allDocs.find((d) => d.id === doc.id);
    expect(trashed?.is_deleted).toBe(true);
    expect(trashed?.deleted_at).toBeDefined();

    // Restore
    await api.restoreDocument(doc.id);
    const restoredDocs = await api.getDocuments(userId, false);
    expect(restoredDocs.some((d) => d.id === doc.id)).toBe(true);
  });

  it('uploads, downloads, and deletes encrypted objects in storage service', async () => {
    const testBytes = new TextEncoder().encode('Encrypted blob ciphertext simulation');
    const docId = 'storage_test_doc_01';

    // Upload
    const { storagePath, error: upErr } = await uploadEncryptedFile(userId, docId, testBytes.buffer);
    expect(upErr).toBeUndefined();
    expect(storagePath).toBe(`${userId}/${docId}.enc`);

    // Download
    const { data, error: dlErr } = await downloadEncryptedFile(storagePath);
    expect(dlErr).toBeUndefined();
    expect(data).toBeDefined();
    const downloadedStr = new TextDecoder().decode(data!);
    expect(downloadedStr).toBe('Encrypted blob ciphertext simulation');

    // Delete
    const { success, error: delErr } = await deleteEncryptedFile(storagePath);
    expect(success).toBe(true);
    expect(delErr).toBeUndefined();
  });

  it('detects duplicate files using SHA-256 fingerprinting', async () => {
    const content = new TextEncoder().encode('Identical Document Binary Content');
    const hash = await calculateSha256(content);

    // Save document with this hash
    await api.createDocument({
      user_id: userId,
      title: 'Original File',
      original_filename: 'original.pdf',
      storage_path: `${userId}/orig.enc`,
      file_size: content.byteLength,
      mime_type: 'application/pdf',
      sha256_hash: hash,
      encryption_iv: 'iv_dup',
      wrapped_dek: 'dek_dup',
      is_favorite: false,
      is_deleted: false,
      current_version: 1,
    });

    // Check duplicate
    const docs = await api.getDocuments(userId);
    const duplicate = docs.find((d) => d.sha256_hash === hash);
    expect(duplicate).toBeDefined();
    expect(duplicate?.original_filename).toBe('original.pdf');
  });

  it('supports creating folders inside folders (nested subfolders)', async () => {
    // 1. Create root folder
    const rootFolder = await api.createFolder({
      user_id: userId,
      name: 'Work',
      parent_id: null,
      color: '#00F5A0',
    });
    expect(rootFolder.id).toBeDefined();
    expect(rootFolder.parent_id).toBeNull();

    // 2. Create subfolder inside root folder (folder in folder)
    const subFolder = await api.createFolder({
      user_id: userId,
      name: 'Projects',
      parent_id: rootFolder.id,
      color: '#00D9F5',
    });
    expect(subFolder.id).toBeDefined();
    expect(subFolder.parent_id).toBe(rootFolder.id);

    // 3. Create subfolder inside subfolder (deep nesting: folder in folder in folder)
    const deepFolder = await api.createFolder({
      user_id: userId,
      name: '2026 Q1',
      parent_id: subFolder.id,
      color: '#38bdf8',
    });
    expect(deepFolder.id).toBeDefined();
    expect(deepFolder.parent_id).toBe(subFolder.id);

    // 4. Retrieve all folders for user
    const userFolders = await api.getFolders(userId);
    expect(userFolders.some((f) => f.id === rootFolder.id)).toBe(true);
    expect(userFolders.some((f) => f.id === subFolder.id)).toBe(true);
    expect(userFolders.some((f) => f.id === deepFolder.id)).toBe(true);

    // 5. Deleting root folder cascades cleanly to subfolders locally
    await api.deleteFolder(rootFolder.id);
    const remainingFolders = await api.getFolders(userId);
    expect(remainingFolders.some((f) => f.id === rootFolder.id)).toBe(false);
    expect(remainingFolders.some((f) => f.id === subFolder.id)).toBe(false);
    expect(remainingFolders.some((f) => f.id === deepFolder.id)).toBe(false);
  });

  it('accurately detects unreachable cloud health instead of reporting false connected state', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    try {
      const health = await checkCloudHealth(true);
      expect(health.success).toBe(false);
      expect(['unreachable', 'not_configured', 'error']).toContain(health.state);
      expect(health.message.length).toBeGreaterThan(10);
    } finally {
      globalThis.fetch = origFetch;
      resetCloudCooldown();
    }
  });

  it('exports and restores an encrypted .pvault backup preserving folders and ciphertext', async () => {
    const backupUser = 'usr_backup_test_999';
    const root = await api.createFolder({
      user_id: backupUser,
      name: 'Important Archive',
      parent_id: null,
      color: '#00F5A0',
    });
    const cipherBytes = new TextEncoder().encode('Ciphertext-AES-GCM-Payload');
    const up = await uploadEncryptedFile(backupUser, 'backup_doc_01', cipherBytes.buffer);
    const createdDoc = await api.createDocument({
      user_id: backupUser,
      title: 'Archive Certificate',
      original_filename: 'certificate.pdf',
      storage_path: up.storagePath,
      file_size: 2048,
      mime_type: 'application/pdf',
      folder_id: root.id,
      sha256_hash: 'hash_cert_01',
      encryption_iv: 'iv_cert_01',
      wrapped_dek: 'dek_cert_01',
      is_favorite: false,
      is_deleted: false,
      current_version: 1,
    });

    const exported = await exportEncryptedVaultBackup(backupUser);
    expect(exported.missingBlobs).toBe(0);
    expect(exported.payload.folders.some((f) => f.id === root.id)).toBe(true);
    expect(exported.payload.documents.some((d) => d.metadata.id === createdDoc.id)).toBe(true);

    // Purge original copy and restore into a fresh user locker
    await api.purgeDocument(createdDoc.id);
    await api.deleteFolder(root.id);

    const restoreUser = 'usr_restore_target_777';
    const restored = await importEncryptedVaultBackup(restoreUser, exported.serializedJson);
    expect(restored.foldersImported).toBe(1);
    expect(restored.documentsImported).toBe(1);
    expect(restored.blobsImported).toBe(1);

    const restoredFolders = await api.getFolders(restoreUser);
    const restoredDocs = await api.getDocuments(restoreUser);
    expect(restoredFolders.some((f) => f.name === 'Important Archive')).toBe(true);
    expect(restoredDocs.some((d) => d.title === 'Archive Certificate')).toBe(true);

    const dl = await downloadEncryptedFile(up.storagePath);
    expect(new TextDecoder().decode(dl.data!)).toBe('Ciphertext-AES-GCM-Payload');
    await deleteEncryptedFile(up.storagePath);
  });

  it('keepalive serverless handler reports health status cleanly', async () => {
    const origUrl = process.env.VITE_SUPABASE_URL;
    const origKey = process.env.VITE_SUPABASE_ANON_KEY;
    const origFetch = globalThis.fetch;

    try {
      process.env.VITE_SUPABASE_URL = 'https://example.supabase.co';
      process.env.VITE_SUPABASE_ANON_KEY = 'sb_publishable_test_key_1234567890123456';
      globalThis.fetch = async () => new Response('[]', { status: 200 });

      let statusCode = 0;
      let jsonBody: any = null;
      const mockRes = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(body: any) {
          jsonBody = body;
          return this;
        },
      };

      await keepaliveHandler({}, mockRes);
      expect(statusCode).toBe(200);
      expect(jsonBody.ok).toBe(true);
      expect(jsonBody.documentsStatus).toBe(200);
      expect(jsonBody.foldersStatus).toBe(200);
    } finally {
      process.env.VITE_SUPABASE_URL = origUrl;
      process.env.VITE_SUPABASE_ANON_KEY = origKey;
      globalThis.fetch = origFetch;
    }
  });

  it('preserves folders and documents synchronously across refresh and exposes new vault files to logged-in users', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    resetCloudCooldown();

    let uploaderFolderId: string | null = null;
    let uploaderDocId: string | null = null;

    try {
      const uploaderId = 'usr_uploader_alpha';
      const viewerId = 'usr_viewer_beta';

      const folder = await api.createFolder({
        user_id: uploaderId,
        name: 'Shared Vault Refresh Folder',
        parent_id: null,
        color: '#00F5A0',
      });
      uploaderFolderId = folder.id;

      const doc = await api.createDocument({
        user_id: uploaderId,
        title: 'Freshly Uploaded Receipt',
        original_filename: 'receipt-2026.pdf',
        storage_path: `${uploaderId}/receipt.enc`,
        file_size: 4096,
        mime_type: 'application/pdf',
        folder_id: folder.id,
        sha256_hash: 'sha_refresh_001',
        encryption_iv: 'iv_refresh_001',
        wrapped_dek: 'dek_refresh_001',
        is_favorite: false,
        is_deleted: false,
        current_version: 1,
      });
      uploaderDocId = doc.id;

      // Simulate snapshot persistence before page refresh
      saveVaultSnapshot([folder], [doc]);
      const hydrated = getCachedVaultSnapshot(viewerId, true);
      expect(hydrated.folders.some((f) => f.id === folder.id)).toBe(true);
      expect(hydrated.documents.some((d) => d.id === doc.id)).toBe(true);

      // Logged-in viewer on website with sharedVault=true sees files added by another session/uploader
      const sharedFolders = await api.getFolders(viewerId, true);
      const sharedDocs = await api.getDocuments(viewerId, false, true);
      expect(sharedFolders.some((f) => f.id === folder.id)).toBe(true);
      expect(sharedDocs.some((d) => d.id === doc.id)).toBe(true);
    } finally {
      if (uploaderDocId) await api.purgeDocument(uploaderDocId);
      if (uploaderFolderId) await api.deleteFolder(uploaderFolderId);
      saveVaultSnapshot([], []);
      globalThis.fetch = origFetch;
      resetCloudCooldown();
    }
  });

  it('recovers from 401 stale Supabase auth token and falls back to saved vault snapshot when offline', async () => {
    const origFetch = globalThis.fetch;
    resetCloudCooldown();

    const fallbackDoc = {
      id: 'doc_offline_snapshot_only_1',
      user_id: 'usr_snapshot_owner',
      title: 'Snapshot Protected Document',
      original_filename: 'protected.pdf',
      storage_path: 'usr_snapshot_owner/doc_offline_snapshot_only_1.enc',
      file_size: 2048,
      mime_type: 'application/pdf',
      folder_id: null,
      sha256_hash: 'sha_snap_1',
      encryption_iv: 'iv_snap_1',
      wrapped_dek: 'dek_snap_1',
      is_favorite: false,
      is_deleted: false,
      current_version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    try {
      // 1. Even if IDB has no entries and cloud is offline, snapshot protects files from vanishing
      localStorage.clear();
      saveVaultSnapshot([], [fallbackDoc]);
      globalThis.fetch = async () => {
        throw new TypeError('Failed to fetch');
      };
      const offlineDocs = await api.getDocuments('usr_fresh_device_login', false, true);
      expect(offlineDocs.some((d) => d.id === fallbackDoc.id)).toBe(true);

      // 2. Stale revoked/invalid Bearer token returning 401 triggers local token clear + anon retry
      localStorage.setItem(
        'sb-nkdhdhbvtvhodiddqmll-auth-token',
        JSON.stringify({
          access_token: 'revoked.stale.jwt',
          refresh_token: 'revoked_refresh',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          token_type: 'bearer',
          user: { id: '9fb3d8c6-106c-4f12-90b3-c8675890036c' },
        })
      );

      let restCalls = 0;
      globalThis.fetch = async (_input, init) => {
        restCalls++;
        const auth =
          init?.headers instanceof Headers
            ? init.headers.get('Authorization')
            : (init?.headers as Record<string, string> | undefined)?.['Authorization'] ||
              (init?.headers as Record<string, string> | undefined)?.['authorization'];
        if (auth === 'Bearer revoked.stale.jwt') {
          return new Response(JSON.stringify({ code: 'PGRST301', message: 'JWT expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([{ id: 'doc_1' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const health = await checkCloudHealth(true);
      expect(health.state).toBe('connected');
      expect(health.success).toBe(true);
      expect(restCalls).toBeGreaterThanOrEqual(1);
    } finally {
      localStorage.clear();
      globalThis.fetch = origFetch;
      resetCloudCooldown();
    }
  });
});

