/** Loads app modules by their path under app/, with native modules and packages replaced by stand-ins. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '../..');
const APP = path.join(ROOT, 'app');
const compiled = new Map();

function compile(file) {
  if (!compiled.has(file)) {
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    compiled.set(file, vm.runInThisContext(`(function (exports, require, global) {${outputText}\n})`, { filename: file }));
  }
  return compiled.get(file);
}

/** Stands in for a native module nothing here depends on: any property, call or construction gives another one. */
function inert() {
  return new Proxy(function () {}, {
    get: (_target, name) => name === Symbol.toPrimitive ? () => '' : name === 'then' ? undefined : inert(),
    apply: () => inert(),
    construct: () => inert(),
  });
}

/** Load app modules; `native` maps module paths under app/, or packages, to stand-ins. */
function appLoader(native, globals = {}) {
  const cache = new Map();
  const resolve = (from, name) => {
    const base = name.startsWith('~/') ? path.join(APP, name.slice(2)) : path.resolve(path.dirname(from), name);
    return [`${base}.ts`, path.join(base, 'index.ts')].find((candidate) => fs.existsSync(candidate)) ?? `${base}.ts`;
  };
  const load = (file) => {
    if (cache.has(file)) return cache.get(file);
    const id = path.relative(APP, file).replace(/\.ts$/, '');
    if (id in native) return native[id];
    if (id.startsWith('native/')) return inert();
    const exports = {};
    cache.set(file, exports);
    compile(file)(exports, (name) => name.startsWith('.') || name.startsWith('~') ? load(resolve(file, name)) : native[name] ?? inert(), globals);
    return exports;
  };
  return (id) => load(path.join(APP, `${id}.ts`));
}

module.exports = { appLoader };
