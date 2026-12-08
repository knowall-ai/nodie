// A parent that starts a Reverie helper (the fake server), prints its pid, then waits to be killed.
const { connectReverie } = require('../../lib/reverie-connection');
connectReverie({}, { target: require.resolve('./fake-reverie-server.mjs') }).then(client => {
    process.stdout.write(`${client.transport?.pid ?? ''}\n`);
    setInterval(() => {}, 60000);
}, () => process.stdout.write('failed\n'));
