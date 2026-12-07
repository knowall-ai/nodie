const { contextBridge, ipcRenderer } = require('electron');
const subscribe = (channel, callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
};
contextBridge.exposeInMainWorld('nodie', {
    platform: 'electron',
    personOptions:()=>ipcRenderer.invoke('person-options'),
    savePerson:choice=>ipcRenderer.invoke('person-save',choice),
    removePerson:id=>ipcRenderer.invoke('person-remove',id),
    proposeRecognitionName:turn=>ipcRenderer.invoke('recognition-propose',turn),
    onRecognitionProposal:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('recognition-proposal',listener);return ()=>ipcRenderer.removeListener('recognition-proposal',listener);},
    cancelRecognition:()=>ipcRenderer.invoke('recognition-cancel'),
    confirmRecognitionName:(token,accepted)=>ipcRenderer.invoke('recognition-confirm',token,accepted),
    onDebugEvent:callback=>subscribe('debug-event',callback),
    journalFrame:(image,capturedAt)=>ipcRenderer.invoke('journal-frame',image,capturedAt),
    claimCuriosity:token=>ipcRenderer.invoke('curiosity-claim',token),
    curiosityOutcome:(token,outcome)=>ipcRenderer.invoke('curiosity-outcome',token,outcome),
    cancelJournal:reset=>ipcRenderer.invoke('journal-cancel',reset),
    listJournal:()=>ipcRenderer.invoke('journal-list'),
    journalEnabled:value=>ipcRenderer.invoke('journal-enabled',value),
    journalRetention:days=>ipcRenderer.invoke('journal-retention',days),
    clearJournal:()=>ipcRenderer.invoke('journal-clear'),
    windowAction: action => ipcRenderer.invoke('window-action',action),
    onWindowMode: callback => subscribe('window-mode',callback),
    onSofaAppearance: callback => subscribe('sofa-appearance',callback),
    transcriptSession: () => ipcRenderer.invoke('transcript-session'),
    saveTranscript: (epoch, turn) => ipcRenderer.invoke('transcript-save', epoch, turn),
    onHistoryCleared: fn => subscribe('history-cleared', fn),


    analyseSpeakers: (audio,interval) => ipcRenderer.invoke('speaker-analyse', audio,interval),
    cancelSpeakers: () => ipcRenderer.invoke('speaker-cancel'),
    liveSpeakerStatus: () => ipcRenderer.invoke('speaker-live-status'),
    speakerStatus: () => ipcRenderer.invoke('speaker-status'),
    speakerEnabled: enabled => ipcRenderer.invoke('speaker-enabled', enabled),
    speakerEdit: (id, name) => ipcRenderer.invoke('speaker-edit', id, name),
    speakerMerge: (source, target) => ipcRenderer.invoke('speaker-merge', source, target),
    speakerForget: () => ipcRenderer.invoke('speaker-forget'),
    clearHistory: () => ipcRenderer.invoke('clear-history'),
    analyseFaces: image => ipcRenderer.invoke('face-analyse', image),
    cancelFaces: () => ipcRenderer.invoke('face-cancel'),
    faceStatus: () => ipcRenderer.invoke('face-status'),
    faceEnabled: enabled => ipcRenderer.invoke('face-enabled', enabled),
    faceEdit: (id, name) => ipcRenderer.invoke('face-edit', id, name),
    faceMerge: (source, target) => ipcRenderer.invoke('face-merge', source, target),
    faceForget: () => ipcRenderer.invoke('face-forget'),
    analyseVision: image => ipcRenderer.invoke('vision-analyse', image),
    cancelVision: () => ipcRenderer.invoke('vision-cancel'),
    announcementPending: () => ipcRenderer.invoke('announcement-pending'),
    takeAnnouncement: busy => ipcRenderer.invoke('announcement-take', busy),
    voiceHealth: () => ipcRenderer.invoke('voice-health'),
    sofaVoiceCommand: text => ipcRenderer.invoke('sofa-voice-command', text),
    // Tells main whether this window is in a voice conversation, so the Sofa voice service stays out of it.
    reportConversation: active => ipcRenderer.send('conversation-state', active === true),
    // Her speaker button, so replies spoken for Sofa (from main) honour a mute.
    reportSpeakerMuted: muted => ipcRenderer.send('speaker-muted', muted === true),
    nowPlaying: () => ipcRenderer.invoke('now-playing'),
    voiceTurn: async (audio) => {
        const result = await ipcRenderer.invoke('voice-turn', audio);
        if (result.failure) { const error = new Error(result.failure.error); error.code = result.failure.code; throw error; }
        return result;
    },
    renderLipSegment: (audio, trim) => ipcRenderer.invoke('lip-segment', audio, trim),
    cancelLipSync: () => ipcRenderer.invoke('lip-cancel'),
    voiceCancel: () => ipcRenderer.invoke('voice-cancel'),
    getConfig: () => ipcRenderer.invoke('get-config'),
    getSystemPrompt: () => ipcRenderer.invoke('get-system-prompt'),
    appVersion: () => ipcRenderer.invoke('app-version'),
    openSettings: section => ipcRenderer.invoke('open-settings', section ?? null),
    onSettingsSection: callback => subscribe('settings-section', callback),
    takeSettingsSection: () => ipcRenderer.invoke('take-settings-section'),
    settingsPresentation: () => ipcRenderer.invoke('settings-presentation'),
    saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
    onToggleMute: (fn) => subscribe('toggle-mute', fn),
    onConfigChanged: (fn) => subscribe('config-changed', fn),
    onQuit: (fn) => subscribe('app-will-quit', fn),
    setHitRegions: value => ipcRenderer.send('overlay-hit-regions', value),
    beginDrag: () => ipcRenderer.send('begin-drag'),
    endDrag: () => ipcRenderer.invoke('end-drag'),
    getDiagnostics: () => ipcRenderer.invoke('diagnostics-status'),
    getSecurityStatus: () => ipcRenderer.invoke('security-status'),
    scanSecurity: () => ipcRenderer.invoke('security-scan'),
    reviewUpdate: (id) => ipcRenderer.invoke('security-review', id),
    applyUpdate: (id) => ipcRenderer.invoke('security-apply', id),
    dismissUpdate: (id) => ipcRenderer.invoke('security-dismiss', id),
    onSecurityStatus: (fn) => subscribe('security-status-changed', fn)
});
