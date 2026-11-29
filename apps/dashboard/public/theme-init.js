// Applies the saved theme before first paint, so a dark-mode user never sees a light flash. A separate file (not an
// inline script) so the server can send a strict Content-Security-Policy without 'unsafe-inline'.
try {
  var theme = localStorage.getItem('vgate.theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
} catch (e) {
  // storage blocked: the system preference decides
}
