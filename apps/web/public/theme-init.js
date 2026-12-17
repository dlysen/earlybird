/* Runs before paint (a file, because the CSP blocks inline scripts): saved theme + colour pack, no flash. */
(function () {
  try {
    var d = document.documentElement;
    var m = localStorage.getItem('lh-theme') || 'dark';
    var a = localStorage.getItem('lh-accent') || 'teal';
    if (m === 'dark' || (m === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches)) d.classList.add('dark');
    d.setAttribute('data-accent', a);
  } catch (e) {
    document.documentElement.classList.add('dark');
  }
})();
