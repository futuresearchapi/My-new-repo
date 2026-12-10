const mc = require('minecraft-protocol');
const c = mc.createClient({ host: process.argv[2], port: 25565, username: 'HelperBot', auth: 'offline', version: mc.supportedVersions.at(-1) });
c.on('login', () => {
  setTimeout(() => c.chat('\\pkgen 5'), 5000);
  setTimeout(() => { console.log('done'); process.exit(0); }, 20000);
});
c.on('error', e => console.log('helper error', e.message));
