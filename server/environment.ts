import type { UploadEnvironment } from './http';
export async function getUploadEnvironment(): Promise<UploadEnvironment> {
  try {
    const moduleName = 'cloudflare:workers';
    const cloudflare = await import(/* webpackIgnore: true */ moduleName);
    if (cloudflare?.env) return cloudflare.env as UploadEnvironment;
  } catch { /* Node / Vercel uses server environment variables. */ }
  return (typeof process !== 'undefined' ? process.env : {}) as UploadEnvironment;
}
