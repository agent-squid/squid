document.addEventListener('click', event => {
  const link = event.target.closest?.('a[href]');
  if (event.defaultPrevented || !link || link.hasAttribute('download')) return;
  const href = link.getAttribute('href').trim();
  if (!href) return;
  if (href.startsWith('#')) {
    event.preventDefault();
    // Preserve native fragment behavior without adding an iframe history entry.
    const target = new URL(location.href);
    target.hash = href;
    location.replace(target.href);
    return;
  }

  let url;
  try { url = new URL(href, location.href); } catch { return; }
  if ((/^https?:|^\/\//i.test(href)) &&
      (url.origin !== location.origin || url.pathname !== '/localfile')) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return;
  }
  if (!/^(https?:|file:)$/i.test(url.protocol)) return;
  event.preventDefault();
  window.parent.postMessage({ type: 'squid-document-link', href }, location.origin);
});
