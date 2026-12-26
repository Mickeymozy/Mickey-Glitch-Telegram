const path = require('path');
const { execFileSync } = require('child_process');

function createStorage() {
	const SqliteStorage = require('./sqlite');
	return new SqliteStorage();
}

function isNodeAbiMismatch(error) {
	return error?.code === 'ERR_DLOPEN_FAILED' &&
		/better_sqlite3|NODE_MODULE_VERSION/i.test(error.message || '');
}

function createStorageWithNativeInstall() {
	try {
		return createStorage();
	} catch (error) {
		if (!isNodeAbiMismatch(error)) throw error;

		const projectRoot = path.resolve(__dirname, '../..');
		console.warn('[Storage] better-sqlite3 ABI mismatch; installing the Node 22+ N-API package.');
		execFileSync('npm', ['install', '--no-save', '--no-package-lock', 'better-sqlite3@13.2.0'], {
			cwd: projectRoot,
			stdio: 'inherit',
			shell: process.platform === 'win32',
		});

		for (const moduleName of ['./sqlite', 'better-sqlite3']) {
			try {
				delete require.cache[require.resolve(moduleName)];
			} catch {}
		}
		return createStorage();
	}
}

module.exports = createStorageWithNativeInstall();