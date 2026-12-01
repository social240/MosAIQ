// RavMizAI — submit-feedback
//
// Saves a member's feedback and passes a copy to GoHighLevel.
//
// The page sends only what the member typed and what only the browser knows
// (website version, device, page). This function:
//
//   1. works out who is calling from their session token;
//   2. calls submit_feedback() AS that member (sql/013_feedback.sql). The
//      database fills in email, name, phone, subscription status, the time and
//      the call or chat session, checks membership and the hourly limit, and
//      stores the row. Nothing about the member's identity is taken from the
//      request body, so it cannot be mistyped or forged;
//   3. posts the stored row to the GoHighLevel inbound webhook, with a link to
//      the screenshot if there is one;
//   4. records on the row whether that copy went through.
//
// Step 3 failing does not fail the member's submission: the feedback is
// already saved and shows in the admin dashboard, marked as not forwarded.
//
// The webhook address is a secret, not in the page or the repo: anyone who
// has it can post into the GoHighLevel workflow.
//
// POST { category, improve, expected?, screenshot_path?, website_version?,
//        device?, user_agent?, page?, session_id? }
//   -> 200 { ok: true, id, forwarded: boolean }
//   -> 400 / 401 / 403 / 429 { error }   (message is fit to show the member)
//
// Secrets:
//   GHL_FEEDBACK_WEBHOOK   the inbound webhook URL from GoHighLevel
//
// Deploy:
//   npx supabase functions deploy submit-feedback

import { createClient } from 'jsr:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUCKET = 'feedback-screenshots';
// How long the screenshot link sent to GoHighLevel keeps working. The file
// itself stays; the admin dashboard can always open it.
const SHOT_LINK_SECONDS = 30 * 24 * 60 * 60;
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

// submit_feedback() raises these with a message written for the member.
const STATUS_FOR: Record<string, number> = { '42501': 403, '22023': 400, '54000': 429, '23514': 400 };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !anonKey || !serviceKey) {
    console.error('missing env: SUPABASE_*');
    return json({ error: 'Your feedback could not be sent. Please try again.' }, 500);
  }

  // 1. Who is asking?
  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) return json({ error: 'Please sign in to send feedback.' }, 401);
  const asCaller = createClient(url, anonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data: who, error: whoErr } = await asCaller.auth.getUser();
  const user = who?.user;
  if (whoErr || !user) return json({ error: 'Your session has expired. Please sign in again.' }, 401);

  let body: any = {};
  try { body = await req.json(); } catch { /* validated by the database */ }

  // 2. Store it, as the member. The database does the checking.
  const { data: id, error: saveErr } = await asCaller.rpc('submit_feedback', {
    p_category: str(body.category, 80),
    p_improve: typeof body.improve === 'string' ? body.improve.slice(0, 4000) : null,
    p_expected: typeof body.expected === 'string' ? body.expected.slice(0, 4000) : null,
    p_screenshot_path: str(body.screenshot_path, 300),
    p_website_version: str(body.website_version, 80),
    p_device: str(body.device, 200),
    p_user_agent: str(body.user_agent, 500),
    p_page: str(body.page, 200),
    p_session_id: typeof body.session_id === 'string' && UUID.test(body.session_id) ? body.session_id : null,
  });
  if (saveErr || !id) {
    const status = STATUS_FOR[saveErr?.code ?? ''];
    if (status) {
      // A category outside the list trips the table's own check (23514),
      // whose message is not written for a person.
      const msg = saveErr!.code === '23514' ? 'Please choose a category from the list.' : saveErr!.message;
      return json({ error: msg }, status);
    }
    console.error('submit_feedback failed:', saveErr?.code, saveErr?.message);
    return json({ error: 'Your feedback could not be sent. Please try again.' }, 500);
  }

  // 3. A copy to GoHighLevel. From here on the member's part is done; nothing
  //    below can turn their submission into an error.
  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
  let forwarded = false;
  let forwardError: string | null = null;
  const hook = Deno.env.get('GHL_FEEDBACK_WEBHOOK') ?? '';
  try {
    if (!hook) throw new Error('GHL_FEEDBACK_WEBHOOK is not set');

    const { data: row, error: readErr } = await admin.from('feedback').select('*').eq('id', id).maybeSingle();
    if (readErr || !row) throw new Error('could not read the saved row: ' + (readErr?.message ?? 'not found'));

    let screenshotUrl: string | null = null;
    if (row.screenshot_path) {
      const { data: signed, error: signErr } = await admin.storage.from(BUCKET)
        .createSignedUrl(row.screenshot_path, SHOT_LINK_SECONDS);
      if (signErr) console.warn('screenshot link not made:', signErr.message);
      screenshotUrl = signed?.signedUrl ?? null;
    }

    const [firstName, ...rest] = String(row.name ?? '').trim().split(/\s+/).filter(Boolean);
    // Flat keys, so each one can be mapped to a field in the GoHighLevel
    // workflow without digging into nested objects.
    const payload = {
      source: 'RavMizAI feedback form',
      feedback_id: row.id,
      // captured automatically
      email: row.email ?? '',
      name: row.name ?? '',
      first_name: firstName ?? '',
      last_name: rest.join(' '),
      phone: row.phone ?? '',
      subscription_status: row.subscription_status ?? 'none',
      is_member: row.is_member ? 'yes' : 'no',
      timestamp: row.created_at,
      website_version: row.website_version ?? '',
      device_browser: row.device ?? '',
      user_agent: row.user_agent ?? '',
      page: row.page ?? '',
      delphi_session_id: row.delphi_session_id ?? '',
      delphi_session_kind: row.delphi_session_kind ?? '',
      // typed by the member
      category: row.category,
      what_should_be_improved: row.improve,
      what_would_you_expect_instead: row.expected ?? '',
      screenshot_url: screenshotUrl ?? '',
    };

    const res = await fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error('GoHighLevel answered HTTP ' + res.status);
    forwarded = true;
  } catch (e) {
    // A network error can quote the address it was calling. That address is a
    // secret and this text is stored and shown in the dashboard, so take it out.
    let msg = String((e as Error)?.message ?? e);
    if (hook) msg = msg.split(hook).join('[webhook]');
    forwardError = msg.replace(/https?:\/\/\S+/g, '[address]').slice(0, 300);
    console.error('feedback', id, 'not forwarded:', forwardError);
  }

  // 4. Note the outcome on the row, for the admin dashboard.
  const { error: markErr } = await admin.from('feedback')
    .update(forwarded ? { forwarded_at: new Date().toISOString(), forward_error: null } : { forward_error: forwardError })
    .eq('id', id);
  if (markErr) console.warn('could not mark the forward outcome:', markErr.message);

  return json({ ok: true, id, forwarded });
});
