// The NativeScript HMR entry calls the original LiveSync hook after applying
// modules. On iOS that hook recreates the root view and its preview controller.
function preservePresentationState(hot, globals, presentationModules) {
  if (!hot) return;
  const originalLiveSync = Symbol.for('OriginalLiveSync');
  const refresh = globals[originalLiveSync];
  if (typeof refresh !== 'function') return;

  const allowed = new Set(presentationModules);
  const apply = hot.apply;
  let preserveRoot = false;
  hot.apply = async function (...args) {
    preserveRoot = false;
    const modules = await apply.apply(this, args);
    preserveRoot = !!modules?.length && modules.every(id => allowed.has(id));
    return modules;
  };

  globals[originalLiveSync] = function (...args) {
    const preserve = preserveRoot;
    preserveRoot = false;
    // Presentation owners already repainted. Mixed and ordinary updates still
    // use the original iOS LiveSync behavior.
    if (!preserve || args.length) return refresh.apply(this, args);
  };
}

module.exports = function (source, map) {
  const { modules } = this.getOptions();
  this.callback(null, `${source}\n(${preservePresentationState})(module.hot, global, ${JSON.stringify(modules)});\n`, map);
};
