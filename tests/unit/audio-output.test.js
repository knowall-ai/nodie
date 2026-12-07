const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const vm=require('node:vm');
function processor(){let Processor;const context={AudioWorkletProcessor:class{constructor(){this.port={postMessage(){}}}},sampleRate:48000,currentFrame:0,registerProcessor:(_name,type)=>{Processor=type},console};vm.runInNewContext(fs.readFileSync('audio-output-processor.js','utf8'),context);return new Processor()}
test('silent turn padding does not grow the adaptive audio delay, but a speech underrun does',()=>{
 for(const sample of [0,.5]){const p=processor();p.frames=[new Float32Array(64).fill(sample)];p.started=true;p.remainingPartialBufferSamples=0;const before=p.partialBufferSamples;p.process([],[[new Float32Array(128)]]);assert.equal(p.partialBufferSamples,before+(sample?240:0));}
});

test('pw-play gets raw samples with the WAV rate and channels, so 24 kHz mono speech is not played four times too fast', async () => {
    const { playWav } = require('../../lib/audio-out');
    const { EventEmitter } = require('node:events');
    const pcm = Buffer.alloc(480); for (let i = 0; i < 240; i++) pcm.writeInt16LE(i * 10, i * 2);
    const header = Buffer.alloc(44); header.write('RIFF'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(24000, 24); header.writeUInt32LE(48000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
    header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
    const wav = new Uint8Array(Buffer.concat([header, pcm])), calls = [];
    const spawnImpl = (command, args) => {
        const child = new EventEmitter(); child.exitCode = null; child.kill = () => {};
        child.stdin = { on() {}, end(data) { calls.push({ command, args, data: Buffer.from(data) }); setImmediate(() => { child.exitCode = 0; child.emit('exit', 0); }); } };
        setImmediate(() => child.emit('spawn'));
        return child;
    };
    await playWav(wav, { spawnImpl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'pw-play');
    assert.deepEqual(calls[0].args, ['--rate', '24000', '--channels', '1', '--format', 's16', '-']);
    assert.deepEqual(calls[0].data, pcm, 'raw samples only, no WAV header');
    // paplay and aplay still get the whole WAV (they read its header from stdin).
    calls.length = 0;
    await playWav(wav, { spawnImpl, players: [['paplay', []]] });
    assert.deepEqual(calls[0].data, Buffer.from(wav));
});
