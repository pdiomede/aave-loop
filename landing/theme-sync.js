/**
 * The landing pages' theme, kept to a choice made while they were away. The
 * inline script reads the saved choice once, as the page loads; a page brought
 * back by Back from the browser's cache is not loaded again, so a theme
 * switched in the docs or the app in the meantime was not shown. Another tab's
 * choice arrives the same way, by `storage`.
 *
 * A file rather than more inline script: nginx admits inline scripts by their
 * hash, and editing one blocks it until the policy is updated. It works through
 * the page's own button, which draws the icon and saves the choice: pressed
 * only when the saved choice differs from what is shown, so it saves the same
 * choice again.
 */
(function () {
  function saved() {
    try {
      return localStorage.getItem('ethroundtrip-theme') || localStorage.getItem('myaave-theme');
    } catch (e) {
      return null;
    }
  }
  function sync() {
    var choice = saved();
    if (choice !== 'dark' && choice !== 'light') return;
    if (document.documentElement.dataset.theme === choice) return;
    var button = document.getElementById('theme-toggle');
    if (button) button.click();
  }
  window.addEventListener('pageshow', function (e) {
    if (e.persisted) sync();
  });
  window.addEventListener('storage', function (e) {
    if (e.key === 'ethroundtrip-theme') sync();
  });
})();
