const { spawn } = require('child_process');

const scripts = [
  'typecheck:main',
  'typecheck:preload',
  'typecheck:renderer'
];

function runScript(script) {
  return new Promise((resolve, reject) => {
    const process = spawn('pnpm', ['run', script], { stdio: 'inherit', shell: true });
    process.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Script ${script} failed with exit code ${code}`));
      } else {
        resolve();
      }
    });
  });
}

async function runTests() {
  for (const script of scripts) {
    try {
      await runScript(script);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  }
  console.log('All tests passed!');
}

runTests();