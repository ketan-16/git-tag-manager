import * as fs from 'fs';
import * as path from 'path';
import Mocha = require('mocha');

/** Entry point VS Code calls inside the extension host: runs every *.test.js next to this file. */
export function run(): Promise<void> {
	const mocha = new Mocha({ ui: 'tdd', color: true, timeout: 60_000, bail: false });
	for (const file of fs.readdirSync(__dirname).sort()) {
		if (file.endsWith('.test.js')) {
			mocha.addFile(path.join(__dirname, file));
		}
	}
	return new Promise((resolve, reject) => {
		try {
			mocha.run(failures => {
				if (failures > 0) {
					reject(new Error(`${failures} test${failures === 1 ? '' : 's'} failed.`));
				} else {
					resolve();
				}
			});
		} catch (error) {
			reject(error);
		}
	});
}
