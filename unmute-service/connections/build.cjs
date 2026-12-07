#!/usr/bin/env node
/**
 * Prints the data-only view of the connection manifests (index.cjs describe()) as JSON. Nothing is
 * committed: prepare-backend.py and tools/toolbench run this when they need the list, so adding a
 * connection never touches a shared generated file.
 */
process.stdout.write(JSON.stringify(require('./index.cjs').describe(), null, 2) + '\n');
