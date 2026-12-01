const { buildKotlin, checkAndroidRuntime } = require('../../scripts/kotlin-build.cjs');
const { buildGoSsh } = require('../../scripts/go-ssh-build.cjs');
const { clearWatchMarker } = require('../../scripts/apple-watch-embed.cjs');

module.exports = function (hookArgs) {
  // NativeScript parses hooks with an older JavaScript parser; avoid optional chaining.
  const { platform, release } = hookArgs.prepareData;
  if (platform === 'android') checkAndroidRuntime();
  if (platform === 'ios') clearWatchMarker();
  return buildKotlin(platform, release ? 'release' : 'debug').then(function () {
    return buildGoSsh(platform);
  });
};
