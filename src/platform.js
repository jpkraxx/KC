'use strict';
// Allt som skiljer mellan Windows, Linux och Mac och som flera filer behöver.
const path = require('node:path');

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
/** Windows egna program anropas alltid med full sökväg. */
const sys32 = (exe) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe);

module.exports = { isWin, isMac, sys32 };
