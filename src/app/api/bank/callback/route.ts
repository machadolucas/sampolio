/**
 * Enable Banking — OAuth/SCA callback (the only new HTTP route).
 *
 * The bank redirects the browser here after SCA: `?code=&state=` (or `?error=`).
 * We require an authenticated Sampolio session (the same hostname is used
 * throughout so the session cookie is present), match the single-use `state`
 * for this user as CSRF protection, exchange the code for a session, map
 * accounts, and run the initial backfill (`BACKFILL_DAYS`, ~24 months) — then
 * redirect to settings.
 */

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { auth } from '@/lib/auth';
import { completeConnection } from '@/lib/bank/connect';
import { redactBankError } from '@/lib/bank/client';
import { psuContextFrom } from '@/lib/bank/psu-context';
import { bankCallbackError } from '@/lib/bank/connection-feedback';

/**
 * The canonical external origin to build redirects against. Behind Caddy /
 * Cloudflare the raw `request.url` is the internal bind address (127.0.0.1:3999),
 * which isn't reachable by the user's browser — so prefer AUTH_URL (the app's
 * public URL), then the forwarded host, then the raw request as a last resort.
 */
function externalBase(request: NextRequest): string {
  const fromEnv = process.env.AUTH_URL?.trim().replace(/\/$/, '');
  if (fromEnv) return fromEnv;
  const proto = request.headers.get('x-forwarded-proto') ?? 'https';
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  return host ? `${proto}://${host}` : request.nextUrl.origin;
}

function redirect(request: NextRequest, path: string): NextResponse {
  return NextResponse.redirect(new URL(path, externalBase(request)));
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    // Not authenticated on this device — bounce to sign-in, then they can retry.
    return redirect(request, '/auth/signin?callbackUrl=%2Fsettings%3Ftab%3Dbanking');
  }

  const params = request.nextUrl.searchParams;
  const bankError = params.get('error');
  if (bankError) {
    return redirect(request, `/settings?tab=banking&bankError=${bankCallbackError(bankError)}`);
  }

  const code = params.get('code');
  const state = params.get('state');
  if (!code || !state) {
    return redirect(request, '/settings?tab=banking&bankError=missing_params');
  }

  const { psuIp, psuUserAgent } = psuContextFrom(request.headers);

  try {
    const result = await completeConnection(session.user.id, code, state, { psuIp, psuUserAgent });
    if (!result) {
      // Missing, superseded or disconnected while the provider was replying.
      return redirect(request, '/settings?tab=banking&bankError=invalid_state');
    }
    const issue = result.syncIssue ? `&bankSync=${result.syncIssue}` : '';
    return redirect(
      request,
      `/settings?tab=banking&bankConnected=${encodeURIComponent(result.connection.aspspName)}${issue}`
    );
  } catch (err) {
    console.error('[bank] callback failed:', redactBankError(err));
    return redirect(request, '/settings?tab=banking&bankError=connect_failed');
  }
}
