(function (root) {
    // Themes (lib/themes.js) add the Theme setting and each theme's own options.
    const themes = typeof module !== 'undefined' && module.exports ? require('./themes') : root.NodieThemes;
    const themeAliases = Object.fromEntries(themes.options().map(option => [option.key, option.alias]));
    const aliases = { ANNOUNCEMENTS_ENABLED: 'announcementsEnabled', ANNOUNCEMENTS_AWAY: 'announcementsAway', MEDIA_ANNOUNCEMENTS_ENABLED: 'mediaAnnouncementsEnabled', YOUTUBE_ANNOUNCEMENTS_ENABLED: 'youtubeAnnouncementsEnabled', YOUTUBE_SKIP_SHORTS: 'youtubeSkipShorts', CURIOSITY_LEVEL: 'curiosityLevel', UNMUTE_BACKEND_URL: 'unmuteBackendUrl', VOICE_MODEL: 'voiceModel', LLM_MODEL: 'llmModel', ASSISTANT_NAME: 'assistantName', GLOBAL_HOTKEY: 'globalHotkey', AVATAR_ENABLED: 'avatarEnabled', AVATAR_IDLE_ENABLED: 'avatarIdleEnabled', LIP_SYNC_MODE: 'lipSyncMode', THEME: 'theme', ...themeAliases, NODIE_ROOM: 'room', THINK_MODE: 'thinkMode', WAKE_WORD: 'wakeWord', LISTEN_ON_SCREEN: 'listenOnScreen', CAMERA_ON_SCREEN: 'cameraOnScreen', GREETINGS_ENABLED: 'greetingsEnabled', MICROPHONE_DEVICE: 'microphoneDevice' };
    const publicKeys = ['ANNOUNCEMENTS_ENABLED','ANNOUNCEMENTS_AWAY','MEDIA_ANNOUNCEMENTS_ENABLED','YOUTUBE_ANNOUNCEMENTS_ENABLED','YOUTUBE_SKIP_SHORTS','CURIOSITY_LEVEL','UNMUTE_BACKEND_URL', 'VOICE_MODEL', 'LLM_MODEL', 'ASSISTANT_NAME', 'GLOBAL_HOTKEY', 'AVATAR_ENABLED', 'AVATAR_IDLE_ENABLED', 'LIP_SYNC_MODE', 'THEME', ...Object.keys(themeAliases), 'NODIE_ROOM', 'THINK_MODE', 'WAKE_WORD', 'LISTEN_ON_SCREEN', 'CAMERA_ON_SCREEN', 'GREETINGS_ENABLED', 'MICROPHONE_DEVICE', 'MUSETALK_HTTP', 'MUSETALK_WS', 'WEB_TEST_PORT', 'VOICE_MODE', 'LIP_SYNC_CONFIGURED', 'CAMERA_MIRRORED'];
    const THINK_MODES = ['never', 'auto', 'always'];
    // Lip sync (lib/lip-sync-residency.js): 'screen' (the default) loads MuseTalk only while she is on screen.
    const LIP_SYNC_MODES = ['always', 'screen', 'off'];
    // "Hey Nodie" on the TV (lib/wake-word.js): off (the default), Sofa's home screen only, or any app.
    const WAKE_WORD_MODES = ['off', 'home', 'all'];
    const validMicrophone = value => typeof value === 'string' && value.length <= 512 && !/[\p{Cc}\p{Cf}]/u.test(value);
    function normalize(input = {}) {
        const result = {};
        for (const key of publicKeys) {
            const value = input[key] ?? input[aliases[key]];
            if (value !== undefined && value !== null) result[key] = value;
        }
        result.ANNOUNCEMENTS_ENABLED = result.ANNOUNCEMENTS_ENABLED !== false && result.ANNOUNCEMENTS_ENABLED !== 'false';
        // Off screen: 'popup' (a silent Sofa banner, the default) or 'wait' (hold until she is back).
        result.ANNOUNCEMENTS_AWAY = result.ANNOUNCEMENTS_AWAY === 'wait' ? 'wait' : 'popup';
        // New episodes and films (Sonarr/Radarr webhook): off unless turned on.
        result.MEDIA_ANNOUNCEMENTS_ENABLED = result.MEDIA_ANNOUNCEMENTS_ENABLED === true || result.MEDIA_ANNOUNCEMENTS_ENABLED === 'true';
        // New YouTube videos: off unless turned on; Shorts skipped unless that is turned off.
        result.YOUTUBE_ANNOUNCEMENTS_ENABLED = result.YOUTUBE_ANNOUNCEMENTS_ENABLED === true || result.YOUTUBE_ANNOUNCEMENTS_ENABLED === 'true';
        result.YOUTUBE_SKIP_SHORTS = result.YOUTUBE_SKIP_SHORTS !== false && result.YOUTUBE_SKIP_SHORTS !== 'false';
        result.AVATAR_ENABLED = result.AVATAR_ENABLED !== false && result.AVATAR_ENABLED !== 'false';
        result.AVATAR_IDLE_ENABLED = result.AVATAR_IDLE_ENABLED !== false && result.AVATAR_IDLE_ENABLED !== 'false';
        result.LIP_SYNC_MODE = LIP_SYNC_MODES.includes(result.LIP_SYNC_MODE) ? result.LIP_SYNC_MODE : 'screen';
        result.LIP_SYNC_CONFIGURED = input.LIP_SYNC_CONFIGURED === true || input.LIP_SYNC_CONFIGURED === 'true' || (typeof input.LOCAL_LIP_SYNC_URL === 'string' && input.LOCAL_LIP_SYNC_URL.trim().length > 0);
        // A camera that already sends a mirror image (some TV and conference cameras): the live
        // previews then show it as it comes, and guided enrolment flips its sense of left and right.
        result.CAMERA_MIRRORED = result.CAMERA_MIRRORED === true || result.CAMERA_MIRRORED === 'true';
        result.CURIOSITY_LEVEL = result.CURIOSITY_LEVEL ?? 'off';
        // Theme: a theme id or automatic. Before themes this was the Christmas look (off/on/auto), still read when no theme is saved.
        result.THEME = themes.choiceOf({ THEME: result.THEME, [themes.LEGACY.key]: input[themes.LEGACY.key] ?? input[themes.LEGACY.alias] });
        Object.assign(result, themes.optionValues(result));
        // Think before answering: 'never', 'auto' (the default: only when it helps) or 'always' (lib/thinking.js).
        result.THINK_MODE = THINK_MODES.includes(result.THINK_MODE) ? result.THINK_MODE : 'auto';
        // Wake word: opt-in, so anything but a known choice is off.
        result.WAKE_WORD = WAKE_WORD_MODES.includes(result.WAKE_WORD) ? result.WAKE_WORD : 'off';
        // Listen without her name while she's on screen (lib/attention.js): on unless turned off.
        result.LISTEN_ON_SCREEN = result.LISTEN_ON_SCREEN !== false && result.LISTEN_ON_SCREEN !== 'false';
        // Camera on while she is on screen, like the microphone (modules/camera-default.js): on unless
        // turned off, so a config that never set it gets the new default and an explicit Off is kept.
        result.CAMERA_ON_SCREEN = result.CAMERA_ON_SCREEN !== false && result.CAMERA_ON_SCREEN !== 'false';
        // "Hello Ben" when an enrolled face is recognised on screen (lib/greeting.js): on unless turned off.
        result.GREETINGS_ENABLED = result.GREETINGS_ENABLED !== false && result.GREETINGS_ENABLED !== 'false';
        // The room Nodie is in: a Home Assistant area name, or '' when none is chosen.
        result.NODIE_ROOM = typeof result.NODIE_ROOM === 'string' ? result.NODIE_ROOM.trim() : '';
        // The microphone: '' for Automatic (the system default) or a browser deviceId (modules/microphone.js).
        result.MICROPHONE_DEVICE = validMicrophone(result.MICROPHONE_DEVICE) ? result.MICROPHONE_DEVICE : '';
        return result;
    }
    function validateSettingsPatch(settings) {
        if (!settings || typeof settings !== 'object' || Object.getPrototypeOf(settings) !== Object.prototype || Object.keys(settings).some(key => !Object.hasOwn(aliases, key))) throw new Error('Unsupported settings');
        if ('ANNOUNCEMENTS_ENABLED' in settings && typeof settings.ANNOUNCEMENTS_ENABLED !== 'boolean') throw new Error('Invalid announcements setting');
        if ('ANNOUNCEMENTS_AWAY' in settings && !['popup', 'wait'].includes(settings.ANNOUNCEMENTS_AWAY)) throw new Error('Invalid announcements setting');
        if ('MEDIA_ANNOUNCEMENTS_ENABLED' in settings && typeof settings.MEDIA_ANNOUNCEMENTS_ENABLED !== 'boolean') throw new Error('Invalid new episodes and films setting');
        for (const key of ['YOUTUBE_ANNOUNCEMENTS_ENABLED', 'YOUTUBE_SKIP_SHORTS']) if (key in settings && typeof settings[key] !== 'boolean') throw new Error('Invalid YouTube setting');
        if ('AVATAR_ENABLED' in settings && typeof settings.AVATAR_ENABLED !== 'boolean') throw new Error('Invalid avatar setting');
        if ('AVATAR_IDLE_ENABLED' in settings && typeof settings.AVATAR_IDLE_ENABLED !== 'boolean') throw new Error('Invalid idle animation setting');
        if ('LIP_SYNC_MODE' in settings && !LIP_SYNC_MODES.includes(settings.LIP_SYNC_MODE)) throw new Error('Invalid lip sync setting');
        if ('THEME' in settings && !themes.CHOICES.includes(settings.THEME)) throw new Error('Invalid theme');
        for (const option of themes.options()) if (option.key in settings && !option.choices.some(choice => choice.id === settings[option.key])) throw new Error(`Invalid ${option.title.toLowerCase()}`);
        if ('THINK_MODE' in settings && !THINK_MODES.includes(settings.THINK_MODE)) throw new Error('Invalid thinking setting');
        if ('WAKE_WORD' in settings && !WAKE_WORD_MODES.includes(settings.WAKE_WORD)) throw new Error('Invalid wake word setting');
        if ('LISTEN_ON_SCREEN' in settings && typeof settings.LISTEN_ON_SCREEN !== 'boolean') throw new Error('Invalid listening setting');
        if ('CAMERA_ON_SCREEN' in settings && typeof settings.CAMERA_ON_SCREEN !== 'boolean') throw new Error('Invalid camera setting');
        if ('GREETINGS_ENABLED' in settings && typeof settings.GREETINGS_ENABLED !== 'boolean') throw new Error('Invalid greeting setting');
        if ('MICROPHONE_DEVICE' in settings && !validMicrophone(settings.MICROPHONE_DEVICE)) throw new Error('Invalid microphone');
        if ('NODIE_ROOM' in settings && (typeof settings.NODIE_ROOM !== 'string' || settings.NODIE_ROOM.length > 60 || /[\p{Cc}\p{Cf}<>`]/u.test(settings.NODIE_ROOM))) throw new Error('Invalid room');
        return settings;
    }
    function validate(input) {
        const config = normalize(input);
        if (!['off','observe','low','normal','high'].includes(config.CURIOSITY_LEVEL)) throw new Error('Invalid curiosity level');
        if (config.NODIE_ROOM.length > 60 || /[\p{Cc}\p{Cf}<>`]/u.test(config.NODIE_ROOM)) throw new Error('Invalid room');
        if (config.VOICE_MODE !== 'local' && !config.UNMUTE_BACKEND_URL) throw new Error('UNMUTE_BACKEND_URL must be configured');
        for (const [key, protocols] of Object.entries({ UNMUTE_BACKEND_URL: ['ws:', 'wss:'], MUSETALK_WS: ['ws:', 'wss:'], MUSETALK_HTTP: ['http:', 'https:'] })) {
            if (!config[key]) continue;
            let url;
            try { url = new URL(config[key]); } catch { throw new Error(`${key} must be a valid URL`); }
            if (!protocols.includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error(`${key} has an unsupported protocol or embedded credentials/query`);
        }
        for (const key of ['VOICE_MODEL', 'LLM_MODEL', 'ASSISTANT_NAME', 'GLOBAL_HOTKEY']) {
            if (config[key] !== undefined && (typeof config[key] !== 'string' || config[key].length > 1024)) throw new Error(`Invalid ${key}`);
        }
        return config;
    }
    const api = { normalize, validate, validateSettingsPatch, publicKeys, aliases, WAKE_WORD_MODES, LIP_SYNC_MODES };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.NodieConfigSchema = api;
})(typeof window !== 'undefined' ? window : globalThis);
