// The printable work card page (/card): the print button. Kept out of the page because the CSP forbids inline scripts.
document.getElementById('print')?.addEventListener('click', () => window.print());
