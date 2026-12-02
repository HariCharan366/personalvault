/**
 * Vercel Serverless Function & Daily Cron Endpoint (`/api/keepalive`)
 * Performs a lightweight read against Supabase PostgreSQL & Storage
 * so Free Tier projects stay active even when the web app isn't opened for weeks.
 */
export default async function handler(_req, res) {
  const rawUrl = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '').trim();
  const baseUrl = rawUrl.replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
  const anonKey = (process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '').trim();
  const bucket = (process.env.VITE_STORAGE_BUCKET || 'vault-documents').trim();

  if (!baseUrl || !anonKey) {
    res.status(503).json({
      ok: false,
      configured: false,
      message: 'Supabase environment variables are not set on Vercel.',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const headers = {
    apikey: anonKey,
    Authorization: `Bearer ${anonKey}`,
  };

  try {
    const [docsRes, foldersRes, bucketRes] = await Promise.all([
      fetch(`${baseUrl}/rest/v1/documents?select=id&limit=1`, { headers }),
      fetch(`${baseUrl}/rest/v1/folders?select=id&limit=1`, { headers }),
      fetch(`${baseUrl}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: '', limit: 1 }),
      }),
    ]);

    const ok = docsRes.ok && foldersRes.ok;
    res.status(ok ? 200 : 502).json({
      ok,
      configured: true,
      documentsStatus: docsRes.status,
      foldersStatus: foldersRes.status,
      storageStatus: bucketRes.status,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(502).json({
      ok: false,
      configured: true,
      error: err instanceof Error ? err.message : 'Failed to reach Supabase',
      timestamp: new Date().toISOString(),
    });
  }
}
