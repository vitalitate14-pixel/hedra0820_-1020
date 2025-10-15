#!/usr/bin/env node
const { execSync } = require('child_process');

const platform = process.platform;
const command =
  platform === 'darwin'
    ? 'npm run compile:mac'
    : platform === 'win32'
    ? 'npm run compile:win'
    : 'npm run compile:linux';

execSync(command, { stdio: 'inherit' });


