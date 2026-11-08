#!/usr/bin/env node
const { execSync } = require('child_process');

const platform = process.platform;
if (platform === 'darwin') {
  execSync('npm run build', { stdio: 'inherit' });
  execSync('npm run ensure:sqlite', { stdio: 'inherit' });
  execSync('npx cross-env MODE=production CSC_IDENTITY_AUTO_DISCOVERY=false electron-builder build --config .electron-builder.config.cjs --mac dir zip', { stdio: 'inherit' });
  execSync('npx cross-env MODE=production CSC_IDENTITY_AUTO_DISCOVERY=false electron-builder build --config .electron-builder.config.cjs --mac dmg --prepackaged dist/mac-arm64/Hedra自动登入.app', { stdio: 'inherit' });
} else if (platform === 'win32') {
  execSync('npm run build && npm run compile:win', { stdio: 'inherit' });
} else {
  execSync('npm run build && npm run compile:linux', { stdio: 'inherit' });
}
