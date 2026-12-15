// Runs before the app loads, so a dark theme is dark from the first frame instead of after the
// settings are read. applyTheme in src/app/services.ts keeps the remembered value up to date.
(function () {
  var root = document.documentElement;
  var dark = false;
  try {
    var theme = localStorage.getItem('noesis.earlyTheme');
    dark = theme === 'dark' || (theme !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch (e) {
    dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  if (dark) root.classList.add('dark');
  root.style.background = dark ? '#17171a' : '#fbfaf8';
})();
