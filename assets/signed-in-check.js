/* Signed in? Then the landing page is not the place to start.
   ---------------------------------------------------------------------------
   Loaded in the <head> of index.html only, before anything is drawn.

   If this browser holds a Supabase session, the landing page is hidden while
   assets/app.js asks Supabase whether the session is still good
   (setupSignedInRedirect). If it is, the member goes straight to their home
   page; if not, the landing page is shown as usual. Visitors who were never
   signed in hold no session, so for them nothing changes and nothing waits.

   The page is shown again after three seconds whatever happens, so a slow or
   failed check can never leave a blank page. That timer is here rather than in
   CSS because index.html turns off all CSS animation for visitors who prefer
   reduced motion.
   --------------------------------------------------------------------------- */
(function () {
  try {
    // A link to a section of the page (#…) is a deliberate visit; leave it.
    if (location.hash) return;
    var held = false;
    for (var i = 0; i < localStorage.length; i++) {
      if (/^sb-[a-z0-9]+-auth-token$/.test(localStorage.key(i) || '')) { held = true; break; }
    }
    if (!held) return;
    var root = document.documentElement;
    root.classList.add('rmMaybeSignedIn');
    setTimeout(function () { root.classList.remove('rmMaybeSignedIn'); }, 3000);
  } catch (e) { /* storage blocked: behave as signed out */ }
})();
