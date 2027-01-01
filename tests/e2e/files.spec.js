const { test, expect } = require('@playwright/test');

test.use({ serviceWorkers: 'block' });

async function mockApp(page) {
  await page.route('**/health', r => r.fulfill({ json: { status: 'ok', backends: {} } }));
  await page.route('**/config/agents', r => r.fulfill({ json: [] }));
  await page.route('**/history**', r => r.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/queue', r => r.fulfill({ json: [] }));
  await page.route('**/processes', r => r.fulfill({ json: [] }));
  await page.route('**/topics', r => r.fulfill({ json: [] }));
  await page.route('**/topics/**', r => r.fulfill({ json: {} }));
}

async function mockFavorites(page, roots) {
  const favorites = roots.map(path => ({ path, is_dir: true }));
  await page.route('**/localfile/favorites', route => {
    if (route.request().method() === 'PUT') {
      const { path, favorite } = route.request().postDataJSON();
      const index = favorites.findIndex(entry => entry.path === path);
      if (favorite && index < 0) favorites.push({ path, is_dir: path.endsWith('/src') });
      if (!favorite && index >= 0) favorites.splice(index, 1);
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { favorites } });
  });
}

test('mobile PDF shows painted pages without a browser Open prompt', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApp(page);
  const stream = '1 0 0 rg 0 0 100 100 re f';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 12 /Kids [' + Array.from({ length: 12 }, (_, i) => (i + 3) + ' 0 R').join(' ') + '] >>',
    ...Array(12).fill('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >> /Contents 15 0 R >>'),
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((obj, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  pdf += `xref\n0 16\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 16 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF`;
  await page.route('**/localfile?*', r => r.fulfill({ contentType: 'application/pdf', body: pdf }));
  await page.goto('/');
  await page.evaluate(() => window.openFileViewer('/tmp/report.pdf'));
  const canvas = page.locator('#file-modal-body [data-page="1"] canvas');
  await expect(canvas).toBeVisible();
  await expect.poll(() => canvas.evaluate(c => [...c.getContext('2d').getImageData(20, 20, 1, 1).data])).toEqual([255, 0, 0, 255]);
  await expect(page.locator('#file-modal-body iframe')).toHaveCount(0);
  const first = await canvas.elementHandle();
  const last = page.locator('#file-modal-body [data-page="12"]');
  await last.scrollIntoViewIfNeeded();
  await expect(last.locator('canvas')).toBeVisible();
  await expect(canvas).toHaveCount(0);
  expect(await first.evaluate(c => c.width)).toBe(0);
  await page.locator('#file-modal-body [data-page="1"]').scrollIntoViewIfNeeded();
  await expect(canvas).toBeVisible();
});

test('mobile PDF keeps other pages readable after a page failure', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApp(page);
  await page.route('**/vendor/pdf.min.mjs', route => route.fulfill({
    contentType: 'text/javascript',
    body: `
      export const GlobalWorkerOptions = {};
      export function getDocument() {
        return { destroy: async () => {}, promise: Promise.resolve({
          numPages: 2,
          async getPage(n) {
            if (n === 1) throw new Error('Bad page');
            return {
              getViewport: () => ({ width: 100, height: 100 }),
              render: () => ({ promise: Promise.resolve(), cancel() {} }),
              cleanup() {},
            };
          },
        }) };
      }`,
  }));
  await page.route('**/localfile?*', r => r.fulfill({ contentType: 'application/pdf', body: '%PDF' }));
  await page.goto('/');
  await page.evaluate(() => window.openFileViewer('/tmp/report.pdf'));
  const failedPage = page.getByRole('group', { name: 'Page 1 of 2' });
  await expect(failedPage).toContainText('Could not preview page 1');
  await expect(failedPage.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'report.pdf');
  await expect(page.locator('.fv-pdf-page').last().locator('canvas')).toBeVisible();
});

test('oversized mobile PDF offers download before reading the body', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApp(page);
  await page.goto('/');
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = (url, options) => String(url).startsWith('/localfile?')
      ? Promise.resolve(new Response(new ReadableStream({
          cancel() { window.pdfCancelled = true; },
        }), { headers: { 'content-type': 'application/pdf', 'content-length': '67108865' } }))
      : original(url, options);
    window.openFileViewer('/tmp/large.pdf');
  });
  await expect(page.locator('#file-modal-body')).toContainText('too large to preview');
  await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.pdfCancelled)).toBe(true);
});

test('PDF preview reuses the paired response and releases it on close', async ({ page }) => {
  await mockApp(page);
  await page.addInitScript(() => Object.defineProperty(navigator, 'pdfViewerEnabled', { value: true }));
  const requests = [];
  await page.route('**/localfile?*', route => {
    requests.push(route.request().resourceType());
    return route.fulfill({ contentType: 'application/pdf', body: '%PDF-1.4\n%%EOF' });
  });
  await page.goto('/');
  await page.evaluate(() => window.openFileViewer('/tmp/report.pdf'));
  const frame = page.locator('#file-modal-body iframe.fv-web-preview');
  await expect(frame).toHaveAttribute('src', /^blob:/);
  const url = await frame.getAttribute('src');
  expect(await page.evaluate(async url => (await fetch(url)).text(), url)).toBe('%PDF-1.4\n%%EOF');
  expect(requests).toEqual(['fetch']);
  await page.keyboard.press('Escape');
  await expect(frame).toHaveCount(0);
  expect(await page.evaluate(url => fetch(url).then(() => true, () => false), url)).toBe(false);
});

test('long favorite paths scroll within a directory-height row', async ({ page }) => {
  await mockApp(page);
  await page.setViewportSize({ width: 390, height: 720 });
  const longPath = '/tmp/' + 'long-folder-name/'.repeat(12) + 'project';
  await mockFavorites(page, [longPath]);
  await page.route(url => url.pathname === '/localfile', route => route.fulfill({
    json: {
      type: 'directory',
      path: longPath,
      entries: [{ name: 'README.md', path: longPath + '/README.md', is_dir: false, size: 12, mtime: 1 }],
    },
  }));

  await page.goto('/');
  await page.locator('#hamburger-btn').click();
  await page.locator('#hamburger-menu').getByRole('button', { name: 'Files' }).click();
  const path = page.getByRole('link', { name: longPath }).locator('.fv-dir-name');
  await expect(path).toBeVisible();
  const favoriteHeight = await path.evaluate(name => {
    name.scrollLeft = name.scrollWidth;
    if (name.scrollLeft <= 0) throw new Error('Favorite path did not scroll');
    return name.closest('.fv-dir-entry').getBoundingClientRect().height;
  });

  await page.getByRole('link', { name: longPath }).click();
  const fileRow = page.getByRole('link', { name: 'README.md' }).locator('..');
  await expect(fileRow).toBeVisible();
  const directoryHeight = await fileRow.evaluate(row => row.getBoundingClientRect().height);
  expect(favoriteHeight).toBeCloseTo(directoryHeight);
});

test('Files menu opens favorites and browses into files', async ({ page }) => {
  await mockApp(page);
  await mockFavorites(page, ['/tmp/work/project', '/tmp/notes']);
  await page.route(url => url.pathname === '/localfile', route => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path');
    if (path === '/tmp/work/project') {
      return route.fulfill({
        contentType: 'application/json',
        json: {
          type: 'directory',
          path,
          entries: [
            { name: 'src', path: '/tmp/work/project/src', is_dir: true, size: null, mtime: 1 },
            { name: 'README.md', path: '/tmp/work/project/README.md', is_dir: false, size: 12, mtime: 1 },
          ],
        },
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/markdown',
      body: '# Project\n\nEditable file',
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();

  await expect(page.locator('#file-modal-box')).toBeVisible();
  await expect(page.locator('#file-modal-breadcrumb')).toHaveText('Favorite Files');
  await expect(page.getByRole('button', { name: 'Back' })).toBeDisabled();
  await expect(page.locator('#file-modal-body')).toContainText('/tmp/work/project');

  let releaseFavorites;
  const pendingFavorites = new Promise(resolve => { releaseFavorites = resolve; });
  await page.route('**/localfile/favorites', async route => {
    await pendingFavorites;
    await route.fallback();
  }, { times: 1 });
  await page.getByRole('link', { name: '/tmp/work/project' }).click();
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('tmp/work/project');
  await expect(page.getByRole('link', { name: 'README.md' })).toBeVisible();
  await expect(page.locator('.fv-folder-star')).toBeHidden();
  releaseFavorites();
  await expect(page.locator('.fv-folder-star')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.fv-folder-star')).toHaveText('★');
  await expect(page.getByRole('button', { name: 'Back' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Edit file' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Edit history' })).toBeHidden();

  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.locator('#file-modal-breadcrumb')).toHaveText('Favorite Files');
  await expect(page.locator('#file-modal-body')).toContainText('/tmp/notes');

  await page.getByRole('button', { name: 'Forward' }).click();
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('tmp/work/project');
  await expect(page.getByRole('link', { name: 'README.md' })).toBeVisible();

  await page.getByRole('link', { name: 'README.md' }).click();
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('README.md');
  await expect(page.locator('#file-modal-body')).toContainText('Editable file');
  await expect(page.getByRole('button', { name: 'Edit file' })).toBeVisible();

  await page.getByRole('button', { name: 'Back' }).click();
  await page.locator('.nav-tab[data-view="chat"]').click();
  await page.evaluate(() => { void openFileViewer('/tmp/chat-note.md'); });
  await expect(page.locator('#file-modal #file-modal-breadcrumb')).toContainText('chat-note.md');
  await expect(page.locator('#file-modal').getByRole('button', { name: 'Back' })).toBeDisabled();
  await page.locator('#file-modal').getByRole('button', { name: 'Close' }).click();

  await page.locator('.nav-tab[data-view="files"]').click();
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('tmp/work/project');
  await expect(page.getByRole('button', { name: 'Back' })).toBeEnabled();
  await page.getByRole('button', { name: 'Forward' }).click();
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('README.md');

  await page.getByRole('button', { name: 'Favorite Files' }).click();
  await expect(page.locator('#file-modal-breadcrumb')).toHaveText('Favorite Files');
  await expect(page.getByRole('button', { name: 'Favorite Files' })).toBeDisabled();
  await expect(page.getByRole('link', { name: '/tmp/work/project' })).toBeVisible();
  await expect(page.getByRole('link', { name: '/tmp/notes' })).toBeVisible();

  await expect(page.locator('#file-modal-header .fv-nav-btns button').first()).toHaveAccessibleName('Favorite Files');
  await page.getByRole('link', { name: '/tmp/work/project' }).click();
  await expect(page.locator('.fv-favorite-star')).toHaveCount(0);
  await expect(page.locator('.fv-favorites-nav .material-symbols-outlined')).toHaveText('home');
  const removeFolder = page.getByRole('button', { name: 'Remove folder from favorites' });
  await expect(removeFolder).toBeEnabled();
  await page.route('**/localfile/favorites', route => route.fulfill({
    status: 500, json: { error: 'Favorite update failed' },
  }), { times: 1 });
  await removeFolder.click();
  await expect(page.getByText('Favorite update failed')).toBeVisible();
  await removeFolder.click();
  await page.getByRole('button', { name: 'Add folder to favorites' }).click();
  await expect(page.getByText('Favorite update failed')).toBeHidden();
  await expect(page.locator('.fv-folder-star')).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Actions for README.md' }).click();
  await page.getByRole('button', { name: 'Add to favorites' }).click();
  await expect(page.getByRole('button', { name: 'Remove from favorites' })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Actions for src' }).click();
  await page.getByRole('button', { name: 'Add to context' }).click();
  const folder = '/tmp/work/project/src';
  await page.route('**/localfile/check-paths', route => route.fulfill({
    json: { paths: [{ path: folder, exists: true, is_file: false, is_dir: true }] },
  }));
  expect(await page.evaluate(async path => {
    const files = getAttachedFiles();
    const availability = await checkAttachedFiles(undefined, files);
    return getAttachmentsForSend(_currentContextTarget(), files, availability).some(file => file.path === path);
  }, folder)).toBe(true);
  await expect(page.getByRole('button', { name: 'Remove from context' })).toBeVisible();
  await page.getByRole('button', { name: 'Add to favorites' }).click();
  await expect(page.getByRole('button', { name: 'Remove from favorites' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.fv-starred-folder')).toHaveText('src/');
  await page.getByRole('button', { name: 'Favorite Files' }).click();
  const removeFile = page.getByRole('button', { name: 'Remove /tmp/work/project/README.md from favorites' });
  await removeFile.click();
  await expect(removeFile).toHaveCount(0);
  await expect(page.getByRole('link', { name: '/tmp/work/project/src' })).toBeVisible();
  await page.reload();
  await page.locator('.nav-tab[data-view="files"]').click();
  await expect(page.getByRole('link', { name: '/tmp/work/project/src' })).toBeVisible();
  await expect(page.getByRole('link', { name: '/tmp/work/project/README.md' })).toHaveCount(0);

  const stars = page.locator('.fv-favorite-star');
  while (await stars.count()) {
    const count = await stars.count();
    await stars.first().click();
    await expect(stars).toHaveCount(count - 1);
  }
  await page.reload();
  await page.locator('.nav-tab[data-view="files"]').click();
  await expect(page.getByText('No favorites yet')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Browse file roots' })).toHaveCount(0);
});

test('Files menu uploads, creates, and renames entries', async ({ page }) => {
  await mockApp(page);
  const calls = [];
  const entries = [
    { name: 'src', path: '/tmp/work/project/src', is_dir: true, size: null, mtime: 1 },
    { name: 'README.md', path: '/tmp/work/project/README.md', is_dir: false, size: 12, mtime: 1 },
  ];
  await mockFavorites(page, ['/tmp/work/project']);
  await page.route(url => url.pathname.startsWith('/localfile') && url.pathname !== '/localfile/favorites', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === '/localfile/create-folder') {
      const body = req.postDataJSON();
      calls.push({ endpoint: 'create-folder', body });
      const path = `${body.parent}/${body.name}`;
      entries.push({ name: body.name, path, is_dir: true, size: null, mtime: 2 });
      return route.fulfill({ json: { ok: true, path } });
    }
    if (url.pathname === '/localfile/upload') {
      const parent = url.searchParams.get('parent');
      const name = url.searchParams.get('name');
      calls.push({ endpoint: 'upload', parent, name, body: req.postData() });
      const path = `${parent}/${name}`;
      entries.push({ name, path, is_dir: false, size: req.postData()?.length || 0, mtime: 2 });
      return route.fulfill({ json: { ok: true, path } });
    }
    if (url.pathname === '/localfile/create-file') {
      const body = req.postDataJSON();
      calls.push({ endpoint: 'create-file', body });
      const path = `${body.parent}/${body.name}`;
      entries.push({ name: body.name, path, is_dir: false, size: 0, mtime: 3 });
      return route.fulfill({ json: { ok: true, path } });
    }
    if (url.pathname === '/localfile/rename') {
      const body = req.postDataJSON();
      calls.push({ endpoint: 'rename', body });
      const entry = entries.find(e => e.path === body.path);
      const path = body.to_path || `${body.path.split('/').slice(0, -1).join('/')}/${body.name}`;
      const name = path.split('/').pop();
      if (entry) {
        entry.name = name;
        entry.path = path;
      }
      return route.fulfill({ json: { ok: true, path } });
    }
    const path = url.searchParams.get('path');
    if (path === '/tmp/work/project') {
      return route.fulfill({
        contentType: 'application/json',
        json: { type: 'directory', path, entries: entries.filter(e => e.path.split('/').slice(0, -1).join('/') === path) },
      });
    }
    if (path === '/tmp/work/project/src' || path === '/tmp/work/project/lib') {
      return route.fulfill({
        contentType: 'application/json',
        json: { type: 'directory', path, entries: entries.filter(e => e.path.split('/').slice(0, -1).join('/') === path) },
      });
    }
    return route.fulfill({ status: 200, contentType: 'text/plain', body: '' });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work/project' }).click();

  await page.locator('#file-modal-body').dispatchEvent('drop', {
    dataTransfer: await page.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['uploaded body'], 'upload.txt', { type: 'text/plain' }));
      return dt;
    }),
  });
  await expect(page.getByRole('link', { name: 'upload.txt' })).toBeVisible();

  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload file' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: 'picked.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('picked body'),
  });
  await expect(page.getByRole('link', { name: 'picked.txt' })).toBeVisible();

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Android' });
    window.showOpenFilePicker = async ({ multiple }) => {
      if (!multiple) throw new Error('Expected a multiple-file picker');
      return [
        { getFile: async () => new File(['certificate fixture'], 'certificate.pem') },
        { getFile: async () => new File(['document fixture'], 'document.pdf') },
      ];
    };
  });
  await page.getByRole('button', { name: 'Upload file' }).click();
  await expect(page.getByRole('link', { name: 'certificate.pem' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'document.pdf' })).toBeVisible();

  await page.getByRole('button', { name: 'Add folder' }).click();
  await expect(page.locator('.fv-path-modal')).toBeVisible();
  await expect(page.locator('.fv-path-modal')).toContainText('New folder');
  await page.getByLabel('Destination path').fill('lib');
  await page.locator('.fv-path-modal').getByRole('button', { name: 'Create' }).click();
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('lib');

  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('link', { name: 'lib/' })).toBeVisible();

  await page.getByRole('button', { name: 'Create file' }).click();
  await expect(page.locator('.fv-path-modal')).toBeVisible();
  await expect(page.locator('.fv-path-modal')).toContainText('New file');
  await page.getByLabel('Destination path').fill('notes.txt');
  await page.locator('.fv-path-modal').getByRole('button', { name: 'Create' }).click();
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('notes.txt');

  await page.getByRole('button', { name: 'Back' }).click();
  await page.getByRole('button', { name: 'Actions for README.md' }).click();
  await page.locator('.fv-dir-action-menu:popover-open').getByRole('button', { name: 'Rename', exact: true }).click();
  await expect(page.locator('.fv-path-modal')).toBeVisible();
  await expect(page.locator('.fv-path-modal')).toContainText('Rename or move');
  await expect(page.getByLabel('Destination path')).toHaveValue('/tmp/work/project/README.md');
  await page.getByLabel('Destination path').fill('/tmp/work/project/GUIDE.md');
  await page.locator('.fv-path-modal').getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByRole('link', { name: 'GUIDE.md' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'README.md' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Actions for GUIDE.md' }).click();
  await page.locator('.fv-dir-action-menu:popover-open').getByRole('button', { name: 'Rename', exact: true }).click();
  await page.getByLabel('Destination path').fill('/tmp/work/project/src/GUIDE.md');
  await page.locator('.fv-path-modal').getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByRole('link', { name: 'GUIDE.md' })).toHaveCount(0);
  await page.getByRole('link', { name: 'src/' }).click();
  await expect(page.getByRole('link', { name: 'GUIDE.md' })).toBeVisible();

  expect(calls).toEqual([
    { endpoint: 'upload', parent: '/tmp/work/project', name: 'upload.txt', body: 'uploaded body' },
    { endpoint: 'upload', parent: '/tmp/work/project', name: 'picked.txt', body: 'picked body' },
    { endpoint: 'upload', parent: '/tmp/work/project', name: 'certificate.pem', body: 'certificate fixture' },
    { endpoint: 'upload', parent: '/tmp/work/project', name: 'document.pdf', body: 'document fixture' },
    { endpoint: 'create-folder', body: { parent: '/tmp/work/project', name: 'lib' } },
    { endpoint: 'create-file', body: { parent: '/tmp/work/project', name: 'notes.txt' } },
    { endpoint: 'rename', body: { path: '/tmp/work/project/README.md', to_path: '/tmp/work/project/GUIDE.md' } },
    { endpoint: 'rename', body: { path: '/tmp/work/project/GUIDE.md', to_path: '/tmp/work/project/src/GUIDE.md' } },
  ]);
});

test('Files menu deletes files from rows and the open file view', async ({ page }) => {
  await mockApp(page);
  const calls = [];
  const entries = [
    { name: 'README.md', path: '/tmp/work/project/README.md', is_dir: false, size: 12, mtime: 1 },
    { name: 'notes.txt', path: '/tmp/work/project/notes.txt', is_dir: false, size: 5, mtime: 1 },
    { name: 'src', path: '/tmp/work/project/src', is_dir: true, size: null, mtime: 1 },
  ];
  await mockFavorites(page, ['/tmp/work/project']);
  await page.route(url => url.pathname.startsWith('/localfile') && url.pathname !== '/localfile/favorites', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === '/localfile/delete') {
      const body = req.postDataJSON();
      calls.push({ endpoint: 'delete', body });
      const idx = entries.findIndex(e => e.path === body.path);
      if (idx >= 0) entries.splice(idx, 1);
      return route.fulfill({ json: { ok: true, path: body.path } });
    }
    const path = url.searchParams.get('path');
    if (path === '/tmp/work/project') {
      return route.fulfill({
        contentType: 'application/json',
        json: { type: 'directory', path, entries },
      });
    }
    if (path === '/tmp/work/project/src') {
      return route.fulfill({
        contentType: 'application/json',
        json: { type: 'directory', path, entries: [] },
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: path?.endsWith('README.md') ? 'readme body' : 'notes',
    });
  });

  await page.goto('/');
  await page.evaluate(() => {
    setAttachedFiles([
      { path: '/tmp/work/project/notes.txt', name: 'notes.txt' },
    ]);
  });
  expect(await page.evaluate(() => getAttachedFiles().map(file => file.path))).toEqual(['/tmp/work/project/notes.txt']);
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work/project' }).click();

  await expect(page.getByRole('button', { name: 'Delete src' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Actions for notes.txt' }).click();
  await page.locator('.fv-dir-action-menu:popover-open').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.locator('.fv-path-modal')).toContainText("Delete notes.txt? This can't be undone.");
  await page.locator('.fv-path-modal').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('link', { name: 'notes.txt' })).toHaveCount(0);
  const attachedAfterDelete = await page.evaluate(() => getAttachedFiles());
  expect(attachedAfterDelete).toEqual([]);

  await page.getByRole('link', { name: 'README.md' }).click();
  await expect(page.locator('#file-modal-body')).toContainText('readme body');
  await expect(page.getByRole('button', { name: 'Delete file' })).toBeVisible();

  await page.getByRole('button', { name: 'Delete file' }).click();
  await expect(page.locator('.fv-path-modal')).toContainText("Delete README.md? This can't be undone.");
  await page.locator('.fv-path-modal').getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('tmp/work/project');
  await expect(page.getByRole('link', { name: 'README.md' })).toHaveCount(0);

  expect(calls).toEqual([
    { endpoint: 'delete', body: { path: '/tmp/work/project/notes.txt' } },
    { endpoint: 'delete', body: { path: '/tmp/work/project/README.md' } },
  ]);
});

test('mobile file browser header icons match compact editor action sizing', async ({ page }) => {
  await mockApp(page);
  await page.setViewportSize({ width: 390, height: 720 });
  await mockFavorites(page, ['/tmp/work/project']);
  await page.route(url => url.pathname === '/localfile', route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === '/tmp/work/project') {
      return route.fulfill({
        contentType: 'application/json',
        json: {
          type: 'directory',
          path,
          entries: [
            { name: 'README.md', path: '/tmp/work/project/README.md', is_dir: false, size: 12, mtime: 1 },
          ],
        },
      });
    }
    return route.fulfill({ status: 200, contentType: 'text/plain', body: 'hello' });
  });

  await page.goto('/');
  await page.locator('#hamburger-btn').click();
  await page.locator('#hamburger-menu').getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work/project' }).click();

  const sizes = await page.evaluate(() => {
    const sizeFor = label => {
      const btn = document.querySelector(`#file-modal-header [aria-label="${label}"]`);
      const icon = btn?.querySelector('.material-symbols-outlined');
      const btnStyle = getComputedStyle(btn);
      const iconStyle = getComputedStyle(icon);
      return { width: btnStyle.width, height: btnStyle.height, fontSize: iconStyle.fontSize };
    };
    return {
      create: sizeFor('Create file'),
      upload: sizeFor('Upload file'),
      save: sizeFor('Save'),
      favorites: sizeFor('Favorite Files'),
    };
  });
  expect(sizes.create).toEqual({ width: '30px', height: '30px', fontSize: '20px' });
  expect(sizes.upload).toEqual(sizes.create);
  expect(sizes.save).toEqual(sizes.create);
  expect(sizes.favorites).toEqual(sizes.create);
});

test('upload picker uses Favorites for home and attaches favorite files directly', async ({ page }) => {
  await mockApp(page);
  await page.route('**/localfile/favorites', r => r.fulfill({ json: { favorites: [
    { path: '/tmp/work', is_dir: true }, { path: '/tmp/note.txt', is_dir: false },
  ] } }));
  await page.route(url => url.pathname === '/localfile', r => r.fulfill({ json: {
    type: 'directory', path: new URL(r.request().url()).searchParams.get('path'), entries: [],
  } }));
  await page.goto('/');
  await page.locator('#pin-btn').click();
  await page.locator('#pin-panel-upload').click();
  const picker = page.locator('#file-modal');
  const home = picker.getByRole('button', { name: 'Favorite Files' });
  await expect(home).toBeDisabled();
  await expect(picker.getByText('Browse file roots')).toHaveCount(0);
  await picker.getByRole('link', { name: '/tmp/work' }).click();
  await expect(picker.getByRole('button', { name: 'Upload file' })).toBeVisible();
  await home.click();
  await picker.getByRole('link', { name: '/tmp/note.txt' }).click();
  await expect(picker).toBeHidden();
  expect(await page.evaluate(() => getAttachedFiles().map(item => item.path))).toContain('/tmp/note.txt');
});

test('Files menu reports when opened against static UI without Squid API', async ({ page }) => {
  await mockApp(page);
  await page.route('**/health', r => r.fulfill({ status: 404, body: 'Not Found' }));
  await page.route('**/localfile/favorites', r => r.fulfill({
    status: 404,
    body: 'Not Found',
  }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();

  await expect(page.locator('#file-modal-box')).toBeVisible();
  const error = page.locator('#file-modal-body .load-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('Squid server API not available');
  await expect(page.locator('#file-modal-body')).not.toContainText('/tmp/squid');
});

test('yaml example files open inline from the browser instead of downloading', async ({ page }) => {
  await mockApp(page);
  await mockFavorites(page, ['/tmp/work']);
  await page.route(url => url.pathname === '/localfile', route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === '/tmp/work') {
      return route.fulfill({
        contentType: 'application/json',
        json: {
          type: 'directory',
          path,
          entries: [
            { name: 'squid', path: '/tmp/work/squid', is_dir: true, size: null, mtime: 1 },
          ],
        },
      });
    }
    if (path === '/tmp/work/squid') {
      return route.fulfill({
        contentType: 'application/json',
        json: {
          type: 'directory',
          path,
          entries: [
            { name: 'config', path: '/tmp/work/squid/config', is_dir: true, size: null, mtime: 1 },
          ],
        },
      });
    }
    if (path === '/tmp/work/squid/config') {
      return route.fulfill({
        contentType: 'application/json',
        json: {
          type: 'directory',
          path,
          entries: [
            { name: 'squid.yaml.example', path: '/tmp/work/squid/config/squid.yaml.example', is_dir: false, size: 21, mtime: 1 },
          ],
        },
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: 'server:\n  port: 8000\n',
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work' }).click();
  await page.getByRole('link', { name: 'squid/' }).click();
  await page.getByRole('link', { name: 'config/' }).click();

  const downloadPromise = page.waitForEvent('download', { timeout: 1000 }).then(() => true).catch(() => false);
  await page.getByRole('link', { name: 'squid.yaml.example' }).click();

  await expect(page.locator('#file-modal-breadcrumb')).toContainText('squid.yaml.example');
  await expect(page.locator('#file-modal-body')).toContainText('server:');
  expect(await downloadPromise).toBe(false);
});

test('invalid DOCX files show an explicit download in the file view', async ({ page }) => {
  await mockApp(page);
  await mockFavorites(page, ['/tmp/work']);
  await page.route(url => url.pathname === '/localfile', route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === '/tmp/work') {
      return route.fulfill({
        json: {
          type: 'directory',
          path,
          entries: [{ name: 'report.docx', path: '/tmp/work/report.docx', is_dir: false }],
        },
      });
    }
    return route.fulfill({
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      body: 'docx fixture',
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work' }).click();
  const downloads = [];
  const popups = [];
  page.on('download', download => downloads.push(download));
  page.on('popup', popup => popups.push(popup));
  await page.getByRole('link', { name: 'report.docx' }).click();

  await expect(page.locator('#file-modal-breadcrumb')).toContainText('report.docx');
  await expect(page.locator('#file-modal-body')).toContainText('This DOCX document could not be previewed.');
  expect(downloads).toHaveLength(0);
  expect(popups).toHaveLength(0);
  const download = page.getByRole('link', { name: 'Download', exact: true });
  await expect(download).toHaveAttribute('download', 'report.docx');
  await expect(download).toHaveAttribute('href', /^\/localfile\?path=%2Ftmp%2Fwork%2Freport\.docx&/);
});

test('DOCX files show a text preview and download the original on request', async ({ page }) => {
  await mockApp(page);
  const document = require('node:fs').readFileSync(require.resolve('../fixtures/preview.docx'));
  await mockFavorites(page, ['/tmp/work']);
  await page.route(url => url.pathname === '/localfile', route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === '/tmp/work') {
      return route.fulfill({
        json: {
          type: 'directory',
          path,
          entries: [{ name: 'report.docx', path: '/tmp/work/report.docx', is_dir: false }],
        },
      });
    }
    return route.fulfill({
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      body: document,
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work' }).click();
  await page.getByRole('link', { name: 'report.docx' }).click();

  const preview = page.locator('#file-modal-body .fv-docx-text');
  await expect(preview).toHaveText('Quarterly report <b>draft</b>');
  await expect(preview.locator('b')).toHaveCount(0);
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('report.docx');
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download', exact: true }).click();
  expect((await downloadEvent).suggestedFilename()).toBe('report.docx');
});

test('navigating to a DOCX cancels the previous file’s pending edit history', async ({ page }) => {
  await mockApp(page);
  const document = require('node:fs').readFileSync(require.resolve('../fixtures/preview.docx'));
  await mockFavorites(page, ['/tmp/work']);
  let releaseHistory;
  const historyResponse = new Promise(resolve => { releaseHistory = resolve; });
  await page.route(url => url.pathname === '/localfile/history', async route => {
    await historyResponse;
    await route.fulfill({ json: { history: [] } }).catch(() => {});
  });
  await page.route(url => url.pathname === '/localfile', route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === '/tmp/work') {
      return route.fulfill({ json: {
        type: 'directory', path,
        entries: ['notes.txt', 'report.docx'].map(name => ({ name, path: `/tmp/work/${name}`, is_dir: false })),
      } });
    }
    if (path.endsWith('.txt')) return route.fulfill({ contentType: 'text/plain', body: 'Notes' });
    return route.fulfill({
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      body: document,
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work' }).click();
  await page.getByRole('link', { name: 'notes.txt' }).click();
  const historyStarted = page.waitForRequest(url => url.url().includes('/localfile/history?'));
  await page.getByRole('button', { name: 'Edit history' }).click();
  const historyRequest = await historyStarted;
  const historyCancelled = page.waitForEvent('requestfailed', request => request === historyRequest);
  try {
    await page.locator('#file-modal-breadcrumb').getByRole('link', { name: 'work' }).click();
    await page.getByRole('link', { name: 'report.docx' }).click();
    await historyCancelled;
    await expect(page.locator('.fv-docx-text')).toHaveText('Quarterly report <b>draft</b>');
  } finally {
    releaseHistory();
  }
});

test('DOCX archives over the expanded preview limit offer a download', async ({ page }) => {
  await mockApp(page);
  const document = require('node:fs').readFileSync(require.resolve('../fixtures/preview.docx'));
  const centralEntry = document.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  document.writeUInt32LE(33 * 1024 * 1024, centralEntry + 24);
  await page.route(url => url.pathname === '/localfile', route => route.fulfill({
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    body: document,
  }));
  await page.goto('/');
  await page.evaluate(() => window.openFileViewer('/tmp/report.docx'));
  await expect(page.locator('#file-modal-body')).toContainText('This document is too large to preview.');
  await expect(page.getByRole('link', { name: 'Download', exact: true })).toHaveAttribute('download', 'report.docx');
});

test('DOCX extraction rejects an entry with an incorrect expanded size', async ({ page }) => {
  await mockApp(page);
  const document = require('node:fs').readFileSync(require.resolve('../fixtures/preview.docx'));
  const centralEntry = document.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  document.writeUInt32LE(1, centralEntry + 24);
  await page.route(url => url.pathname === '/localfile', route => route.fulfill({
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    body: document,
  }));
  await page.goto('/');
  await page.evaluate(() => window.openFileViewer('/tmp/report.docx'));
  await expect(page.locator('#file-modal-body')).toContainText('This DOCX document could not be previewed.');
  await expect(page.getByRole('link', { name: 'Download', exact: true })).toHaveAttribute('download', 'report.docx');
});

for (const exit of ['modal close', 'view change']) {
  test(`leaving a DOCX preview via ${exit} stops the worker`, async ({ page }) => {
    await mockApp(page);
    await page.route(url => url.pathname === '/localfile', route => route.fulfill({
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      body: 'worker fixture',
    }));
    await page.goto('/');
    await page.evaluate(exit => {
      window.Worker = class extends Worker {
        postMessage() { window.docxWorkerStarted = true; }
        terminate() {
          window.docxWorkerStopped = true;
          super.terminate();
        }
      };
      if (exit === 'modal close') {
        window.openFileViewer('/tmp/report.docx');
      } else {
        localStorage.setItem('squid_fv_last_path_browser', '/tmp/report.docx');
        switchView('files');
      }
    }, exit);
    await page.waitForFunction(() => window.docxWorkerStarted);
    if (exit === 'modal close') {
      await page.locator('#file-modal-close').click();
      await expect(page.locator('#file-modal')).toHaveCount(0);
    } else {
      await page.evaluate(() => switchView('chat'));
      await expect(page.locator('#view-chat')).toHaveClass(/active/);
    }
    await page.waitForFunction(() => window.docxWorkerStopped);
  });
}

test('oversized DOCX streams are cancelled without a content length', async ({ page }) => {
  await mockApp(page);
  await page.goto('/');
  await page.evaluate(() => {
    const originalFetch = window.fetch;
    window.fetch = (url, options) => {
      if (!String(url).startsWith('/localfile?')) return originalFetch(url, options);
      const chunk = new Uint8Array(1024 * 1024);
      const stream = new ReadableStream({
        pull(controller) { controller.enqueue(chunk); },
        cancel() { window.docxStreamCancelled = true; },
      });
      return Promise.resolve(new Response(stream, {
        headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      }));
    };
    window.openFileViewer('/tmp/report.docx');
  });
  await expect(page.locator('#file-modal-body')).toContainText('This document is too large to preview.');
  await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
  await page.waitForFunction(() => window.docxStreamCancelled);
});

test('oversized text opens in a new tab when requested', async ({ page }) => {
  await mockApp(page);
  await page.context().route(url => url.pathname === '/localfile', route => route.fulfill({
    contentType: 'text/plain',
    body: 'x'.repeat(2 * 1024 * 1024 + 1),
  }));
  await page.goto('/');
  await page.evaluate(() => window.openFileViewer('/tmp/large.txt'));
  const popupEvent = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'Open in new tab' }).click();
  const popup = await popupEvent;
  await expect(popup).toHaveURL(/\/localfile\?path=%2Ftmp%2Flarge\.txt&/);
  expect(await popup.locator('body').evaluate(body => body.textContent.length)).toBe(2 * 1024 * 1024 + 1);
  await expect(page.locator('#file-modal-body')).toContainText('too large to preview inline');
});

test('video files show inline controls and allow download after playback fails', async ({ page }) => {
  await mockApp(page);
  await mockFavorites(page, ['/tmp/work']);
  let finishVideoRequest;
  const videoResponse = new Promise(resolve => { finishVideoRequest = resolve; });
  await page.route(url => url.pathname === '/localfile', async route => {
    const request = route.request();
    const path = new URL(request.url()).searchParams.get('path');
    if (path === '/tmp/work') {
      return route.fulfill({
        json: {
          type: 'directory',
          path,
          entries: [{ name: 'clip.mp4', path: '/tmp/work/clip.mp4', is_dir: false }],
        },
      });
    }
    if (request.resourceType() === 'media') await videoResponse;
    return route.fulfill({ contentType: 'video/mp4', body: 'invalid video fixture' });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work' }).click();
  const downloads = [];
  page.on('download', download => downloads.push(download));
  await page.getByRole('link', { name: 'clip.mp4' }).click();

  const video = page.locator('#file-modal-body video');
  try {
    await expect(video).toBeVisible();
    await expect(video).toHaveJSProperty('controls', true);
    await expect(video).toHaveJSProperty('autoplay', false);
  } finally {
    finishVideoRequest();
  }
  await expect(page.locator('#file-modal-body')).toContainText('This video can’t be played in your browser.');
  await expect(page.locator('#file-modal-breadcrumb')).toContainText('clip.mp4');
  expect(downloads).toHaveLength(0);
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download', exact: true }).click();
  expect((await downloadEvent).suggestedFilename()).toBe('clip.mp4');
});

test('md file shows preview button and renders preview inline', async ({ page }) => {
  await mockApp(page);
  await mockFavorites(page, ['/tmp/work']);
  await page.route(url => url.pathname === '/localfile', route => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path');
    if (path === '/tmp/work') {
      return route.fulfill({
        contentType: 'application/json',
        json: {
          type: 'directory',
          path,
          entries: [
            { name: 'README.md', path: '/tmp/work/README.md', is_dir: false, size: 20, mtime: 1 },
          ],
        },
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/markdown',
      body: '# Hello\n\nWorld\n\n```mermaid\nflowchart LR\n  A[Start] --> B[Finish]\n```',
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work' }).click();
  await page.getByRole('link', { name: 'README.md' }).click();

  // File viewer shows raw md source, not HTML
  await expect(page.locator('#file-modal-body')).toContainText('# Hello');

  // Preview button is visible for md files
  await expect(page.getByRole('button', { name: 'Preview Markdown' })).toBeVisible();

  // Preview renders inline instead of opening /localfile?render=1 in a new tab.
  await page.evaluate(() => {
    window._openedUrl = 'not-opened';
    window.open = (url) => { window._openedUrl = url; };
  });
  await expect(page.getByRole('button', { name: 'Preview Markdown', exact: true })).toHaveText('visibility');
  await page.getByRole('button', { name: 'Preview Markdown' }).click();
  const openedUrl = await page.evaluate(() => window._openedUrl);
  expect(openedUrl).toBe('not-opened');
  await expect(page.locator('#file-modal-body .fv-md-preview h1')).toHaveText('Hello');
  await expect(page.locator('#file-modal-body')).toContainText('World');
  const previewFontSize = await page.locator('#file-modal-body .fv-md-preview').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  expect(previewFontSize).toBeGreaterThanOrEqual(15.5);
  await expect(page.getByRole('button', { name: 'Show Markdown source' })).toBeVisible();

  const diagram = page.locator('#file-modal-body .fv-md-preview .fv-mermaid');
  const viewport = diagram.locator('.media-zoom-viewport');
  const canvas = viewport.locator(':scope > div');
  await expect(viewport.locator('svg')).toBeVisible();
  await diagram.hover();
  await diagram.getByRole('button', { name: 'Zoom in' }).click();
  await expect(canvas).toHaveCSS('transform', 'matrix(1.25, 0, 0, 1.25, 0, 0)');
  await diagram.getByRole('button', { name: 'Zoom out' }).click();
  await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  await diagram.getByRole('button', { name: 'Pan diagram' }).click();
  await viewport.press('ArrowRight');
  await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 32, 0)');
  await diagram.getByRole('button', { name: 'Reset diagram view' }).click();
  await expect(canvas).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');

  await diagram.getByRole('button', { name: 'Expand diagram' }).click();
  const viewer = page.getByRole('dialog', { name: 'Mermaid diagram viewer' });
  await expect(viewer.locator('.media-zoom-viewport svg')).toBeVisible();
  await viewer.getByRole('button', { name: 'Close diagram viewer' }).click();
  await expect(viewer).toHaveCount(0);
  await expect(viewport.locator('svg')).toBeVisible();
  await page.getByRole('button', { name: 'Show Markdown source' }).click();
  await expect(diagram).toHaveCount(0);
  await expect(page.locator('#file-modal-body')).toContainText('# Hello');

  // A file opened from chat has its own Escape handler beneath the media dialog.
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await page.evaluate(() => { openFileViewer('/tmp/work/README.md'); });
  const fileModal = page.locator('#file-modal');
  await fileModal.getByRole('button', { name: 'Preview Markdown' }).click();
  const expand = fileModal.getByRole('button', { name: 'Expand diagram' });
  await fileModal.locator('.fv-mermaid').hover();
  await expand.click();
  await expect(viewer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(fileModal.locator('.fv-mermaid .media-zoom-viewport svg')).toBeVisible();
  await expect(expand).toBeFocused();
});

test('html preview stays in file viewer and back returns to source', async ({ page }) => {
  await mockApp(page);
  await mockFavorites(page, ['/tmp/work']);
  await page.route(url => url.pathname === '/localfile', route => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path');
    if (path === '/tmp/work') {
      return route.fulfill({
        contentType: 'application/json',
        json: {
          type: 'directory',
          path,
          entries: [
            { name: 'community.html', path: '/tmp/work/community.html', is_dir: false, size: 44, mtime: 1 },
          ],
        },
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Community</title><h1>Community</h1>',
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work' }).click();
  await page.getByRole('link', { name: 'community.html' }).click();

  await expect(page.locator('#file-modal-body')).toContainText('<h1>Community</h1>');
  await page.setViewportSize({ width: 390, height: 800 });

  await page.evaluate(() => {
    window._openedUrl = 'not-opened';
    window.open = url => { window._openedUrl = url; };
  });
  await expect(page.getByRole('button', { name: 'Preview', exact: true })).toHaveText('visibility');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  expect(await page.evaluate(() => window._openedUrl)).toBe('not-opened');
  await expect(page.locator('#file-modal-body iframe.fv-web-preview')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show source' })).toBeVisible();

  await page.getByRole('button', { name: 'Show source' }).click();
  await expect(page.locator('#file-modal-body iframe.fv-web-preview')).toHaveCount(0);
  await expect(page.locator('#file-modal-body')).toContainText('<h1>Community</h1>');

  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('#file-modal-body iframe.fv-web-preview')).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.locator('#file-modal-body iframe.fv-web-preview')).toHaveCount(0);
  await expect(page.locator('#file-modal-body')).toContainText('<h1>Community</h1>');

  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.locator('#file-modal-body iframe.fv-web-preview')).toBeVisible();
  await page.evaluate(() => history.back());
  await expect(page.locator('#file-modal-body iframe.fv-web-preview')).toHaveCount(0);
  await expect(page.locator('#file-modal-body')).toContainText('<h1>Community</h1>');
});

test('mobile Chat navigation skips the browser preview entry and Files restores it', async ({ page }) => {
  await mockApp(page);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.addInitScript(() => localStorage.setItem('squid_fv_last_path_browser', '/tmp/page.html'));
  await page.route(url => url.pathname === '/localfile', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><h1>Preview</h1>',
  }));
  const openView = async name => {
    await page.locator('#hamburger-btn').click();
    await page.locator('#hamburger-menu').getByRole('button', { name, exact: true }).click();
  };
  await page.goto('/');
  await openView('Files');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const preview = page.locator('#view-files iframe.fv-web-preview');
  await expect(preview).toBeVisible();

  await openView('Chat');
  await expect(page.locator('#view-chat')).toHaveClass(/active/);
  await expect.poll(() => page.evaluate(() => history.state?.squidView)).toBe('chat');

  await openView('Files');
  await expect(preview).toBeVisible();
  await page.evaluate(() => history.back());
  await expect(page.locator('#view-chat')).toHaveClass(/active/);

  await openView('Files');
  await expect(preview).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(preview).toHaveCount(0);
  await page.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(preview).toBeVisible();
  await page.evaluate(() => history.back());
  await expect(preview).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => history.state?.squidView)).toBe('files');
});

test('plain text file has no preview button', async ({ page }) => {
  await mockApp(page);
  await mockFavorites(page, ['/tmp/work']);
  await page.route(url => url.pathname === '/localfile', route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === '/tmp/work') {
      return route.fulfill({
        contentType: 'application/json',
        json: {
          type: 'directory',
          path,
          entries: [
            { name: 'notes.txt', path: '/tmp/work/notes.txt', is_dir: false, size: 10, mtime: 1 },
          ],
        },
      });
    }
    return route.fulfill({ status: 200, contentType: 'text/plain', body: 'hello world' });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work' }).click();
  await page.getByRole('link', { name: 'notes.txt' }).click();

  await expect(page.locator('#file-modal-body')).toContainText('hello world');
  await expect(page.getByRole('button', { name: 'Preview in browser' })).toBeHidden();
});

test('file editor keeps controls at top, highlights generic suffix files, discards edits, and shows history diffs', async ({ page }) => {
  await mockApp(page);
  await page.route('https://esm.sh/**', route => route.abort());
  let savedContent = 'server:\r\n  port: 8000\r\n';
  await mockFavorites(page, ['/tmp/work']);
  await page.route(url => url.pathname === '/localfile/history', route => route.fulfill({
    json: {
      history: [{
        id: 7,
        file_path: '/tmp/work/config.yaml.example',
        edited_at: '2026-07-12T10:00:00Z',
        before: '# hidden\n# first\n# second\nserver:\n  port: 8000\n',
        after: '# hidden\n# first\n# second\nserver:\n  port: 9000\n',
      }],
    },
  }));
  await page.route(url => url.pathname === '/localfile/revert-edit', route => route.fulfill({
    json: { ok: true },
  }));
  await page.route(url => url.pathname === '/localfile', route => {
    const req = route.request();
    const path = new URL(req.url()).searchParams.get('path');
    if (req.method() === 'POST') {
      savedContent = req.postDataJSON().content;
      return route.fulfill({ json: { ok: true, edit_id: 8 } });
    }
    if (path === '/tmp/work') {
      return route.fulfill({
        contentType: 'application/json',
        json: {
          type: 'directory',
          path,
          entries: [
            { name: 'config.yaml.example', path: '/tmp/work/config.yaml.example', is_dir: false, size: 21, mtime: 1 },
          ],
        },
      });
    }
    return route.fulfill({ status: 200, contentType: 'text/plain', body: savedContent });
  });

  await page.goto('/');
  await page.evaluate(() => {
    let yamlRequested = false;
    const makeDoc = text => {
      const lines = text.split('\n');
      return {
        length: text.length,
        lines: lines.length,
        toString: () => text,
        line: number => {
          const n = Math.min(Math.max(number, 1), lines.length);
          const from = lines.slice(0, n - 1).join('\n').length + (n > 1 ? 1 : 0);
          return { from, to: from + lines[n - 1].length, number: n };
        },
        lineAt: pos => {
          let offset = 0;
          for (let i = 0; i < lines.length; i++) {
            const end = offset + lines[i].length;
            if (pos <= end) return { from: offset, to: end, number: i + 1 };
            offset = end + 1;
          }
          return { from: Math.max(0, text.length - (lines.at(-1)?.length || 0)), to: text.length, number: lines.length };
        },
      };
    };
    class FakeEditorView {
      static updateListener = { of: listener => ({ listener }) };
      constructor({ state, parent }) {
        this.state = state;
        this.listeners = state.extensions.filter(ext => ext?.listener).map(ext => ext.listener);
        const root = document.createElement('div');
        root.className = 'cm-editor';
        const input = document.createElement('textarea');
        input.value = state.doc.toString();
        input.addEventListener('input', () => {
          this.state.doc = makeDoc(input.value);
          this.listeners.forEach(listener => listener({ docChanged: true }));
        });
        root.appendChild(input);
        parent.appendChild(root);
        this.input = input;
      }
      focus() {}
      destroy() { this.input.closest('.cm-editor')?.remove(); }
      dispatch(update) {
        if (update.changes) {
          this.input.value = update.changes.insert;
          this.input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (update.selection) this.state.selection = { main: { to: update.selection.head ?? update.selection.anchor } };
      }
    }
    window._cm = {
      EditorView: FakeEditorView,
      EditorState: {
        create: ({ doc, extensions }) => ({
          doc: makeDoc(doc.replace(/\r\n/g, '\n')),
          extensions,
        }),
      },
      basicSetup: {},
      oneDark: {},
      atomOneDarkHighlight: {},
      LANGS: {
        yaml: () => { yamlRequested = true; return { name: 'yaml-lang' }; },
      },
    };
    window._cmPromise = Promise.resolve(true);
    window.__yamlRequested = () => yamlRequested;
  });

  await page.getByRole('button', { name: 'Files' }).click();
  await page.getByRole('link', { name: '/tmp/work' }).click();
  await page.getByRole('link', { name: 'config.yaml.example' }).click();
  expect(await page.evaluate(() =>
    Array.from(document.querySelector('.fv-header-actions').children)
      .map(el => el.getAttribute('aria-label') || el.title || el.id)
      .slice(-2)
  )).toEqual(['Copy path', 'Close']);
  await page.getByRole('button', { name: 'Edit file' }).click();

  await expect(page.locator('.fv-edit-toolbar')).toBeVisible();
  expect(await page.evaluate(() => {
    const box = document.querySelector('#file-modal-box');
    return Array.from(box.children)
      .filter(el => getComputedStyle(el).display !== 'none')
      .map(el => el.id || el.className).slice(0, 3);
  })).toEqual(['file-modal-header', 'fv-edit-toolbar', 'file-modal-body']);
  expect(await page.evaluate(() => {
    const actions = document.querySelector('.fv-header-actions');
    return ['Save', 'Discard changes'].every(label =>
      actions?.contains(document.querySelector(`[aria-label="${label}"]`))
    );
  })).toBe(true);
  expect(await page.evaluate(() =>
    Array.from(document.querySelector('.fv-header-actions').children)
      .map(el => el.getAttribute('aria-label') || el.title || el.id)
      .slice(-4)
  )).toEqual(['Discard changes', 'Save', 'Copy path', 'Close']);
  await expect(page.getByLabel('Find in file')).toBeVisible();
  await expect(page.getByLabel('Line number')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 720 });
  expect(await page.evaluate(() => {
    const actions = document.querySelector('.fv-header-actions');
    const labels = ['Discard changes', 'Save', 'Copy path', 'Close'];
    return labels.map(label => {
      const rect = actions.querySelector(`[aria-label="${label}"]`).getBoundingClientRect();
      return { label, left: rect.left, visible: rect.width > 0 && rect.height > 0 };
    }).filter(item => item.visible).sort((a, b) => a.left - b.left).map(item => item.label);
  })).toEqual(['Discard changes', 'Save', 'Copy path']);
  expect(await page.evaluate(() => window.__yamlRequested())).toBe(true);

  await page.locator('.cm-editor textarea').dispatchEvent('input');
  await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled();
  await page.locator('.cm-editor textarea').fill('server:\n  port: 9000\n');
  await expect(page.getByRole('button', { name: 'Save' })).toBeEnabled();
  await page.getByLabel('Find in file').fill('port');
  await page.getByRole('button', { name: 'Next match' }).click();
  await expect(page.locator('.fv-edit-toolbar > .fv-edit-tools')).toBeVisible();
  await expect(page.locator('.fv-edit-find-popover')).toBeHidden();
  await page.getByLabel('Line number').fill('2');
  await page.getByRole('button', { name: 'Go to line' }).click();
  await expect(page.locator('.fv-edit-toolbar > .fv-edit-tools')).toBeVisible();
  await expect(page.locator('.fv-edit-find-popover')).toBeHidden();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  const discardDialog = page.locator('#restart-modal');
  await discardDialog.getByRole('button', { name: 'Keep editing' }).click();
  await expect(page.getByRole('button', { name: 'Save' })).toBeEnabled();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await discardDialog.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.locator('#file-modal-body')).toContainText('port: 8000');

  await page.getByRole('button', { name: 'Edit history' }).click();
  await page.getByRole('button', { name: 'Show diff' }).click();
  await expect(page.locator('.fv-history-diff')).toContainText('-   port: 8000');
  await expect(page.locator('.fv-history-diff')).toContainText('+   port: 9000');
  const gap = page.locator('.fv-history-diff summary');
  await expect(gap).toHaveText('1 unchanged line');
  const hiddenLine = page.locator('.fv-history-diff').getByText('# hidden', { exact: true });
  await expect(hiddenLine).toBeHidden();
  await gap.click();
  await expect(hiddenLine).toBeVisible();
  await gap.click();
  await expect(hiddenLine).toBeHidden();
  await expect(page.getByRole('button', { name: 'Revert to this' })).toBeVisible();

  await page.evaluate(() => {
    openFileViewer('/tmp/work/notes.md', null, null, null, null, null, { documentViewer: true });
  });
  const modal = page.locator('#file-modal');
  await expect(modal.getByRole('button', { name: 'Show Markdown source' })).toBeVisible();
  await modal.getByRole('button', { name: 'Edit file' }).click();
  await modal.locator('.cm-editor textarea').fill('Unsaved notes');
  await expect(modal.getByRole('button', { name: 'Show Markdown source' })).toBeHidden();
  await modal.getByRole('button', { name: 'Discard changes' }).click();
  await discardDialog.getByRole('button', { name: 'Discard changes' }).click();
  await expect(modal.getByRole('button', { name: 'Show Markdown source' })).toBeVisible();

  let releaseEditFetch;
  const editFetchDone = new Promise(resolve => { releaseEditFetch = resolve; });
  let startEditFetch;
  const editFetchStarted = new Promise(resolve => { startEditFetch = resolve; });
  await page.route(url => url.pathname === '/localfile' && url.searchParams.get('path') === '/tmp/work/notes.md',
    async route => {
      startEditFetch();
      await editFetchDone;
      await route.fulfill({ contentType: 'text/plain', body: '# Stale notes' });
    }, { times: 1 });
  await modal.getByRole('button', { name: 'Edit file' }).click();
  await editFetchStarted;
  await modal.getByRole('link', { name: 'work' }).click();
  releaseEditFetch();
  await modal.getByRole('link', { name: 'config.yaml.example' }).click();
  await expect(modal.locator('#file-modal-body')).toContainText('port: 8000');
  await expect(modal.locator('.cm-editor')).toHaveCount(0);
});

test('desktop burger only shows settings while mobile burger shows primary nav', async ({ page }) => {
  await mockApp(page);

  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto('/');
  await page.locator('#hamburger-btn').click();
  await expect(page.locator('#hamburger-menu')).toBeVisible();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Settings' })).toBeVisible();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Chat' })).toBeHidden();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Topics' })).toBeHidden();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Files' })).toBeHidden();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Agents' })).toBeHidden();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Stats' })).toBeHidden();

  await page.setViewportSize({ width: 390, height: 720 });
  await page.locator('#hamburger-btn').click();
  await page.locator('#hamburger-btn').click();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Chat' })).toBeVisible();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Topics' })).toBeVisible();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Files' })).toBeVisible();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Agents' })).toBeVisible();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Stats' })).toBeVisible();
  await expect(page.locator('#hamburger-menu').getByRole('button', { name: 'Settings' })).toBeVisible();
});

test('mobile burger closes an open help panel', async ({ page }) => {
  await mockApp(page);
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto('/');

  await page.locator('#help-btn').click();
  await expect(page.locator('#help-panel')).toHaveClass(/open/);

  await page.locator('#hamburger-btn').click();
  await expect(page.locator('#help-panel')).not.toHaveClass(/open/);
  await expect(page.locator('#hamburger-menu')).toBeVisible();
});

test('mobile right-swipe goes back to the previous view via history', async ({ page }) => {
  await mockApp(page);
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto('/');

  const swipeRight = async target => {
    await page.locator(target).evaluate(element => {
      element.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, clientX: 60, clientY: 240, pointerId: 1, pointerType: 'touch',
      }));
      element.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, clientX: 350, clientY: 245, pointerId: 1, pointerType: 'touch',
      }));
    });
  };

  await expect(page.locator('#view-chat')).toHaveClass(/active/);

  // Navigate to Files via hamburger → pushes history entry
  await page.locator('#hamburger-btn').click();
  await page.locator('#hamburger-menu').getByRole('button', { name: 'Files' }).click();
  await expect(page.locator('#view-files')).toHaveClass(/active/);

  await page.evaluate(() => {
    window.historyBackCalls = 0;
    const back = history.back.bind(history);
    history.back = () => {
      window.historyBackCalls++;
      back();
    };
  });
  await swipeRight('#view-files #file-modal-breadcrumb');
  expect(await page.evaluate(() => window.historyBackCalls)).toBe(0);

  // Right-swipe → back to Chat
  await swipeRight('#app');
  await expect(page.locator('#view-chat')).toHaveClass(/active/);

  // Navigate to Agents via hamburger → pushes another history entry
  await page.locator('#hamburger-btn').click();
  await page.locator('#hamburger-menu').getByRole('button', { name: 'Agents' }).click();
  await expect(page.locator('#view-agents')).toHaveClass(/active/);

  // history.back() also works
  await page.evaluate(() => history.back());
  await expect(page.locator('#view-chat')).toHaveClass(/active/);

  // Left-swipe is a no-op (no forward navigation)
  await page.locator('#app').evaluate(app => {
    app.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, clientX: 350, clientY: 240, pointerId: 2, pointerType: 'touch',
    }));
    app.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, clientX: 60, clientY: 245, pointerId: 2, pointerType: 'touch',
    }));
  });
  await expect(page.locator('#view-chat')).toHaveClass(/active/);
});

test('mobile swipes do not traverse views without history', async ({ page }) => {
  await mockApp(page);
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto('/');

  const swipe = async (fromX, toX) => {
    await page.locator('#app').evaluate((app, { fromX, toX }) => {
      app.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, clientX: fromX, clientY: 240, pointerId: 1, pointerType: 'touch',
      }));
      app.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, clientX: toX, clientY: 245, pointerId: 1, pointerType: 'touch',
      }));
    }, { fromX, toX });
  };

  await page.evaluate(() => switchView('files'));
  await expect(page.locator('#view-files')).toHaveClass(/active/);

  await swipe(350, 60);
  await expect(page.locator('#view-files')).toHaveClass(/active/);

  await swipe(60, 350);
  await expect(page.locator('#view-files')).toHaveClass(/active/);
});

test('mobile Settings navigation returns to Files on browser back', async ({ page }) => {
  await mockApp(page);
  await page.setViewportSize({ width: 390, height: 720 });
  await mockFavorites(page, ['/tmp/work']);
  await page.route('**/config/yaml', r => r.fulfill({
    json: { content: 'agents: []\n', revision: 'rev-1', path: '/tmp/squid/config.yaml' },
  }));

  await page.goto('/');
  await page.locator('#hamburger-btn').click();
  await page.locator('#hamburger-menu').getByRole('button', { name: 'Files' }).click();
  await expect(page.locator('#view-files')).toHaveClass(/active/);

  await page.locator('#hamburger-btn').click();
  await page.locator('#hamburger-menu').getByRole('button', { name: 'Settings' }).click();
  await expect(page.locator('#view-settings')).toHaveClass(/active/);

  await page.evaluate(() => history.back());
  await expect(page.locator('#view-files')).toHaveClass(/active/);
});

test('swipes starting in the edge-exclusion strip are ignored so the OS back gesture can claim them', async ({ page }) => {
  await mockApp(page);
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto('/');

  // Navigate to Files first so there's a history entry to go back to
  await page.locator('#hamburger-btn').click();
  await page.locator('#hamburger-menu').getByRole('button', { name: 'Files' }).click();
  await expect(page.locator('#view-files')).toHaveClass(/active/);

  const swipe = async (fromX, toX) => {
    await page.locator('#app').evaluate((app, { fromX, toX }) => {
      app.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, clientX: fromX, clientY: 240, pointerId: 1, pointerType: 'touch',
      }));
      app.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, clientX: toX, clientY: 245, pointerId: 1, pointerType: 'touch',
      }));
    }, { fromX, toX });
  };

  // Starts inside the 24px edge-exclusion strip (left edge) — should not navigate back.
  await swipe(10, 300);
  await expect(page.locator('#view-files')).toHaveClass(/active/);

  // Starts outside the edge-exclusion strip — right-swipe goes back.
  await swipe(60, 350);
  await expect(page.locator('#view-chat')).toHaveClass(/active/);
});

test('mouse click-and-drag at a narrow viewport does not trigger view navigation', async ({ page }) => {
  await mockApp(page);
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto('/');

  await expect(page.locator('#view-chat')).toHaveClass(/active/);

  await page.locator('#app').evaluate(app => {
    app.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, clientX: 350, clientY: 240, pointerId: 1, pointerType: 'mouse',
    }));
    app.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, clientX: 60, clientY: 245, pointerId: 1, pointerType: 'mouse',
    }));
  });

  await expect(page.locator('#view-chat')).toHaveClass(/active/);
});

test('message documents share one mobile viewer with independent navigation and close', async ({ page }) => {
  const bridge = require('node:fs').readFileSync(require.resolve('../../ui/document-preview.js'), 'utf8');
  await page.setViewportSize({ width: 390, height: 800 });
  await mockApp(page);
  await page.route(url => url.pathname === '/localfile', route => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path');
    if (path.endsWith('.md')) {
      return route.fulfill({
        contentType: 'text/markdown',
        body: '# Notes\n\n[Start](start.html)\n\n[External](https://example.test/)\n\n'
          + '![Diagram](assets/diagram.png)\n\n<img src=x onerror="window.unsafePreview = true">',
      });
    }
    const body = path.endsWith('/start.html')
      ? '<h1>Start</h1><a href="#details">Jump</a><a id="preview" href="next.html">Next</a><p id="details">Details</p>'
      : '<h1>Next</h1><a href="notes.md">Notes</a><a href="https://example.test/">External HTML link</a>';
    const script = url.searchParams.has('document_preview') ? `<script>${bridge}</script>` : '';
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' + body + script });
  });

  await page.context().route('https://example.test/', route => route.fulfill({ body: 'External page' }));
  await page.goto('/');
  await page.evaluate(() => {
    document.getElementById('messages').insertAdjacentHTML('beforeend', renderAssistantMarkdown([
      '[Walkthrough](/tmp/start.html#preview)',
      '[Read notes](/tmp/notes.md)',
      '[Notes line 3](/tmp/notes.md:3)',
    ].join(' ')));
  });

  const modal = page.locator('#file-modal');
  const frame = modal.frameLocator('iframe');
  const close = modal.getByRole('button', { name: 'Close', exact: true });
  await page.getByRole('link', { name: 'Walkthrough' }).click();
  await expect(frame.getByRole('heading', { name: 'Start' })).toBeVisible();
  await expect(modal.locator('iframe')).toHaveAttribute('src', /#preview$/);
  await expect(modal.getByRole('button', { name: 'Back', exact: true })).toBeDisabled();
  const historyLength = await page.evaluate(() => history.length);
  await frame.getByRole('link', { name: 'Jump' }).click();
  await expect(frame.locator('#details:target')).toBeVisible();
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  await frame.getByRole('link', { name: 'Next' }).click();
  await expect(frame.getByRole('heading', { name: 'Next' })).toBeVisible();
  const [externalPage] = await Promise.all([
    page.waitForEvent('popup'),
    frame.getByRole('link', { name: 'External HTML link' }).click(),
  ]);
  await expect(externalPage.locator('body')).toHaveText('External page');
  await externalPage.close();
  await frame.getByRole('link', { name: 'Notes' }).click();
  await expect(modal.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await expect(modal.locator('img')).toHaveCount(1);
  await expect(modal.getByAltText('Diagram')).toHaveAttribute('src', '/localfile?path=%2Ftmp%2Fassets%2Fdiagram.png');
  await expect(modal.getByRole('link', { name: 'External' })).toHaveAttribute('target', '_blank');
  await modal.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(frame.getByRole('heading', { name: 'Next' })).toBeVisible();
  await modal.getByRole('button', { name: 'Show source', exact: true }).click();
  await expect(modal.locator('#file-modal-body')).toContainText('<h1>Next</h1>');
  await modal.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(frame.getByRole('heading', { name: 'Next' })).toBeVisible();
  await close.click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Walkthrough' })).toBeFocused();
  await expect.poll(() => page.evaluate(() => history.state?.squidFileViewer)).toBeUndefined();

  await page.getByRole('link', { name: 'Read notes' }).click();
  await expect(modal.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await modal.getByRole('link', { name: 'Start' }).click();
  await expect(frame.getByRole('heading', { name: 'Start' })).toBeVisible();
  await page.evaluate(() => history.back());
  await expect(modal).toHaveCount(0);

  await page.getByRole('link', { name: 'Notes line 3' }).click();
  await expect(modal.locator('#file-modal-body')).toContainText('# Notes');
  await close.click();
  await expect(modal).toHaveCount(0);
});

test('directory sorting preserves the filter and remembers the order', async ({ page }) => {
  await mockApp(page);
  const path = '/tmp/sort';
  await mockFavorites(page, [path]);
  await page.route(url => url.pathname === '/localfile', route => route.fulfill({
    json: {
      type: 'directory',
      path,
      entries: [
        { name: 'alpha.txt', path: path + '/alpha.txt', is_dir: false, size: 8, mtime: 8 },
        { name: 'beta.txt', path: path + '/beta.txt', is_dir: false, size: 2, mtime: 4 },
        { name: 'zeta.txt', path: path + '/zeta.txt', is_dir: false, size: 4, mtime: 10 },
        { name: 'folder', path: path + '/folder', is_dir: true, size: null, mtime: 1 },
        { name: 'missing.txt', path: path + '/missing.txt', is_dir: false, size: null, mtime: null },
      ],
    },
  }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await page.getByRole('link', { name: path, exact: true }).click();
  const names = page.locator('.fv-dir-entry .fv-dir-name');
  const sort = page.getByRole('button', { name: 'Sort files' });
  const filter = page.getByRole('textbox', { name: 'Filter files' });
  const choose = async name => {
    await sort.click();
    await page.getByRole('button', { name, exact: true }).click();
  };

  await expect(names).toHaveText(['folder/', 'alpha.txt', 'beta.txt', 'missing.txt', 'zeta.txt']);
  await page.addStyleTag({ content: '.fv-dir-name { max-width: 6ch }' });
  const alpha = names.filter({ hasText: 'alpha.txt' });
  await expect(alpha).toHaveJSProperty('scrollLeft', 0);
  await choose('Show end');
  const atEnd = () => alpha.evaluate(el => el.scrollWidth > el.clientWidth &&
    Math.abs(el.firstElementChild.getBoundingClientRect().right - el.getBoundingClientRect().right) <= 1);
  expect(await atEnd()).toBe(true);
  await alpha.evaluate(el => { el.style.maxWidth = '4ch'; });
  expect(await atEnd()).toBe(true);
  await alpha.evaluate(el => { el.scrollLeft = -el.scrollWidth; });
  expect(await atEnd()).toBe(false);
  await choose('Modified date');
  expect(await atEnd()).toBe(true);
  await expect(names).toHaveText(['folder/', 'zeta.txt', 'alpha.txt', 'beta.txt', 'missing.txt']);
  await filter.fill('.txt');
  await choose('Size');
  await expect(names).toHaveText(['alpha.txt', 'zeta.txt', 'beta.txt', 'missing.txt']);
  await choose('Ascending');
  await expect(names).toHaveText(['beta.txt', 'zeta.txt', 'alpha.txt', 'missing.txt']);
  await expect(filter).toHaveValue('.txt');

  await page.evaluate(path => openFileViewer(path, null, null, null, null, { onPick() {} }), path);
  const picker = page.locator('#file-modal');
  const pickerSort = picker.getByRole('button', { name: 'Sort files' });
  await pickerSort.click();
  await page.keyboard.press('Escape');
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Descending' })).toBeHidden();
  await pickerSort.click();
  await picker.getByRole('button', { name: 'Descending' }).click();
  await picker.getByRole('button', { name: 'Close', exact: true }).click();

  await sort.click();
  await expect(page.getByRole('button', { name: 'Descending', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(names).toHaveText(['alpha.txt', 'zeta.txt', 'beta.txt', 'missing.txt']);
  await page.getByRole('button', { name: 'Ascending', exact: true }).click();

  await page.reload();
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(names).toHaveText(['folder/', 'beta.txt', 'zeta.txt', 'alpha.txt', 'missing.txt']);
  await sort.click();
  await expect(page.getByRole('button', { name: 'Show end', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Size', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Ascending', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

for (const transport of ['sse', 'websocket']) {
  test(`pasted images survive upload failure and missing-agent retry over ${transport}`, async ({ page }) => {
    await mockApp(page);
    await page.route('**/topics/*/memory', r => r.fulfill({
      json: { exists: false, squid: { code_roots_skipped: true } },
    }));
    await page.addInitScript(() => {
      localStorage.setItem('squid_sticky_chip', JSON.stringify({
        topic: 'test', agent: 'codex', adhoc: false, lookback: 0,
      }));
      sessionStorage.setItem('attachedFiles', JSON.stringify({
        byRoot: { test: [{ id: 'existing', path: '/tmp/existing.txt', selected: true }] },
      }));
    });

    const pathForUpload = number => `/tmp/clipboard/paste-${number}.png`;
    let uploads = 0;
    let submission;
    let agentCreated = false;
    let accepted = 0;
    let resumeUpload;
    const retryUpload = new Promise(resolve => { resumeUpload = resolve; });
    await page.route('**/localfile/upload-pasted-image', async r => {
      uploads++;
      expect(r.request().headers()['content-type']).toBe('image/png');
      if (uploads === 2) return r.fulfill({ status: 500, json: { error: 'Upload failed' } });
      if (uploads === 3) await retryUpload;
      return r.fulfill({ json: { path: pathForUpload(uploads) } });
    });
    await page.route('**/localfile/check-paths', r => r.fulfill({
      json: { paths: r.request().postDataJSON().paths.map(path => ({
        path, exists: path !== pathForUpload(1), is_file: path !== pathForUpload(1),
      })) },
    }));
    await page.route('**/config/agents', r => {
      if (r.request().method() === 'POST') agentCreated = true;
      return r.fulfill({ json: agentCreated ? [{ name: 'codex', backend: 'codex' }] : [] });
    });
    const startChat = payload => {
      submission = payload;
      if (submission.message === 'See attached image.' && !agentCreated) {
        return { ok: false, status: 400, error: "Agent 'codex' not found" };
      }
      accepted++;
      return { ok: true, msg_id: accepted };
    };
    await page.route('**/config/realtime', r => r.fulfill({ json: { transport } }));
    if (transport === 'websocket') {
      await page.routeWebSocket('**/ws/v1', ws => {
        ws.send(JSON.stringify({ v: 1, type: 'hello', payload: { heartbeat_seconds: 30 } }));
        ws.onMessage(raw => {
          const frame = JSON.parse(raw);
          if (frame.type === 'subscribe') {
            ws.send(JSON.stringify({ v: 1, type: 'subscribed', payload: {} }));
          } else if (frame.type === 'chat.start') {
            const result = startChat(frame.payload);
            ws.send(JSON.stringify({ v: 1, type: 'command.result', request_id: frame.request_id, payload: result }));
          }
        });
      });
    }
    await page.route('**/chat', r => {
      expect(transport).toBe('sse');
      const result = startChat(r.request().postDataJSON());
      if (!result.ok) return r.fulfill({ status: result.status, json: { error: result.error } });
      return r.fulfill({ contentType: 'text/event-stream', body: 'event: done\ndata: \n\n' });
    });

    await page.goto('/');
    const composer = page.locator('#input');
    await composer.fill('Look at this screenshot');
    const clipboardData = await page.evaluateHandle(() => {
      const clipboard = new DataTransfer();
      const png = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAV6rN2QAAAAASUVORK5CYII=');
      clipboard.items.add(new File([Uint8Array.from(png, char => char.charCodeAt(0))], 'original.png', { type: 'image/png' }));
      return clipboard;
    });
    const paste = () => composer.evaluate((element, clipboard) => {
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
    }, clipboardData);
    const remove = page.locator('#composer-images').getByRole('button', { name: 'Remove pasted image', exact: true });
    await paste();
    await expect(remove).toBeVisible();
    const openContextCart = async () => {
      if (!await page.locator('#pin-panel.open').count()) await page.locator('#pin-btn').click();
    };
    await openContextCart();
    const draftRows = page.locator('#pin-panel-list [data-pasted-image]');
    await expect(draftRows).toHaveCount(1);
    await expect(draftRows.first()).toContainText('Ready to attach');
    await draftRows.first().getByRole('button', { name: 'Remove pasted image 1' }).click();
    await expect(draftRows).toHaveCount(0);
    await expect(remove).toHaveCount(0);
    await paste();
    await paste();
    await expect(remove).toHaveCount(2);
    await expect(draftRows.nth(0)).toContainText('Pasted image 1');
    await expect(draftRows.nth(1)).toContainText('Pasted image 2');
    await expect(page.locator('#pin-count')).toHaveText('3');
    expect(uploads).toBe(0);

    const send = page.getByRole('button', { name: 'Send message' });
    await send.click();
    await expect(page.locator('#composer-error')).toHaveText('Upload failed');
    await expect(composer).toHaveValue('Look at this screenshot');
    await expect(remove).toHaveCount(2);
    await openContextCart();
    await expect(draftRows.nth(0)).toContainText(pathForUpload(1));
    await expect(draftRows.nth(1)).toContainText('Pasted image 2');
    expect(submission).toBeUndefined();

    await send.click();
    await expect.poll(() => uploads).toBe(3);
    await openContextCart();
    await page.getByRole('button', { name: 'Remove existing.txt', exact: true }).click();
    resumeUpload();
    await expect.poll(() => submission).toMatchObject({
      message: 'Look at this screenshot', attached_paths: [pathForUpload(3), pathForUpload(4)],
    });
    await expect(remove).toHaveCount(0);
    await openContextCart();
    await expect(draftRows).toHaveCount(0);
    const fileRows = page.locator('#pin-panel-list [data-file-path]');
    await expect(fileRows).toHaveCount(2);
    await expect(fileRows.nth(0)).toHaveAttribute('data-file-path', pathForUpload(3));
    await expect(fileRows.nth(1)).toHaveAttribute('data-file-path', pathForUpload(4));
    if (transport === 'sse') {
      await expect(fileRows.nth(0)).toContainText('Used');
      await expect(fileRows.nth(1)).toContainText('Used');
    }
    expect(uploads).toBe(4);

    await expect(composer).toHaveValue('');
    await paste();
    await send.click();
    await page.getByRole('button', { name: 'Create & send' }).click();
    await expect.poll(() => accepted).toBe(2);
    expect(submission).toMatchObject({
      message: 'See attached image.', attached_paths: [pathForUpload(5)],
    });
    expect(uploads).toBe(5);
  });
}

test('file editor keeps diff highlights on the original text through edits and save', async ({ page }) => {
  await mockApp(page);
  let text = 'first\nchanged\nremove\nlast';
  await page.route('**/localfile**', route => {
    if (route.request().method() === 'POST') {
      text = route.request().postDataJSON().content;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ contentType: 'text/plain', body: text });
  });
  await page.goto('/');
  await page.evaluate(() => openFileViewer('/tmp/example.txt', 2, 3, null, new Set([2, 3])));
  const rows = page.locator('.fv-line.fv-changed');
  await expect(rows).toHaveCount(2);
  const background = await rows.first().locator('.fv-code').evaluate(el => getComputedStyle(el).backgroundColor);
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const marks = page.locator('.cm-line.fv-changed');
  await expect(marks).toHaveText(['changed', 'remove'], { timeout: 16000 });
  await expect(marks.first()).toHaveCSS('background-color', background);
  await page.locator('#file-modal-body').evaluate(body => {
    const view = body._cmView;
    const doc = view.state.doc;
    view.dispatch({ changes: [
      { from: doc.line(2).from, insert: 'new\n' },
      { from: doc.line(3).from, to: doc.line(4).from },
    ] });
  });
  await expect(marks).toHaveText(['changed']);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(marks).toHaveText(['changed', 'remove']);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(marks).toHaveText(['changed']);
  await page.locator('#file-modal-box [aria-label="Save"]').click();
  await expect(rows).toHaveText(['3changed']);
  await expect(rows).toHaveAttribute('id', 'fv-target');
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  await expect(marks).toHaveText(['changed']);
});


test('deleting the final changed line leaves its predecessor unmarked', async ({ page }) => {
  await mockApp(page);
  await page.route('**/localfile**', route => route.fulfill({
    contentType: 'text/plain', body: 'unchanged\nlast',
  }));
  await page.goto('/');
  await page.evaluate(() => openFileViewer('/tmp/last.txt', 2, 2, null, new Set([2])));
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const marks = page.locator('.cm-line.fv-changed');
  await expect(marks).toHaveText(['last'], { timeout: 16000 });
  await page.locator('#file-modal-body').evaluate(body => {
    const view = body._cmView;
    view.dispatch({ changes: { from: view.state.doc.line(1).to, to: view.state.doc.length } });
  });
  await expect(marks).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(marks).toHaveText(['last']);
  await page.keyboard.type('prefix ');
  await expect(marks).toHaveText(['prefix last']);
});

test('replacing complete highlighted lines preserves markers through undo and redo', async ({ page }) => {
  await mockApp(page);
  await page.route('**/localfile**', route => route.fulfill({
    contentType: 'text/plain', body: 'before\nold\nsecond\nafter',
  }));
  await page.goto('/');
  await page.evaluate(() => openFileViewer('/tmp/replace.txt', 2, 3, null, new Set([2, 3])));
  await page.getByRole('button', { name: 'Edit file', exact: true }).click();
  const marks = page.locator('.cm-line.fv-changed');
  await expect(marks).toHaveText(['old', 'second'], { timeout: 16000 });
  await page.locator('#file-modal-body').evaluate(body => {
    const view = body._cmView;
    const from = view.state.doc.line(2).from;
    view.dispatch({ changes: { from, to: view.state.doc.line(4).from, insert: 'new\nnext\n' } });
  });
  await expect(marks).toHaveText(['new', 'next']);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(marks).toHaveText(['old', 'second']);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(marks).toHaveText(['new', 'next']);
  await page.locator('#file-modal-body').evaluate(body => {
    const view = body._cmView;
    const from = view.state.doc.line(2).from;
    view.dispatch({ changes: { from, to: view.state.doc.line(4).from, insert: 'one\n' } });
  });
  await expect(marks).toHaveText(['one']);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(marks).toHaveText(['new', 'next']);
  // Two adjacent typing transactions are undone as a single history event.
  await page.locator('#file-modal-body').evaluate(body => {
    const view = body._cmView;
    const from = view.state.doc.line(2).from;
    for (const pos of [from, from + 1]) {
      view.dispatch({ changes: { from: pos, insert: '\n' }, userEvent: 'input.type' });
    }
  });
  await expect(marks).toHaveText(['new', 'next']);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.cm-line')).toHaveCount(4);
  await expect(marks).toHaveText(['new', 'next']);
});
