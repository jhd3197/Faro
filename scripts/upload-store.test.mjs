import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { create } from 'zustand';
import ts from 'typescript';

// Run the real store, substituting only the IPC boundary and UI preferences.
const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const pure = (path, deps = {}) => {
  const exports = {};
  vm.runInNewContext(compile(path), { exports, require: name => deps[name] });
  return exports;
};
const code = compile('../src/stores/transfersStore.ts');
const transferSummary = pure('../src/lib/transferSummary.ts');
const uploadOutcome = pure('../src/lib/uploadOutcome.ts', { './transferSummary': transferSummary });
const settingsNav = pure('../src/lib/settingsNav.ts');
async function harness(options = {}) {
  const calls = [];
  const toasts = [];
  const settings = { overwritePolicy: 'overwrite', promptOnOverwrite: !!options.prompt,
    autoOpenTransferPanel: options.autoOpen ?? true,
    setOverwritePolicy: v => { settings.overwritePolicy = v; }, setPromptOnOverwrite: v => { settings.promptOnOverwrite = v; } };
  let event;
  let seq = 0;
  const single = { path: 'C:\\été\\index.html', kind: 'file', files: 1, directories: 0, size: 4, directoryPaths: [], fingerprint: 'file-fingerprint' };
  const folder = { path: 'C:\\été\\dist', kind: 'directory', files: 2, directories: 2, size: 8, directoryPaths: ['dist', 'dist/assets'], fingerprint: 'tree-fingerprint' };
  const start = (kind, args) => {
    calls.push([kind, ...args]);
    if (options.startError && kind === 'directory') throw new Error('assets: permission denied');
    const ids = Array.from({ length: kind === 'directory' && !options.stream ? 2 : 1 }, () => `transfer-${++seq}`);
    for (const id of ids) event('added', { id, status: options.fileError ? 'error' : 'done', transferred: options.volumeMismatch ? 3 : 4, size: 4, source: args[1], kind: 'upload', error: options.fileError ? 'network interrupted' : undefined });
    return kind === 'directory' ? ids : ids[0];
  };
  const ipc = {
    startDownload: async (...args) => start('download', args),
    startDirectoryUpload: async (...args) => start('directory', args),
    startUpload: async (...args) => start('file', args),
    capabilities: async () => ({ hasDirectories: true, canRename: true }),
    createDirectory: async (...args) => {
      calls.push(['mkdir', ...args]);
      if (options.mkdirError) throw new Error('Cannot create staging folder');
    },
    listDirectory: async () => {
      if (options.listError) throw new Error('Cannot read destination');
      return options.existing ?? [];
    },
    renamePath: async (...args) => calls.push(['publish', ...args]),
    transferForgetFinished: async ids => calls.push(['forget', ...ids]),
    transferRetry: async id => {
      calls.push(['retry', id]);
      if (options.retryError) throw new Error('This transfer never started.');
    },
  };
  const dependencies = {
    zustand: { create },
    '@/lib/ipc': {
      ipc,
      inspectUploadPaths: async (paths) => {
        if (options.inspectError) throw new Error('Unreadable selection');
        return paths.map(path => path === folder.path ? folder : single);
      },
      verifyUploadDirectories: async (...args) => {
        calls.push(['verify', ...args]);
        if (options.verifyError) throw new Error('assets directory missing');
      },
      onTransferEvent: async (cb) => { event = cb; return () => {}; },
      onTransferProgressBatch: async () => () => {},
      onTransferQueue: async () => () => {},
    },
    './settingsStore': { useSettings: { getState: () => settings } },
    './toastStore': { toast: Object.fromEntries(['error', 'info', 'success'].map(kind =>
      [kind, (title, message, action, opts) => toasts.push({ kind, title, message, action, ...opts })])) },
    '@/lib/errors': { messageOf: e => e.message },
    '@/lib/settingsNav': settingsNav,
    '@/lib/transferSummary': transferSummary,
    '@/lib/uploadOutcome': uploadOutcome,
    './tipsStore': { useTips: { getState: () => ({ trigger() {} }) } },
    './conflictStore': { useConflicts: { getState: () => ({
      ask: async info => {
        calls.push(['prompt', info]);
        if (!options.decision) throw new Error('unexpected conflict prompt');
        return options.decision;
      },
    }) } },
    '@/lib/format': { baseName: path => path.split(/[\\/]/).pop() },
    '@/lib/types': { LOCAL_SESSION: 'local' },
  };
  const exports = {};
  vm.runInNewContext(code, { exports, crypto: webcrypto, require: name => {
    assert.ok(dependencies[name], `unexpected dependency ${name}`);
    return dependencies[name];
  } });
  const store = exports.useTransfers;
  await store.getState().initListeners();
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return { store, single, folder, calls, settle, toasts, settings, emit: (kind, t) => event(kind, t) };
}
const upload = (id, status, more) => ({ id, status, kind: 'upload', source: `C:/site/${id}`, destination: `/www/${id}`, transferred: 4, size: 4, ...more });

test('the automatic panel setting governs uploads and downloads alike', async () => {
  for (const autoOpen of [true, false]) {
    const { store, single, emit } = await harness({ autoOpen });
    const open = () => [store.getState().panelOpen, store.getState().panelOpen && store.getState().uploadReportsOpen];
    emit('added', upload('d', 'queued', { kind: 'download' }));
    assert.equal(store.getState().panelOpen, autoOpen, 'download');
    store.getState().setPanelOpen(false);
    await store.getState().enqueueUploads('server', [single], '/target');
    assert.deepEqual(open(), [autoOpen, autoOpen], 'upload');
    assert.equal(store.getState().uploadReportsOpen, autoOpen, 'results follow the same rule');
    store.getState().setPanelOpen(true);
    store.getState().autoOpenPanel();
    await store.getState().enqueueUploads('server', [single], '/target');
    assert.deepEqual(open(), [true, true], 'an open panel is never closed, and an explicit open always wins');
  }
});

test('Clear finished retires completed uploads and keeps what needs attention', async () => {
  const { store, single, calls, settle, emit } = await harness();
  for (let i = 0; i < 4; i++) await store.getState().enqueueUploads('server', [single], `/target${i}`);
  await settle();
  const ids = store.getState().uploadReports.map(r => r.transferIds[0]);
  emit('updated', upload(ids[2], 'transferring'));
  emit('error', upload(ids[3], 'error', { error: 'network', recovery: 'retry' }));
  emit('done', upload('loose', 'done'));
  emit('error', upload('broken', 'error', { error: 'network' }));
  store.getState().clearFinished();
  assert.deepEqual(Array.from(store.getState().uploadReports, r => r.destination), ['/target2', '/target3']);
  assert.deepEqual(Object.keys(store.getState().byId).sort(), [ids[2], ids[3], 'broken'].sort());
  assert.deepEqual(calls.filter(c => c[0] === 'forget').flatMap(c => c.slice(1)).sort(), [ids[0], ids[1], 'loose'].sort());

  store.getState().dismiss(ids[2]);
  assert.ok(store.getState().byId[ids[2]], 'running work cannot be dismissed');
  store.getState().dismiss('broken');
  store.getState().dismissReport(store.getState().uploadReports[1].id);
  assert.deepEqual(Object.keys(store.getState().byId), [ids[2]]);
  assert.equal(store.getState().uploadReports.length, 1);
});

const resultFor = (store, index = 0) => {
  const { uploadReports, byId } = store.getState();
  return uploadOutcome.uploadResult(uploadReports[index], byId);
};

for (const status of ['error', 'canceled']) {
  test(`dismissing a ${status} row keeps the terminal result and lets Clear finished remove it`, async () => {
    const { store, single, calls, emit } = await harness({ fileError: true });
    await store.getState().enqueueUploads('server', [single], '/target');
    const [id] = store.getState().uploadReports[0].transferIds;
    emit('updated', upload(id, status, { transferred: 2 }));
    const before = resultFor(store);
    store.getState().dismiss(id);
    const after = resultFor(store);
    assert.equal(after.pending, false);
    assert.equal(after.status, status === 'error' ? 'Upload failed' : 'Upload canceled');
    assert.equal(after.status, before.status);
    assert.equal(after.bytesSent, 2);
    assert.equal(after.rows.filter(Boolean).length, 0, 'no action on a forgotten transfer');
    store.getState().clearFinished();
    assert.equal(store.getState().uploadReports.length, 0);
    assert.equal(calls.filter(c => c[0] === 'forget').length, 1);
  });
}

test('dismissing one failed row keeps the other failures and active transfers actionable', async () => {
  const { store, folder, single, emit, settle, calls } = await harness({ fileError: true });
  await store.getState().enqueueUploads('server', [folder, single], '/target', true);
  const [a, b, c] = store.getState().uploadReports[0].transferIds;
  emit('updated', upload(c, 'transferring'));
  store.getState().dismiss(a);
  store.getState().clearFinished();
  assert.equal(resultFor(store).pending, true);
  assert.deepEqual(Object.keys(store.getState().byId), [b, c]);
  emit('done', upload(c, 'done'));
  store.getState().clearFinished();
  assert.equal(resultFor(store).status, 'Upload partially complete');
  assert.equal(resultFor(store).tally.failed, 2);
  assert.deepEqual(Object.keys(store.getState().byId), [b, c]);
  emit('done', upload(b, 'done'));
  await settle();
  assert.equal(resultFor(store).complete, false);
  assert.equal(calls.some(c => c[0] === 'publish'), false);
  store.getState().clearFinished();
  assert.equal(store.getState().uploadReports.length, 0);
  assert.deepEqual(Object.keys(store.getState().byId), []);
});

test('a dismissed replacement is terminal while a missing sibling still waits for its first event', async () => {
  const { store, folder, emit } = await harness({ fileError: true });
  await store.getState().enqueueUploads('server', [folder], '/target');
  const [parent, other] = store.getState().uploadReports[0].transferIds;
  emit('updated', upload(parent, 'error', { recovery: 'perFile', replacedBy: ['child'] }));
  emit('done', upload(other, 'done'));
  assert.equal(resultFor(store).pending, true);
  store.getState().clearFinished();
  assert.equal(store.getState().uploadReports.length, 1);
  emit('error', upload('child', 'error'));
  store.getState().dismiss('child');
  assert.equal(resultFor(store).status, 'Upload partially complete');
  store.getState().clearFinished();
  assert.equal(store.getState().uploadReports.length, 0);
  assert.deepEqual(Object.keys(store.getState().byId), []);
});

test('dismiss and clear work even when a folder reports its replacement IDs late', async () => {
  const { store, folder, emit } = await harness({ fileError: true, stream: true });
  await store.getState().enqueueUploads('server', [folder], '/target');
  const [parent] = store.getState().uploadReports[0].transferIds;
  emit('error', upload(parent, 'error', { recovery: 'perFile' }));
  emit('done', upload('done', 'done'));
  emit('error', upload('lost', 'error'));
  store.getState().dismiss('lost');
  store.getState().clearFinished();
  assert.equal(resultFor(store).pending, true);
  emit('updated', upload(parent, 'error', { recovery: 'perFile', replacedBy: ['done', 'lost'] }));
  assert.equal(resultFor(store).status, 'Upload partially complete');
  assert.equal(resultFor(store).done, 1);
  assert.equal(resultFor(store).failed, 1);
  store.getState().clearFinished();
  assert.equal(store.getState().uploadReports.length, 0);
  assert.deepEqual(Object.keys(store.getState().byId), []);
});

test('a refused retry is explained on its row and cleared when the row moves', async () => {
  const { store, emit } = await harness({ retryError: true });
  emit('error', upload('x', 'error', { error: 'network' }));
  await store.getState().retry('x');
  assert.equal(store.getState().actionErrors.x, 'This transfer never started.');
  assert.equal(store.getState().byId.x.error, 'network', 'the original failure stays');
  emit('updated', upload('x', 'queued'));
  assert.equal(store.getState().actionErrors.x, undefined);
});

test('a remembered choice says what changes and how to change it back', async () => {
  for (const remember of [true, false]) {
    const { store, single, toasts, settings } = await harness({
      prompt: true, existing: [{ name: 'index.html', size: 3 }], decision: { action: 'skip', applyToAll: true, remember },
    });
    await store.getState().enqueueUploads('server', [single], '/target');
    assert.equal(settings.promptOnOverwrite, !remember);
    assert.equal(settings.overwritePolicy, remember ? 'skip' : 'overwrite');
    const notice = toasts.find(t => t.action);
    assert.equal(!!notice, remember);
    if (remember) {
      assert.match(notice.message, /skipped/);
      assert.equal(notice.action.settings.focus, settingsNav.SETTINGS_FOCUS.existingFiles);
    }
  }
});

test('a big batch counts up in one card', async () => {
  const { emit, toasts } = await harness();
  for (const id of ['a', 'b', 'c']) emit('added', upload(id, 'queued'));
  for (const id of ['a', 'b', 'c']) emit('done', upload(id, 'done'));
  emit('added', upload('later', 'queued'));
  emit('done', upload('later', 'done'));
  const cards = toasts.filter(t => t.kind === 'success');
  assert.equal(new Set(cards.map(t => t.id)).size, 2, 'one card per batch');
  assert.deepEqual(cards.map(t => t.message), ['Uploaded a', '2 files, last b', '3 files, last c', 'Uploaded later']);
});

for (const side of ['local', 'remote']) {
  for (const action of ['cancel', 'skip', 'overwrite']) {
    test(`unreadable ${side} destination waits for permission before writing (${action})`, async () => {
      const { store, single, folder, calls } = await harness({
        prompt: true, listError: true, decision: { action, applyToAll: true, remember: true },
      });
      if (side === 'local') {
        await store.getState().enqueueDownloads('server', [{ kind: 'file', path: '/index.html' }], 'C:/target');
      } else {
        await store.getState().enqueueUploads('server', [single, folder], '/target');
      }
      assert.equal(calls[0][0], 'prompt');
      assert.equal(calls[0][1].unchecked, true);
      assert.equal(calls[0][1].side, side);
      assert.equal(calls.filter(([kind]) => kind === 'prompt').length, 1);
      const writes = calls.filter(([kind]) => ['file', 'directory', 'download'].includes(kind));
      assert.equal(writes.length, action === 'overwrite' ? (side === 'local' ? 1 : 2) : 0);
      for (const write of writes) assert.equal(write[4], 'overwrite');
    });
  }
}

test('skipping a whole folder counts files in its inventory alongside successful files', async () => {
  const { store, single, folder, calls } = await harness({
    prompt: true, existing: [{ name: 'dist' }], decision: { action: 'skip' },
  });
  await store.getState().enqueueUploads('server', [single, folder], '/target');
  const report = store.getState().uploadReports[0];
  assert.equal(report.files, 3);
  assert.equal(report.skipped, 2);
  assert.equal(report.skippedFolders, 2);
  assert.equal(resultFor(store).done, 1);
  assert.equal(resultFor(store).status, 'Upload finished, some files skipped');
  assert.equal(calls.some(([kind]) => kind === 'directory'), false);
});

test('skip all uses the full inventory even when the destination cannot be read', async () => {
  const { store, single, folder, calls } = await harness({
    prompt: true, listError: true, decision: { action: 'skip', applyToAll: true },
  });
  await store.getState().enqueueUploads('server', [folder, single], '/target');
  assert.equal(calls.filter(([kind]) => kind === 'prompt').length, 1);
  assert.equal(resultFor(store).skipped, 3);
  assert.equal(resultFor(store).status, 'Upload skipped');
  assert.equal(resultFor(store).rows.length, 0);
});

test('a skipped empty directory counts no files and never publishes a staging folder', async () => {
  const { store, folder, calls, settle } = await harness({
    prompt: true, existing: [{ name: 'dist' }], decision: { action: 'skip' },
  });
  Object.assign(folder, { files: 0, size: 0 });
  await store.getState().enqueueUploads('server', [folder], '/target', true);
  await settle();
  assert.equal(resultFor(store).skipped, 0);
  assert.equal(resultFor(store).status, 'Upload skipped');
  assert.equal(store.getState().uploadReports[0].skippedFolders, 2);
  assert.equal(calls.some(([kind]) => kind === 'verify' || kind === 'publish'), false);
});

test('a listed collision keeps its facts and an empty listing does not prompt', async () => {
  const { store, single, calls } = await harness({
    prompt: true, existing: [{ name: 'index.html', size: 34 }], decision: { action: 'rename' },
  });
  await store.getState().enqueueUploads('server', [single], '/target');
  assert.equal(calls[0][1].existingSize, 34);
  assert.equal(calls[0][1].unchecked, false);
  assert.equal(calls[1][4], 'rename');
  const empty = await harness({ prompt: true });
  await empty.store.getState().enqueueUploads('server', [single], '/empty');
  assert.equal(empty.calls[0][0], 'file');
});

test('mixed upload queues every file and folder with the inventoried fingerprint', async () => {
  const { store, single, folder, calls, settle } = await harness();
  await store.getState().enqueueUploads('server', [single, folder], '/target/subfolder');
  await settle();
  const report = store.getState().uploadReports[0];
  assert.equal(report.files, 3);
  assert.equal(report.transferIds.length, 3);
  assert.equal(report.validation, 'done');
  assert.equal(report.verifiedDirectories, 2);
  assert.equal(calls.find(call => call[0] === 'directory')[3], '/target/subfolder');
  assert.equal(calls.find(call => call[0] === 'directory')[5], 'tree-fingerprint');
});
test('preparation errors are retained when the progress panel is hidden', async () => {
  const { store, folder } = await harness({ startError: true });
  await store.getState().enqueueUploads('server', [folder], '/target');
  store.getState().setPanelOpen(false);
  assert.equal(store.getState().uploadReports[0].errors.length, 1);
  assert.equal(store.getState().uploadReports[0].retryItems[0].path, folder.path);
});
test('an inventory error prevents every remote mutation', async () => {
  const { store, folder, calls } = await harness({ inspectError: true });
  await store.getState().enqueueUploads('server', [folder], '/target', true);
  assert.equal(calls.length, 0);
  assert.equal(store.getState().uploadReports[0].errors.length, 1);
});
test('upload reports can be hidden and reopened without losing failures or transfer rows', async () => {
  const { store, folder } = await harness({ fileError: true });
  await store.getState().enqueueUploads('server', [folder], '/target');
  const reportId = store.getState().uploadReports[0].id;
  store.getState().setUploadReportsOpen(false);
  assert.equal(store.getState().uploadReportsOpen, false);
  assert.equal(store.getState().uploadReports[0].id, reportId);
  assert.equal(Object.values(store.getState().byId).filter(t => t.status === 'error').length, 2);
  store.getState().setPanelOpen(false);
  store.getState().togglePanel();
  assert.equal(store.getState().uploadReportsOpen, true);
  assert.equal(store.getState().uploadReports[0].id, reportId);
});
test('a new upload reopens hidden reports and closing Transfers hides both panels', async () => {
  const { store, single } = await harness();
  store.getState().setUploadReportsOpen(false);
  await store.getState().enqueueUploads('server', [single], '/target');
  assert.equal(store.getState().uploadReportsOpen, true);
  store.getState().setPanelOpen(false);
  assert.equal(store.getState().uploadReportsOpen, false);
  assert.equal(store.getState().panelOpen, false);
});
test('staged publication happens once, only after final verification', async () => {
  const { store, folder, calls, settle } = await harness();
  await store.getState().enqueueUploads('server', [folder], '/target', true);
  await settle();
  assert.equal(calls.filter(call => call[0] === 'publish').length, 1);
  assert.ok(calls.findIndex(call => call[0] === 'verify') < calls.findIndex(call => call[0] === 'publish'));
  assert.match(store.getState().uploadReports[0].destination, /^\/target\/release-/);
});
for (const options of [{ fileError: true }, { verifyError: true }, { volumeMismatch: true }]) {
  test(`staging cannot publish after ${Object.keys(options)[0]}`, async () => {
    const { store, folder, calls, settle } = await harness(options);
    await store.getState().enqueueUploads('server', [folder], '/target', true);
    await settle();
    assert.equal(calls.filter(call => call[0] === 'publish').length, 0);
    assert.notEqual(store.getState().uploadReports[0].validation, 'done');
  });
}

test('retry starts only failed items and publishes the original staged batch exactly once', async () => {
  const options = { startError: true };
  const { store, folder, single, calls, settle } = await harness(options);
  await store.getState().enqueueUploads('server', [single, folder], '/target', true);
  const failed = store.getState().uploadReports[0];
  const { stagedPath, finalPath } = failed.publication;
  assert.equal(failed.transferIds.length, 1);
  assert.equal(failed.retryItems.length, 1);
  assert.ok(!calls.some(([op]) => op === 'publish'));
  options.startError = false;
  const retry = () => store.getState().startPendingUploads(failed.id);
  await Promise.all([retry(), retry()]);
  await settle();
  await retry();
  const { uploadReports, byId } = store.getState();
  assert.equal(uploadReports.length, 1);
  const [report] = uploadReports;
  assert.equal(report.id, failed.id);
  assert.equal(report.files, 3);
  assert.equal(report.transferIds.length, 3);
  assert.equal(report.transferIds[0], failed.transferIds[0]);
  assert.equal(report.errors.length + report.retryItems.length, 0);
  assert.equal(report.destination, finalPath);
  assert.equal(uploadOutcome.uploadResult(report, byId).complete, true);
  assert.deepEqual(calls.map(([op]) => op), ['mkdir', 'file', 'directory', 'directory', 'verify', 'publish']);
  assert.deepEqual(calls[3], ['directory', 'server', folder.path, stagedPath, 'overwrite', folder.fingerprint]);
  assert.deepEqual(calls[5], ['publish', 'server', stagedPath, finalPath]);
});

for (const failure of ['inspectError', 'mkdirError']) {
  test(`a retry after ${failure} still creates and validates a stage before publication`, async () => {
    const options = { [failure]: true };
    const { store, folder, calls, settle } = await harness(options);
    await store.getState().enqueueUploads('server', [folder], '/target', true);
    const [report] = store.getState().uploadReports;
    assert.ok(!calls.some(([op]) => op === 'directory'));
    options[failure] = false;
    await store.getState().startPendingUploads(report.id);
    await settle();
    const [mkdir, start, verify, publish] = calls.slice(-4);
    const stage = `/target/.faro-staging-${report.id}`;
    assert.deepEqual(mkdir, ['mkdir', 'server', stage]);
    assert.equal(start[3], stage);
    assert.equal(verify[0], 'verify');
    assert.deepEqual(publish, ['publish', 'server', stage, `/target/release-${report.id}`]);
  });
}

test('a successful staged retry cannot publish while another item is still failed', async () => {
  const options = { startError: true, fileError: true };
  const { store, folder, single, calls, emit, settle } = await harness(options);
  await store.getState().enqueueUploads('server', [single, folder], '/target', true);
  const [report] = store.getState().uploadReports;
  options.startError = options.fileError = false;
  await store.getState().startPendingUploads(report.id);
  await settle();
  assert.ok(!calls.some(([op]) => op === 'publish'));
  assert.equal(store.getState().uploadReports[0].validation, 'waiting');
  emit('done', upload(report.transferIds[0], 'done'));
  await settle();
  assert.equal(calls.filter(([op]) => op === 'publish').length, 1);
});

test('overlapping validation passes publish each ready stage once', async () => {
  const { store, folder, calls } = await harness({ fileError: true });
  for (const dir of ['/a', '/b']) await store.getState().enqueueUploads('server', [folder], dir, true);
  // Both reports became ready together, as when progress updates arrive in a batch.
  const byId = Object.fromEntries(Object.keys(store.getState().byId).map(id => [id, upload(id, 'done')]));
  store.setState({ byId });
  await Promise.all([store.getState().validateUploads(), store.getState().validateUploads()]);
  const targets = calls.filter(([op]) => op === 'publish').map(c => c[3]);
  assert.equal(targets.length, 2);
  assert.equal(new Set(targets).size, 2);
});

test('"Only changed" never asks about uploads, and downloads still ask', async () => {
  const existing = [{ name: 'index.html', size: 4 }];
  const up = await harness({ prompt: true, existing });
  up.settings.overwritePolicy = 'update';
  await up.store.getState().enqueueUploads('server', [up.single], '/target');
  assert.deepEqual(up.calls.filter(c => c[0] === 'prompt'), []);
  assert.ok(up.calls.find(c => c[0] === 'file').includes('update'));

  const down = await harness({ prompt: true, existing, decision: { action: 'skip' } });
  down.settings.overwritePolicy = 'update';
  await down.store.getState().enqueueDownloads('server', [{ path: '/site/index.html', kind: 'file', size: 4 }], 'C:/site');
  assert.equal(down.calls.filter(c => c[0] === 'prompt').length, 1, 'a local file is never replaced silently');
  assert.ok(!down.calls.some(c => c[0] === 'download'));
});
