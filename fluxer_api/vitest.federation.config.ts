// SPDX-License-Identifier: AGPL-3.0-or-later

import {defineConfig} from 'vitest/config';

export default defineConfig({
	resolve: {tsconfigPaths: true},
	test: {
		include: ['src/api/federation/**/*.test.ts'],
		exclude: ['**/node_modules/**', '**/dist/**'],
		environment: 'node',
		globals: true,
		pool: 'threads',
		testTimeout: 40000,
		hookTimeout: 20000,
		setupFiles: [],
		execArgv: ['--no-experimental-webstorage', '--disable-warning=ExperimentalWarning'],
	},
});
