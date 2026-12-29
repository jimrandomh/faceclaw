const webpack = require("@nativescript/webpack");
const { resolve } = require("path");

module.exports = (env) => {
	webpack.init(env);

	if (env.hmr) {
		const presentationModules = [
			'app/apps/launcher/_launcher-entry-icon.ts',
			'app/apps/launcher/_launcher-folder-chrome.ts',
			'app/apps/launcher/_launcher-folder-transition.ts',
			'app/apps/launcher/_launcher-folder-layout.ts',
			'app/ui/_menu-highlight-style.ts',
			'app/apps/calculator/_tab-style.ts',
			'app/apps/calendar/_selection-style.ts',
			'app/apps/compass/_heading-style.ts',
			'app/apps/weather/_forecast-style.ts',
			'app/apps/files/_browser-style.ts',
			'app/apps/glanceboard/_preview-style.ts',
			'app/apps/notifications/_card-style.ts',
			'app/apps/timer/_timer-style.ts',
			'app/ui/dashboard/_settings-panel-style.ts',
			'app/apps/onboarding/_text-preview-style.ts',
			'app/apps/developer/_input-events-style.ts',
			'app/apps/evenhub/_scrollbar-style.ts',
			'app/apps/music/_now-playing-style.ts',
			'app/apps/microphones/_levels-style.ts',
			'app/apps/ai-chat/_conversation-style.ts',
			'app/apps/transcribe/_transcript-style.ts',
			'app/apps/translate/_translation-style.ts',
			'app/apps/teleprompter/_reader-style.ts',
			'app/apps/health/_glance-style.ts',
			'app/apps/nightscout/_nightscout-style.ts',
		];
		webpack.chainWebpack((config) => {
			// Let the owners accept these leaf updates and repaint their live UI.
			const exclusions = config.module.rule('hmr-core').exclude;
			for (const path of presentationModules) exclusions.add(resolve(__dirname, path));
			if (env.ios) {
				config.module.rule('bundle')
					.use('faceclaw-ios-hmr')
					.before('nativescript-hot-loader')
					.loader(resolve(__dirname, 'scripts/ios-presentation-hmr.cjs'))
					.options({ modules: presentationModules.map(path => `./${path}`) });
			}
		});
	}

	if (env.ios) {
		// iOS explicitly registers its shared onboarding XML pages in
		// onboarding-register.ios.ts. Skip Android's remaining pages and
		// their Android-only service/worker dependencies.
		webpack.chainWebpack((config) => {
			const entry = config.entry('bundle');
			entry.values().forEach((value) => {
				if (value.includes('virtual-entry-typescript')) entry.delete(value);
			});
		});
	}

	// Learn how to customize:
	// https://docs.nativescript.org/webpack

	// Bundle the top-level project docs so the Settings app's About section
	// can display them (see app/ui/dashboard/settings-menus.ts).
	for (const doc of ["README.md", "LICENSE", "PRIVACY", "ACKNOWLEDGEMENTS.md"]) {
		webpack.Utils.addCopyRule({
			from: resolve(__dirname, doc),
			to: "about/",
		});
	}

	return webpack.resolveConfig();
};
