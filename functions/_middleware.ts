/**
 * Cloudflare Pages middleware: the same 3D-viewer sign-in gate as the Worker
 * (worker/auth.ts), for when the site is deployed as a Pages project, which runs
 * this file instead of worker/index.ts. Set VIEWER_PASSWORD and RESEND_API_KEY as encrypted variables.
 */
import { gate, type AuthEnv } from '../worker/auth';

export const onRequest: PagesFunction<AuthEnv> = async ({ request, env, next }) => gate(request, env, () => next());
