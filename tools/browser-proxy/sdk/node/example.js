const https = require('node:https');
const museproxy = require('./index');
const {https: agent} = museproxy.agents();
https.get('https://api.ipify.org?format=json', {agent}, r => {
  let b = ''; r.on('data', d => b += d); r.on('end', async () => {
    console.log('https.Agent', r.statusCode, b);
    museproxy.install();
    const f = await fetch('https://api.ipify.org?format=json');
    console.log('fetch', f.status, await f.text());
  });
}).on('error', e => { console.error(e); process.exitCode = 1; });
