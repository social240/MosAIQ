// RavMizAI — authentication
//
// Talks to Supabase Auth when assets/supabase-config.js is filled in, and
// falls back to the original LocalStorage prototype when it is not, so the
// package still demos with no backend.
//
// Supabase owns the credentials: it hashes passwords (bcrypt), issues and
// refreshes JWT sessions, and sends the email confirmation. Nothing in this
// file ever stores or compares a password itself.

(function () {
  const cfg = window.RM_SUPABASE || {};
  const LIVE = Boolean(cfg.url && cfg.anonKey && window.supabase);

  // The site root, taken from where this script was loaded (…/assets/auth.js)
  // rather than from the page URL, so a redirect target is right from any page
  // depth and under Netlify's pretty URLs (/login, /trial/free-trial).
  const SITE_ROOT = (() => {
    try { return new URL('../', document.currentScript.src).href; }
    catch (e) { return location.origin + '/'; }
  })();
  const siteUrl = (path) => new URL(path, SITE_ROOT).href;

  // Google's own sign-in button (Google Identity Services) is used only where
  // Google allows it: the OAuth client lists the address as an authorised
  // JavaScript origin, and Google refuses to draw the button anywhere else
  // (local testing, deploy previews), so those keep the redirect flow. The
  // client ID is public by design; it appears in every Google sign-in URL.
  // This client lives in RavMizAI's own Google Cloud project ("ravmizai"), so
  // Google's screen can carry RavMizAI's verified name and logo. Supabase's
  // Google provider lists it after the older client, which still serves the
  // redirect flow (the first ID there is the one used for redirects).
  const GOOGLE_CLIENT_ID = cfg.googleClientId
    || '128669733011-dn2mr29uc922q6amppod6u9hdgf2opri.apps.googleusercontent.com';
  const GOOGLE_BUTTON_ORIGINS = ['https://ravmizai.com', 'https://www.ravmizai.com'];

  let sb = null;
  if (LIVE) {
    sb = window.supabase.createClient(cfg.url, cfg.anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    });
  }

  // --- shared helpers ------------------------------------------------------

  // Supabase surfaces real auth failures with messages that are fine to show,
  // but we normalise the common ones. Log-in and password reset answer the
  // same for every address; only sign-up says an email already has an account.
  function friendly(err) {
    const m = String(err?.message || err || '').toLowerCase();
    if (m.includes('invalid login credentials')) return 'Email or password is incorrect.';
    if (m.includes('email not confirmed')) return 'Please verify your email before signing in.';
    if (m.includes('user already registered') || m.includes('already been registered'))
      return 'This email already has an account. Please sign in, or use a different email.';
    // Supabase answers a mistyped code and an old one with the same message.
    if (m.includes('token has expired or is invalid'))
      return 'That code is not correct or has expired. Check the newest email, or request a new code below.';
    if (m.includes('token has expired') || m.includes('expired'))
      return 'That code has expired. Request a new one below.';
    if (m.includes('invalid') && m.includes('token')) return 'That code is not correct.';
    if (m.includes('rate limit') || m.includes('too many'))
      return 'Too many attempts. Please wait a moment and try again.';
    // The mail service (Supabase's send-email hook) failed or timed out.
    if (m.includes('error sending') || m.includes('hook'))
      return 'We could not send the email just now. Please try again in a few minutes.';
    if (m.includes('password')) return 'Password must be at least 10 characters.';
    if (m.includes('failed to fetch') || m.includes('networkerror'))
      return 'Could not reach the server. Check your connection and try again.';
    return err?.message || 'Something went wrong. Please try again.';
  }

  // Email signups store first_name / last_name. Google sends given_name /
  // family_name, or only full_name / name, so fall back through those.
  function namesFrom(meta) {
    const m = meta || {};
    const full = String(m.full_name || m.name || '').trim();
    const sp = full.indexOf(' ');
    const first = String(m.first_name || m.given_name || (sp > 0 ? full.slice(0, sp) : full)).trim();
    const last = String(m.last_name || m.family_name || (sp > 0 ? full.slice(sp + 1) : '')).trim();
    return { first, last };
  }

  // One-time value tying Google's ID token to this page. Google embeds the
  // SHA-256 of `raw` in the token, and Supabase checks it against `raw`, so a
  // token obtained elsewhere cannot be replayed here.
  async function googleNonce() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const raw = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
    const hashed = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    return { raw, hashed };
  }

  // Password policy, enforced client-side for fast feedback. Supabase enforces
  // its own minimum server-side; set the project minimum to 10 to match.
  function passwordProblem(pw) {
    if (!pw || pw.length < 10) return 'Password must be at least 10 characters.';
    if (!/[a-z]/.test(pw)) return 'Password must include a lowercase letter.';
    if (!/[A-Z]/.test(pw)) return 'Password must include an uppercase letter.';
    if (!/[0-9]/.test(pw)) return 'Password must include a number.';
    if (!/[^A-Za-z0-9]/.test(pw)) return 'Password must include a special character.';
    return null;
  }

  // --- LocalStorage fallback (original prototype behaviour) ----------------

  const proto = {
    read() { try { return JSON.parse(localStorage.getItem('rm_user') || 'null'); } catch (e) { return null; } },
    write(u) { localStorage.setItem('rm_user', JSON.stringify(u)); },

    async signUp({ first, last, email, password }) {
      proto.write({
        first, last, email, password,
        verified: false, member: false, createdAt: Date.now()
      });
      localStorage.setItem('rm_verify_code', '111111');
      localStorage.setItem('rm_verify_email', email);
      return { needsVerification: true };
    },

    async signIn({ email, password }) {
      const u = proto.read();
      if (!u || String(u.email).toLowerCase() !== String(email).toLowerCase() || u.password !== password) {
        throw new Error('Invalid login credentials');
      }
      if (!u.verified) {
        localStorage.setItem('rm_verify_email', u.email);
        return { needsVerification: true };
      }
      return { needsVerification: false };
    },

    async verify({ code }) {
      if (code !== localStorage.getItem('rm_verify_code')) {
        throw new Error('Invalid token: that code is not correct. For this prototype, use 111111.');
      }
      const u = proto.read();
      if (u) { u.verified = true; proto.write(u); }
      return true;
    },

    async resend() { localStorage.setItem('rm_verify_code', '111111'); return true; },
    async signOut() { localStorage.removeItem('rm_user'); return true; },

    // Offline there is no Stripe: report what the prototype user record says.
    async syncMembership() {
      const u = proto.read();
      const live = Boolean(u?.member) && !(u?.trialEnds && Date.now() > u.trialEnds);
      return { ok: true, status: live ? 'active' : 'none', is_member: live, next_charge: null, card: null, invoices: [] };
    },

    async deleteAccount(confirmEmail) {
      const u = proto.read();
      if (!u || String(confirmEmail || '').trim().toLowerCase() !== String(u.email || '').toLowerCase()) {
        throw new Error('Type the email address of this account to confirm.');
      }
      localStorage.removeItem('rm_user');
      return true;
    },

    // There is no Google round trip without a backend to come back to.
    async signInWithGoogle() {
      throw new Error('Google sign-in needs the live backend.');
    },
    async signInWithGoogleIdToken() {
      throw new Error('Google sign-in needs the live backend.');
    },

    // Offline mirror of activateTrial(): grants the 7-day trial locally so the
    // funnel still demos without a backend. No money is involved either way.
    async activateTrial() {
      const u = proto.read() || {};
      if (u.trialUsed) throw new Error('You have already used your free trial.');
      const ends = Date.now() + 7 * 24 * 60 * 60 * 1000;
      Object.assign(u, { member: true, trialUsed: true, trialStart: Date.now(), trialEnds: ends, minutes: 60, chats: 120 });
      proto.write(u);
      return { ok: true, trial_ends: new Date(ends).toISOString() };
    },

    // Offline stand-ins: no email is sent, but the prototype password changes
    // so the flow can still be walked through.
    async requestPasswordReset() { return true; },
    async updatePassword(password) {
      const u = proto.read();
      if (!u) throw new Error('No account found on this device.');
      u.password = password; proto.write(u);
      return true;
    },

    // Offline stand-in: there is no hosted portal without a backend.
    async billingPortal() {
      throw new Error('Billing management needs the live backend.');
    },

    // Offline stand-in for Stripe Checkout. There is no hosted page to send
    // anyone to, so grant the demo trial and stay on the site.
    async startCheckout() {
      await proto.activateTrial();
      return null;   // null means "no redirect; already handled"
    },

    // Offline mirror of the live check. `member` is set by the prototype
    // payment step, so the trial funnel still demos end to end.
    async isSubscribed() {
      const u = proto.read();
      if (!u || !u.verified) return false;
      if (u.trialEnds && Date.now() > u.trialEnds) return false;
      return Boolean(u.member);
    },
    // The admin dashboard reads real accounts, so there is nothing to mirror
    // offline. It stays shut rather than showing invented rows.
    async isAdmin() { return false; },
    async adminSummary() { return null; },
    async adminSignups() { return null; },
    async adminTrials() { return null; },
    // Feedback is stored with the member's account, so it needs the live site.
    async submitFeedback() { throw new Error('Feedback needs the live site.'); },
    async adminFeedback() { return null; },
    async feedbackScreenshotUrl() { return null; },
    async profile() {
      const u = proto.read();
      return u ? { first_name: u.first, last_name: u.last, is_member: Boolean(u.member) } : null;
    },
    // Offline mirror of the wallet read.
    async wallet() {
      const u = proto.read();
      if (!u) return null;
      return { seconds_balance: (u.minutes ?? 0) * 60, minutes_balance: u.minutes ?? 0, chats_balance: u.chats ?? 0 };
    },
    // No ledger table offline; an empty list is honest here.
    async ledger() { return []; },
    async currentUser() {
      const u = proto.read();
      return u && u.verified ? { email: u.email, firstName: u.first, lastName: u.last } : null;
    }
  };

  // --- Supabase implementation --------------------------------------------

  // POSTs to one of our Edge Functions as the signed-in member and returns
  // { status, body }, so the caller can tell a refusal from a failure.
  async function fnPost(name, payload) {
    const { data: sess } = await sb.auth.getSession();
    const token = sess?.session?.access_token;
    if (!token) throw new Error('Your session has expired. Please sign in again.');
    const res = await fetch(cfg.url.replace(/\/+$/, '') + '/functions/v1/' + name, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'apikey': cfg.anonKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload || {})
    });
    let body = null;
    try { body = await res.json(); } catch (e) { /* non-JSON error page */ }
    return { status: res.status, body: body || {} };
  }

  const live = {
    async signUp({ first, last, email, password }) {
      const { data, error } = await sb.auth.signUp({
        email,
        password,
        options: {
          // Read by the handle_new_user() trigger to populate public.profiles.
          data: { first_name: first, last_name: last },
          emailRedirectTo: new URL('verify.html', location.href).href
        }
      });
      if (error) throw error;

      // For an address that already has a confirmed account, Supabase answers
      // 200 with identities === [] and sends no email. Say so here, instead of
      // sending the visitor to a code page whose code never arrives. (Asked
      // for on 2026-11-25. This tells the visitor the address has an account,
      // which the page used to hide; Supabase's own answer shows it anyway.)
      if (data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        const taken = new Error('User already registered');
        taken.code = 'user_already_exists';
        throw taken;
      }

      localStorage.setItem('rm_verify_email', email);

      // With "Confirm email" on, Supabase returns a user with no session until
      // the code is entered.
      return { needsVerification: !data?.session };
    },

    async signIn({ email, password }) {
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      if (error) {
        // An unconfirmed account should be routed to verification, not shown
        // a dead end.
        if (String(error.message || '').toLowerCase().includes('email not confirmed')) {
          localStorage.setItem('rm_verify_email', email);
          return { needsVerification: true };
        }
        throw error;
      }
      return { needsVerification: !data?.session };
    },

    // Supabase sends a 6-digit OTP for signup confirmation; verifyOtp exchanges
    // it for a real session.
    async verify({ code, email }) {
      const target = email || localStorage.getItem('rm_verify_email');
      if (!target) throw new Error('We lost track of your email. Please sign in again.');
      const { data, error } = await sb.auth.verifyOtp({
        email: target, token: code, type: 'email'
      });
      if (error) throw error;
      if (!data?.session) throw new Error('Verification did not return a session. Please sign in.');
      return true;
    },

    async resend({ email } = {}) {
      const target = email || localStorage.getItem('rm_verify_email');
      if (!target) throw new Error('We lost track of your email. Please sign up again.');
      const { error } = await sb.auth.resend({
        type: 'signup',
        email: target,
        options: { emailRedirectTo: new URL('verify.html', location.href).href }
      });
      if (error) throw error;
      return true;
    },

    // Supabase is asked to end the session, but a sign-out must never hang on
    // it: that call has been seen to stall, and while it waits the device stays
    // signed in (the 15-minute sign-out would sit there doing nothing). After
    // four seconds the session is forgotten here regardless. If the server
    // never heard, its copy simply expires; this device no longer holds it.
    async signOut() {
      try {
        await Promise.race([sb.auth.signOut(), new Promise(r => setTimeout(r, 4000))]);
      } catch (e) { /* forgotten below either way */ }
      try {
        for (const k of Object.keys(localStorage)) {
          if (/^sb-[a-z0-9]+-auth-token/.test(k)) localStorage.removeItem(k);
        }
      } catch (e) {}
      localStorage.removeItem('rm_user');
      localStorage.removeItem('rm_last_active');
      return true;
    },

    // Google sign-in through Supabase. The browser leaves for Google and comes
    // back to `next` with the session in the URL, which the client on that page
    // picks up (detectSessionInUrl). A first Google sign-in creates the account,
    // and the handle_new_user trigger provisions its profile and wallet.
    async signInWithGoogle({ next = 'app/home.html' } = {}) {
      // With the provider switched off in Supabase, the authorize endpoint
      // answers with a bare JSON error page; say so here instead.
      if (!(await live.providerEnabled('google'))) {
        throw new Error('Google sign-in is not available yet. Please continue with email.');
      }
      const { data, error } = await sb.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: siteUrl(next),
          // Let people pick the account rather than reusing whichever one the
          // browser last signed in with -- matters on shared devices.
          queryParams: { prompt: 'select_account' }
        }
      });
      if (error) throw error;
      return data;   // the browser is already on its way to Google
    },

    // Google's own button hands the page an ID token directly; Supabase checks
    // it (audience = our client ID, nonce) and starts the session. Google never
    // sends the visitor to the Supabase project, so its screen names this site
    // rather than <project>.supabase.co. First sign-in creates the account, and
    // handle_new_user provisions the profile and wallet as for the redirect flow.
    async signInWithGoogleIdToken({ token, nonce }) {
      const { data, error } = await sb.auth.signInWithIdToken({ provider: 'google', token, nonce });
      if (error) throw error;
      if (!data?.session) throw new Error('Google sign-in did not return a session.');
      return data;
    },

    // Whether an external provider is switched on for this project. Reads the
    // public auth settings; if they cannot be read, lets Supabase decide.
    //
    // Given 2.5 seconds at most. This call sometimes fails or never answers,
    // and Google's sign-in button used to wait on it: when it hung, the button
    // never appeared and members were left with the redirect route, whose
    // Google screen names the Supabase project instead of RavMizAI.
    async providerEnabled(name) {
      try {
        const res = await fetch(cfg.url.replace(/\/+$/, '') + '/auth/v1/settings', {
          headers: { apikey: cfg.anonKey },
          signal: AbortSignal.timeout(2500)
        });
        if (!res.ok) return true;
        const s = await res.json();
        return Boolean(s && s.external && s.external[name]);
      } catch (e) {
        return true;
      }
    },

    async currentUser() {
      let { data } = await sb.auth.getSession();
      let s = data?.session;

      // getSession() returns the stored session without contacting the server,
      // and an access token lives about an hour. Once it has expired this comes
      // back null even though the refresh token is still good — which looked
      // like being signed out on every page change. Refresh before giving up.
      if (!s?.user) {
        const { data: refreshed, error } = await sb.auth.refreshSession();
        if (error || !refreshed?.session?.user) return null;
        s = refreshed.session;
      } else if (s.expires_at && s.expires_at * 1000 < Date.now() + 60000) {
        // Expires within the minute: renew now so the page does not fall over
        // mid-navigation.
        const { data: refreshed } = await sb.auth.refreshSession();
        if (refreshed?.session?.user) s = refreshed.session;
      }

      const names = namesFrom(s.user.user_metadata);
      return {
        id: s.user.id,
        email: s.user.email,
        firstName: names.first || 'Member',
        lastName: names.last,
        // Changes at every sign-in and not at a token refresh; the idle
        // sign-out uses it to tell a new session from a continued one.
        lastSignIn: s.user.last_sign_in_at || ''
      };
    },

    // Profile row, for the member pages. Returns null rather than throwing so a
    // transient read failure never blocks rendering.
    async profile() {
      const { data: sess } = await sb.auth.getSession();
      const uid = sess?.session?.user?.id;
      if (!uid) return null;
      const { data, error } = await sb
        .from('profiles')
        .select('first_name,last_name,call_me,is_member,subscribed_at,subscribed_until,subscription_note,card_brand,card_last4,subscription_status')
        .eq('id', uid)
        .maybeSingle();
      if (error) { console.warn('[RavMizAI] profile read failed:', error.message); return null; }
      return data;
    },

    // The member's real voice and chat balances. RLS limits the row to the
    // caller, so no user id has to be passed or trusted from the page.
    // Returns null on failure so a transient read never blanks the card with
    // a misleading zero.
    async wallet() {
      const { data: sess } = await sb.auth.getSession();
      const uid = sess?.session?.user?.id;
      if (!uid) return null;
      const { data, error } = await sb
        .from('wallets')
        .select('seconds_balance,minutes_balance,chats_balance,updated_at')
        .eq('user_id', uid)
        .maybeSingle();
      if (error) { console.warn('[RavMizAI] wallet read failed:', error.message); return null; }
      return data;
    },

    // Recent wallet movements, newest first. RLS limits the rows to the
    // caller. Returns null on failure so the page can say so instead of
    // showing an empty list that reads as "nothing ever happened".
    async ledger(limit = 6) {
      const { data: sess } = await sb.auth.getSession();
      const uid = sess?.session?.user?.id;
      if (!uid) return null;
      const { data, error } = await sb
        .from('wallet_ledger')
        .select('kind,seconds,minutes,chats,description,created_at')
        .eq('user_id', uid)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) { console.warn('[RavMizAI] ledger read failed:', error.message); return null; }
      return data || [];
    },

    // Starts Stripe Checkout and returns the hosted URL to redirect to.
    // Price and trial length are set server-side, so nothing here can change
    // what the visitor is charged.
    async startCheckout() {
      const { data: sess } = await sb.auth.getSession();
      const token = sess?.session?.access_token;
      if (!token) throw new Error('Your session has expired. Please sign in again.');

      const res = await fetch(cfg.url.replace(/\/+$/, '') + '/functions/v1/create-checkout', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'apikey': cfg.anonKey,
          'Content-Type': 'application/json'
        },
        body: '{}'
      });

      let body = null;
      try { body = await res.json(); } catch (e) { /* non-JSON error page */ }

      if (res.status === 404) {
        throw new Error('Billing is not available yet. Please contact support.');
      }
      if (!res.ok || !body?.ok || !body?.url) {
        throw new Error(body?.message || body?.error || 'Could not start checkout. Please try again.');
      }
      return body.url;
    },

    // Asks the server to read this member's subscription from Stripe and apply
    // it, so the app never waits on (or misses) Stripe's webhook. Used on the
    // return from checkout, with the session id, and by the Billing page.
    async syncMembership(sessionId) {
      const { data: sess } = await sb.auth.getSession();
      const token = sess?.session?.access_token;
      if (!token) throw new Error('Your session has expired. Please sign in again.');
      const res = await fetch(cfg.url.replace(/\/+$/, '') + '/functions/v1/sync-membership', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'apikey': cfg.anonKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(sessionId ? { session_id: sessionId } : {})
      });
      let body = null;
      try { body = await res.json(); } catch (e) { /* non-JSON error page */ }
      if (!res.ok || !body?.ok) throw new Error(body?.error || 'Could not check your membership. Please refresh.');
      return body;
    },

    // The Delphi call or chat embed. The server (delphi-embed) gives the
    // channel only to a signed-in member, within the optional daily cap, and
    // its refusals ('membership_required', 'daily_limit') come back as
    // { status, body } for the page to explain.
    async delphiEmbed(kind) {
      return fnPost('delphi-embed', { action: 'open', kind });
    },

    // A check-in from an open call or chat page, about once a minute. This is
    // what the daily cap counts.
    async delphiPing(sessionId) {
      return fnPost('delphi-embed', { action: 'ping', session_id: sessionId });
    },

    // Closes the account. The server cancels any Stripe subscription first and
    // deletes the account (and its data) only if that worked. The member must
    // type their own email address; the server checks it against the session.
    async deleteAccount(confirmEmail) {
      const { data: sess } = await sb.auth.getSession();
      const token = sess?.session?.access_token;
      if (!token) throw new Error('Your session has expired. Please sign in again.');

      const res = await fetch(cfg.url.replace(/\/+$/, '') + '/functions/v1/delete-account', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'apikey': cfg.anonKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ confirm: String(confirmEmail || '').trim() })
      });
      let body = null;
      try { body = await res.json(); } catch (e) { /* non-JSON error page */ }
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error || 'The account could not be deleted. Please try again.');
      }
      // The account no longer exists, so only the local session is left to end.
      try { await sb.auth.signOut({ scope: 'local' }); } catch (e) { /* already gone */ }
      localStorage.removeItem('rm_user');
      return true;
    },

    // Sends a password-reset email. The caller always reports success, whether
    // or not the address is registered -- otherwise this page becomes a way to
    // discover which emails have accounts.
    async requestPasswordReset(email) {
      const { error } = await sb.auth.resetPasswordForEmail(email, {
        redirectTo: new URL('reset-password.html', location.href).href
      });
      if (error && !/not found|invalid/i.test(error.message || '')) throw error;
      return true;
    },

    // Sets the new password. Only works while the recovery link's session is
    // active, which Supabase establishes from the token in the URL.
    async updatePassword(password) {
      const { data: sess } = await sb.auth.getSession();
      if (!sess?.session) {
        throw new Error('This reset link has expired. Please request a new one.');
      }
      const { error } = await sb.auth.updateUser({ password });
      if (error) throw error;
      return true;
    },

    // Opens Stripe's Billing Portal, where a member can change their card,
    // view invoices and cancel. Returns the hosted URL to redirect to.
    async billingPortal() {
      const { data: sess } = await sb.auth.getSession();
      const token = sess?.session?.access_token;
      if (!token) throw new Error('Your session has expired. Please sign in again.');

      const res = await fetch(cfg.url.replace(/\/+$/, '') + '/functions/v1/billing-portal', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'apikey': cfg.anonKey,
          'Content-Type': 'application/json'
        },
        body: '{}'
      });

      let body = null;
      try { body = await res.json(); } catch (e) { /* non-JSON error page */ }

      if (res.status === 404) {
        throw new Error('Billing management is not available yet. Please contact support.');
      }
      if (!res.ok || !body?.ok || !body?.url) {
        throw new Error(body?.message || body?.error || 'Could not open billing. Please try again.');
      }
      return body.url;
    },

    // Activates the one-time 7-day trial through the activate-trial Edge
    // Function. The browser cannot write membership itself (RLS blocks it), so
    // the grant happens server-side with the service-role key.
    async activateTrial() {
      const { data: sess } = await sb.auth.getSession();
      const token = sess?.session?.access_token;
      if (!token) throw new Error('Your session has expired. Please sign in again.');

      const res = await fetch(cfg.url.replace(/\/+$/, '') + '/functions/v1/activate-trial', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'apikey': cfg.anonKey,
          'Content-Type': 'application/json'
        },
        body: '{}'
      });

      let body = null;
      try { body = await res.json(); } catch (e) { /* non-JSON error page */ }

      if (!res.ok || !body?.ok) {
        // 404 means the function was never deployed; say so plainly rather
        // than showing a generic failure.
        if (res.status === 404) {
          throw new Error('Trial activation is not available yet. Please contact support.');
        }
        throw new Error(body?.message || 'Could not activate the trial. Please try again.');
      }
      return body;
    },

    // Membership check, used to gate Call / Text.
    //
    // Asks the database function so the rule has one definition. Falls back to
    // reading the profile row if the function is missing (002 not yet run).
    //
    // Returns false when the answer cannot be determined: an unreachable
    // backend must not hand out access.
    async isSubscribed() {
      const { data: sess } = await sb.auth.getSession();
      if (!sess?.session) return false;
      const { data, error } = await sb.rpc('is_subscribed');
      if (!error) return data === true;
      console.warn('[RavMizAI] is_subscribed() unavailable, reading profile:', error.message);
      const p = await live.profile();
      if (!p) return false;
      const until = p.subscribed_until ? new Date(p.subscribed_until) : null;
      return Boolean(p.is_member) && (!until || until > new Date());
    },

    // ----- admin dashboard -------------------------------------------------
    // Each of these calls a SECURITY DEFINER function that checks is_admin()
    // in the database. The check is not here: a browser check is a courtesy to
    // the person looking at the page, not a control. A non-admin calling these
    // directly gets 42501 from Postgres.
    //
    // null means "could not tell" (signed out, offline, denied). The page
    // shows the staff-only notice rather than an empty dashboard, so a network
    // failure never reads as "nobody has signed up".
    async isAdmin() {
      const { data: sess } = await sb.auth.getSession();
      if (!sess?.session) return false;
      const { data, error } = await sb.rpc('is_admin');
      if (error) {
        console.warn('[RavMizAI] is_admin() unavailable:', error.message);
        return false;
      }
      return data === true;
    },

    async adminSummary() {
      const { data, error } = await sb.rpc('admin_get_summary');
      if (error) { console.warn('[RavMizAI] admin_get_summary:', error.message); return null; }
      return Array.isArray(data) ? (data[0] ?? null) : (data ?? null);
    },

    async adminSignups(stage, limit = 200) {
      const { data, error } = await sb.rpc('admin_get_signups', {
        p_stage: stage || null, p_limit: limit, p_offset: 0,
      });
      if (error) { console.warn('[RavMizAI] admin_get_signups:', error.message); return null; }
      return data || [];
    },

    async adminTrials() {
      const { data, error } = await sb.rpc('admin_get_trials');
      if (error) { console.warn('[RavMizAI] admin_get_trials:', error.message); return null; }
      return data || [];
    },

    // ----- feedback ----------------------------------------------------------
    // The member types four things; who they are is filled in by the database
    // from the session (sql/013_feedback.sql), so none of it is sent from here.
    //
    // Throws with a message fit to show the member.
    async submitFeedback({ category, improve, expected, file, websiteVersion, device, userAgent, page, sessionId }) {
      const { data: sess } = await sb.auth.getSession();
      const uid = sess?.session?.user?.id;
      if (!uid) throw new Error('Your session has expired. Please sign in again.');

      // The screenshot goes up first, into the member's own folder of a
      // private bucket; only its path is stored with the feedback.
      let path = null;
      if (file) {
        const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' })[file.type];
        if (!ext) throw new Error('The screenshot must be a PNG, JPG, WebP or GIF image.');
        if (file.size > 5 * 1024 * 1024) throw new Error('The screenshot is larger than 5 MB. Please attach a smaller one.');
        const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
        path = uid + '/' + id + '.' + ext;
        const up = await sb.storage.from('feedback-screenshots').upload(path, file, { contentType: file.type, upsert: false });
        if (up.error) {
          console.warn('[RavMizAI] screenshot upload:', up.error.message);
          throw new Error('The screenshot could not be uploaded. Remove it and send again, or try a smaller image.');
        }
      }

      // Through the submit-feedback function rather than straight to the
      // database: it stores the message as this member and passes a copy to
      // GoHighLevel. The webhook address lives there, never in the page.
      const r = await fnPost('submit-feedback', {
        category,
        improve,
        expected: expected || null,
        screenshot_path: path,
        website_version: websiteVersion || null,
        device: device || null,
        user_agent: userAgent || null,
        page: page || null,
        session_id: sessionId || null,
      });
      if (!r.body?.ok) {
        console.warn('[RavMizAI] submit-feedback:', r.status, r.body?.error);
        // 4xx messages are written for the member (not a member, too many
        // in an hour, a missing answer). Anything else gets a plain one.
        const own = r.status >= 400 && r.status < 500 && r.status !== 404 && r.body?.error;
        throw new Error(own ? r.body.error : 'Your feedback could not be sent. Please try again.');
      }
      return r.body.id;
    },

    async adminFeedback(limit = 100) {
      const { data, error } = await sb.rpc('admin_get_feedback', { p_limit: limit, p_offset: 0 });
      if (error) { console.warn('[RavMizAI] admin_get_feedback:', error.message); return null; }
      return data || [];
    },

    // A short-lived link to one screenshot. Storage lets only admins read.
    async feedbackScreenshotUrl(path) {
      const { data, error } = await sb.storage.from('feedback-screenshots').createSignedUrl(path, 300);
      if (error) { console.warn('[RavMizAI] screenshot link:', error.message); return null; }
      return data?.signedUrl || null;
    }
  };

  // Data left by the LocalStorage prototype must not outlive it. Once a real
  // backend is configured, an old `rm_user` makes the public pages believe
  // someone is signed in while the member pages (which ask Supabase) send them
  // to the login screen — the two disagree and the visitor looks logged out on
  // every page change. Clear it unless a real session exists.
  if (LIVE) {
    (async () => {
      try {
        const { data } = await sb.auth.getSession();
        if (data?.session?.user) return;              // genuine session, leave it
        const { data: r } = await sb.auth.refreshSession();
        if (r?.session?.user) return;                 // recoverable, leave it
        if (localStorage.getItem('rm_user')) {
          console.warn('[RavMizAI] clearing stale prototype session data.');
          ['rm_user', 'rm_verify_code', 'rm_verify_email', 'rm_next_after_verify']
            .forEach(k => localStorage.removeItem(k));
        }
      } catch (e) { /* storage unavailable; nothing to clean */ }
    })();
  }

  const impl = LIVE ? live : proto;

  window.RMAuth = {
    isLive: LIVE,
    passwordProblem,
    friendly,
    signUp: impl.signUp,
    signIn: impl.signIn,
    verify: impl.verify,
    resend: impl.resend,
    signOut: impl.signOut,
    signInWithGoogle: impl.signInWithGoogle,
    signInWithGoogleIdToken: impl.signInWithGoogleIdToken,
    providerEnabled: impl.providerEnabled || (async () => false),
    googleNonce,
    // Empty where Google's own button cannot be used; see GOOGLE_BUTTON_ORIGINS.
    googleClientId: LIVE && GOOGLE_BUTTON_ORIGINS.includes(location.origin) ? GOOGLE_CLIENT_ID : '',
    currentUser: impl.currentUser,
    profile: impl.profile || (async () => null),
    wallet: impl.wallet || (async () => null),
    ledger: impl.ledger || (async () => []),
    isSubscribed: impl.isSubscribed,
    isAdmin: impl.isAdmin || (async () => false),
    adminSummary: impl.adminSummary || (async () => null),
    adminSignups: impl.adminSignups || (async () => null),
    adminTrials: impl.adminTrials || (async () => null),
    submitFeedback: impl.submitFeedback,
    adminFeedback: impl.adminFeedback || (async () => null),
    feedbackScreenshotUrl: impl.feedbackScreenshotUrl || (async () => null),
    startCheckout: impl.startCheckout,
    billingPortal: impl.billingPortal,
    requestPasswordReset: impl.requestPasswordReset,
    updatePassword: impl.updatePassword,
    deleteAccount: impl.deleteAccount,
    syncMembership: impl.syncMembership,
    activateTrial: impl.activateTrial,
    // The offline prototype has no server, so no embed to hand out.
    delphiEmbed: impl.delphiEmbed || (async () => ({ status: 0, body: { error: 'The conversation needs the live site.' } })),
    delphiPing: impl.delphiPing || (async () => null),

    // Gate for Call / Text. Sends a non-subscriber to the subscription page
    // instead of letting them through. Returns true when access is allowed.
    async requireSubscription(redirect = 'subscribe.html') {
      if (await impl.isSubscribed()) return true;
      location.href = redirect;
      return false;
    },

    // The pages read the signed-in user from currentUser(), so under live auth
    // no copy of it is kept: the old `rm_user` mirror held the name and email in
    // plain text for no reader that needed it. Copies left by earlier visits are
    // removed here, on every member page load. The offline prototype keeps its
    // record, since LocalStorage is that mode's only store.
    async syncLegacyUser() {
      const u = await impl.currentUser();
      if (LIVE) {
        try { localStorage.removeItem('rm_user'); } catch (e) { /* storage unavailable */ }
        return u;
      }
      if (!u) return null;
      const prev = (() => { try { return JSON.parse(localStorage.getItem('rm_user') || '{}'); } catch (e) { return {}; } })();
      localStorage.setItem('rm_user', JSON.stringify(Object.assign({}, prev, {
        first: u.firstName, last: u.lastName, email: u.email, verified: true
      })));
      return u;
    }
  };
})();
