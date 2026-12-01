const webpack = require("@nativescript/webpack");
const { resolve } = require("path");

module.exports = (env) => {
	webpack.init(env);

	if (env.hmr) {
		webpack.chainWebpack((config) => {
			// Let the owners accept these leaf updates and repaint their live UI.
			config.module.rule('hmr-core').exclude
				.add(resolve(__dirname, 'app/apps/launcher/_launcher-entry-icon.ts'))
				.add(resolve(__dirname, 'app/apps/launcher/_launcher-folder-chrome.ts'))
				.add(resolve(__dirname, 'app/apps/launcher/_launcher-folder-transition.ts'))
				.add(resolve(__dirname, 'app/apps/launcher/_launcher-folder-layout.ts'))
				.add(resolve(__dirname, 'app/ui/_menu-highlight-style.ts'))
				.add(resolve(__dirname, 'app/apps/calculator/_tab-style.ts'))
				.add(resolve(__dirname, 'app/apps/calendar/_selection-style.ts'))
				.add(resolve(__dirname, 'app/apps/compass/_heading-style.ts'))
				.add(resolve(__dirname, 'app/apps/weather/_forecast-style.ts'))
				.add(resolve(__dirname, 'app/apps/files/_browser-style.ts'))
				.add(resolve(__dirname, 'app/apps/glanceboard/_preview-style.ts'))
				.add(resolve(__dirname, 'app/apps/notifications/_card-style.ts'))
				.add(resolve(__dirname, 'app/apps/timer/_timer-style.ts'))
				.add(resolve(__dirname, 'app/ui/dashboard/_settings-panel-style.ts'))
				.add(resolve(__dirname, 'app/apps/onboarding/_text-preview-style.ts'))
				.add(resolve(__dirname, 'app/apps/developer/_input-events-style.ts'))
				.add(resolve(__dirname, 'app/apps/evenhub/_scrollbar-style.ts'))
				.add(resolve(__dirname, 'app/apps/music/_now-playing-style.ts'))
				.add(resolve(__dirname, 'app/apps/microphones/_levels-style.ts'))
				.add(resolve(__dirname, 'app/apps/ai-chat/_conversation-style.ts'))
				.add(resolve(__dirname, 'app/apps/transcribe/_transcript-style.ts'))
				.add(resolve(__dirname, 'app/apps/translate/_translation-style.ts'))
				.add(resolve(__dirname, 'app/apps/teleprompter/_reader-style.ts'))
				.add(resolve(__dirname, 'app/apps/health/_glance-style.ts'))
				.add(resolve(__dirname, 'app/apps/nightscout/_nightscout-style.ts'));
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
