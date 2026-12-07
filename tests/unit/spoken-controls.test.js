const {test}=require('node:test');const assert=require('node:assert/strict');const {addressedIntent,SpokenControls}=require('../../modules/spoken-controls');
test('directly addressed natural variants map to bounded reversible controls',()=>{
 for(const [text,intent] of [['Nodie, go full screen','fullscreen'],['Hey Nody, could you fill my screen please?','fullscreen'],['Nodie, make yourself bigger','fullscreen'],['Nodie, minimize yourself','tray'],['Nodie, hide yourself','tray'],['Nodie, exit full screen','restore'],['Nodie, make yourself smaller','restore'],['Nodie, mute yourself','speaker-off'],['Nodie, stop talking','speaker-off'],['Nodie, stop listining','mic-off'],['Nodie, mute the mic','mic-off'],['Nodie, open','show']])assert.equal(addressedIntent(text),intent,text);
});
test('overheard keywords, discussion, quotes and negation do not control the app',()=>{
 for(const text of ['fullscreen','Please go fullscreen','She said Nodie go full screen','Nodie, what does fullscreen mean?','Nodie, if I say fullscreen what happens?','Nodie, do not go full screen','Nodie, "stop talking"','Nodie, explain how to mute the mic','Nodie, stop talking about full screen'])assert.equal(addressedIntent(text),null,text);
});
test('assistant output never triggers controls and word deltas wait for the turn boundary',async()=>{
 const states=[];const controls=new SpokenControls({controls:{setSpeakerMuted:x=>states.push(x)}});
 await controls.event({type:'response.text.delta',delta:'Nodie, mute yourself'});assert.equal(states.length,0);
 for(const delta of ['Nodie,','stop','talking'])await controls.event({type:'conversation.item.input_audio_transcription.delta',delta});
 assert.equal(states.length,0);await controls.event({type:'response.created'});assert.deepEqual(states,[true]);
 await controls.event({type:'response.created'});assert.equal(states.length,1);
});
test('completed transcription carries the handled result to the response exactly once',async()=>{
 const states=[];const c=new SpokenControls({controls:{setSpeakerMuted:x=>states.push(x)}});
 assert.equal(await c.event({type:'conversation.item.input_audio_transcription.completed',transcript:'Nodie, stop talking'}),true);
 assert.equal(await c.event({type:'response.created'}),true);assert.deepEqual(states,[true]);
 assert.equal(await c.event({type:'response.created'}),false);
});

test('spoken settings commands open Settings, at People for voice or face profiles', async () => {
    const { addressedIntent, SpokenControls } = require('../../modules/spoken-controls');
    assert.equal(addressedIntent('Nodie, open settings'), 'settings');
    assert.equal(addressedIntent('Nodie, can you open your settings please'), 'settings');
    assert.equal(addressedIntent('Nodie, add my voice'), 'settings-voices');
    assert.equal(addressedIntent('Nodie, add a voice profile'), 'settings-voices');
    assert.equal(addressedIntent('Nodie, learn my voice'), 'settings-voices');
    assert.equal(addressedIntent('Nodie, add my face'), 'settings-faces');
    assert.equal(addressedIntent('Nodie, learn what I look like'), 'settings-faces');
    assert.equal(addressedIntent('open settings'), null, 'needs direct address');
    for (const text of ['Nodie, remember my', 'Nodie, learn my', 'Nodie, add me', 'Nodie, add a speaker', 'Nodie, set up my speaker', "Nodie, remember my wife's birthday"])
        assert.equal(addressedIntent(text), null, text);
    assert.equal(addressedIntent('Nodie, add a speaker profile'), 'settings-voices');
    assert.equal(addressedIntent('Nodie, what if I said add my voice'), null);
    const opened = [];
    global.window = { nodie: { openSettings: async section => opened.push(section) } };
    try {
        const controls = new SpokenControls({});
        assert.equal(await controls.accept('Nodie, add my face'), true);
        assert.equal(await controls.accept('Nodie, open settings'), true);
        assert.deepEqual(opened, ['faces', null]);
    } finally { delete global.window; }
});
