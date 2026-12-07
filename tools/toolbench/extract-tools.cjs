// Dump tool schemas exactly as Unmute exposes them ("server.tool", description, inputSchema -> parameters).
// Usage: node extract-tools.cjs <master checkout> > tools.json
const path = require('path');
const root = path.resolve(process.argv[2]);
const us = p => require(path.join(root, 'unmute-service', p));
const weather = us('weather.cjs'), jelly = us('jellyfin-core.cjs'), ha = us('home-assistant.cjs'), rev = us('reverie-readonly.cjs');
const sofa = require(path.join(root, 'lib', 'sofa-screen.js'));
const fn = (server, t) => ({ type: 'function', function: { name: `${server}.${t.name}`, description: t.description || '', parameters: t.inputSchema || { type: 'object', properties: {} } } });
const out = {
  reverie: [rev.tool, rev.saveTool].map(t => fn('reverie', t)), // resolve_people/recall_animals/resolve_linked_people are filtered out by the handler
  jellyfin: jelly.TOOLS.map(t => fn('jellyfin', t)),
  weather: [fn('weather', weather.weatherToolSchema)],
  homeassistant: ha.tools.map(t => fn('homeassistant', t)),
  sofa_screen_localmode: [sofa.sofaTool],
};
process.stdout.write(JSON.stringify(out, null, 1));
