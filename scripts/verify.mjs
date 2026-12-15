#!/usr/bin/env node
/**
 * Post-build verification for dsh-weaveflow. Keeps the checks fast and
 * dependency-free so `pnpm verify` can run after every build.
 */
import { readFile, stat, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const failures = [];
const checks = [];

function ok(message) {
  checks.push(message);
  console.log(`  ✓ ${message}`);
}
function fail(message) {
  failures.push(message);
  console.error(`  ✗ ${message}`);
}
async function exists(rel) {
  try {
    await access(resolve(ROOT, rel), constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
function assert(condition, message) {
  if (condition) ok(message);
  else fail(message);
  return condition;
}

async function verifyManifest() {
  console.log('manifest');
  const pkg = JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8'));
  assert(pkg.name === 'dsh-weaveflow', 'package name is dsh-weaveflow');
  assert(pkg.main === './dist/host/index.js', 'main points at dist/host/index.js');
  assert(pkg.exports?.['.'] === './dist/host/index.js', 'exports[.] points at dist/host/index.js');
  assert(pkg.exports?.['./client'] === './dist/client/client.js', 'exports[./client] points at dist/client/client.js');
  assert(pkg.icon === './icon.svg' && pkg.exports?.['./icon'] === './icon.svg', 'icon exported');
  assert(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch declared');
  assert(pkg.dsh?.client?.platform === 'web', 'dsh.client.platform = web');
  assert(pkg.dsh?.client?.immediately === true, 'dsh.client.immediately = true');
  assert(Array.isArray(pkg.dsh?.client?.inject), 'dsh.client.inject is an array');
  assert(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.includes('0.3.0-rc.1'), 'engines.dsh covers 0.3.0-rc.1');
  assert(Array.isArray(pkg.files) && pkg.files.includes('dist') && pkg.files.includes('cordis.patch.yml'), 'files list includes dist and cordis.patch.yml');
  for (const rel of ['cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json', 'docs/DETAIL.md', 'README.md']) {
    assert(await exists(rel), `package file exists: ${rel}`);
  }
  const patch = await readFile(resolve(ROOT, 'cordis.patch.yml'), 'utf8');
  assert(patch.includes('dsh-weaveflow'), 'cordis.patch.yml references dsh-weaveflow');
  for (const lang of ['zh', 'en']) {
    const locale = JSON.parse(await readFile(resolve(ROOT, `locale/${lang}.json`), 'utf8'));
    assert(typeof locale.meta?.title === 'string' && locale.meta.title.length > 0, `locale/${lang}.json meta.title present`);
    assert(typeof locale.meta?.description === 'string' && locale.meta.description.length > 0, `locale/${lang}.json meta.description present`);
    if (locale.meta?.detail) {
      assert(await exists(locale.meta.detail), `locale/${lang}.json meta.detail target exists: ${locale.meta.detail}`);
    }
  }
}

async function verifyHost() {
  console.log('host bundle');
  if (!(await exists('dist/host/index.js'))) {
    fail('dist/host/index.js missing (run pnpm build)');
    return;
  }
  const size = (await stat(resolve(ROOT, 'dist/host/index.js'))).size;
  assert(size > 10_000, `host bundle is non-trivial (${size} bytes)`);
  const text = await readFile(resolve(ROOT, 'dist/host/index.js'), 'utf8');
  assert(!/from\s+["']@deepseek-ai\//.test(text), 'host bundle has no @deepseek-ai runtime imports');
  let mod;
  try {
    mod = await import(pathToFileURL(resolve(ROOT, 'dist/host/index.js')).href);
  } catch (error) {
    fail(`host bundle imports cleanly: ${error.message}`);
    return;
  }
  ok('host bundle imports cleanly');
  const plugin = mod.default ?? mod;
  assert(typeof plugin.apply === 'function' || typeof mod.apply === 'function', 'host exports apply()');
  assert(plugin.name === 'dsh-weaveflow' || mod.name === 'dsh-weaveflow', 'host exports name');
  assert(typeof mod.createPlugin === 'function' || typeof plugin.apply === 'function', 'host has a plugin factory/apply');
  // Guard against accidental top-level side effects at import time: importing must not require DSH services.
  const injected = plugin.inject ?? mod.inject;
  if (injected !== undefined) ok('host declares inject metadata');
}

async function verifyClient() {
  console.log('client bundle');
  if (!(await exists('dist/client/client.js'))) {
    fail('dist/client/client.js missing (run pnpm build)');
    return;
  }
  const size = (await stat(resolve(ROOT, 'dist/client/client.js'))).size;
  assert(size > 20_000, `client bundle is non-trivial (${size} bytes)`);
  const text = await readFile(resolve(ROOT, 'dist/client/client.js'), 'utf8');
  assert(text.includes('window.__ModuleLoader__.load('), 'client bundle wraps window.__ModuleLoader__.load');
  let captured = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) {
          captured = definition;
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
  };
  try {
    vm.runInNewContext(text, sandbox, { filename: 'dist/client/client.js', timeout: 5000 });
    ok('client bundle evaluates in a window.__ModuleLoader__ sandbox');
  } catch (error) {
    fail(`client bundle evaluates: ${error.message}`);
    return;
  }
  assert(!!captured && captured.id === 'dsh-weaveflow', 'client definition id is dsh-weaveflow');
  assert(!!captured && typeof captured.factory === 'function', 'client definition factory is a function');
  const required = [...new Set([...text.matchAll(/require\((["'])([^"']+)\1\)/g)].map((match) => match[2]))];
  const allowed = new Set(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime']);
  const unexpected = required.filter((id) => !allowed.has(id));
  assert(unexpected.length === 0, `client requires only shell modules (found: ${required.join(', ') || 'none'})`);
  const codeOnly = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  assert(!/crypto\.randomUUID/.test(codeOnly), 'client code does not call crypto.randomUUID');
  assert(!/crypto\.subtle/.test(codeOnly), 'client code does not call crypto.subtle');

  // Execute the factory in a minimal stub environment to catch module-scope crashes
  // (e.g. touching document at import time). Only module-scope side effects run
  // here; React components are not rendered.
  const requireStub = (id) => {
    if (id === 'react') {
      const context = () => ({ Provider: function Provider() { return null; }, Consumer: function Consumer() { return null; }, displayName: null });
      const identity = (value) => value ?? function Empty() { return null; };
      return new Proxy(
        {},
        {
          get(target, prop) {
            if (prop === '__esModule') return true;
            if (prop === 'default') return target;
            if (prop === 'createContext') return context;
            if (prop === 'forwardRef' || prop === 'memo') return identity;
            if (prop === 'createElement') return (...args) => ({ type: args[0], props: args[1] });
            if (prop === 'Fragment' || prop === 'StrictMode' || prop === 'Suspense') return Symbol(String(prop));
            if (typeof prop === 'string' && /^use[A-Z]/.test(prop)) return () => undefined;
            return function ReactStub() { return null; };
          },
        },
      );
    }
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') {
      return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment'), jsxDEV: () => null };
    }
    return {};
  };
  try {
    const exportsObj = captured.factory(requireStub);
    const plugin = exportsObj?.default ?? exportsObj;
    assert(!!exportsObj && (typeof plugin?.apply === 'function' || typeof exportsObj.apply === 'function'), 'client factory returns a plugin with apply()');
    assert(!!exportsObj && (plugin?.name === 'dsh-weaveflow' || exportsObj.name === 'dsh-weaveflow'), 'client plugin name is dsh-weaveflow');
    ok('client factory executes without module-scope errors');
  } catch (error) {
    fail(`client factory executes: ${error.message}`);
  }
}

async function verifyDocs() {
  console.log('docs');
  for (const rel of ['README.md', 'docs/DETAIL.md', 'docs/dsh_03_api_probe.md', 'docs/INTERNAL_API.md']) {
    if (await exists(rel)) ok(`docs present: ${rel}`);
    else fail(`docs missing: ${rel}`);
  }
  if (await exists('docs/dsh_03_api_probe.md')) {
    const probe = await readFile(resolve(ROOT, 'docs/dsh_03_api_probe.md'), 'utf8');
    assert(probe.length > 3000 && probe.includes('0.3.0-rc.1'), 'API probe document records the 0.3.0-rc.1 findings');
  }
}

async function main() {
  console.log('dsh-weaveflow verify');
  await verifyManifest();
  await verifyHost();
  await verifyClient();
  await verifyDocs();
  console.log('');
  if (failures.length > 0) {
    console.error(`FAILED ${failures.length} check(s):`);
    for (const message of failures) console.error(`  - ${message}`);
    process.exitCode = 1;
  } else {
    console.log(`OK — ${checks.length} checks passed`);
  }
}

main().catch((error) => {
  console.error(`verify crashed: ${error?.stack || error}`);
  process.exitCode = 1;
});
