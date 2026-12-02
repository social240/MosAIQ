/* Google tag — the part Google's snippet puts inline.
   ---------------------------------------------------------------------------
   Every page carries, right after <head>:

     <script src="assets/gtag-init.js"></script>
     <script async src="https://www.googletagmanager.com/gtm.js?id=GTM-NZ32BZJ4"></script>

   Google's own snippet has these lines in an inline <script>. The site's
   Content-Security-Policy refuses inline scripts, so they live in this file
   instead. It must load BEFORE the tag, and must not be async or deferred: the
   consent default below has to be in place before Google's script runs.

   The tag is in the page for everyone, because Google's "Test your website"
   and Tag Assistant look for it there. What keeps the cookie banner's promise
   is Consent Mode: until a visitor accepts analytics cookies, storage is
   "denied" and Google sets no cookies. It still receives cookieless pings (a
   page was viewed, with no identifier). Accepting, or changing the answer
   later, is passed on by cookieFireAnalytics / cookieStopAnalytics in
   assets/app.js.

   GTM-NZ32BZJ4 is the Google tag whose destination is the Analytics property
   G-38JTHH4TX4. Both IDs are public.
   --------------------------------------------------------------------------- */
(function () {
  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  window.gtag = gtag;

  // The visitor's earlier answer, if any (same key assets/app.js writes).
  var allowed = false;
  try { allowed = localStorage.getItem('rm_cookie_analytics') === '1'; } catch (e) {}

  // Advertising storage is never granted: the site asks about analytics only.
  gtag('consent', 'default', {
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
    analytics_storage: allowed ? 'granted' : 'denied'
  });

  // The address reported to Google, without anything private in it. After
  // checkout the home page carries ?session_id=<Stripe session>, and a reset
  // link carries a token; only campaign parameters are kept.
  var keep = [];
  try {
    new URLSearchParams(location.search).forEach(function (v, k) {
      if (/^utm_[a-z]+$/.test(k) || k === 'gclid' || k === 'gbraid' || k === 'wbraid') {
        keep.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
      }
    });
  } catch (e) {}
  gtag('set', 'page_location', location.origin + location.pathname + (keep.length ? '?' + keep.join('&') : ''));

  gtag('js', new Date());
})();
