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

function createStorageWithNativeRebuild() {
	try {
		return createStorage();
	} catch (error) {
		if (!isNodeAbiMismatch(error)) throw error;

		const projectRoot = path.resolve(__dirname, '../..');
		console.warn('[Storage] better-sqlite3 ABI mismatch; rebuilding for the active Node.js runtime.');
		execFileSync('npm', ['rebuild', 'better-sqlite3'], {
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

module.exports = createStorageWithNativeRebuild();