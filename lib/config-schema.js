(function (root) {
    const aliases = { ANNOUNCEMENTS_ENABLED: 'announcementsEnabled', ANNOUNCEMENTS_AWAY: 'announcementsAway', MEDIA_ANNOUNCEMENTS_ENABLED: 'mediaAnnouncementsEnabled', YOUTUBE_ANNOUNCEMENTS_ENABLED: 'youtubeAnnouncementsEnabled', YOUTUBE_SKIP_SHORTS: 'youtubeSkipShorts', CURIOSITY_LEVEL: 'curiosityLevel', UNMUTE_BACKEND_URL: 'unmuteBackendUrl', VOICE_MODEL: 'voiceModel', LLM_MODEL: 'llmModel', ASSISTANT_NAME: 'assistantName', GLOBAL_HOTKEY: 'globalHotkey', AVATAR_ENABLED: 'avatarEnabled', AVATAR_IDLE_ENABLED: 'avatarIdleEnabled', CHRISTMAS_MODE: 'christmasMode', CHRISTMAS_BACKDROP: 'christmasBackdrop', NODIE_ROOM: 'room' };
    const publicKeys = ['ANNOUNCEMENTS_ENABLED','ANNOUNCEMENTS_AWAY','MEDIA_ANNOUNCEMENTS_ENABLED','YOUTUBE_ANNOUNCEMENTS_ENABLED','YOUTUBE_SKIP_SHORTS','CURIOSITY_LEVEL','UNMUTE_BACKEND_URL', 'VOICE_MODEL', 'LLM_MODEL', 'ASSISTANT_NAME', 'GLOBAL_HOTKEY', 'AVATAR_ENABLED', 'AVATAR_IDLE_ENABLED', 'CHRISTMAS_MODE', 'CHRISTMAS_BACKDROP', 'NODIE_ROOM', 'MUSETALK_HTTP', 'MUSETALK_WS', 'WEB_TEST_PORT', 'VOICE_MODE', 'LIP_SYNC_CONFIGURED'];
    const CHRISTMAS_MODES = ['off', 'on', 'auto'], CHRISTMAS_BACKDROPS = ['snow', 'scene'];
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
        result.LIP_SYNC_CONFIGURED = input.LIP_SYNC_CONFIGURED === true || input.LIP_SYNC_CONFIGURED === 'true' || (typeof input.LOCAL_LIP_SYNC_URL === 'string' && input.LOCAL_LIP_SYNC_URL.trim().length > 0);
        result.CURIOSITY_LEVEL = result.CURIOSITY_LEVEL ?? 'off';
        // Christmas look: off, on, or auto (all of December). Unknown stored values fall back to the defaults.
        result.CHRISTMAS_MODE = CHRISTMAS_MODES.includes(result.CHRISTMAS_MODE) ? result.CHRISTMAS_MODE : 'off';
        result.CHRISTMAS_BACKDROP = CHRISTMAS_BACKDROPS.includes(result.CHRISTMAS_BACKDROP) ? result.CHRISTMAS_BACKDROP : 'snow';
        // The room Nodie is in: a Home Assistant area name, or '' when none is chosen.
        result.NODIE_ROOM = typeof result.NODIE_ROOM === 'string' ? result.NODIE_ROOM.trim() : '';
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
        if ('CHRISTMAS_MODE' in settings && !CHRISTMAS_MODES.includes(settings.CHRISTMAS_MODE)) throw new Error('Invalid Christmas setting');
        if ('CHRISTMAS_BACKDROP' in settings && !CHRISTMAS_BACKDROPS.includes(settings.CHRISTMAS_BACKDROP)) throw new Error('Invalid Christmas background');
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
    const api = { normalize, validate, validateSettingsPatch, publicKeys, aliases };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.NodieConfigSchema = api;
})(typeof window !== 'undefined' ? window : globalThis);
