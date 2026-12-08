const { app, BrowserWindow, globalShortcut, Tray, Menu, ipcMain, dialog, Notification, session, shell, powerSaveBlocker, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const Store = require('electron-store');
const env = require('./config');
const { normalize, validate, validateSettingsPatch, aliases } = require('./lib/config-schema');
const { LocalVoice } = require('./lib/local-voice');
const { SecurityMonitor } = require('./security/monitor');
const { Logger } = require('./lib/logger');
const { Diagnostics } = require('./lib/diagnostics');
const { dragPosition } = require('./lib/window-drag');
const { launch, parseSay, Announcements, holdMinutes } = require('./lib/announcements');
const { parsePresence, PresenceGate, followWindow } = require('./lib/presence');
launch(app, process.argv, start);
function start() {
    const store = new Store();
    // The Christmas look (off/on/auto) became the Theme setting: move a saved value across once.
    try { require('./lib/themes').migrateStore(store); } catch (error) { console.error('Theme setting migration failed:', error.message); }
    const memorySettingsLib=require('./lib/memory-settings');
    const memorySettings=new memorySettingsLib.MemorySettings({store,safeStorage,legacy:new memorySettingsLib.LegacySetupFile({file:()=>env.getConfig('REVERIE_CONFIG_PATH'),server:()=>env.getConfig('REVERIE_CONFIG_SERVER')})});
    // Settings → Connections: connections saved by the owner, secrets in the OS keyring (lib/connection-store.js).
    const unmuteMcpFile=()=>path.join(env.getConfig('NODIE_UNMUTE_DIR')||path.join(__dirname,'unmute-service'),'generated/mcp.json');
    let onConnectionChange=()=>{},voice=null,reconcileLightning=async()=>{};
    // One remote switch for every connection: Settings Test, saved connections, local voice and the bridges.
    // Local-network addresses only (LAN names that resolve privately included) unless NODIE_ALLOW_REMOTE_CONNECTIONS=1 (or NODIE_ALLOW_REMOTE_AI=1).
    const remoteConnections=()=>require('./unmute-service/kit/hosts.cjs').allowRemoteConnections(env.getConfig);
    const connectionStore=new(require('./lib/connection-store').ConnectionStore)({store,safeStorage,mcpFile:unmuteMcpFile,
        allowRemote:remoteConnections,allowRemoteAi:()=>require('./lib/ai-endpoints').allowRemoteAi(env.getConfig),
        voiceMode:()=>config().VOICE_MODE==='local'?'local':'unmute',
        // Local voice builds a connection's skill at start-up: one that had no setup then needs a restart.
        restartNeeded:id=>Boolean(voice?.skills.some(entry=>entry.id===id&&!entry.skill)),
        onChange:id=>onConnectionChange(id)});
    const savedConfig=id=>{try{return connectionStore.saved(id)?connectionStore.config(id):null;}catch{return null;}};
    require('./lib/weather').useSavedWeather(()=>savedConfig('weather'));
    // Snapshot the target for this launch; saved changes apply after restart.
    const launchMemory=store.get('reverieConnection');
    const logger = new Logger(path.join(app.getPath('userData'), 'logs'));
    const diagnostics = new Diagnostics({ logger, notify: count => { if (Notification.isSupported()) new Notification({ title: 'Nod.ie: activity needs attention', body: `${count} health/activity signal(s). Open Settings to inspect; these may be expected changes.` }).show(); } });
    const historyStore = new (require('./lib/conversation-history').ConversationHistory)(path.join(require('node:os').homedir(), '.config/nodie/conversations/local.json'));
    const journal = new (require('./lib/event-journal').EventJournal)(path.join(require('node:os').homedir(), '.config/nodie/events/journal.json'), {timezone:env.getConfig('NODIE_TIMEZONE') || Intl.DateTimeFormat().resolvedOptions().timeZone});
    let identityQueue=Promise.resolve();
    // Every identity write runs here, one at a time. Away from the desktop, one that changes a "Can hear
    // money" person's voice samples or links turns their money off (lib/money-guard.js).
    let moneyGuard=operation=>operation();
    const identityChange=operation=>{const result=identityQueue.then(()=>moneyGuard(operation));identityQueue=result.catch(()=>{});return result;};
    const debug=(source,text)=>mainWindow?.webContents.send('debug-event',{source,text});
    journal.onEvent=event=>debug('Journal',`${event.source}: ${event.subject} — ${event.kind}${event.uncertain?' (uncertain)':''}`);
    void journal.load().catch(()=>console.warn('Event journal unavailable'));
    const nodeConnections=require('./lib/node-connections');
    // Runtime node status goes through the integration kit: local network only (unless the owner allowed remote connections), pinned, capped.
    const nodeClients={bitcoin:()=>{const c=savedConfig('bitcoin');return c?nodeConnections.bitcoinClient(c,{allowRemote:remoteConnections()}):null;},lnd:()=>nodeConnections.savedLndClient({saved:()=>{try{return connectionStore.saved('lnd');}catch{return false;}},config:()=>savedConfig('lnd'),allowRemote:remoteConnections()})};
    const nodePublisher=new(require('./lib/node-status-publisher').NodeStatusPublisher)(path.join(require('node:os').homedir(),'.config/nodie/events/node-status.json'),{snapshot:()=>require('./lib/node-snapshot').nodeSnapshot({clients:nodeClients})});
    nodePublisher.start();app.on('before-quit',()=>nodePublisher.stop());
    const speakerRecognition = new (require('./lib/speaker-recognition').SpeakerRecognition)();
    // Sofa Launcher's control socket is in this user's runtime dir; only this process opens it.
    // SOFA_SEARCH_ENABLED=false/0/no/off turns off app search on the TV (both voice modes).
    const sofaScreen = new (require('./lib/sofa-screen').SofaScreen)({ logger, searchEnabled: () => require('./lib/sofa-screen').searchSettingEnabled(env.getConfig('SOFA_SEARCH_ENABLED')) });
    // Lip sync loaded on demand (lib/lip-sync-residency.js), created below once presence exists; null when not configured.
    let lipResidency = null;
    // Model calls Nod.ie makes to Ollama herself (vision, recognition intent), for its in-flight guard.
    const llmCalls = require('./lib/lip-sync-residency').trackedFetch();
    // In Unmute mode LOCAL_LLM_MODEL may be unset; the voice service then answers with LLM_MODEL from Ollama.
    // THINK_MODE (Settings → Advanced → Thinking) and NODIE_ROOM (this TV's room) are stored settings; config() is read when a turn runs.
    const voiceConfig = (key, fallback = null) => key === 'THINK_MODE' ? config().THINK_MODE : key === 'NODIE_ROOM' ? config().NODIE_ROOM || fallback : key === 'LOCAL_LLM_MODEL' ? env.getConfig(key) || env.LLM_MODEL || fallback : env.getConfig(key, fallback);
    // What every connection's local skill is built from (its manifest's local.create): the same
    // configuration, saved connections and remote switches as Settings and the bridges.
    // people(): the person links (Settings → People), read when a skill asks who may hear money (lib/lightning.js).
    const connectionContext = { config: voiceConfig, getConfig: env.getConfig, logger, saved: savedConfig, allowRemote: remoteConnections, allowRemoteAi: () => require('./lib/ai-endpoints').allowRemoteAi(env.getConfig), people: () => people.read() };
    // System volume by voice (lib/volume.js, docs/VOLUME.adoc): wpctl, else pactl, on the default sink.
    // VOLUME_MAX caps what she sets (default 100); VOLUME_STEP is the default up/down step (default 5).
    const volume = new (require('./lib/volume').Volume)({ logger, max: () => env.getConfig('VOLUME_MAX'), step: () => env.getConfig('VOLUME_STEP') });
    voice = new LocalVoice({ config: voiceConfig, logger, historyStore, journal, speakerRecognition, sofaScreen, volume, connections: connectionContext, avatarEnabled: () => config().AVATAR_ENABLED, lipSyncReady: () => !lipResidency || lipResidency.available, diagnostics: () => diagnostics.status() });
    onConnectionChange = id => {
        const entry = voice.skills.find(skill => skill.id === id);
        if (entry?.skill && entry.refresh) entry.refresh(entry.skill);
        if (id === 'bitcoin' || id === 'lnd') void nodePublisher.refresh().catch(() => {});
        if (id === 'lnd') void reconcileLightning();
    };
    voice.memoryCredentials=()=>launchMemory?new memorySettingsLib.MemorySettings({store:{get:key=>key==='reverieConnection'?launchMemory:undefined},safeStorage}).credentials():require('./lib/reverie-connection').legacyCredentials(env.getConfig,{passwordFor:credentials=>memorySettings.legacyPassword(credentials)});
    let windowMode;
    const launchFlags = require('./lib/launch-flags');
    // 'compact' | 'fullscreen' (Nod.ie owns full screen) | 'tv' (a TV launcher manages the window).
    const launchMode = launchFlags.windowMode(process.argv);
    // --background: no window (so no mic, camera or Unmute session) until a launch or the tray shows her.
    const startInBackground = launchFlags.background(process.argv);
    // Whether Nod.ie's own window is in a voice conversation (reported by her renderer).
    let conversationActive = false;
    // Whether her page has a voice turn in flight (speech heard recently, or a reply being made or spoken).
    let rendererTurnActive = false;
    const keepAwake = launchFlags.displayKeepAwake(powerSaveBlocker, app);
    let mainWindow, pointerTracker, settingsWindow, tray, monitor, dragTimer, dragDeadline, dragMoved = false, updateDrag;
    const stopDrag = () => { updateDrag?.(); clearInterval(dragTimer); clearTimeout(dragDeadline); dragTimer = null; updateDrag = null; return dragMoved; };
    const config = () => normalize({ ...env, ...Object.fromEntries(Object.entries(aliases).map(([key, alias]) => [key, store.get(alias) ?? env[key]])) });
    const announcements = new Announcements({
        enabled: () => config().ANNOUNCEMENTS_ENABLED,
        // Off screen (presence away): held, not spoken, until she is back on screen (lib/announcements.js).
        away: () => presenceGate.away,
        holdMs: holdMinutes(env.getConfig('ANNOUNCEMENTS_HOLD_MINUTES')) * 60000,
        // Off screen: a silent pop-up through Sofa (docs/SOFA-SCREEN.adoc), unless the setting says wait.
        // null = do not try (held as before). Codes only are logged, never the text.
        banner: text => config().ANNOUNCEMENTS_AWAY === 'popup' ? sofaScreen.notify(text) : null,
        onBanner: code => logger.write('info', 'announcement.banner', { code }),
        synthesize: (text, timeout) => require('./lib/announcement-tts').synthesize(text, timeout, { config: (key, fallback) => config()[key] ?? env.getConfig(key, fallback) }),
        log: code => {
            logger.write('info', 'announcement.dropped', { code });
            if (code === 'unavailable' && Notification.isSupported()) new Notification({ title: 'Nod.ie', body: 'Announcement unavailable: speech backend could not be reached.' }).show();
        }
    });
    // Optional calendar morning summary: off unless calendar.json sets morningSummary; spoken through
    // the announcements queue (so it waits for her to be on screen). Codes only are logged.
    new (require('./lib/calendar').MorningSummary)({ skill: voice.calendar, offer: text => announcements.offer(text), logger }).start();
    // New episodes and films from Sonarr/Radarr (lib/media-announcements.js): off by default; listens only
    // while Settings → Announcements → New episodes and films is on and MEDIA_WEBHOOK_SECRET is set.
    // Lines go through announcements.offer(), so the switch above, dedupe and the off-screen banner or hold all apply.
    const media = require('./lib/media-announcements');
    const mediaLog = (event, fields) => logger.write('info', event, fields);
    const spokenMedia = new media.SpokenDelivery({ announcements, log: mediaLog });
    const mediaHook = new media.MediaWebhook({
        enabled: () => config().MEDIA_ANNOUNCEMENTS_ENABLED,
        secret: () => env.getConfig('MEDIA_WEBHOOK_SECRET'),
        host: () => env.getConfig('MEDIA_WEBHOOK_HOST'),
        port: () => env.getConfig('MEDIA_WEBHOOK_PORT'),
        deliver: item => spokenMedia.deliver(item),
        // A Sonarr/Radarr "Test" is spoken only while Settings is open (someone is setting it up).
        wantsTest: () => Boolean(settingsWindow && !settingsWindow.isDestroyed()),
        // Turning the setting off also drops lines not yet handed to the queue.
        onStop: () => spokenMedia.clear(),
        log: mediaLog
    });
    void mediaHook.reconcile().catch(() => logger.write('error', 'media.listen-failed', { code: 'start-failed' }));
    app.on('before-quit', () => { void mediaHook.stop('off'); });
    // New YouTube videos (lib/youtube-announcements.js): off by default; reads each followed channel's
    // public feed about every 30 minutes. The channel list is kept in the settings store (not secret).
    const youtube = new (require('./lib/youtube-announcements').YouTubeAnnouncer)({
        enabled: () => config().YOUTUBE_ANNOUNCEMENTS_ENABLED,
        skipShorts: () => config().YOUTUBE_SKIP_SHORTS,
        store,
        deliver: item => spokenMedia.deliver(item),
        log: (event, fields) => logger.write('info', event, fields)
    });
    youtube.reconcile();
    app.on('before-quit', () => youtube.stop());
    // Doorbell and parcel announcements from Home Assistant (lib/doorbell.js, docs/HOME-ASSISTANT.adoc).
    // doorDedupe is shared by every source that announces someone at the door (a Frigate person event
    // uses doorAnnounce(text, 'front-door', { urgent: true }) too): the first in a 30 s window speaks, the rest stay silent.
    const doorDedupe = new (require('./lib/door-dedupe').DoorDedupe)();
    const doorAnnounce = require('./lib/door-dedupe').createDoorAnnouncer(announcements, doorDedupe);
    const doorbell = new (require('./lib/doorbell').DoorbellWatcher)({ announce: doorAnnounce, logger, allowRemote: () => require('./lib/ai-endpoints').allowRemoteAi(env.getConfig) });
    app.on('before-quit', () => doorbell.stop());
    // On screen or not: the launcher (--presence) and her own window (followWindow). Held here so a
    // window reload while away keeps the mic off; presenceGate.mayCapture(source) is the
    // main-process gate and presenceGate.guard() drops audio/frames from the page while away (see
    // lib/presence.js). No window yet counts as hidden, so it starts away until her window shows.
    const presenceGate = new PresenceGate({ onBlocked: source => logger.write('info', 'presence.blocked', { code: source }), onDropped: source => logger.write('info', 'capture.dropped', { code: source }) });
    // Re-evaluates the window's reason (set by followWindow in createMainWindow).
    let syncWindowPresence = () => {};
    // A --background start is away (no window, mic or camera) unless it explicitly says --presence=here;
    // presence is not persisted, so a fresh process would otherwise start 'here'. showMain() sets here.
    presenceGate.set(launchFlags.initialPresence(process.argv, parsePresence(process.argv)));
    // On screen in a conversation, speech needs no name (lib/attention.js, Settings → Privacy). 'on-screen':
    // here and full screen; 'window': here on the desktop (only a quick follow-up); 'off': away, hidden,
    // Sofa's corner, or the setting off. Her page passes it to the Unmute audio gate; local voice reads it here.
    const { Attention, attentionState } = require('./lib/attention');
    const attention = new Attention({ state: () => attentionState({
        enabled: config().LISTEN_ON_SCREEN, here: !presenceGate.away, mode: launchMode, fullscreen: Boolean(windowMode?.isFullscreen()),
        visible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized())
    }) });
    voice.attention = attention;
    let attentionSent = null;
    // History cleared, presence away, the setting off, or she left the screen: forget the follow-up window and any
    // silenced words held for a confirmation, here (local voice) and in the Unmute audio gate (session.update nodie_forget).
    const forgetHeld = () => {
        attention.reset();
        try { voice.forgetHeld?.(); } catch { /* optional */ }
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('voice-forget');
    };
    const sendAttention = (force = false) => {
        const state = attention.state();
        if (state === attentionSent && !force) return;
        if (state !== attentionSent) logger.write('info', 'attention.changed', { code: state });
        if (state === 'off' && attentionSent !== null && attentionSent !== 'off') forgetHeld();
        attentionSent = state;
        if (state === 'off') attention.reset();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('attention', state);
    };
    // A window change settles after the window controls' own handlers (full screen is inferred from bounds).
    const attentionSoon = () => setImmediate(() => sendAttention());
    const isLocalFrame = (event, file) => event.senderFrame === event.sender.mainFrame && event.senderFrame.url === pathToFileURL(path.join(__dirname, file)).href;
    const trusted = event => [mainWindow, settingsWindow].some(win => win && !win.isDestroyed() && event.sender === win.webContents) && (isLocalFrame(event, 'index.html') || isLocalFrame(event, 'settings.html'));
    // only: true = Settings window only; 'avatar' = her own (main) window only.
    const handle = (channel, callback, only = false) => ipcMain.handle(channel, (event, ...args) => {
        if (!trusted(event) || (only === true && event.sender !== settingsWindow?.webContents) || (only === 'avatar' && (event.sender !== mainWindow?.webContents || !isLocalFrame(event, 'index.html')))) throw new Error('Untrusted IPC sender');
        return callback(...args);
    });
    // Guided enrolment handles camera frames and microphone clips: the avatar window only.
    const handleAvatar = (channel, callback) => ipcMain.handle(channel, (event, ...args) => {
        if (!trusted(event) || event.sender !== mainWindow?.webContents || !isLocalFrame(event, 'index.html')) throw new Error('Untrusted IPC sender');
        return callback(...args);
    });
    function secureWindow(options, file) {
        const win = new BrowserWindow({ ...options, webPreferences: { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, backgroundThrottling: file !== 'index.html', autoplayPolicy: 'no-user-gesture-required' } });
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', event => event.preventDefault());
        win.webContents.on('will-attach-webview', event => event.preventDefault());
        win.loadFile(file);
        return win;
    }
    // Sections Nod.ie may open Settings at (her spoken "open the people settings" command).
    const SETTINGS_SECTIONS = ['people'];
    // Older spoken names for People ("open faces", "open voices"): voices and faces are one section now.
    const SETTINGS_SECTION_ALIASES = { voices: 'people', faces: 'people' };
    let pendingSettingsSection = null;
    // Consulted when any panel is ready to show, at that moment (so a voice request may adopt a panel the gear
    // button started): false closes it unseen. The voice runner sets it below; other panels always show.
    let settingsMayShow = () => true;
    function showSettings(section = null) {
        if (section !== null && Object.hasOwn(SETTINGS_SECTION_ALIASES, section)) section = SETTINGS_SECTION_ALIASES[section];
        if (section !== null && !SETTINGS_SECTIONS.includes(section)) throw new Error('Unknown settings section');
        if (settingsWindow && !settingsWindow.isDestroyed()) {
            if (section) settingsWindow.webContents.send('settings-section', section);
            settingsWindow.focus();
            return settingsWindow;
        }
        pendingSettingsSection = section;
        const tv = launchMode !== 'compact';
        // Full-screen modes: a right-hand side panel on Nod.ie's display (Sofa's detail-panel look),
        // not a second full-screen window, so she stays visible. As her child (transient) window it
        // stacks above her without being always-on-top, so a launcher's overlays (Sofa's menu and
        // on-screen keyboard) still appear above it.
        const panel = tv && mainWindow && !mainWindow.isDestroyed() ? require('./lib/window-controls').settingsPanelBounds(require('electron').screen.getDisplayMatching(mainWindow.getBounds()).workArea) : null;
        settingsWindow = secureWindow({ width: 780, height: 850, parent: mainWindow, title: 'Nod.ie Settings', show: false, ...(tv ? { frame: false, autoHideMenuBar: true, skipTaskbar: true } : {}), ...(panel ? { ...panel, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false, backgroundColor: '#121722' } : tv ? { fullscreen: true } : {}) }, 'settings.html');
        const pending = settingsWindow;
        pending.once('ready-to-show', () => {
            if (pending.isDestroyed()) return;
            if (!settingsMayShow(pending)) { logger.write('info', 'settings.voice', { stage: 'open', status: 'cancelled', code: 'off-screen' }); pending.destroy(); return; }
            pending.show(); pending.focus();
        });
        pending.on('closed', () => {
            // A cancelled panel must not clear a newer one.
            if (settingsWindow === pending) settingsWindow = null;
            // The remote goes back to Nod.ie, not to whatever the window manager picks.
            if (panel && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) mainWindow.focus();
        });
        return pending;
    }
    function shortcuts() {
        globalShortcut.unregisterAll();
        const hotkey = config().GLOBAL_HOTKEY;
        if (hotkey) {
            try { if (!globalShortcut.register(hotkey, () => mainWindow?.webContents.send('toggle-mute'))) console.warn('Mute shortcut unavailable'); }
            catch { console.warn('Invalid mute shortcut'); }
        }
        globalShortcut.register('CommandOrControl+Shift+A', () => showMain());
        globalShortcut.register('CommandOrControl+Shift+Q', () => app.quit());
        windowMode?.syncEscape();
    }
    handle('window-action', value => windowMode?.action(value));
    handle('get-config', config);
    // Memory connection: desktop window only. The TV layouts (a shared screen) never get it.
    const desktopOnly=work=>(...args)=>{if(launchMode!=='compact')throw new Error('Memory connection is only available in Settings on the desktop');return work(...args);};
    handle('memory-settings',desktopOnly(()=>memorySettings.status()),true);
    handle('memory-test',desktopOnly(input=>memorySettings.test(input)),true);
    handle('memory-removal-offer',desktopOnly(input=>memorySettings.offersRemoval(input)),true);
    handle('memory-save',desktopOnly((input,options)=>memorySettings.save(input,{removeFromFile:options?.removeFromFile===true})),true);
    handle('memory-reset',desktopOnly(()=>memorySettings.reset()),true);
    // Google account (Settings only, TV and desktop): device-flow sign-in, YouTube read-only.
    // Tokens stay in this process (lib/google-account.js); Settings gets status() and channel
    // ids/titles only. Client id/secret: GOOGLE_OAUTH_CLIENT_ID / _SECRET (docs/GOOGLE.adoc).
    const google = new (require('./lib/google-account').GoogleAccount)({
        store, safeStorage,
        clientId: () => env.getConfig('GOOGLE_OAUTH_CLIENT_ID'), clientSecret: () => env.getConfig('GOOGLE_OAUTH_CLIENT_SECRET'),
        log: (event, code) => logger.write('info', event, { code }),
        onChange: status => { if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send('google-status', status); }
    });
    const followedChannels = new (require('./lib/youtube-channels').FollowedChannels)({ store });
    handle('google-status', () => google.status(), true);
    handle('google-sign-in', () => google.startSignIn(), true);
    handle('google-cancel', () => google.cancelSignIn(), true);
    handle('google-sign-out', () => google.signOut(), true);
    handle('google-subscriptions', () => google.subscriptions(), true);
    // Named apart from the YouTube announcer's own channel handlers (lib/youtube-announcements.js).
    handle('google-followed-channels', () => followedChannels.list(), true);
    // The announcer starts or stops polling straight away (as youtube-remove / youtube-enable do).
    handle('google-follow-channels', (shown, ticked) => { const list = followedChannels.choose(shown, ticked); youtube.reconcile(); return list; }, true);
    app.on('before-quit', () => google.cancelSignIn({ quiet: true }));
    handle('app-version', () => app.getVersion());
    handle('open-settings', section => { showSettings(section ?? null); return { status: 'opened' }; });
    // Both full-screen modes get the remote-friendly settings layout; only --tv follows Sofa's look.
    handle('settings-presentation', () => ({ layout: launchMode === 'compact' ? 'desktop' : 'tv', panel: launchMode !== 'compact', sofa: launchMode === 'tv' ? sofaAppearance : null }), true);
    // The section a spoken command asked for, handed over once to the TV layout.
    handle('take-settings-section', () => { const section = pendingSettingsSection; pendingSettingsSection = null; return section; }, true);
    handle('diagnostics-status', () => diagnostics.status());
    const streamLips = new (require('./lib/streaming-lip-sync').StreamingLipSync)({ url: env.getConfig('LOCAL_LIP_SYNC_URL'), enabled: () => config().AVATAR_ENABLED && Boolean(lipResidency?.available) });
    handle('lip-segment', (audio, trim) => streamLips.render(audio, undefined, trim));
    handle('lip-cancel', () => streamLips.cancel());
    handle('lip-sync-state', () => ({ available: Boolean(lipResidency?.available) }), 'avatar');
    app.on('before-quit', () => streamLips.cancel());

    // Audio and frames from the page while she is away are dropped (presenceGate.guard): the page's
    // own gate should never send them, so this is the backstop for a renderer lifecycle bug.
    const OFF_SCREEN = Object.freeze({ faces: { state: 'off-screen', faces: [] }, vision: { state: 'off-screen' }, enrolment: { state: 'off-screen' }, voiceTurn: { failure: { error: 'Nod.ie is off screen.', code: 'off-screen', status: 409 } } });
    const vision = new (require('./lib/vision-analysis').VisionAnalysis)({ url: env.getConfig('OLLAMA_URL', 'http://127.0.0.1:11434'), model: env.getConfig('LOCAL_VISION_MODEL', env.LLM_MODEL || 'nodie-qwen3.5:9b'), fetchImpl: llmCalls });
    const faces = new (require('./lib/face-recognition').FaceRecognition)();
    const recorder=new(require('./lib/journal-recorder').JournalRecorder)(journal,debug);
    const faceDebug=require('./lib/repeat-limiter').repeatLimiter(text=>debug('Face',text),{key:require('./lib/face-recognition').faceLineKind});
    // "Hello Ben" (lib/greeting.js): fed only the on-screen face result below. Speech goes through the
    // announcement queue, so its mute, busy and rate rules apply; media playing on Sofa is checked here.
    const greeter = new (require('./lib/greeting').Greeter)({
        enabled: () => config().GREETINGS_ENABLED,
        announcementsOn: () => config().ANNOUNCEMENTS_ENABLED,
        muted: () => store.get('speakerMuted') === true,
        away: () => presenceGate.away,
        busy: () => voice?.busy || rendererTurnActive || llmCalls.active() > 0 ? 'busy' : conversationActive ? 'listening' : null,
        mediaPlaying: async () => require('./lib/now-playing').somethingPlaying(await require('./lib/now-playing').nowPlaying()),
        offer: (text, options) => announcements.offer(text, options),
        log: (event, fields) => logger.write('info', event, fields)
    });
    handle('face-analyse',presenceGate.guard('face-analyse',OFF_SCREEN.faces,image=>recorder.capture(()=>faces.analyse(image),result=>{faceDebug(result.state==='ready'?result.faces.map(f=>f.name?`Possible match: ${f.name}`:'Unknown person').join('; ')||`No usable face: ${result.reason||'no face detected'}`:result.state);return result.state==='ready'?result.faces.map(f=>({source:'face',kind:f.name?'recognised':'observed',subject:f.name||'Unknown person',uncertain:true})):[];}).then(result=>{void greeter.consider(result).catch(()=>{});return result;})));
    handle('face-cancel', () => faces.cancel());
    handle('face-status', () => faces.store.status(), true);
    handle('face-enabled', enabled => { faces.cancel(); return faces.store.configure(enabled); }, true);
    handle('face-edit', async (id, name) => identityChange(async()=>{await unlinkPeople('faces',id);await faces.store.edit(id,name);if(name)recorder.record({source:'face',kind:'name-confirmed',subject:name,uncertain:false});}), true);
    handle('face-merge', async (source, target) => identityChange(async()=>{await unlinkPeople('faces',source);return faces.store.merge(source, target);}), true);
    handle('face-forget', async () => identityChange(async()=>{ faces.cancel();await unlinkPeople('faces');return faces.store.forget(); }), true);
    app.on('before-quit', () => faces.cancel());
    const {SceneDelta,CuriosityLedger}=require('./lib/curiosity');
    const sceneDelta=new SceneDelta();
    const curiosityLedger=new CuriosityLedger(path.join(require('node:os').homedir(),'.config/nodie/events/curiosity.json'),{timezone:journal.timezone});
    let curiosityCandidate;
    const observeCuriosity=(scene,capturedAt)=>{
        const at=Date.parse(capturedAt);
        if(!Number.isFinite(at)||Date.now()-at>20000||at>Date.now())return;
        const events=sceneDelta.observe(scene,at);
        if(!events.length)return;
        const candidate=events[0];
        curiosityCandidate={...candidate,capturedAt,token:require('node:crypto').randomUUID()};
        debug('Curiosity','New visual change: '+candidate.key);
        return {token:curiosityCandidate.token,capturedAt};
    };
    handle('curiosity-claim',async token=>{
        const c=curiosityCandidate;
        if(!c||c.token!==token||Date.now()-Date.parse(c.capturedAt)>20000)return {reason:'observation expired'};
        curiosityCandidate=null;
        const result=await curiosityLedger.claim(c,config().CURIOSITY_LEVEL);
        return result.token?{event:{...c,token:result.token,recentlyRaised:result.recentlyRaised}}:result;
    });
    handle('curiosity-outcome',(token,outcome)=>curiosityLedger.outcome(token,outcome));
    const journalVision=new(require('./lib/journal-vision').JournalVision)({journal,publish:debug,onScene:observeCuriosity,vision:new(require('./lib/vision-analysis').VisionAnalysis)({url:env.getConfig('OLLAMA_URL','http://127.0.0.1:11434'),model:env.getConfig('LOCAL_VISION_MODEL',env.LLM_MODEL||'nodie-qwen3.5:9b'),timeoutMs:3000,fetchImpl:llmCalls})});
    handle('journal-frame',presenceGate.guard('journal-frame',null,(image,capturedAt)=>journalVision.analyse(image,capturedAt)));
    handle('journal-cancel',reset=>{journalVision.cancel(reset===true);if(reset===true){sceneDelta.reset();curiosityCandidate=null;}});
    handle('journal-list',()=>journal.load(),true);
    handle('journal-enabled',value=>{journalVision.cancel(true);return journal.enabled(value);},true);
    handle('journal-retention',days=>journal.configure(days),true);
    handle('journal-clear',async()=>{journalVision.cancel(true);sceneDelta.reset();curiosityCandidate=null;await curiosityLedger.clear();return journal.clear();},true);
    app.on('before-quit',()=>journalVision.cancel());
    // Frigate door announcements (docs/FRIGATE.adoc): opt-in via ~/.config/nodie/frigate.json. The
    // snapshot is shown in her window only while she is on screen and kept in memory for "who is it?".
    const frigate = new (require('./lib/frigate').FrigateWatcher)({
        announce: doorAnnounce, logger, vision,
        load: () => require('./unmute-service/frigate-core.cjs').loadConfig(env.getConfig('FRIGATE_CONFIG_PATH') || undefined),
        here: () => !presenceGate.away && Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
        show: ({ image, place, ms }) => mainWindow?.webContents.send('door-snapshot', { image, place, ms }),
        allowRemote: remoteConnections
    });
    try { frigate.start(); } catch { logger.write('warn', 'frigate.config', { code: 'start-failed' }); }
    app.on('before-quit', () => frigate.stop());
    voice.door = frigate;
    handle('vision-analyse', presenceGate.guard('vision-analyse', OFF_SCREEN.vision, image => vision.analyse(image)));
    handle('vision-cancel', () => vision.cancel());
    app.on('before-quit', () => vision.cancel());
    handle('presence-get', () => presenceGate.value);
    handle('announcement-pending', () => announcements.hasPending());
    handle('announcement-take', busy => announcements.take(busy));
    // Only her own window plays announcements, so only it may give one back or say it was played.
    handle('announcement-give-back', (id, reason) => announcements.giveBack(id, reason), 'avatar');
    handle('announcement-played', id => announcements.played(id), 'avatar');
    app.on('before-quit', () => announcements.dispose());
    handle('announcement-waiting', () => announcements.waiting(), true);
    handle('media-announcements-status', () => mediaHook.status(), true);
    // Settings only: the followed YouTube channels. Errors carry a plain-English message for the page.
    const youtubeCall = action => { try { return action(); } catch (error) { throw new Error(error.message || 'Not changed'); } };
    handle('youtube-channels', () => youtube.list(), true);
    handle('youtube-add', async input => { try { return await youtube.add(input); } catch (error) { logger.write('warn', 'youtube.add-failed', { code: error.code || 'unknown' }); throw new Error(error.message || 'Not added'); } }, true);
    handle('youtube-remove', id => youtubeCall(() => { const list = youtube.remove(id); youtube.reconcile(); return list; }), true);
    handle('youtube-enable', (id, enabled) => youtubeCall(() => { const list = youtube.setEnabled(id, enabled); youtube.reconcile(); return list; }), true);
    handle('voice-health', () => voice.health());
    // Unmute mode: the renderer forwards each real speech transcript; main parses, gates on direct
    // address and executes it here. The backend container never sees the Sofa socket.
    handle('sofa-voice-command', async (text, heard) => {
        if (typeof text !== 'string' || text.length > 1000) return { handled: false };
        // "Who is it?" just after a Frigate announcement: the held snapshot goes to the local vision model only.
        const door = await frigate.describeVisitor(text);
        if (door) {
            try { return { handled: true, status: door.status, say: door.say, audio: new Uint8Array(await require('./lib/announcement-tts').synthesize(door.say, 6000, { config: (key, fallback) => config()[key] ?? env.getConfig(key, fallback) })) }; }
            catch { return { handled: true, status: door.status, say: door.say }; }
        }
        // "Nodie, turn it up" / "mute" / "what's the volume?": the system volume, before any screen command. While
        // something is playing the result is shown, not spoken, so she does not talk over the film. On screen in a
        // conversation (lib/attention.js) her name is optional, as for screen and photo commands; off screen it is required.
        const level = await volume.voiceCommand(text, { addressed: await attentionAddressed(heard) });
        if (level.handled) {
            let playing = false;
            try { playing = require('./lib/now-playing').somethingPlaying(await require('./lib/now-playing').nowPlaying()); } catch { playing = false; }
            const result = { handled: true, status: level.status, say: level.say, action: 'volume' };
            if (playing) return result;
            try { return { ...result, audio: new Uint8Array(await require('./lib/announcement-tts').synthesize(level.say, 6000, { config: (key, fallback) => config()[key] ?? env.getConfig(key, fallback) })) }; }
            catch { return result; }
        }
        // Why a window transcript did not change the screen, as codes only (no text): not-addressed, not-command, echo, fell-through.
        // On screen in a conversation (lib/attention.js), her name is optional; the parser's guards still apply.
        const result = await sofaScreen.voiceCommand(text, { addressed: await attentionAddressed(heard), report: (status, code) => logger.write('info', 'sofa.voice', { status, ...(code ? { code: String(code) } : {}) }) });
        if (!result.handled || !result.say) return result;
        try { return { ...result, audio: new Uint8Array(await require('./lib/announcement-tts').synthesize(result.say, 6000, { config: (key, fallback) => config()[key] ?? env.getConfig(key, fallback) })) }; }
        catch { return result; }
    });
    // Whether Sofa Launcher's control socket is there and trusted (the same owner and permission check as
    // every request), so the Unmute prompt can say screen changes are made for her. Checked each session.
    handle('sofa-screen-available', () => sofaScreen.available());
    // Photos from Immich (read-only, docs/IMMICH.adoc). Main holds the key, the search and the slideshow's
    // asset ids (memory only); her page gets a session token and one slide's image bytes at a time.
    const immichLib = require('./lib/immich');
    // A connection saved in Settings is used before the private setup file (as for Jellyfin).
    const immichConfig = () => {
        const own = savedConfig('immich');
        if (own) { try { return { state: 'ok', config: immichLib.validConfig(own) }; } catch { return { state: 'invalid' }; } }
        return immichLib.loadConfig(env.getConfig('IMMICH_CONFIG_PATH') || immichLib.DEFAULT_CONFIG_PATH);
    };
    const toWindow = (channel, value) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, value); };
    const photos = new immichLib.PhotoLibrary({
        logger,
        // The kit's network policy: local network only unless NODIE_ALLOW_REMOTE_CONNECTIONS=1.
        immich: new immichLib.Immich({ config: immichConfig, allowRemote: remoteConnections }),
        // Shown only in her own window while she is on screen and visible.
        away: () => presenceGate.away || !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible(),
        onShow: show => toWindow('photos-show', show),
        onStop: () => toWindow('photos-stop')
    });
    async function photoCommand(text, options = {}) {
        if (typeof text !== 'string' || text.length > 1000) return { handled: false };
        return photos.voiceCommand(text, options);
    }
    // Unmute mode: her window forwards each real transcript, as for Sofa commands; main parses and gates it.
    // Photo channels answer her own window only: photo-slide returns image bytes.
    handleAvatar('photo-voice-command', async (text, heard) => {
        const result = await photoCommand(text, { addressed: await attentionAddressed(heard) });
        if (!result.handled || !result.say) return result;
        try { return { ...result, audio: new Uint8Array(await require('./lib/announcement-tts').synthesize(result.say, 6000, { config: (key, fallback) => config()[key] ?? env.getConfig(key, fallback) })) }; }
        catch { return result; }
    });
    handleAvatar('photos-available', () => photos.configured());
    handleAvatar('photo-slide', (session, index) => photos.slide(session, index));
    handleAvatar('photos-stop', session => typeof session === 'string' && photos.stop(session));
    // Local voice: the same parser runs before the model (lib/local-voice.js).
    voice.photos = photoCommand;
    handle('now-playing', () => require('./lib/now-playing').readNowPlaying());
    // Unmute mode: text-free per-turn metrics from the backend audio gate (outcome, reason, flags, counts).
    handle('turn-metrics', metrics => {
        const fields = require('./lib/audio-gate').turnLogFields(metrics);
        if (fields) logger.write('info', 'voice.turn', fields);
    });
    // Voice service for Sofa Launcher's mic button and keyboard dictation (docs/SOFA-VOICE.adoc).
    // Up from launch, even with no window; Nod.ie speaks replies herself from this process.
    /**
     * The TV launcher says whether Nod.ie is on screen (a --presence launch, or the voice socket's
     * presence message): never shows, focuses or starts a window. Repeats are no-ops.
     */
    function applyPresence(presence) {
        if (!presenceGate.set(presence)) return;
        // 'here' with no visible window is held: no microphone until her window is shown.
        if (presenceGate.held) logger.write('info', 'presence.held', { code: 'window-hidden' });
    }
    // Every change of the result (launcher or window) is logged and told to her page.
    presenceGate.onChange = (value, reason) => {
        logger.write('info', `presence.${value}`, { code: reason });
        // Times the absence exactly, so a flap is not "While you were away:" (lib/announcements.js).
        announcements.presenceChanged(value);
        // Away or hidden drops a held door snapshot at once (lib/frigate.js), not at the next poll.
        frigate.presenceChanged();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('presence', value);
    };
    const voiceService = new (require('./lib/voice-service').VoiceService)({
        presence: { get: () => presenceGate.value, set: applyPresence },
        // Speech (STT), model (Ollama) and voice (TTS) services must be on this machine or the home network, unless
        // NODIE_ALLOW_REMOTE_AI=1; otherwise the request is refused before any audio is sent.
        endpointCheck: async type => {
            const { endpointRefusal, allowRemoteAi } = require('./lib/ai-endpoints');
            const tts = config().VOICE_MODE === 'local' ? env.getConfig('LOCAL_TTS_URL') : env.getConfig('KYUTAI_TTS_URL', 'ws://127.0.0.1:8089');
            for (const url of [voiceConfig('LOCAL_STT_URL'), ...(type === 'ask' ? [voiceConfig('OLLAMA_URL'), tts] : [])]) {
                const code = await endpointRefusal(url, { allowRemote: allowRemoteAi(env.getConfig) });
                if (code) return code;
            }
            return null;
        },
        // Memory recall sends the transcript to Reverie's Neo4j database: when that is not local, answer without recall.
        recallCheck: async () => {
            const { endpointRefusal, allowRemoteAi } = require('./lib/ai-endpoints');
            if (allowRemoteAi(env.getConfig)) return null;
            let credentials;
            try { credentials = await voice.memoryCredentials(); } catch { return 'not-configured'; }
            return credentials ? endpointRefusal(credentials.NEO4J_URI) : null;
        },
        // Partial captions while listening (Record, wake-word asks and dictation), so Sofa's voice bar shows the words
        // as they are spoken: on unless NODIE_VOICE_PARTIALS=0, due every NODIE_VOICE_PARTIAL_MS (default 400 ms).
        partials: require('./lib/voice-service').partialsEnabled(env.getConfig('NODIE_VOICE_PARTIALS')),
        timeouts: { partialMs: require('./lib/voice-service').partialInterval(env.getConfig('NODIE_VOICE_PARTIAL_MS')) },
        voice, sofaScreen, volume, logger, debug,
        // Busy while a local voice turn runs, or while she is here with her window on screen and its mic live.
        // Away, hidden or minimised is never a conversation, even if her mic was left on.
        // ask/transcribe are not gated on presenceGate.mayCapture: Sofa supplies the audio and her own devices stay closed.
        isBusy: () => voice.busy ? 'busy' : !presenceGate.away && conversationActive && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() ? 'in-conversation' : null,
        // Her speaker button's state, remembered across launches so a --background start honours it.
        speakerMuted: () => store.get('speakerMuted') === true,
        speak: (text, options) => require('./lib/audio-out').speak(text, { ...options, synthesize: (chunk, timeout) => require('./lib/announcement-tts').synthesize(chunk, timeout, { config: (key, fallback) => config()[key] ?? env.getConfig(key, fallback) }) })
    });
    // "Hey Nodie" on the TV (opt-in, Settings → Privacy): Sofa streams its echo-cancelled mic on a `wake` request and
    // the local detector listens for the wake word (lib/wake-word.js). Nod.ie never opens a wake microphone herself.
    const wakeWord = new (require('./lib/wake-word').WakeWord)({
        mode: () => config().WAKE_WORD,
        presence: () => presenceGate.value,
        detector: () => require('./lib/wake-word').detectorCommand((key, fallback) => env.getConfig(key, fallback), __dirname),
        logger
    });
    handle('wake-word-status', () => wakeWord.status(), true);
    voiceService.attachWake(wakeWord);
    voiceService.start().then(file => console.info(`Nod.ie voice service: ${file}`)).catch(() => logger.write('error', 'voice-service.failed', { code: 'start-failed' }));
    // The photo slideshow ends when she goes off screen; its ids are forgotten (lib/immich.js).
    const presenceChanged = presenceGate.onChange;
    presenceGate.onChange = (value, reason) => { presenceChanged(value, reason); if (value === 'away') forgetHeld(); if (value === 'away') photos.stop(); voiceService.checkArmed(); sendAttention(); lipResidency?.evaluate(); };
    // Lip sync on demand (lib/lip-sync-residency.js, docs/LIP_SYNC.adoc): MuseTalk is loaded while her
    // full-size face is on screen (or always / never, Settings → Appearance → Lip sync), and the chat
    // model is reloaded around each change so it can use the GPU memory MuseTalk frees.
    if (env.getConfig('LOCAL_LIP_SYNC_URL')) {
        const residency = require('./lib/lip-sync-residency');
        const ollamaUrl = env.getConfig('OLLAMA_URL', 'http://127.0.0.1:11434');
        lipResidency = new residency.LipSyncResidency({
            want: () => residency.lipSyncWanted({
                mode: config().LIP_SYNC_MODE, configured: true, avatarEnabled: config().AVATAR_ENABLED,
                here: presenceGate.value === 'here',
                // Sofa's screen-in-screen corner: a TV window that is not full screen.
                corner: launchMode === 'tv' && Boolean(windowMode) && !windowMode.isFullscreen()
            }),
            service: residency.museTalkService({ url: env.getConfig('LOCAL_LIP_SYNC_URL') }),
            busy: () => voice.busy || rendererTurnActive || llmCalls.active() > 0,
            ...residency.gpuBudget(key => env.getConfig(key)),
            log: (level, event, fields) => logger.write(level, event, fields),
            onAvailable: available => {
                logger.write('info', 'lipsync.available', { status: available ? 'on' : 'off' });
                if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('lip-sync-state', { available });
            }
        });
        // Ollama is driven only when it is on this machine or the home network (as for voice turns, unless
        // NODIE_ALLOW_REMOTE_AI=1). Started after the check, so the first load already frees the GPU.
        const { endpointRefusal, allowRemoteAi } = require('./lib/ai-endpoints');
        endpointRefusal(ollamaUrl, { allowRemote: allowRemoteAi(env.getConfig) }).catch(() => 'bad-url').then(code => {
            if (code) logger.write('info', 'lipsync.ollama-skipped', { code });
            else {
                const models = () => residency.chatModels({ getConfig: env.getConfig, llmModel: env.LLM_MODEL, voiceMode: config().VOICE_MODE });
                lipResidency.llm = residency.ollamaResidency({ url: ollamaUrl, models: () => models().all, warmModel: () => models().warm });
            }
            lipResidency.start();
        });
        app.on('before-quit', () => lipResidency.stop());
    }
    handle('attention-get', () => attention.state());
    // Unmute mode: her page says when she finished speaking a reply, for the follow-up window.
    ipcMain.on('attention-replied', event => {
        if (!trusted(event) || event.sender !== mainWindow?.webContents) return;
        attention.replied();
    });
    // Something playing on Sofa (its now-playing report): speech is never addressed by attention alone.
    const mediaPlayingNow = async () => { try { const np = require('./lib/now-playing'); return np.somethingPlaying(await np.nowPlaying()); } catch { return false; } };
    // heard.sinceMs: how long ago the turn's speech began (her page); the follow-up window is judged from then.
    const attentionAddressed = async heard => {
        const since = Number.isFinite(heard?.sinceMs) ? Math.min(Math.max(heard.sinceMs, 0), 120000) : 0;
        return Boolean(attention.addressed({ mediaPlaying: await mediaPlayingNow(), at: Date.now() - since }));
    };
    handle('voice-turn', presenceGate.guard('voice-turn', OFF_SCREEN.voiceTurn, async audio => {
        // While the enrolment guide is open, speech is only read as a name: no model turn, no history.
        try { return await voice.converse(audio, { transcribeOnly: Boolean(enrolment.session), desktop: launchMode === 'compact' }); }
        catch (error) { return { failure: require('./lib/voice-error').publicError(error) }; }
    }));
    handle('transcript-session', async () => ({ epoch: (await historyStore.load()).epoch }));
    // A reply that followed a Lightning answer with figures is saved as a placeholder (lib/lightning-transcript.js).
    const lightningTranscript = require('./lib/lightning-transcript').createTranscriptRedactor();
    handle('transcript-save', (epoch, turn) => historyStore.upsert(epoch, lightningTranscript.redact(turn)));
    handle('clear-history', async () => {
        const result = await voice.clearHistory();
        forgetHeld();
        mainWindow?.webContents.send('history-cleared', { epoch: (await historyStore.load()).epoch });
        return result;
    }, true);

    const memoryLinksDir=path.join(app.getPath('userData'),'memory-links');
    const legacyLinksFile=path.join(require('node:os').homedir(),'.config/nodie/events/person-links.json');
    // Shared DB connections use separate registries; database IDs are not portable.
    const people=new(require('./lib/person-registry').PersonRegistry)(launchMemory?path.join(memoryLinksDir,require('./lib/memory-settings').targetKey(launchMemory)+'.json'):legacyLinksFile);
    const unlinkPeople=(kind,id)=>require('./lib/person-link-registries').unlinkRegistries(memoryLinksDir,legacyLinksFile,kind,id);
    const linkedMemory=require('./unmute-service/linked-people.cjs');
    const memoryOptions=()=>linkedMemory.personOptions(()=>voice.memory());
    voice.linkedRecall=linkedMemory.createLinkedResolver(()=>voice.memory(),()=>people.read());
    handle('person-options',async()=>{
        const [registry,faceStatus,voiceStatus]=await Promise.all([people.read(),faces.store.status(),speakerRecognition.store.status()]);
        let memories=[],memoryAvailable=true;try{memories=await memoryOptions();}catch{memoryAvailable=false;}
        // The TV is a shared screen: no memory names on it (as memory-overview and memory-search).
        if(launchMode!=='compact')memories=[];
        return {people:registry.people,faces:faceStatus.profiles.filter(p=>p.name),voices:voiceStatus.profiles.filter(p=>p.name),memories,memoryAvailable};
    },true);
    handle('person-save',choice=>identityChange(async()=>{
        if(!choice||Object.keys(choice).some(k=>!['id','name','faceId','voiceId','memoryId'].includes(k)))throw Error('Invalid person link');
        let memory=null;
        // Keeping a person's existing memory link needs no lookup, so matching works while memory is offline.
        const existing=choice.id?(await people.read()).people.find(p=>p.id===choice.id):null;
        if(choice.memoryId!==null&&existing?.memory?.id===choice.memoryId)memory=existing.memory;
        else if(choice.memoryId!==null){memory=(await memoryOptions()).find(m=>m.id===choice.memoryId);if(!memory)throw Error('Memory changed; refresh and select again');}
        const [f,v]=await Promise.all([faces.store.status(),speakerRecognition.store.status()]);
        return people.save({...choice,memory}, {faces:f.profiles,voices:v.profiles});
    }),true);
    moneyGuard=require('./lib/money-guard').createMoneyGuard({registries:()=>require('./lib/person-link-registries').retainedRegistries(memoryLinksDir,legacyLinksFile,people),voices:()=>speakerRecognition.store,desktop:()=>launchMode==='compact',
        log:(code,fields)=>logger.write('warn',`people.${code}`,fields)});
    handle('person-remove',id=>identityChange(()=>people.remove(id)),true);
    // "Can hear money" (lightning amounts by voice): desktop only. The TV is a shared screen, so a guest
    // holding the remote could otherwise allow themselves.
    handle('person-money',(id,on)=>identityChange(()=>{if(launchMode!=='compact')throw Error('Only on the desktop');if(typeof on!=='boolean')throw Error('Invalid choice');return people.setMoney(id,on);}),true);
    // Settings → People: rename someone everywhere (their face, voice and the link), or forget them.
    const personEdits=require('./lib/person-edits');
    const personStores=()=>({faces:faces.store,voices:speakerRecognition.store,people,unlink:unlinkPeople,record:event=>recorder.record(event)});
    handle('person-rename',(id,name)=>identityChange(()=>personEdits.renamePerson(personStores(),id,name)),true);
    handle('person-forget',id=>identityChange(()=>personEdits.forgetPerson(personStores(),id)),true);
    // Read-only Memory overview in Settings: counts, latest names and a names-only search.
    // The TV layouts are a shared screen: they get the counts only (no names, no version).
    const memoryOverviewLib=require('./lib/memory-overview');
    const memoryOverview=memoryOverviewLib.createMemoryOverview(()=>voice.memory());
    const sharedScreen=()=>launchMode!=='compact';
    handle('memory-overview',refresh=>memoryOverview.overview(refresh===true).then(value=>sharedScreen()?memoryOverviewLib.forSharedScreen(value):value),true);
    // People rows: how many memories are linked to each matched person. Counts only, so the TV may show them too.
    handle('memory-person-counts',async()=>memoryOverview.personCounts((await people.read()).people.filter(p=>p.memory).map(p=>({personId:p.id,memory:p.memory}))),true);
    handle('memory-search',query=>sharedScreen()?memoryOverviewLib.SHARED_SCREEN_SEARCH:memoryOverview.search(query),true);
    // Settings → Connections: one read-only, time-limited check per integration (lib/connections.js).
    // Fixed status codes only, so it is the same on the TV (a shared screen) as on the desktop.
    // Frigate's row in Unmute mode: was the voice service given the door cameras? (lib/frigate.js)
    const frigateApplied=require('./lib/frigate').voiceServiceApplied({local:()=>config().VOICE_MODE==='local',mcpFile:unmuteMcpFile});
    const connections=require('./lib/connections').createConnections({
        mode:()=>config().VOICE_MODE==='local'?'local':'unmute',
        backendUrl:()=>config().UNMUTE_BACKEND_URL,
        localHealth:()=>voice.health(),
        memory:()=>memoryOverview.overview(true),
        sofaAvailable:()=>sofaScreen.available(),
        mediaStatus:()=>mediaHook.status(),
        youtubeHealth:()=>youtube.health(),
        voiceServiceRunning:()=>Boolean(voiceService.server),
        getConfig:env.getConfig,
        // 'live' status checks the app runs itself (unmute-service/connections/*.cjs status.probe 'live').
        live:{immich:signal=>photos.immich.probe(signal),frigate:signal=>frigate.liveStatus(signal,{applied:frigateApplied})},
        // Written by unmute-service/prepare-*.cjs and by connectionStore.apply(); only its server names are read.
        mcpFile:unmuteMcpFile,
        saved:id=>connectionStore.saved(id),pendingApply:id=>connectionStore.pendingApply(id),check:id=>connectionStore.check(id)
    });
    handle('connections-status',()=>connections.status(),true);
    // Add, change, test and remove a connection. Secrets go in and are never sent back (only "saved").
    // Every row comes from its manifest: name, description, setup doc, its own status words and, for editable ones, the form.
    const connectionTypes=require('./lib/connections').CONNECTION_TYPES.map(type=>({id:type.id,name:type.name,description:type.description,doc:type.doc,docSection:type.docSection||null,copy:type.copy,editable:Boolean(type.editable),
        fields:type.editable?type.fields.map(({key,kind,label,placeholder,help,required,values,min,max})=>({key,kind,label,placeholder,help,required:Boolean(required),...(values?{values}:{}),...(min!==undefined?{min}:{}),...(max!==undefined?{max}:{})})):[]}));
    handle('connection-types',()=>connectionTypes,true);
    handle('connection-settings',id=>connectionStore.settings(String(id)),true);
    handle('connection-test',(id,input)=>connectionStore.test(String(id),input),true);
    handle('connection-save',(id,input)=>connectionStore.save(String(id),input),true);
    handle('connection-remove',id=>connectionStore.remove(String(id)),true);
    handle('connections-apply',()=>connectionStore.apply(),true);
    // Guided face + voice enrolment. Its own short-lived face worker keeps live recognition unblocked.
    let enrolWorker = null;
    // Lights of the room chosen in Settings: turned up for a dark face, always put back afterwards.
    const roomLights = new (require('./lib/enrolment-lights').RoomLights)({ client: () => voice.homeAssistant?.client() || null, room: () => config().NODIE_ROOM || '', logger });
    // A crash or kill during the face step left lights changed: put them back now.
    void roomLights.recover();
    handle('room-options', async () => ({ ...(await roomLights.rooms()), room: config().NODIE_ROOM || '' }), true);
    const enrolment = new (require('./lib/enrolment').Enrolment)({
        lights: roomLights, cameraMirrored: () => config().CAMERA_MIRRORED, log: (event, fields) => logger.write('info', event, fields),
        faceStore: faces.store, speakerStore: speakerRecognition.store, people, memoryOptions, serial: identityChange, record: event => recorder.record(event),
        analyseFace: (image, signal) => (enrolWorker ||= new (require('./lib/face-worker').FaceWorker)()).analyse(image, signal),
        closeFace: () => { enrolWorker?.close(); enrolWorker = null; },
        diarize: (audio, signal) => speakerRecognition.diarize(audio, signal),
        // Timed out in main: tell the guide so it closes its camera and microphone too.
        onExpire: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('enrolment-expired'); }
    });
    handleAvatar('enrol-begin', (mode, person) => enrolment.begin(mode, { person: typeof person === 'string' ? person : null }));
    handleAvatar('enrol-consent', token => enrolment.consent(token));
    handleAvatar('enrol-face-frame', presenceGate.guard('enrol-face-frame', OFF_SCREEN.enrolment, (token, image) => enrolment.faceFrame(token, image)));
    handleAvatar('enrol-voice-clip', presenceGate.guard('enrol-voice-clip', OFF_SCREEN.enrolment, (token, audio) => enrolment.voiceClip(token, audio)));
    handleAvatar('enrol-skip', (token, kind) => enrolment.skip(token, kind));
    handleAvatar('enrol-suggest', token => enrolment.suggest(token));
    handleAvatar('enrol-check', (token, name) => enrolment.check(token, name));
    handleAvatar('enrol-commit', (token, name, replace) => enrolment.commit(token, name, replace === true));
    handleAvatar('enrol-redo', token => enrolment.redo(token));
    handleAvatar('enrol-link-memory', token => enrolment.linkMemory(token));
    handleAvatar('enrol-cancel', () => enrolment.cancel());
    app.on('before-quit', () => enrolment.cancel());
    // Settings only asks the avatar window to start; it never sees frames, clips or samples.
    // With a person (a person-link id), "Redo face" / "Redo voice" for that person only.
    handle('enrol-open', (mode, person = null) => {
        if (!['face', 'voice', 'both'].includes(mode)) throw new Error('Invalid enrolment mode');
        if (person !== null && (mode === 'both' || typeof person !== 'string' || !/^[a-f0-9-]{36}$/.test(person))) throw new Error('Invalid enrolment mode');
        if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Nod.ie is not available');
        // Off screen (the launcher says away) the guide could not open the camera or microphone; say so
        // instead of failing silently. A hidden window is shown first, which makes her here again.
        if (presenceGate.launcher === 'away') { presenceGate.mayCapture('enrolment'); throw new Error('Nodie is off screen. Open her from the launcher first, then try again.'); }
        mainWindow.show(); syncWindowPresence(); mainWindow.webContents.send('enrolment-open', person ? { mode, person } : mode);
        // Closing Settings hands the remote back to Nod.ie, where the guide is shown.
        setImmediate(() => { if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close(); if (!mainWindow.isDestroyed()) mainWindow.focus(); });
        return { status: 'opened' };
    }, true);
    const liveSpeakers = new (require('./lib/live-speakers').LiveSpeakers)(speakerRecognition);
    // Unmute mode's lightning_summary (docs/LIGHTNING.adoc): the voice service's bridge asks over a Unix socket in
    // NODIE_LIGHTNING_DIR (default ~/.config/nodie/lightning, mounted by compose.lightning.yml). Nodie reads the node
    // and decides who hears amounts from her own speaker recognition for that turn. Only while the node is saved.
    const lightningWindow=require('./lib/lightning-window').createWindowToken();
    // Her window asks on each Unmute connection (rotating it). A new connection's audio clock starts again, so
    // earlier recognition is dropped with it (lib/lightning-window.js).
    handle('lightning-window-token',()=>{liveSpeakers.cancel();return lightningWindow.issue();});
    const lightningEndpoint=new(require('./lib/lightning-endpoint').LightningEndpoint)({
        dir:env.getConfig('NODIE_LIGHTNING_DIR')||path.join(require('node:os').homedir(),'.config/nodie/lightning'),
        lightning:require('./lib/lightning').lightningFor(connectionContext),
        // Only turns from her own window's connection (its per-connection token): then the desktop exemption, or the
        // voices in this question's own audio, waiting up to 1.5 s for its last chunk (lib/lightning-window.js, lib/lightning.js).
        context:require('./lib/lightning-window').createTurnContext({desktopActive:()=>launchMode==='compact'&&conversationActive,token:lightningWindow,read:()=>({observations:liveSpeakers.observations,gaps:liveSpeakers.gaps})}),
        onAnswer:()=>lightningTranscript.answered(),
        logger});
    reconcileLightning=async()=>{
        try{if(config().VOICE_MODE!=='local'&&savedConfig('lnd'))await lightningEndpoint.start();else await lightningEndpoint.stop();}
        catch(error){logger.write('warn','lightning.endpoint-failed',{code:error.code==='EADDRINUSE'?'in-use':'start-failed'});}
    };
    void reconcileLightning();
    app.on('before-quit',()=>{void lightningEndpoint.stop();});
    const recognitionNames=new(require('./lib/recognition-names').RecognitionNames)({faces,voices:{store:speakerRecognition.store,forInterval:(start,end)=>liveSpeakers.forInterval(start,end)},classify:require('./lib/recognition-intent').recognitionIntent({url:env.getConfig('OLLAMA_URL'),model:env.LLM_MODEL||env.getConfig('LOCAL_LLM_MODEL'),fetchImpl:llmCalls}),record:event=>recorder.record(event)});
    voice.proposeSpeakerName=async(observation,text,previousAssistant)=>{const proposal=await recognitionNames.proposeLocal(observation,text,previousAssistant);if(proposal.status==='pending')mainWindow?.webContents.send('recognition-proposal',proposal);return proposal;};
    handle('recognition-propose',turn=>recognitionNames.propose(turn));
    handle('recognition-confirm',(token,accepted,name)=>recognitionNames.confirm(token,accepted,name));
    handle('recognition-cancel',()=>recognitionNames.cancel());
    // A chunk the page skipped (busy) is recorded as a gap (lib/live-speakers.js), so a question in it is never judged on someone else.
    handle('speaker-gap',interval=>{liveSpeakers.gap(interval);});
    handle('speaker-analyse',presenceGate.guard('speaker-analyse',null,(audio,interval)=>recorder.capture(()=>liveSpeakers.analyse(audio,interval),result=>{if(!result)return [];debug('Voice recognition',result.speakers.map(s=>s.name&&!s.uncertain?`Possible match: ${s.name}`:'Unknown speaker').join('; '));return result.speakers.map(s=>({source:'voice',kind:s.name&&!s.uncertain?'recognised':'observed',subject:s.name&&!s.uncertain?s.name:'Unknown speaker',uncertain:true}));})));
    handle('speaker-cancel', () => liveSpeakers.cancel());
    handle('speaker-live-status', async () => ({ enabled: (await speakerRecognition.store.status()).enabled }));
    app.on('before-quit', () => liveSpeakers.cancel());
    handle('speaker-status', () => speakerRecognition.store.status(), true);
    handle('speaker-enabled', enabled => speakerRecognition.store.configure(enabled), true);
    handle('speaker-edit', async (id, name) => identityChange(async()=>{await unlinkPeople('voices',id);await speakerRecognition.store.edit(id,name);if(name)recorder.record({source:'voice',kind:'name-confirmed',subject:name,uncertain:false});}), true);
    handle('speaker-merge', async (source, target) => identityChange(async()=>{await unlinkPeople('voices',source);return speakerRecognition.store.merge(source, target);}), true);
    handle('speaker-forget', async () => identityChange(async()=>{await unlinkPeople('voices');return speakerRecognition.store.forget();}), true);
    handle('voice-cancel', () => {voice.cancel();recognitionNames.cancel();});
    handle('get-system-prompt', () => fs.readFileSync(path.join(__dirname, 'SYSTEM-PROMPT.md'), 'utf8'));
    // One save path for the Settings page and for her own look by voice ("Nodie, switch to your Christmas theme").
    const saveSettings = settings => {
        let stage = 'validation';
        try {
            validateSettingsPatch(settings);
            const next = validate({ ...config(), ...settings });
            stage = 'storage';
            store.set(Object.fromEntries(Object.keys(settings).map(key => [aliases[key], next[key]])));
            stage = 'apply';
            shortcuts();
            if ('MEDIA_ANNOUNCEMENTS_ENABLED' in settings) void mediaHook.reconcile().catch(() => {});
            if ('YOUTUBE_ANNOUNCEMENTS_ENABLED' in settings) youtube.reconcile();
            if ('WAKE_WORD' in settings) voiceService.checkArmed();
            if ('LIP_SYNC_MODE' in settings || 'AVATAR_ENABLED' in settings) lipResidency?.evaluate();
            if ('LISTEN_ON_SCREEN' in settings) { if (!next.LISTEN_ON_SCREEN) forgetHeld(); sendAttention(); }
            mainWindow?.webContents.send('config-changed', next);
            logger.write('info', 'settings.saved', { count: Object.keys(settings).length });
            return next;
        } catch (error) {
            logger.write('error', 'settings.failed', { stage, code: stage === 'validation' ? 'invalid-settings' : 'save-failed' });
            throw error;
        }
    };
    handle('save-settings', settings => saveSettings(settings), true);
    // Her own theme and background by voice (lib/own-background.js): saved exactly as Settings saves them.
    sofaScreen.own = new (require('./lib/own-background').OwnBackground)({
        settings: () => config(),
        save: patch => saveSettings(patch),
        here: () => !presenceGate.away && Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
        logger
    });
    // Her own Settings panel by voice (lib/own-settings.js): the gear button's panel, opened only while she is
    // on screen. Asked from Sofa's mic while she is not in front, Sofa is asked to bring her forward first.
    const voiceSettings = { pending: null };
    // A panel a voice request owns (started or adopted) shows only while she is on screen.
    settingsMayShow = win => voiceSettings.pending !== win || onScreen();
    const onScreen = () => !presenceGate.away && Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized());
    sofaScreen.settings = new (require('./lib/own-settings').OwnSettings)({
        sofa: sofaScreen,
        front: onScreen,
        // A voice-opened panel belongs to the request that started (or adopted) it: it shows at ready-to-show only
        // while still owned and she is on screen. cancel() (any unsuccessful end, or a close overtaking the open)
        // drops ownership and destroys the panel unseen, so a failed request's panel can never appear later.
        show: () => {
            if (!onScreen()) throw new Error('Nodie is off screen');
            const win = showSettings(null);
            // A panel not yet visible (new, or one still loading) is this request's to show or drop.
            voiceSettings.pending = win && !win.isDestroyed() && !win.isVisible() ? win : null;
        },
        cancel: () => {
            const win = voiceSettings.pending; voiceSettings.pending = null;
            if (win && !win.isDestroyed() && !win.isVisible()) win.destroy();
        },
        shown: () => Boolean(settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()),
        // Also drops a panel still loading, so it cannot appear after "My settings aren't open."
        close: () => { const win = settingsWindow; if (win && !win.isDestroyed()) { if (win.isVisible()) win.close(); else win.destroy(); } },
        logger
    });
    // Her window's spoken controls (both voice modes): the same runner and the real outcome, spoken.
    handleAvatar('settings-voice-command', async text => {
        if (typeof text !== 'string' || text.length > 1000) return { handled: false };
        const result = await sofaScreen.settingsCommand(text);
        if (!result) return { handled: false };
        try { return { ...result, audio: new Uint8Array(await require('./lib/announcement-tts').synthesize(result.say, 6000, { config: (key, fallback) => config()[key] ?? env.getConfig(key, fallback) })) }; }
        catch { return result; }
    });
    // The microphone the avatar window is capturing from (modules/microphone.js), for Settings' "In use" line.
    let microphoneInUse = null;
    const microphoneValue = value => value && typeof value === 'object' && typeof value.deviceId === 'string' && value.deviceId.length <= 512 && typeof value.label === 'string' && value.label.length <= 256
        ? { deviceId: value.deviceId, label: value.label.replace(/[\p{Cc}\p{Cf}]/gu, '') } : null;
    const setMicrophoneInUse = value => {
        microphoneInUse = microphoneValue(value);
        if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send('microphone-in-use', microphoneInUse);
    };
    let microphoneReporter = null;
    ipcMain.on('microphone-in-use', (event, value) => {
        if (!trusted(event) || event.sender !== mainWindow?.webContents || !isLocalFrame(event, 'index.html')) return;
        if (microphoneReporter !== event.sender) {
            // A reload or close drops the page's streams without it reporting: nothing is in use until it says so.
            const reporter = microphoneReporter = event.sender;
            const clear = () => { if (microphoneReporter === reporter) setMicrophoneInUse(null); };
            reporter.on('did-start-loading', clear); reporter.once('destroyed', clear);
        }
        setMicrophoneInUse(value);
    });
    handle('microphone-in-use-get', () => microphoneInUse, true);
    ipcMain.on('overlay-hit-regions', (event, value) => {
        if (!trusted(event) || event.sender !== mainWindow?.webContents) return;
        try { pointerTracker?.setRegions(value); } catch { logger.write('warn', 'overlay.invalid-hit-regions'); }
    });
    ipcMain.on('conversation-state', (event, active) => {
        if (!trusted(event) || event.sender !== mainWindow?.webContents) return;
        conversationActive = active === true;
    });
    ipcMain.on('voice-activity', (event, active) => {
        if (!trusted(event) || event.sender !== mainWindow?.webContents) return;
        rendererTurnActive = active === true;
        lipResidency?.sampleBusy();
    });
    ipcMain.on('speaker-muted', (event, muted) => {
        if (!trusted(event) || event.sender !== mainWindow?.webContents || typeof muted !== 'boolean') return;
        if (store.get('speakerMuted') !== muted) store.set('speakerMuted', muted);
    });
    ipcMain.on('begin-drag', event => {
        if (!trusted(event) || event.sender !== mainWindow?.webContents || dragTimer || windowMode?.isFullscreen() || launchMode === 'tv') return;
        const { screen } = require('electron');
        const origin = screen.getCursorScreenPoint();
        const start = mainWindow.getPosition();
        const size = mainWindow.getSize();
        let last = start;
        // Cursor and window positions are both desktop-independent pixels. Renderer
        // screenX/screenY mix coordinate spaces on scaled X11 desktops.
        dragMoved = false;
        updateDrag = () => {
            if (mainWindow.isDestroyed()) return;
            const point = screen.getCursorScreenPoint();
            if (!dragMoved && Math.hypot(point.x - origin.x, point.y - origin.y) < 5) return;
            dragMoved = true;
            const next = dragPosition(origin, point, start, size, screen.getDisplayNearestPoint(point).bounds);
            // Repeated identical moves can fight the window manager's edge constraints.
            if (next[0] === last[0] && next[1] === last[1]) return;
            last = next;
            mainWindow.setPosition(...next);
        };
        dragTimer = setInterval(updateDrag, 16);
        dragDeadline = setTimeout(stopDrag, 30000);
    });
    ipcMain.handle('end-drag', event => { if (!trusted(event) || event.sender !== mainWindow?.webContents) throw new Error('Untrusted drag'); return stopDrag(); });
    handle('security-status', () => monitor.status());
    handle('security-scan', () => monitor.scan(), true);
    handle('security-dismiss', id => monitor.dismiss(id), true);
    handle('security-review', id => monitor.prepare(id), true);
    handle('security-apply', async id => {
        const plan = monitor.getPlan(id);
        if (!plan.executable) { await shell.openExternal(plan.guide); return { status: 'manual', message: 'Official update instructions opened. No containers changed.' }; }
        const result = await dialog.showMessageBox(settingsWindow, { type: 'warning', title: 'Approve this update', message: `Apply the reviewed update to ${plan.name}?`, detail: `${plan.summary}\n\nThe service will restart. Other services will not be updated. No automatic database rollback will be attempted.`, buttons: ['Cancel', 'Apply update'], defaultId: 0, cancelId: 0, checkboxLabel: 'I have verified the service-specific backup/recovery requirements and accept the restart.', checkboxChecked: false });
        if (result.response !== 1 || !result.checkboxChecked) return { status: 'cancelled' };
        return monitor.apply(id);
    }, true);
    function createMainWindow() {
        mainWindow = secureWindow({ width: 300, height: 300, title: 'Nod.ie', frame: false, transparent: true, alwaysOnTop: true, resizable: false, skipTaskbar: true, ...(process.platform === 'linux' && launchMode === 'compact' ? { type: 'dock' } : {}) }, 'index.html');
        // A Linux dock overlay avoids KWin's normal-window panel avoidance and resize drift.
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        const input = require('./lib/window-hit-test');
        pointerTracker = process.platform === 'linux' && process.env.DISPLAY ? input.nativeInputRegion(mainWindow, logger) : input.trackPointer(mainWindow, require('electron').screen, () => Boolean(dragTimer));
        const win = mainWindow;
        // Hidden, minimised, closed to the tray or destroyed is away, whatever the launcher says.
        syncWindowPresence = followWindow(presenceGate, win);
        // A reload or crash of the avatar window ends any guided enrolment: its samples are dropped.
        for (const gone of ['did-navigate', 'render-process-gone', 'destroyed']) win.webContents.on(gone, () => enrolment.cancel());
        windowMode=require('./lib/window-controls').windowControls(win,pointerTracker,globalShortcut,{mode:launchMode,screen:require('electron').screen,onChange:()=>lipResidency?.evaluate()});
        for (const event of ['show', 'hide', 'minimize', 'restore', 'resize', 'enter-full-screen', 'leave-full-screen']) win.on(event, attentionSoon);
        win.webContents.on('did-finish-load', () => sendAttention(true));
        const position = store.get('position');
        const { screen } = require('electron');
        const area = screen.getPrimaryDisplay().workArea;
        if (position && Number.isFinite(position.x) && Number.isFinite(position.y) && screen.getAllDisplays().some(d => { const p = dragPosition({ x: 0, y: 0 }, { x: 0, y: 0 }, [position.x, position.y], [300, 300], d.bounds); return p[0] === position.x && p[1] === position.y; })) mainWindow.setPosition(position.x, position.y);
        else mainWindow.setPosition(area.x + area.width - 350, area.y + area.height - 350);
        if (launchMode !== 'compact') windowMode.action('fullscreen');
        // In TV mode the launcher owns the geometry (including screen-in-screen); never save it.
        win.on('moved', () => { if(windowMode.isFullscreen() || launchMode === 'tv')return; const [x, y] = win.getPosition(); store.set('position', { x, y }); });
        win.on('close', event => { if (!app.isQuitting) { event.preventDefault(); win.hide(); } });
        const menu = appMenu();
        win.webContents.on('context-menu', () => menu.popup());
        // A reload or crash ends any conversation until the renderer reports again.
        win.webContents.on('did-start-loading', () => { conversationActive = false; rendererTurnActive = false; });
        if (launchMode === 'tv') win.webContents.on('did-finish-load', sendSofaAppearance);
        return menu;
    }
    function appMenu() {
        return Menu.buildFromTemplate([{ label: 'Show Nod.ie', click: () => showMain() }, { label: 'Settings and security updates', click: () => showSettings() }, { label: 'Reload', click: () => mainWindow?.reload() }, { label: 'Developer tools', click: () => mainWindow?.webContents.openDevTools({ mode: 'detach' }) }, { type: 'separator' }, { label: 'Quit', click: () => app.quit() }]);
    }
    /** Show Nod.ie (she is here), creating her window first if she started with --background. */
    function showMain() {
        // Showing her is an explicit "here" from the launcher; the window's reason follows the show.
        presenceGate.set('here');
        if (!mainWindow || mainWindow.isDestroyed()) createMainWindow();
        mainWindow.show();
        syncWindowPresence();
        return mainWindow;
    }
    // --tv only: paint Sofa Launcher's chosen background and accent (read-only; Sofa owns the file).
    let sofaAppearance = { theme: null, background: null }, sofaWatcher;
    function sendSofaAppearance() {
        for (const win of [mainWindow, settingsWindow]) if (win && !win.isDestroyed()) win.webContents.send('sofa-appearance', sofaAppearance);
    }
    function followSofaAppearance() {
        const sofa = require('./lib/sofa-appearance');
        const send = sendSofaAppearance;
        sofaWatcher = sofa.watchSofaAppearance(sofa.sofaConfigPath(), next => {
            sofaAppearance = next;
            logger.write('info', 'desktop.sofa-appearance', { status: next.background ?? 'none', stage: next.theme ?? 'none' });
            console.info(`Sofa appearance: background ${next.background ?? 'none'}, theme ${next.theme ?? 'none'}`);
            send();
        });
        app.on('before-quit', () => sofaWatcher?.close());
    }
    app.whenReady().then(() => {
        if (process.argv.includes('--keep-awake')) keepAwake();
        // Settings → Microphone may list the microphones (their names need the permission) and, only when
        // none is named yet, open the default one for a moment: audio only, never the camera.
        const settingsAudio = (contents, types) => contents === settingsWindow?.webContents && contents.getURL() === pathToFileURL(path.join(__dirname, 'settings.html')).href && types.length > 0 && types.every(type => type === 'audio');
        session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
            // Backstop for the presence gate: no microphone or camera while Nod.ie is off screen.
            const avatar = contents === mainWindow?.webContents && contents.getURL() === pathToFileURL(path.join(__dirname, 'index.html')).href;
            callback((avatar || settingsAudio(contents, details?.mediaTypes || [])) && permission === 'media' && presenceGate.mayCapture('permission'));
        });
        session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) => ((contents === mainWindow?.webContents && contents.getURL() === pathToFileURL(path.join(__dirname, 'index.html')).href) || settingsAudio(contents, [details?.mediaType])) && permission === 'media' && !presenceGate.away);
        if (!startInBackground) createMainWindow();
        if (launchMode === 'tv') followSofaAppearance();
        const trayIcon = path.join(__dirname, 'assets/icons/tray.png');
        if (fs.existsSync(trayIcon)) { tray = new Tray(trayIcon); tray.setToolTip('Nod.ie'); tray.setContextMenu(appMenu()); tray.on('click', () => showMain()); }
        shortcuts();
        monitor = new SecurityMonitor({ stateDir: path.join(app.getPath('userData'), 'security'), onChange: status => { if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send('security-status-changed', status); }, notify: count => { if (Notification.isSupported()) { const notice = new Notification({ title: 'Nod.ie: updates recommended', body: `${count} container update recommendation(s). Open Settings to review before applying.` }); notice.on('click', () => showSettings()); notice.show(); } } });
        diagnostics.start();
        doorbell.start();
        monitor.start().catch(() => logger.write('error', 'updates.monitor-failed'));
        logger.write('info', 'desktop.started');
    }).catch(error => { logger.write('error', 'desktop.start-failed', { code: error.code || 'unknown' }); app.quit(); });
    let quitCleanup = false;
    app.on('before-quit', event => {
        if (quitCleanup) return;
        event.preventDefault();
        if (app.isQuitting) return;
        app.isQuitting = true;
        stopDrag(); monitor?.stop(); diagnostics.stop(); voiceService.close().catch(() => {}); voice.close().catch(() => {});
        mainWindow?.webContents.send('app-will-quit');
        (async () => {
            // enrolment.cancel() ran in an earlier before-quit handler and queued the lights' restore:
            // wait for it (bounded) so quitting never leaves the room lit up.
            try { await Promise.all([pointerTracker?.stop(), roomLights.pending ? Promise.race([roomLights.restore(), new Promise(resolve => setTimeout(resolve, 6000))]) : null]); }
            finally { quitCleanup = true; app.quit(); }
        })().catch(() => {});
    });
    app.on('will-quit', () => globalShortcut.unregisterAll());
    // Sofa closes its managed apps with SIGTERM; use the normal device cleanup.
    process.once('SIGTERM', () => app.quit());
    process.once('SIGINT', () => app.quit());
    app.on('second-instance', (_event, commandLine, _directory, additionalData) => {
        let presence = null;
        try { presence = parsePresence(commandLine, additionalData); }
        catch { logger.write('warn', 'presence.dropped', { code: 'invalid' }); return; }
        if (presence) { applyPresence(presence); return; }
        try {
            const command = parseSay(commandLine, additionalData);
            if (command) { announcements.offer(command.say); return; }
        } catch { logger.write('warn', 'announcement.dropped', { code: 'invalid-text' }); return; }
        // A launch without --background (Sofa's tile, "open Nod.ie") shows her; Sofa restarting her
        // with --background while she already runs changes nothing.
        const show = !launchFlags.background(commandLine);
        void app.whenReady().then(() => launchFlags.applySecondLaunch(commandLine, {
            window: show ? showMain() : null, mode: launchMode, keepAwake,
            notify: message => {
                console.info(message);
                logger.write('info', 'desktop.window-mode-restart-required');
                if (Notification.isSupported()) new Notification({ title: 'Nod.ie: window mode', body: message }).show();
            }
        }));
    });
}
