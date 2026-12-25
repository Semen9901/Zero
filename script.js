/* =====================================================================
   zero v22 — ИСПРАВЛЕНА ДОСТАВКА (все критические ошибки)
   ===================================================================== */

'use strict';

/* =====================================================================
   КОНСТАНТЫ
   ===================================================================== */
const CONFIG = {
    DB_KEY:        'zero_db_v1',
    SESSION_KEY:   'zero_session_v1',
    THEME_KEY:     'zero_theme_v1',
    PEER_KEY:      'zero_peer_v1',
    CHANNEL:       'zero_channel_v1',
    PRESENCE_KEY:  'zero_presence_v1',
    DIRECTORY_KEY: 'zero_directory_v1',
    OUTBOX_KEY:    'zero_outbox_v1',

    AI_ID: '__zero_ai__',
    CODE_ALPHABET: 'ABCDEFGHJKMNPQRSTUVWXYZ23456789',
    CODE_LENGTH: 10,

    MQTT_BROKERS: [
        { url: 'wss://broker.emqx.io:8084/mqtt', path: undefined },
        { url: 'wss://test.mosquitto.org:8081',  path: '/mqtt' },
        { url: 'wss://broker.hivemq.com:8884/mqtt', path: undefined }
    ],
    MQTT_PREFIX: 'zero/v22',

    MAX_FILE_SIZE: 2 * 1024 * 1024,
    MAX_AVATAR_SIZE: 200 * 1024,
    RATE_LIMIT: 30,
    RATE_WINDOW: 60000,

    /* ✅ Увеличен ACK-таймаут */
    ACK_TIMEOUT: 5000,
    ACK_MAX_ATTEMPTS: 3,

    PRESENCE_TIMEOUT: 15000,
    OUTBOX_MAX_AGE: 24 * 3600000,
    OUTBOX_FLUSH_INTERVAL: 3000,
    PRESENCE_FRESH_MS: 5 * 60 * 1000,

    COLORS: ['#2563eb','#3b82f6','#1d4ed8','#0ea5e9','#6366f1','#4f46e5','#0284c7','#7c3aed','#ec4899','#f59e0b','#10b981','#ef4444'],

    STATUS: {
        online:  { label: 'в сети',         color: '#10b981', className: '' },
        away:    { label: 'отошёл',         color: '#f59e0b', className: 'away' },
        dnd:     { label: 'не беспокоить',  color: '#ef4444', className: 'dnd' },
        offline: { label: 'не в сети',      color: '#94a3b8', className: 'offline' }
    }
};

const AI_USER = {
    id: CONFIG.AI_ID, name: 'zero AI', color: '#6366f1',
    bio: 'Ваш личный помощник', isAI: true
};

/* =====================================================================
   СОСТОЯНИЕ
   ===================================================================== */
const state = {
    db: null,
    session: null,
    currentUser: null,
    activePeerId: null,
    mqttClient: null,
    mqttConnected: false,
    mqttBrokerIndex: 0,
    mqttReconnectTimer: null,
    pendingLookups: new Map(),
    p2pPeers: new Map(),
    ackTimers: new Map(),
    roomKeys: new Map(),
    keyPromises: new Map(),      /* ✅ Кэш промисов E2E-ключей */
    groupKeys: new Map(),
    presenceMap: new Map(),
    pendingAttachment: null,
    pendingAvatar: null,
    pendingColor: null,
    pendingName: null,
    foundUser: null,
    pendingGroupMembers: new Set(),
    authMode: 'login',
    outboxTimer: null,
    typingTimer: null,
    channel: null,
    messageIds: new Set(),
    renderedMsgIds: new Set(),
    currentChatRendered: null,
    deliveredQueue: new Set(),
    messageBuffer: []             /* ✅ Буфер сообщений до currentUser */
};

/* =====================================================================
   УТИЛИТЫ
   ===================================================================== */
const Util = {
    uid: () => crypto.randomUUID ? crypto.randomUUID() : 'id_' + Date.now().toString(36) + Math.random().toString(36).slice(2),
    now: () => Date.now(),
    delay: ms => new Promise(r => setTimeout(r, ms)),
    initials: n => (n || '?').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase(),
    escapeHtml: s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'),
    formatTime: ts => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }),
    formatShort: ts => {
        const d = new Date(ts), n = new Date();
        return d.toDateString() === n.toDateString()
            ? d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
            : d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
    },
    formatFileSize(bytes) {
        if (bytes < 1024) return bytes + ' Б';
        if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' КБ';
        return (bytes / 1048576).toFixed(1) + ' МБ';
    },
    normalizeCode(str) {
        return String(str || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CONFIG.CODE_LENGTH);
    },
    generateFriendCode() {
        let code = '';
        const arr = new Uint32Array(CONFIG.CODE_LENGTH);
        crypto.getRandomValues(arr);
        for (let i = 0; i < CONFIG.CODE_LENGTH; i++) code += CONFIG.CODE_ALPHABET[arr[i] % CONFIG.CODE_ALPHABET.length];
        return code;
    },
    debounce(fn, ms) {
        let t;
        return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
    }
};

/* =====================================================================
   TOAST
   ===================================================================== */
const Toast = {
    el: null,
    show(text, kind = '') {
        if (!this.el) this.el = document.getElementById('toast');
        if (!this.el) return;
        this.el.textContent = text;
        this.el.className = 'toast' + (kind ? ' ' + kind : '');
        this.el.classList.add('show');
        clearTimeout(this.el._t);
        this.el._t = setTimeout(() => this.el.classList.remove('show'), 2800);
    }
};

/* =====================================================================
   STORE
   ===================================================================== */
const Store = {
    load() {
        try {
            const raw = localStorage.getItem(CONFIG.DB_KEY);
            if (raw) {
                const db = JSON.parse(raw);
                db.users = db.users || [];
                db.messages = db.messages || [];
                db.sessions = db.sessions || {};
                db.pins = db.pins || {};
                db.p2pPeers = db.p2pPeers || {};
                db.groups = db.groups || [];
                let changed = false;
                db.users.forEach(u => {
                    if (!u.friendCode || u.friendCode.length !== CONFIG.CODE_LENGTH) {
                        let newCode;
                        do { newCode = Util.generateFriendCode(); }
                        while (db.users.some(x => x.friendCode === newCode));
                        u.friendCode = newCode;
                        changed = true;
                    }
                });
                if (changed) this.save(db);
                return db;
            }
        } catch (e) { console.warn('[Store] load error:', e); }
        const fresh = { users: [], messages: [], sessions: {}, pins: {}, p2pPeers: {}, groups: [] };
        this.save(fresh);
        return fresh;
    },
    save(db) {
        try { localStorage.setItem(CONFIG.DB_KEY, JSON.stringify(db)); }
        catch (e) { console.warn('[Store] save error:', e); }
    },
    getSession() {
        try { const raw = localStorage.getItem(CONFIG.SESSION_KEY); return raw ? JSON.parse(raw) : null; }
        catch { return null; }
    },
    setSession(s) { localStorage.setItem(CONFIG.SESSION_KEY, JSON.stringify(s)); },
    clearSession() { localStorage.removeItem(CONFIG.SESSION_KEY); }
};

function rebuildMessageIds() {
    state.messageIds.clear();
    if (state.db && state.db.messages) {
        state.db.messages.forEach(m => state.messageIds.add(m.id));
    }
}

/* =====================================================================
   DIRECTORY
   ===================================================================== */
const Directory = {
    load() {
        try {
            const raw = localStorage.getItem(CONFIG.DIRECTORY_KEY);
            if (raw) { const d = JSON.parse(raw); return d && typeof d === 'object' ? d : {}; }
        } catch {}
        return {};
    },
    save(d) { localStorage.setItem(CONFIG.DIRECTORY_KEY, JSON.stringify(d)); },
    get(code) {
        const norm = Util.normalizeCode(code);
        return norm ? (this.load()[norm] || null) : null;
    },
    put(code, entry) {
        const norm = Util.normalizeCode(code);
        if (!norm || !entry) return;
        const d = this.load();
        d[norm] = { ...entry, code: norm, ts: Util.now() };
        const keys = Object.keys(d);
        if (keys.length > 500) {
            keys.sort((a, b) => (d[a].ts || 0) - (d[b].ts || 0));
            for (let i = 0; i < keys.length - 500; i++) delete d[keys[i]];
        }
        this.save(d);
    },
    size() { return Object.keys(this.load()).length; }
};

/* =====================================================================
   OUTBOX
   ===================================================================== */
const Outbox = {
    load() {
        try { const raw = localStorage.getItem(CONFIG.OUTBOX_KEY); if (raw) return JSON.parse(raw); }
        catch {}
        return [];
    },
    save(list) { localStorage.setItem(CONFIG.OUTBOX_KEY, JSON.stringify(list)); },
    add(item) {
        const list = this.load();
        if (list.some(x => x.id === item.id)) return;
        list.push(item);
        this.save(list);
    },
    remove(id) { this.save(this.load().filter(x => x.id !== id)); },
    get(id) { return this.load().find(x => x.id === id) || null; },
    all() { return this.load(); }
};

/* =====================================================================
   RATE LIMIT
   ===================================================================== */
const RateLimit = {
    times: {},
    check(toPeerId) {
        const t = Util.now();
        const arr = (this.times[toPeerId] || []).filter(x => t - x < CONFIG.RATE_WINDOW);
        if (arr.length >= CONFIG.RATE_LIMIT) return false;
        arr.push(t);
        this.times[toPeerId] = arr;
        return true;
    }
};

/* =====================================================================
   CRYPTO
   ===================================================================== */
const Crypto = {
    async hashPassword(password, saltHex = null) {
        const enc = new TextEncoder();
        const salt = saltHex
            ? Uint8Array.from(saltHex.match(/.{1,2}/g).map(b => parseInt(b, 16)))
            : crypto.getRandomValues(new Uint8Array(16));
        const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
        const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial, 256);
        const hashHex = [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('');
        const saltHexOut = [...salt].map(b => b.toString(16).padStart(2, '0')).join('');
        return { salt: saltHexOut, hash: hashHex };
    },
    async verifyPassword(password, saltHex, hashHex) {
        const { hash } = await this.hashPassword(password, saltHex);
        if (hash.length !== hashHex.length) return false;
        let diff = 0;
        for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ hashHex.charCodeAt(i);
        return diff === 0;
    },
    roomIdFor(codeA, codeB) {
        const sorted = [codeA, codeB].sort().join(':');
        let hash = 0x811c9dc5;
        for (let i = 0; i < sorted.length; i++) {
            hash ^= sorted.charCodeAt(i);
            hash = (hash * 0x01000193) >>> 0;
        }
        return 'room_' + hash.toString(36);
    },
    async deriveKey(secretString) {
        const enc = new TextEncoder();
        const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(secretString), 'PBKDF2', false, ['deriveKey']);
        return await crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt: enc.encode('zero-e2e-v1'), iterations: 100000, hash: 'SHA-256' },
            keyMaterial, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
        );
    },
    async derivePairKey(codeA, codeB) { return await this.deriveKey([codeA, codeB].sort().join(':')); },
    async deriveGroupKey(groupId, memberCodes) {
        return await this.deriveKey([...memberCodes].sort().join(':') + ':group:' + groupId);
    },
    async encryptJSON(key, obj) {
        if (!key) throw new Error('Key is null');
        const enc = new TextEncoder();
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = enc.encode(JSON.stringify(obj));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
        const combined = new Uint8Array(iv.length + ciphertext.byteLength);
        combined.set(iv, 0);
        combined.set(new Uint8Array(ciphertext), iv.length);
        let binary = '';
        for (let i = 0; i < combined.length; i++) binary += String.fromCharCode(combined[i]);
        return btoa(binary);
    },
    async decryptJSON(key, base64) {
        try {
            if (!key) return null;
            const bin = atob(base64);
            const combined = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) combined[i] = bin.charCodeAt(i);
            const iv = combined.slice(0, 12);
            const ciphertext = combined.slice(12);
            const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
            return JSON.parse(new TextDecoder().decode(decrypted));
        } catch (e) { return null; }
    }
};

/* =====================================================================
   MQTT
   ===================================================================== */
const MQTT = {
    setStatus(state_, text) {
        const el = document.getElementById('netStatus');
        const txt = document.getElementById('netStatusText');
        if (!el || !txt) return;
        el.className = 'net-status ' + (state_ || '');
        txt.textContent = text;
    },

    connect() {
        if (state.mqttClient && state.mqttClient.connected) return;
        if (typeof mqtt === 'undefined') {
            this.setStatus('error', 'MQTT-клиент не загружен');
            return;
        }

        const brokerConfig = CONFIG.MQTT_BROKERS[state.mqttBrokerIndex % CONFIG.MQTT_BROKERS.length];
        const brokerUrl = brokerConfig.url;
        this.setStatus('connecting', 'Подключение к ' + new URL(brokerUrl).host + '...');

        const clientId = 'zero_' + (state.currentUser?.friendCode || Util.uid()) + '_' + Math.random().toString(36).slice(2, 8);

        const connectOpts = {
            clientId,
            clean: true,
            connectTimeout: 10000,
            reconnectPeriod: 0,
            keepalive: 60,
            protocolVersion: 4
        };
        if (brokerConfig.path) connectOpts.path = brokerConfig.path;

        try {
            state.mqttClient = mqtt.connect(brokerUrl, connectOpts);
        } catch (e) {
            console.error('[MQTT] connect error:', e);
            this.handleConnectionFailure();
            return;
        }

        const client = state.mqttClient;

        client.on('connect', () => {
            state.mqttConnected = true;
            console.log('✅ [MQTT] Connected to', brokerUrl);
            this.setStatus('connected', 'Подключено · поиск мгновенный');
            this.onConnected();
        });

        client.on('message', (topic, payload) => {
            try {
                const data = JSON.parse(payload.toString());
                this.handleMessage(topic, data);
            } catch (e) { console.warn('[MQTT] parse error:', e); }
        });

        client.on('error', (err) => {
            console.error('[MQTT] error:', err.message);
            this.setStatus('error', 'Ошибка: ' + err.message);
        });

        client.on('close', () => {
            if (state.mqttConnected) {
                state.mqttConnected = false;
                this.setStatus('connecting', 'Соединение потеряно...');
            }
            this.handleConnectionFailure();
        });

        client.on('offline', () => { state.mqttConnected = false; });
    },

    handleConnectionFailure() {
        if (state.mqttReconnectTimer) clearTimeout(state.mqttReconnectTimer);
        state.mqttBrokerIndex = (state.mqttBrokerIndex + 1) % CONFIG.MQTT_BROKERS.length;

        state.mqttReconnectTimer = setTimeout(() => {
            if (state.mqttClient) {
                try { state.mqttClient.end(true); } catch {}
                state.mqttClient = null;
            }
            this.connect();
        }, 3000);
    },

    /* ✅ ИСПРАВЛЕНИЕ 1, 4: убран unsubscribe, Promise.allSettled для подписок */
    async onConnected() {
        const me = state.currentUser;
        if (!me) return;
        const code = me.friendCode;

        const topics = [
            `${CONFIG.MQTT_PREFIX}/lookup/${code}`,
            `${CONFIG.MQTT_PREFIX}/reply/${code}`,
            `${CONFIG.MQTT_PREFIX}/friend-request/${code}`,
            `${CONFIG.MQTT_PREFIX}/friend-accept/${code}`,
            `${CONFIG.MQTT_PREFIX}/status/${code}`,
            `${CONFIG.MQTT_PREFIX}/presence/${code}/+`,
            `${CONFIG.MQTT_PREFIX}/profile-update/${code}`,
            `${CONFIG.MQTT_PREFIX}/ack/${code}/+`,
            `${CONFIG.MQTT_PREFIX}/queue/${code}/+`  /* ✅ Просто subscribe, без unsubscribe */
        ];

        /* ✅ Подписка с логированием ошибок */
        const baseSubs = topics.map(topic =>
            new Promise(resolve => {
                state.mqttClient.subscribe(topic, { qos: 0 }, (err) => {
                    if (err) console.error('[MQTT] ❌ Subscribe failed:', topic, err);
                    else console.log('[MQTT] ✅ Subscribed:', topic);
                    resolve();
                });
            })
        );

        await Promise.allSettled(baseSubs);
        console.log('[MQTT] ✅ Base subscriptions complete');

        /* ✅ Параллельная подписка на комнаты с обработкой ошибок */
        const roomSubs = state.db.users
            .filter(u => u.friendCode)
            .map(async u => {
                try {
                    await E2E.subscribeRoom(u.friendCode);
                    state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/status/${u.friendCode}`, { qos: 1 });
                    state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/presence/${u.friendCode}/+`, { qos: 1 });
                    state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/profile-update/${u.friendCode}`, { qos: 1 });
                    state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/directory/${u.friendCode}`, { qos: 1 });
                } catch (e) {
                    console.error('[E2E] ❌ Subscribe error for', u.name, e);
                }
            });

        await Promise.allSettled(roomSubs);
        console.log('[MQTT] ✅ All room subscriptions complete');

        this.publishDirectoryCard();
        this.publishStatus(me.status || 'online');
        this.publishOnlinePresence();

        this.flushOutbox();

        if (state.outboxTimer) clearInterval(state.outboxTimer);
        state.outboxTimer = setInterval(() => this.flushOutbox(), CONFIG.OUTBOX_FLUSH_INTERVAL);

        setInterval(() => this.publishOnlinePresence(), 30000);
    },

    publishDirectoryCard() {
        if (!state.mqttConnected || !state.mqttClient || !state.currentUser) return;
        const card = {
            id: state.currentUser.id, code: state.currentUser.friendCode,
            name: state.currentUser.name, color: state.currentUser.color,
            bio: state.currentUser.bio || '',
            status: state.currentUser.status || 'online',
            online: true,
            avatar: state.currentUser.avatar || null,
            ts: Util.now()
        };
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/directory/${state.currentUser.friendCode}`,
                JSON.stringify(card),
                { retain: true, qos: 1 }
            );
            Directory.put(state.currentUser.friendCode, card);
        } catch {}
    },

    publishStatus(status) {
        if (!state.mqttConnected || !state.mqttClient || !state.currentUser) return;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/status/${state.currentUser.friendCode}`,
                JSON.stringify({ code: state.currentUser.friendCode, status, online: true, ts: Util.now() }),
                { retain: true, qos: 1 }
            );
        } catch {}
    },

    publishOnlinePresence() {
        if (!state.mqttConnected || !state.mqttClient || !state.currentUser) return;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/presence/${state.currentUser.friendCode}/${state.currentUser.friendCode}`,
                JSON.stringify({
                    code: state.currentUser.friendCode,
                    status: state.currentUser.status || 'online',
                    online: true,
                    ts: Util.now()
                }),
                { retain: true, qos: 1 }
            );
        } catch {}
    },

    publishProfileUpdate() {
        if (!state.mqttConnected || !state.mqttClient || !state.currentUser) return;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/profile-update/${state.currentUser.friendCode}`,
                JSON.stringify({
                    code: state.currentUser.friendCode, name: state.currentUser.name,
                    color: state.currentUser.color, bio: state.currentUser.bio || '',
                    avatar: state.currentUser.avatar || null, ts: Util.now()
                }),
                { retain: true, qos: 1 }
            );
        } catch {}
    },

    /* ✅ ИСПРАВЛЕНИЕ 9, 10: валидация toCode + qos: 1 для retain */
    publishToQueue(msg, toCode) {
        if (!state.mqttConnected || !state.mqttClient) {
            console.warn('[MQTT] ❌ Not connected, cannot publish');
            return false;
        }

        /* ✅ Валидация toCode */
        const normalized = Util.normalizeCode(toCode);
        if (normalized.length !== CONFIG.CODE_LENGTH) {
            console.error('[MQTT] ❌ Invalid toCode:', toCode);
            return false;
        }

        try {
            const lightMsg = {
                id: msg.id, from: msg.from, to: msg.to,
                text: msg.text || '', ts: msg.ts,
                _readBy: msg._readBy,
                _e2e: msg._e2e,
                _groupId: msg._groupId
            };
            if (msg.attachment) {
                lightMsg._hasAttachment = true;
                const rid = Crypto.roomIdFor(state.currentUser.friendCode, normalized);
                state.mqttClient.publish(
                    `${CONFIG.MQTT_PREFIX}/attachment/${rid}/${msg.id}`,
                    JSON.stringify({ attachment: msg.attachment }),
                    { retain: true, qos: 1 }  /* ✅ qos: 1 для надёжности */
                );
            }
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/queue/${normalized}/${msg.id}`,
                JSON.stringify({
                    message: lightMsg,
                    from: {
                        id: state.currentUser.id, code: state.currentUser.friendCode,
                        name: state.currentUser.name, color: state.currentUser.color,
                        avatar: state.currentUser.avatar || null
                    },
                    ts: Util.now()
                }),
                { retain: true, qos: 1 },  /* ✅ qos: 1 для надёжности */
                (err) => {
                    if (err) console.error('[MQTT] ❌ Publish failed:', err);
                    else console.log('[MQTT] ✅ Published to queue:', normalized);
                }
            );
            return true;
        } catch (e) {
            console.error('[MQTT] ❌ publishToQueue error:', e);
            return false;
        }
    },

    publishAck(msgId, toCode) {
        if (!state.mqttConnected || !state.mqttClient) return;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/ack/${toCode}/${msgId}`,
                JSON.stringify({ from: state.currentUser.friendCode, msgId, ts: Util.now() }),
                { qos: 1 }
            );
        } catch {}
    },

    publishReadAck(msgId, toCode) {
        if (!state.mqttConnected || !state.mqttClient) return;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/ack/${toCode}/read_${msgId}`,
                JSON.stringify({ from: state.currentUser.friendCode, msgId, read: true, ts: Util.now() }),
                { qos: 1 }
            );
        } catch {}
    },

    publishToRoom(peerCode, encryptedPayload) {
        if (!state.mqttConnected || !state.mqttClient) return false;
        try {
            const rid = Crypto.roomIdFor(state.currentUser.friendCode, peerCode);
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/room/${rid}`,
                JSON.stringify({ encrypted: encryptedPayload, from: state.currentUser.friendCode, ts: Util.now() }),
                { qos: 0 }
            );
            return true;
        } catch { return false; }
    },

    publishToGroup(groupId, encryptedPayload) {
        if (!state.mqttConnected || !state.mqttClient) return false;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/group/${groupId}/message`,
                JSON.stringify({ encrypted: encryptedPayload, from: state.currentUser.friendCode, ts: Util.now() }),
                { qos: 0 }
            );
            return true;
        } catch { return false; }
    },

    publishP2P(peerCode, kind, payload) {
        if (!state.mqttConnected || !state.mqttClient) return false;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/p2p/${peerCode}/${kind}`,
                JSON.stringify({ from: state.currentUser.friendCode, ...payload }),
                { qos: 1 }
            );
            return true;
        } catch { return false; }
    },

    publishLookup(code) {
        if (!state.mqttConnected || !state.mqttClient) return false;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/lookup/${code}`,
                JSON.stringify({
                    searcherCode: state.currentUser.friendCode,
                    searcherName: state.currentUser.name,
                    ts: Util.now()
                }),
                { qos: 1 }
            );
            return true;
        } catch { return false; }
    },

    publishFriendRequest(toCode, toUser) {
        if (!state.mqttConnected || !state.mqttClient) return false;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/friend-request/${toCode}`,
                JSON.stringify({
                    fromCode: state.currentUser.friendCode,
                    fromUser: {
                        id: state.currentUser.id, name: state.currentUser.name,
                        color: state.currentUser.color, bio: state.currentUser.bio || '',
                        avatar: state.currentUser.avatar || null
                    },
                    ts: Util.now()
                }),
                { qos: 1, retain: true }
            );
            return true;
        } catch { return false; }
    },

    publishFriendAccept(toCode, toUser) {
        if (!state.mqttConnected || !state.mqttClient) return false;
        try {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/friend-accept/${toCode}`,
                JSON.stringify({
                    fromCode: state.currentUser.friendCode,
                    fromUser: {
                        id: state.currentUser.id, name: state.currentUser.name,
                        color: state.currentUser.color, bio: state.currentUser.bio || '',
                        avatar: state.currentUser.avatar || null
                    },
                    ts: Util.now()
                }),
                { qos: 1 }
            );
            return true;
        } catch { return false; }
    },

    /* ✅ ИСПРАВЛЕНИЕ 7: буферизация сообщений при null currentUser */
    handleMessage(topic, data) {
        if (!state.currentUser) {
            console.log('[MQTT] ⚠️ currentUser not set, buffering message from', topic);
            state.messageBuffer.push({ topic, data });
            return;
        }

        const parts = topic.split('/');
        const myCode = state.currentUser?.friendCode;
        if (!myCode) return;

        const prefix = parts[0] + '/' + parts[1];
        if (prefix !== CONFIG.MQTT_PREFIX) return;
        const category = parts[2];

        if (category === 'directory' && parts[3]) {
            const code = parts[3];
            if (data && data.code === code) {
                Directory.put(code, data);
                if (state.db.users.some(u => u.friendCode === code)) {
                    Presence.update(code, data.status || 'online', data.ts || Util.now());
                }
                const pending = state.pendingLookups.get(code);
                if (pending) {
                    clearTimeout(pending.timer);
                    state.pendingLookups.delete(code);
                    pending.resolve({ ...data, source: 'directory' });
                }
            }
            return;
        }

        if (category === 'lookup' && parts[3] === myCode) {
            state.mqttClient.publish(
                `${CONFIG.MQTT_PREFIX}/reply/${data.searcherCode}`,
                JSON.stringify({
                    code: myCode, id: state.currentUser.id, name: state.currentUser.name,
                    color: state.currentUser.color, bio: state.currentUser.bio || '',
                    avatar: state.currentUser.avatar || null,
                    status: state.currentUser.status || 'online',
                    online: true, ts: Util.now()
                }),
                { qos: 1 }
            );
            return;
        }

        if (category === 'reply' && parts[3] === myCode) {
            const pending = state.pendingLookups.get(data.code);
            if (pending) {
                clearTimeout(pending.timer);
                state.pendingLookups.delete(data.code);
                pending.resolve({ ...data, source: 'lookup' });
            }
            return;
        }

        if (category === 'friend-request' && parts[3] === myCode) { Friends.handleRequest(data); return; }
        if (category === 'friend-accept' && parts[3] === myCode) { Friends.handleAccept(data); return; }

        if (category === 'profile-update' && parts[3] === myCode) {
            if (data && data.code && data.code !== myCode) {
                state.db = Store.load();
                const user = state.db.users.find(u => u.friendCode === data.code);
                if (user) {
                    const changed = user.name !== data.name || user.color !== data.color ||
                                    user.bio !== data.bio || user.avatar !== data.avatar;
                    if (changed) {
                        user.name = data.name || user.name;
                        user.color = data.color || user.color;
                        user.bio = data.bio || '';
                        user.avatar = data.avatar || null;
                        Store.save(state.db);
                        UI.renderContacts();
                        if (state.activePeerId === user.id) {
                            UI.updateChatStatus();
                            UI.renderMessages();
                        }
                        Toast.show(`👤 ${user.name} обновил(а) профиль`, 'friend');
                    }
                }
            }
            return;
        }

        if (category === 'queue' && parts[3] === myCode) {
            Messages.handleQueued(data, parts[4]);
            return;
        }
        if (category === 'ack' && parts[3] === myCode) { Messages.handleAck(data, parts[4]); return; }
        if (category === 'room' && parts[3]) { E2E.handleRoom(parts[3], data); return; }
        if (category === 'group' && parts[3] && parts[4] === 'message') { E2E.handleGroup(parts[3], data); return; }

        if (category === 'presence' && parts[3]) {
            if (data.code && data.status) Presence.update(data.code, data.status, data.ts || Util.now());
            return;
        }
        if (category === 'status' && parts[3]) {
            if (data.code && data.status) Presence.update(data.code, data.status, data.ts || Util.now());
            return;
        }

        if (category === 'p2p' && parts[3] === myCode) {
            if (parts[4] === 'offer') P2P.handleOffer(data);
            else if (parts[4] === 'answer') P2P.handleAnswer(data);
            else if (parts[4] === 'ice') P2P.handleIce(data);
            return;
        }
    },

    /* ✅ ИСПРАВЛЕНИЕ 6: не дублировать доставленные сообщения */
    flushOutbox() {
        if (!state.mqttConnected || !state.mqttClient || !state.currentUser) return;
        const list = Outbox.all();
        if (list.length === 0) return;

        state.db = Store.load();

        const toSend = list.filter(item => {
            if (item.acked) return false;
            if ((Util.now() - item.ts) >= CONFIG.OUTBOX_MAX_AGE) return false;

            const stored = state.db.messages.find(m => m.id === item.id);
            if (stored && (stored._status === 'delivered' || stored._status === 'read')) {
                item.acked = true;
                return false;
            }
            return true;
        });

        if (toSend.length === 0) {
            Outbox.save(list.filter(item => !item.acked));
            return;
        }

        toSend.forEach(item => {
            this.publishToQueue(item.message, item.toCode);
        });
    },

    /* ✅ ИСПРАВЛЕНИЕ 8: retry очистки retained */
    clearRetained(topic, retries = 3) {
        if (!state.mqttConnected || !state.mqttClient) return;
        try {
            state.mqttClient.publish(topic, '', { retain: true }, (err) => {
                if (err && retries > 0) {
                    console.warn('[MQTT] Retry clear retained:', topic);
                    setTimeout(() => this.clearRetained(topic, retries - 1), 1000);
                }
            });
        } catch (e) {
            console.error('[MQTT] clearRetained error:', e);
        }
    }
};

/* =====================================================================
   PRESENCE
   ===================================================================== */
const Presence = {
    update(code, status, ts) {
        state.presenceMap.set(code, { status, ts });
        UI.renderContacts();
        if (state.activePeerId) UI.updateChatStatus();
    },
    get(user) {
        if (!user) return 'offline';
        if (user.id === CONFIG.AI_ID) return 'online';
        const code = user.friendCode;
        if (code && state.presenceMap.has(code)) {
            const p = state.presenceMap.get(code);
            if (Util.now() - p.ts < 60000) return p.status;
        }
        if (code) {
            const cached = Directory.get(code);
            if (cached && cached.ts) {
                const age = Util.now() - cached.ts;
                if (age < CONFIG.PRESENCE_FRESH_MS) return cached.status || 'online';
            }
        }
        if (!user._remote && this.isLocalOnline(user.id)) return user.status || 'online';
        return 'offline';
    },
    isLocalOnline(userId) {
        if (userId === CONFIG.AI_ID) return true;
        try {
            const map = JSON.parse(localStorage.getItem(CONFIG.PRESENCE_KEY) || '{}');
            return map[userId] && (Util.now() - map[userId] < CONFIG.PRESENCE_TIMEOUT);
        } catch { return false; }
    },
    ping() {
        if (!state.currentUser) return;
        try {
            const map = JSON.parse(localStorage.getItem(CONFIG.PRESENCE_KEY) || '{}');
            const t = Util.now();
            map[state.currentUser.id] = t;
            for (const k of Object.keys(map)) if (t - map[k] > CONFIG.PRESENCE_TIMEOUT) delete map[k];
            localStorage.setItem(CONFIG.PRESENCE_KEY, JSON.stringify(map));
        } catch {}
    }
};
setInterval(() => Presence.ping(), 4000);

/* =====================================================================
   FRIENDS
   ===================================================================== */
const Friends = {
    handleRequest(data) {
        if (!state.currentUser || !data.fromCode) return;
        state.db = Store.load();
        const existing = state.db.users.find(u => u.friendCode === data.fromCode);
        if (existing) { MQTT.publishFriendAccept(data.fromCode, data.fromUser); return; }

        const remoteUser = {
            id: data.fromUser?.id || ('remote_' + data.fromCode),
            name: data.fromUser?.name || 'Пользователь',
            color: data.fromUser?.color || '#2563eb',
            bio: data.fromUser?.bio || '',
            avatar: data.fromUser?.avatar || null,
            friendCode: data.fromCode,
            salt: '', hash: '', createdAt: Util.now(),
            _remote: true, _pendingRequest: true
        };
        state.db.users.push(remoteUser);
        Store.save(state.db);
        Directory.put(data.fromCode, {
            id: remoteUser.id, code: data.fromCode, name: remoteUser.name,
            color: remoteUser.color, bio: remoteUser.bio, avatar: remoteUser.avatar,
            status: 'online', online: true
        });
        Presence.update(data.fromCode, 'online', Util.now());
        MQTT.publishFriendAccept(data.fromCode, data.fromUser);
        Toast.show(`🔔 ${remoteUser.name} добавил(а) вас`, 'friend');
        UI.renderContacts();
        App.broadcast('db-update');

        E2E.subscribeRoom(data.fromCode).catch(e => console.error('[E2E]', e));
        state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/status/${data.fromCode}`);
        state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/presence/${data.fromCode}/+`);
        state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/profile-update/${data.fromCode}`);
        state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/directory/${data.fromCode}`);
    },

    handleAccept(data) {
        if (!state.currentUser || !data.fromCode) return;
        state.db = Store.load();
        const existing = state.db.users.find(u => u.friendCode === data.fromCode);
        if (existing) {
            existing._pendingRequest = false;
            Store.save(state.db);
            UI.renderContacts();
            return;
        }
        const remoteUser = {
            id: data.fromUser?.id || ('remote_' + data.fromCode),
            name: data.fromUser?.name || 'Пользователь',
            color: data.fromUser?.color || '#2563eb',
            bio: data.fromUser?.bio || '',
            avatar: data.fromUser?.avatar || null,
            friendCode: data.fromCode,
            salt: '', hash: '', createdAt: Util.now(),
            _remote: true
        };
        state.db.users.push(remoteUser);
        Store.save(state.db);
        Directory.put(data.fromCode, {
            id: remoteUser.id, code: data.fromCode, name: remoteUser.name,
            color: remoteUser.color, bio: remoteUser.bio, avatar: remoteUser.avatar,
            status: 'online', online: true
        });
        Presence.update(data.fromCode, 'online', Util.now());
        UI.renderContacts();
        App.broadcast('db-update');
        Toast.show(`✅ ${remoteUser.name} подтвердил(а) дружбу`, 'friend');
        E2E.subscribeRoom(data.fromCode).catch(e => console.error('[E2E]', e));
    }
};

/* =====================================================================
   E2E — ИСПРАВЛЕНИЕ 3: кэш промисов ключей
   ===================================================================== */
const E2E = {
    async getRoomKey(peerCode) {
        const rid = Crypto.roomIdFor(state.currentUser.friendCode, peerCode);
        if (state.roomKeys.has(rid)) return state.roomKeys.get(rid);

        /* ✅ Кэш промисов — предотвращает race condition */
        if (state.keyPromises.has(rid)) return state.keyPromises.get(rid);

        const promise = Crypto.derivePairKey(state.currentUser.friendCode, peerCode);
        state.keyPromises.set(rid, promise);

        try {
            const key = await promise;
            state.roomKeys.set(rid, key);
            return key;
        } finally {
            state.keyPromises.delete(rid);
        }
    },

    async subscribeRoom(peerCode) {
        if (!state.mqttConnected || !state.mqttClient) return;
        const rid = Crypto.roomIdFor(state.currentUser.friendCode, peerCode);
        await this.getRoomKey(peerCode);
        return new Promise((resolve) => {
            state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/room/${rid}`, { qos: 0 }, (err) => {
                if (err) console.error('[E2E] ❌ Room subscribe failed:', rid, err);
                else console.log('[E2E] ✅ Subscribed to room:', rid);
                resolve();
            });
        });
    },

    /* ✅ ИСПРАВЛЕНИЕ 3: проверка key !== null */
    async publishToRoom(peerCode, msg) {
        if (!state.mqttConnected || !state.mqttClient) return false;
        try {
            const key = await this.getRoomKey(peerCode);
            if (!key) {
                console.error('[E2E] ❌ Key is null');
                return false;
            }
            const encrypted = await Crypto.encryptJSON(key, {
                type: 'message', message: msg,
                from: {
                    id: state.currentUser.id, code: state.currentUser.friendCode,
                    name: state.currentUser.name, color: state.currentUser.color,
                    avatar: state.currentUser.avatar || null
                },
                ts: Util.now()
            });
            if (!encrypted) {
                console.error('[E2E] ❌ Encryption failed');
                return false;
            }
            return MQTT.publishToRoom(peerCode, encrypted);
        } catch (e) {
            console.error('[E2E] ❌ publishToRoom error:', e);
            return false;
        }
    },

    async handleRoom(rid, data) {
        if (!data.encrypted || !data.from) return;
        const peer = state.db.users.find(u => u.friendCode === data.from);
        if (!peer) return;

        const key = await this.getRoomKey(data.from);
        if (!key) return;
        const decrypted = await Crypto.decryptJSON(key, data.encrypted);
        if (!decrypted) return;

        if (decrypted.type === 'message' && decrypted.message) {
            const msg = decrypted.message;
            msg._e2e = true;

            if (state.messageIds.has(msg.id) || state.deliveredQueue.has(msg.id)) {
                MQTT.publishAck(msg.id, data.from);
                return;
            }
            state.db = Store.load();
            if (state.db.messages.some(m => m.id === msg.id)) {
                state.messageIds.add(msg.id);
                state.deliveredQueue.add(msg.id);
                MQTT.publishAck(msg.id, data.from);
                return;
            }

            msg._delivered = true;
            msg._status = 'delivered';
            state.db.messages.push(msg);
            state.messageIds.add(msg.id);
            state.deliveredQueue.add(msg.id);
            Store.save(state.db);

            Presence.update(data.from, 'online', Util.now());
            Messages.handleIncoming(msg);
            UI.renderContacts();

            /* ✅ ИСПРАВЛЕНИЕ 2, 12: всегда показывать + авто-переход */
            if (state.activePeerId === msg.from) {
                UI.appendMessage(msg);
            } else {
                Toast.show(`📬 Новое сообщение от ${decrypted.from?.name || 'пользователя'}`, 'friend');
                if (!state.activePeerId || state.activePeerId === CONFIG.AI_ID) {
                    App.openChat(msg.from, true);
                }
            }
            Notifications.show(decrypted.from?.name || 'Новое сообщение', msg.text || '📎 Вложение');
            MQTT.publishAck(msg.id, data.from);
        }
        if (decrypted.type === 'typing' && peer.id === state.activePeerId) UI.showTyping();
        if (decrypted.type === 'read' && decrypted.msgId) {
            state.db = Store.load();
            const m = state.db.messages.find(x => x.id === decrypted.msgId);
            if (m && m._status !== 'read') {
                m._status = 'read';
                Store.save(state.db);
                if (state.activePeerId === peer.id) UI.updateMessageStatus(decrypted.msgId);
            }
        }
    },

    async getGroupKey(group) {
        if (state.groupKeys.has(group.id)) return state.groupKeys.get(group.id);
        const codes = [state.currentUser.friendCode, ...group.memberCodes];
        const key = await Crypto.deriveGroupKey(group.id, codes);
        state.groupKeys.set(group.id, key);
        return key;
    },

    async subscribeGroup(group) {
        if (!state.mqttConnected || !state.mqttClient) return;
        await this.getGroupKey(group);
        state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/group/${group.id}/message`, { qos: 0 });
    },

    async publishToGroup(group, msg) {
        if (!state.mqttConnected || !state.mqttClient) return false;
        try {
            const key = await this.getGroupKey(group);
            if (!key) return false;
            const encrypted = await Crypto.encryptJSON(key, {
                type: 'message', message: msg, groupId: group.id,
                from: {
                    id: state.currentUser.id, code: state.currentUser.friendCode,
                    name: state.currentUser.name, color: state.currentUser.color,
                    avatar: state.currentUser.avatar || null
                },
                ts: Util.now()
            });
            MQTT.publishToGroup(group.id, encrypted);
            group.memberCodes.forEach(mc => {
                if (mc !== state.currentUser.friendCode) {
                    MQTT.publishToQueue({ ...msg, _groupId: group.id, _e2e: true }, mc);
                }
            });
            return true;
        } catch (e) { return false; }
    },

    async handleGroup(groupId, data) {
        if (!data.encrypted || !data.from) return;
        const group = (state.db.groups || []).find(g => g.id === groupId);
        if (!group) return;
        const key = await this.getGroupKey(group);
        if (!key) return;
        const decrypted = await Crypto.decryptJSON(key, data.encrypted);
        if (!decrypted) return;
        if (decrypted.type === 'message' && decrypted.message) {
            const msg = decrypted.message;
            msg._e2e = true;
            msg._groupId = groupId;

            if (state.messageIds.has(msg.id) || state.deliveredQueue.has(msg.id)) {
                MQTT.publishAck(msg.id, data.from);
                return;
            }
            state.db = Store.load();
            if (state.db.messages.some(m => m.id === msg.id)) {
                state.messageIds.add(msg.id);
                state.deliveredQueue.add(msg.id);
                MQTT.publishAck(msg.id, data.from);
                return;
            }

            msg._delivered = true;
            msg._status = 'delivered';
            state.db.messages.push(msg);
            state.messageIds.add(msg.id);
            state.deliveredQueue.add(msg.id);
            Store.save(state.db);

            Presence.update(data.from, 'online', Util.now());
            Messages.handleIncoming(msg);
            UI.renderContacts();
            if (state.activePeerId === groupId) UI.appendMessage(msg);
            else Toast.show(`📬 Новое в "${group.name}"`, 'group');
            Notifications.show(group.name, (decrypted.from?.name || 'Кто-то') + ': ' + (msg.text || '📎'));
            MQTT.publishAck(msg.id, data.from);
        }
    }
};

/* =====================================================================
   MESSAGES — ИСПРАВЛЕННАЯ ДОСТАВКА
   ===================================================================== */
const Messages = {
    startAckTimer(msgId, toCode, msg, attempt = 1) {
        if (state.ackTimers.has(msgId)) clearTimeout(state.ackTimers.get(msgId));

        const MAX_ATTEMPTS = CONFIG.ACK_MAX_ATTEMPTS;
        const delay = CONFIG.ACK_TIMEOUT * Math.pow(2, attempt - 1);

        const timer = setTimeout(() => {
            state.db = Store.load();
            const stored = state.db.messages.find(m => m.id === msgId);

            if (!stored) { state.ackTimers.delete(msgId); return; }

            if (stored._status === 'read' || stored._status === 'delivered') {
                state.ackTimers.delete(msgId);
                return;
            }

            if (attempt >= MAX_ATTEMPTS) {
                console.warn('[MSG] Max retries exceeded for', msgId);
                stored._status = 'failed';
                Store.save(state.db);
                state.ackTimers.delete(msgId);
                if (state.activePeerId === stored.to) UI.updateMessageStatus(msgId);
                Toast.show('⚠️ Не удалось доставить сообщение', 'offline');
                return;
            }

            console.log(`[MSG] Retry ${attempt + 1}/${MAX_ATTEMPTS} for`, msgId);
            MQTT.publishToQueue(stored, toCode);
            this.startAckTimer(msgId, toCode, stored, attempt + 1);
        }, delay);

        state.ackTimers.set(msgId, timer);
    },

    handleQueued(data, msgId) {
        if (!state.currentUser || !data.message) return;
        const msg = data.message;
        const fromCode = data.from?.code;
        if (!fromCode) return;

        console.log('[MSG] 📥 Queued from', fromCode, 'id:', msg.id);

        if (state.messageIds.has(msg.id) || state.deliveredQueue.has(msg.id)) {
            console.log('[MSG] Duplicate, sending ack');
            MQTT.publishAck(msg.id, fromCode);
            MQTT.clearRetained(`${CONFIG.MQTT_PREFIX}/queue/${state.currentUser.friendCode}/${msgId}`);
            return;
        }

        if (msg._hasAttachment) {
            const rid = Crypto.roomIdFor(fromCode, state.currentUser.friendCode);
            const attTopic = `${CONFIG.MQTT_PREFIX}/attachment/${rid}/${msg.id}`;
            const handler = (topic, payload) => {
                if (topic !== attTopic) return;
                try {
                    const attData = JSON.parse(payload.toString());
                    if (attData.attachment) {
                        msg.attachment = attData.attachment;
                        delete msg._hasAttachment;
                        try { state.mqttClient.removeListener('message', handler); } catch {}
                        try { state.mqttClient.unsubscribe(attTopic); } catch {}
                        MQTT.clearRetained(attTopic);
                        this.finalizeQueued(msg, data, fromCode, msgId);
                    }
                } catch (e) {}
            };
            state.mqttClient.subscribe(attTopic, { qos: 0 });
            state.mqttClient.on('message', handler);
            /* ✅ Увеличен таймаут до 5 сек */
            setTimeout(() => {
                if (msg._hasAttachment) {
                    console.warn('[MSG] ⚠️ Attachment not received, saving without');
                    msg.attachment = null;
                    delete msg._hasAttachment;
                    try { state.mqttClient.removeListener('message', handler); } catch {}
                    this.finalizeQueued(msg, data, fromCode, msgId);
                }
            }, 5000);
        } else {
            this.finalizeQueued(msg, data, fromCode, msgId);
        }
    },

    /* ✅ ИСПРАВЛЕНИЕ 2, 14: всегда показывать + обновлять messageIds */
    finalizeQueued(msg, data, fromCode, msgId) {
        if (state.messageIds.has(msg.id) || state.deliveredQueue.has(msg.id)) {
            MQTT.publishAck(msg.id, fromCode);
            MQTT.clearRetained(`${CONFIG.MQTT_PREFIX}/queue/${state.currentUser.friendCode}/${msgId}`);
            return;
        }

        state.db = Store.load();
        if (state.db.messages.some(m => m.id === msg.id)) {
            state.messageIds.add(msg.id);
            state.deliveredQueue.add(msg.id);
            MQTT.publishAck(msg.id, fromCode);
            MQTT.clearRetained(`${CONFIG.MQTT_PREFIX}/queue/${state.currentUser.friendCode}/${msgId}`);
            return;
        }

        if (!state.db.users.some(u => u.friendCode === fromCode)) {
            const remoteUser = {
                id: data.from.id || ('remote_' + fromCode),
                name: data.from.name || 'Пользователь',
                color: data.from.color || '#2563eb',
                bio: data.from.bio || '',
                avatar: data.from.avatar || null,
                friendCode: fromCode,
                salt: '', hash: '', createdAt: Util.now(),
                _remote: true
            };
            state.db.users.push(remoteUser);
            Directory.put(fromCode, {
                id: remoteUser.id, code: fromCode, name: remoteUser.name,
                color: remoteUser.color, bio: remoteUser.bio, avatar: remoteUser.avatar,
                status: 'online', online: true
            });
        }

        msg._delivered = true;
        msg._status = 'delivered';
        state.db.messages.push(msg);
        state.messageIds.add(msg.id);
        state.deliveredQueue.add(msg.id);
        Store.save(state.db);

        Presence.update(fromCode, 'online', Util.now());
        MQTT.publishAck(msg.id, fromCode);
        MQTT.clearRetained(`${CONFIG.MQTT_PREFIX}/queue/${state.currentUser.friendCode}/${msgId}`);

        this.handleIncoming(msg);
        UI.renderContacts();

        /* ✅ Показывать всегда */
        if (state.activePeerId === msg.from || state.activePeerId === msg._groupId) {
            UI.appendMessage(msg);
        } else {
            Toast.show(`📬 Новое сообщение от ${data.from?.name || 'пользователя'}`, 'friend');
            if (!state.activePeerId || state.activePeerId === CONFIG.AI_ID) {
                App.openChat(msg.from, true);
            }
        }

        Notifications.show(data.from?.name || 'Новое сообщение', msg.text || '📎 Вложение');
    },

    /* ✅ ИСПРАВЛЕНИЕ 15: обработка отсутствующих сообщений */
    handleAck(data, msgId) {
        const isRead = msgId.startsWith('read_');
        const actualId = isRead ? msgId.replace('read_', '') : msgId;
        state.db = Store.load();
        const msg = state.db.messages.find(m => m.id === actualId);

        if (!msg) {
            console.warn('[MSG] ⚠️ Ack for unknown message:', actualId);
            Outbox.remove(actualId);
            if (state.ackTimers.has(actualId)) {
                clearTimeout(state.ackTimers.get(actualId));
                state.ackTimers.delete(actualId);
            }
            return;
        }

        if (isRead) {
            if (msg._status !== 'read') { msg._status = 'read'; Store.save(state.db); }
        } else {
            if (msg._status !== 'read') {
                msg._status = 'delivered';
                msg._delivered = true;
                delete msg._pending;
                Store.save(state.db);
            }
        }
        const out = Outbox.get(actualId);
        if (out) {
            out.acked = true;
            const list = Outbox.load();
            const idx = list.findIndex(x => x.id === actualId);
            if (idx !== -1) { list.splice(idx, 1); Outbox.save(list); }
        }
        if (state.ackTimers.has(actualId)) {
            clearTimeout(state.ackTimers.get(actualId));
            state.ackTimers.delete(actualId);
        }
        if (state.activePeerId && msg && (msg.from === state.activePeerId || msg.to === state.activePeerId || msg._groupId === state.activePeerId)) {
            UI.updateMessageStatus(actualId);
        }
    },

    /* ✅ ИСПРАВЛЕНИЕ 14: всегда добавлять в messageIds */
    handleIncoming(msg) {
        if (!state.currentUser) return;
        if (msg.from !== state.currentUser.id && msg.to !== state.currentUser.id) return;

        if (!state.messageIds.has(msg.id)) {
            state.messageIds.add(msg.id);
        }

        const peerId = msg.from === state.currentUser.id ? msg.to : msg.from;
        if (peerId === state.activePeerId) {
            markRead(state.currentUser.id, peerId);
        }
        UI.renderContacts();
    }
};

/* =====================================================================
   P2P
   ===================================================================== */
const P2P = {
    RTC_CONFIG: {
        iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
            { urls: 'stun:global.stun.twilio.com:3478' }
        ]
    },
    getOrCreate(peerCode, peerUser = null, isInitiator = false) {
        let entry = state.p2pPeers.get(peerCode);
        if (entry) return entry;
        const pc = new RTCPeerConnection(this.RTC_CONFIG);
        entry = { pc, channel: null, user: peerUser, peerCode, isInitiator, connected: false };
        state.p2pPeers.set(peerCode, entry);

        pc.onicecandidate = (e) => {
            if (e.candidate) MQTT.publishP2P(peerCode, 'ice', { candidate: e.candidate });
        };

        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'connected') {
                entry.connected = true;
                this.updateStatus('success', '🔗 P2P соединение установлено');
                Toast.show('🔗 P2P с ' + (entry.user?.name || 'пиром'), 'p2p');
                this.savePeer(peerCode, entry.user);
                MQTT.flushOutbox();
            }
            if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
                entry.connected = false;
                this.updateStatus('error', '⚠️ P2P не удалось');
            }
        };
        return entry;
    },
    savePeer(peerCode, user) {
        if (!user) return;
        state.db = Store.load();
        const existing = state.db.users.find(u => u.friendCode === peerCode);
        if (existing) {
            existing._p2p = true; existing._remote = true;
            Store.save(state.db); UI.renderContacts(); return;
        }
        state.db.p2pPeers = state.db.p2pPeers || {};
        state.db.p2pPeers[user.id] = {
            id: user.id, name: user.name, color: user.color || '#2563eb',
            avatar: user.avatar || null, friendCode: peerCode,
            bio: user.bio || '', _p2p: true
        };
        Store.save(state.db);
        App.broadcast('db-update');
        UI.renderContacts();
    },
    updateStatus(state_, text) {
        const el = document.getElementById('p2pConnectStatus');
        const txt = document.getElementById('p2pConnectText');
        if (!el || !txt) return;
        el.className = 'p2p-connect-status show ' + (state_ || '');
        txt.textContent = text;
    },
    async initiate(peerCode, peerUser) {
        if (!state.mqttConnected || !state.currentUser) return;
        this.updateStatus('', '🔗 Установка P2P...');
        const entry = this.getOrCreate(peerCode, peerUser, true);
        const pc = entry.pc;
        const channel = pc.createDataChannel('zero', { ordered: true });
        this.setupChannel(entry, channel);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        MQTT.publishP2P(peerCode, 'offer', {
            fromUser: {
                id: state.currentUser.id, name: state.currentUser.name,
                color: state.currentUser.color, avatar: state.currentUser.avatar || null
            },
            sdp: pc.localDescription
        });
    },
    async handleOffer(data) {
        if (!state.currentUser || !data.from || !data.sdp) return;
        this.updateStatus('', '🔗 Входящее P2P от ' + (data.fromUser?.name || data.from));
        const entry = this.getOrCreate(data.from, data.fromUser, false);
        const pc = entry.pc;
        pc.ondatachannel = (e) => this.setupChannel(entry, e.channel);
        await pc.setRemoteDescription(data.sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        MQTT.publishP2P(data.from, 'answer', {
            fromUser: {
                id: state.currentUser.id, name: state.currentUser.name,
                color: state.currentUser.color, avatar: state.currentUser.avatar || null
            },
            sdp: pc.localDescription
        });
    },
    async handleAnswer(data) {
        if (!data.from || !data.sdp) return;
        const entry = state.p2pPeers.get(data.from);
        if (entry) { try { await entry.pc.setRemoteDescription(data.sdp); } catch {} }
    },
    async handleIce(data) {
        if (!data.from || !data.candidate) return;
        const entry = state.p2pPeers.get(data.from);
        if (entry) { try { await entry.pc.addIceCandidate(data.candidate); } catch {} }
    },
    setupChannel(entry, channel) {
        entry.channel = channel;
        channel.onopen = () => {
            entry.connected = true;
            this.updateStatus('success', '🔗 P2P соединение установлено');
            Toast.show('🔗 P2P с ' + (entry.user?.name || 'пиром'), 'p2p');
            this.savePeer(entry.peerCode, entry.user);
            try {
                channel.send(JSON.stringify({
                    type: 'hello',
                    from: {
                        id: state.currentUser.id, name: state.currentUser.name,
                        color: state.currentUser.color, friendCode: state.currentUser.friendCode,
                        avatar: state.currentUser.avatar || null
                    }
                }));
            } catch {}
        };
        channel.onmessage = (e) => {
            try {
                const msg = JSON.parse(e.data);
                if (msg.type === 'hello') {
                    entry.user = msg.from;
                    entry.connected = true;
                    this.savePeer(entry.peerCode, msg.from);
                    return;
                }
                if (msg.type === 'message' && msg.message) {
                    if (state.messageIds.has(msg.message.id)) {
                        try { channel.send(JSON.stringify({ type: 'ack', msgId: msg.message.id })); } catch {}
                        return;
                    }
                    state.db = Store.load();
                    if (!state.db.messages.some(m => m.id === msg.message.id)) {
                        msg.message._delivered = true;
                        msg.message._status = 'delivered';
                        state.db.messages.push(msg.message);
                        state.messageIds.add(msg.message.id);
                        state.deliveredQueue.add(msg.message.id);
                        Store.save(state.db);
                        Messages.handleIncoming(msg.message);
                        if (state.activePeerId === msg.message.from) UI.appendMessage(msg.message);
                        try { channel.send(JSON.stringify({ type: 'ack', msgId: msg.message.id })); } catch {}
                    }
                    return;
                }
                if (msg.type === 'ack' && msg.msgId) { Messages.handleAck({ from: entry.peerCode }, msg.msgId); return; }
                if (msg.type === 'typing' && msg.from && msg.from.id === state.activePeerId) UI.showTyping();
            } catch {}
        };
        channel.onclose = () => { entry.connected = false; };
    },
    send(msg) {
        const peer = state.db.users.find(u => u.id === msg.to) || state.db.p2pPeers?.[msg.to];
        if (!peer || !peer.friendCode) return false;
        const entry = state.p2pPeers.get(peer.friendCode);
        if (entry && entry.channel && entry.channel.readyState === 'open') {
            try { entry.channel.send(JSON.stringify({ type: 'message', message: msg })); return true; }
            catch { return false; }
        }
        return false;
    },
    sendTyping() {
        if (!state.activePeerId) return;
        const peer = state.db.users.find(u => u.id === state.activePeerId) || state.db.p2pPeers?.[state.activePeerId];
        if (!peer || !peer.friendCode) return;
        const entry = state.p2pPeers.get(peer.friendCode);
        if (entry && entry.channel && entry.channel.readyState === 'open') {
            try { entry.channel.send(JSON.stringify({ type: 'typing', from: { id: state.currentUser.id } })); } catch {}
        }
    }
};

/* =====================================================================
   NOTIFICATIONS
   ===================================================================== */
const Notifications = {
    request() {
        if (!('Notification' in window)) return;
        if (Notification.permission === 'default') {
            Notification.requestPermission().then(perm => {
                if (perm === 'granted') Toast.show('🔔 Уведомления включены', 'friend');
            });
        }
    },
    show(title, body) {
        if (!('Notification' in window)) return;
        if (Notification.permission !== 'granted') return;
        if (document.visibilityState === 'visible' && document.hasFocus()) return;
        try {
            new Notification(title, {
                body,
                icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="20" fill="%232563eb"/><text x="50" y="68" font-size="60" text-anchor="middle" fill="white" font-family="Arial" font-weight="900">z</text></svg>',
                tag: 'zero-msg-' + Date.now()
            });
        } catch {}
    }
};

/* =====================================================================
   UI
   ===================================================================== */
const UI = {
    switchAuth(mode) {
        state.authMode = mode;
        document.getElementById('tabLogin').classList.toggle('tabs__btn--active', mode === 'login');
        document.getElementById('tabRegister').classList.toggle('tabs__btn--active', mode === 'register');
        document.getElementById('authSubmit').textContent = mode === 'login' ? 'Войти' : 'Создать аккаунт';
        document.getElementById('authHint').textContent = mode === 'login'
            ? 'Ещё нет аккаунта? Нажмите «Регистрация».'
            : 'Уже есть аккаунт? Нажмите «Вход».';
        document.getElementById('authError').classList.remove('is-visible');
    },
    showAuthError(text) {
        const el = document.getElementById('authError');
        el.textContent = text;
        el.classList.add('is-visible');
    },
    renderMe() {
        if (!state.currentUser) return;
        const av = document.getElementById('myAvatar');
        if (state.currentUser.avatar) {
            av.innerHTML = `<img src="${state.currentUser.avatar}" alt="avatar">`;
            av.style.background = 'transparent';
        } else {
            av.textContent = Util.initials(state.currentUser.name);
            av.style.background = state.currentUser.color;
        }
        document.getElementById('myName').textContent = state.currentUser.name;
        const status = CONFIG.STATUS[state.currentUser.status || 'online'];
        document.getElementById('myStatus').textContent = status.label;
        document.getElementById('myStatusDot').style.background = status.color;
    },
    renderContacts(filter = '') {
        if (!state.currentUser) return;
        const peers = state.db.users.filter(u => u.id !== state.currentUser.id);
        const filtered = peers.filter(u =>
            u.name.toLowerCase().includes(filter.toLowerCase()) ||
            (u.friendCode && u.friendCode.toLowerCase().includes(filter.toLowerCase()))
        );
        const pendingRequests = [], onlineStrangers = [], pinned = [], others = [];
        filtered.forEach(p => {
            const isRemote = !!p._remote || !!p._p2p;
            const conv = getConversation(state.currentUser.id, p.id);
            const hasChat = conv.length > 0;
            const status = Presence.get(p);
            if (p._pendingRequest) pendingRequests.push(p);
            else if (status !== 'offline' && !hasChat && !isPinned(state.currentUser.id, p.id) && !isRemote) onlineStrangers.push(p);
            else if (isPinned(state.currentUser.id, p.id)) pinned.push(p);
            else others.push(p);
        });
        const byLastMsg = (a, b) => {
            const ca = getConversation(state.currentUser.id, a.id);
            const cb = getConversation(state.currentUser.id, b.id);
            return (cb[cb.length - 1]?.ts || 0) - (ca[ca.length - 1]?.ts || 0);
        };
        pinned.sort(byLastMsg);
        others.sort(byLastMsg);
        onlineStrangers.sort((a, b) => a.name.localeCompare(b.name));
        pendingRequests.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

        const aiWrap = document.getElementById('aiSection');
        aiWrap.innerHTML = '';
        if (!filter || 'zero ai'.includes(filter.toLowerCase())) {
            const div = document.createElement('div');
            div.className = 'contacts';
            div.style.cssText = 'flex:none; overflow:visible; padding:.35rem .7rem .1rem;';
            div.appendChild(this.buildAIContact());
            aiWrap.appendChild(div);
        }
        this.renderSection('requestsSection', `🔔 Входящие`, pendingRequests, p => this.buildRequestContact(p));
        this.renderSection('onlineSection', `🌐 Онлайн`, onlineStrangers, p => this.buildOnlineContact(p));

        const groupsWrap = document.getElementById('groupsSection');
        if (groupsWrap) {
            groupsWrap.innerHTML = '';
            const groups = (state.db.groups || []).filter(g => !filter || g.name.toLowerCase().includes(filter.toLowerCase()));
            if (groups.length > 0) {
                const label = document.createElement('div');
                label.className = 'section-label';
                label.innerHTML = `👥 Группы <span class="count">${groups.length}</span>`;
                groupsWrap.appendChild(label);
                const div = document.createElement('div');
                div.className = 'contacts';
                div.style.cssText = 'flex:none; overflow:visible; padding:.35rem .7rem .4rem;';
                groups.forEach(g => div.appendChild(this.buildGroupContact(g)));
                groupsWrap.appendChild(div);
            }
        }

        const pinnedWrap = document.getElementById('pinnedSection');
        const othersWrap = document.getElementById('othersSection');
        pinnedWrap.innerHTML = '';
        othersWrap.innerHTML = '';

        if (pinned.length === 0 && others.length === 0 && onlineStrangers.length === 0 && pendingRequests.length === 0 && !filter) {
            othersWrap.innerHTML = '<div style="padding:2rem 1rem;text-align:center;color:var(--text-muted);font-size:.85rem;line-height:1.6;">Нажмите ➕ и введите код дружбы — чат появится автоматически</div>';
            return;
        }
        if (pinned.length > 0) {
            const label = document.createElement('div');
            label.className = 'section-label';
            label.innerHTML = `📌 Закреплённые <span class="count">${pinned.length}</span>`;
            pinnedWrap.appendChild(label);
            const wrap = document.createElement('div');
            wrap.className = 'contacts';
            wrap.style.cssText = 'flex:none; overflow:visible; padding:.35rem .7rem .4rem;';
            pinned.forEach(p => wrap.appendChild(this.buildContact(p)));
            pinnedWrap.appendChild(wrap);
        }
        if (others.length > 0) {
            if (pinned.length > 0) {
                const label = document.createElement('div');
                label.className = 'section-label';
                label.textContent = 'Все чаты';
                othersWrap.appendChild(label);
            }
            const wrap = document.createElement('div');
            wrap.className = 'contacts';
            wrap.style.cssText = 'flex:none; overflow:visible;';
            others.forEach(p => wrap.appendChild(this.buildContact(p)));
            othersWrap.appendChild(wrap);
        }
    },
    renderSection(id, title, list, builder) {
        const wrap = document.getElementById(id);
        if (!wrap) return;
        wrap.innerHTML = '';
        if (list.length === 0) return;
        const label = document.createElement('div');
        label.className = 'section-label';
        label.innerHTML = `${title} <span class="count">${list.length}</span>`;
        wrap.appendChild(label);
        const div = document.createElement('div');
        div.className = 'contacts';
        div.style.cssText = 'flex:none; overflow:visible; padding:.35rem .7rem .4rem;';
        list.forEach(p => div.appendChild(builder(p)));
        wrap.appendChild(div);
    },
    buildAIContact() {
        const conv = getConversation(state.currentUser.id, CONFIG.AI_ID);
        const last = conv[conv.length - 1];
        const el = document.createElement('div');
        el.className = 'contact ai-contact' + (state.activePeerId === CONFIG.AI_ID ? ' active' : '');
        el.innerHTML = `
            <div class="avatar ai-avatar">🤖<span class="presence-badge"></span></div>
            <div class="contact-info">
                <div class="contact-name">zero AI <span class="ai-badge">AI</span></div>
                <div class="contact-last">${last ? Util.escapeHtml((last.text || '📎 ' + (last.attachment?.name || '')).slice(0, 50)) : 'Ваш личный помощник'}</div>
            </div>
            <div class="contact-meta">${last ? `<div class="contact-time">${Util.formatShort(last.ts)}</div>` : ''}</div>
        `;
        el.addEventListener('click', () => App.openChat(CONFIG.AI_ID));
        return el;
    },
    buildRequestContact(peer) {
        const el = document.createElement('div');
        el.className = 'contact new-request';
        el.innerHTML = `
            <div class="avatar" style="background:${peer.color}">${Util.initials(peer.name)}<span class="presence-badge"></span></div>
            <div class="contact-info">
                <div class="contact-name">${Util.escapeHtml(peer.name)}<span class="request-badge">REQUEST</span></div>
                <div class="contact-last">🔔 Добавил(а) вас в контакты</div>
            </div>
            <div class="contact-meta"><div class="contact-time" style="color:#f59e0b;font-weight:700;">●</div></div>
        `;
        el.addEventListener('click', () => {
            state.db = Store.load();
            const user = state.db.users.find(u => u.id === peer.id);
            if (user) { user._pendingRequest = false; Store.save(state.db); }
            App.startChatWith(peer);
        });
        return el;
    },
    buildOnlineContact(peer) {
        const status = Presence.get(peer);
        const statusInfo = CONFIG.STATUS[status] || CONFIG.STATUS.offline;
        const el = document.createElement('div');
        el.className = 'contact online-contact';
        el.innerHTML = `
            <div class="avatar" style="background:linear-gradient(135deg, #10b981, #059669)">${Util.initials(peer.name)}<span class="presence-badge"></span></div>
            <div class="contact-info">
                <div class="contact-name">${Util.escapeHtml(peer.name)}<span class="online-badge">${statusInfo.label.toUpperCase()}</span></div>
                <div class="contact-last">🆔 ${Util.escapeHtml(peer.friendCode || '—')}</div>
            </div>
            <div class="contact-meta"><div class="contact-time" style="color:${statusInfo.color};font-weight:700;">●</div></div>
        `;
        el.addEventListener('click', () => App.startChatWith(peer));
        return el;
    },
    buildGroupContact(group) {
        const conv = getConversation(state.currentUser.id, group.id);
        const last = conv[conv.length - 1];
        const unread = conv.filter(m => m.from !== state.currentUser.id && !m._readBy?.includes(state.currentUser.id)).length;
        const el = document.createElement('div');
        el.className = 'contact group-contact' + (state.activePeerId === group.id ? ' active' : '');
        el.innerHTML = `
            <div class="avatar group-avatar" style="background:linear-gradient(135deg, #10b981, #059669)">${Util.initials(group.name)}</div>
            <div class="contact-info">
                <div class="contact-name">${Util.escapeHtml(group.name)}<span class="group-badge">👥 ${(group.memberCodes?.length || 0) + 1}</span></div>
                <div class="contact-last">${last ? Util.escapeHtml((last.from === state.currentUser.id ? 'Вы: ' : '') + (last.text || '📎')) : 'Нет сообщений'}</div>
            </div>
            <div class="contact-meta">
                ${last ? `<div class="contact-time">${Util.formatShort(last.ts)}</div>` : ''}
                ${unread > 0 ? `<div class="contact-badge">${unread}</div>` : ''}
            </div>
        `;
        el.addEventListener('click', () => App.openChat(group.id));
        return el;
    },
    buildContact(peer) {
        const conv = getConversation(state.currentUser.id, peer.id);
        const last = conv[conv.length - 1];
        const unread = conv.filter(m => m.from === peer.id && !isReadByMe(m)).length;
        const status = Presence.get(peer);
        const statusInfo = CONFIG.STATUS[status] || CONFIG.STATUS.offline;
        const pinned = isPinned(state.currentUser.id, peer.id);
        const isRemote = !!peer._remote || !!peer._p2p;

        let hasP2P = false;
        if (peer.friendCode) {
            const entry = state.p2pPeers.get(peer.friendCode);
            hasP2P = entry && entry.connected;
        }

        let badgeClass = statusInfo.className;
        let badgeLabel = '';
        if (hasP2P) badgeClass = 'p2p';
        if (isRemote && status === 'offline') badgeLabel = '<span class="offline-badge">OFFLINE</span>';
        else if (isRemote && status !== 'offline') badgeLabel = `<span class="online-badge">${statusInfo.label.toUpperCase()}</span>`;

        let lastStatusHtml = '';
        if (last && last.from === state.currentUser.id) {
            const st = last._status || (last._delivered ? 'delivered' : 'pending');
            if (st === 'read') lastStatusHtml = '<span style="color:#10b981;font-size:.7rem;margin-left:.3rem;">✓✓</span>';
            else if (st === 'delivered') lastStatusHtml = '<span style="color:#10b981;font-size:.7rem;margin-left:.3rem;">✓</span>';
            else if (st === 'pending') lastStatusHtml = '<span style="color:#f59e0b;font-size:.7rem;margin-left:.3rem;">⏳</span>';
            else if (st === 'failed') lastStatusHtml = '<span style="color:#fca5a5;font-size:.7rem;margin-left:.3rem;">⚠</span>';
        }
        const avatarHtml = peer.avatar
            ? `<img src="${peer.avatar}" alt="avatar">`
            : Util.initials(peer.name);

        const el = document.createElement('div');
        el.className = 'contact' + (isRemote ? ' p2p-contact' : '') + (peer.id === state.activePeerId ? ' active' : '');
        el.innerHTML = `
            <div class="avatar ${isRemote ? 'p2p-avatar' : ''}" style="background:${peer.avatar ? 'transparent' : peer.color}">
                ${avatarHtml}
                <span class="presence-badge ${badgeClass}"></span>
            </div>
            <div class="contact-info">
                <div class="contact-name">${Util.escapeHtml(peer.name)}${isRemote ? '<span class="p2p-badge">P2P</span>' : ''}${badgeLabel}<span class="e2e-badge">E2E</span></div>
                <div class="contact-last">${last ? Util.escapeHtml((last.from === state.currentUser.id ? 'Вы: ' : '') + (last.text || (last.attachment ? '📎 ' + last.attachment.name : ''))) + lastStatusHtml : `🆔 ${peer.friendCode || '—'}`}</div>
            </div>
            <div class="contact-meta">
                ${last ? `<div class="contact-time">${Util.formatShort(last.ts)}</div>` : ''}
                ${unread > 0 ? `<div class="contact-badge">${unread}</div>` : ''}
            </div>
            <button class="pin-btn ${pinned ? 'active' : ''}" title="${pinned ? 'Открепить' : 'Закрепить'}">${pinned ? '📌' : '📍'}</button>
        `;
        el.addEventListener('click', (e) => { if (e.target.closest('.pin-btn')) return; App.openChat(peer.id); });
        el.querySelector('.pin-btn').addEventListener('click', (e) => { e.stopPropagation(); App.togglePin(peer.id); });
        return el;
    },

    renderMessages() {
        const box = document.getElementById('messages');
        if (!box) return;
        box.innerHTML = '';
        state.renderedMsgIds.clear();
        state.currentChatRendered = state.activePeerId;
        if (!state.currentUser || !state.activePeerId) return;

        const isGroup = !!(state.db.groups || []).find(g => g.id === state.activePeerId);
        const conv = isGroup
            ? state.db.messages.filter(m => m._groupId === state.activePeerId).sort((x, y) => x.ts - y.ts)
            : getConversation(state.currentUser.id, state.activePeerId);
        const peer = state.db.users.find(u => u.id === state.activePeerId) || state.db.p2pPeers?.[state.activePeerId];
        const isOffline = !isGroup && peer && peer._remote && Presence.get(peer) === 'offline';

        if (conv.length === 0) {
            box.innerHTML = '<div style="text-align:center;color:var(--text-muted);margin:auto;font-size:.9rem;font-weight:500;">Начните диалог первым 👋</div>';
            return;
        }
        if (isOffline) {
            const offlineHint = document.createElement('div');
            offlineHint.className = 'msg offline-indicator';
            offlineHint.textContent = '📴 Пользователь не в сети. Сообщения доставим, когда он зайдёт.';
            box.appendChild(offlineHint);
        }

        const visible = conv.slice(-100);
        const frag = document.createDocumentFragment();
        visible.forEach(m => {
            frag.appendChild(this._buildMessageEl(m));
            state.renderedMsgIds.add(m.id);
        });
        box.appendChild(frag);
        box.scrollTop = box.scrollHeight;
    },

    /* ✅ ИСПРАВЛЕНИЕ 13: безопасная проверка пустого box */
    appendMessage(msg) {
        if (!state.currentUser || !state.activePeerId) return;
        if (state.currentChatRendered !== state.activePeerId) {
            this.renderMessages();
            return;
        }
        if (state.renderedMsgIds.has(msg.id)) return;

        const box = document.getElementById('messages');
        if (!box) return;

        if (box.children.length === 1) {
            const first = box.children[0];
            if (first.textContent && first.textContent.includes('Начните диалог')) {
                box.innerHTML = '';
            }
        }

        box.appendChild(this._buildMessageEl(msg));
        state.renderedMsgIds.add(msg.id);
        box.scrollTop = box.scrollHeight;
    },

    updateMessageStatus(msgId) {
        if (!state.currentUser) return;
        state.db = Store.load();
        const msg = state.db.messages.find(m => m.id === msgId);
        if (!msg) return;

        const box = document.getElementById('messages');
        if (!box) return;

        const rows = box.querySelectorAll('.msg-row');
        for (const row of rows) {
            const el = row.querySelector('.msg');
            if (!el) continue;
            const timeEl = el.querySelector('.msg-time');
            if (!timeEl) continue;
            const timeText = timeEl.textContent.replace(/[^\d:]/g, '');
            const msgTime = Util.formatTime(msg.ts);
            if (timeText.startsWith(msgTime)) {
                const st = msg._status || (msg._delivered ? 'delivered' : 'pending');
                let statusHtml = '';
                if (st === 'read') statusHtml = '<span class="msg-status read" title="Прочитано">✓✓</span>';
                else if (st === 'delivered') statusHtml = '<span class="msg-status delivered" title="Доставлено">✓</span>';
                else if (st === 'pending') statusHtml = '<span class="msg-status pending" title="В очереди">⏳</span>';
                else if (st === 'failed') statusHtml = '<span class="msg-status failed" title="Ошибка доставки">⚠</span>';
                else statusHtml = '<span class="msg-status pending" title="Отправлено">•</span>';
                timeEl.innerHTML = `${Util.formatTime(msg.ts)}${statusHtml}`;
                break;
            }
        }
    },

    _buildMessageEl(m) {
        const isGroup = !!(state.db.groups || []).find(g => g.id === state.activePeerId);
        const mine = m.from === state.currentUser.id;
        const row = document.createElement('div');
        row.className = 'msg-row ' + (mine ? 'outgoing' : 'incoming');
        const el = document.createElement('div');
        el.className = 'msg ' + (mine ? 'outgoing' : (m.from === CONFIG.AI_ID ? 'ai' : 'incoming'));
        if (m._e2e) el.classList.add('e2e-encrypted');

        let html = '';
        if (isGroup && !mine) {
            const sender = state.db.users.find(u => u.id === m.from);
            if (sender) html += `<div class="msg-sender">${Util.escapeHtml(sender.name)}</div>`;
        }
        if (m.text) {
            html += Util.escapeHtml(m.text).replace(/\n/g, '<br>');
            if (m.from === CONFIG.AI_ID) {
                html = html
                    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
                    .replace(/`([^`]+)`/g, '<code style="background:rgba(255,255,255,.15);padding:1px 5px;border-radius:4px;font-family:monospace;font-size:.85em;">$1</code>');
            }
        }
        if (m.attachment) {
            const a = m.attachment;
            if (a.isImage) html += `<div class="msg-media"><img src="${a.dataUrl}" alt="${Util.escapeHtml(a.name)}" onclick="window.open(this.src,'_blank')"></div>`;
            else {
                const icon = a.type.startsWith('video') ? '🎬' : a.type.startsWith('audio') ? '🎵' : '📄';
                html += `<a class="msg-file" href="${a.dataUrl}" download="${Util.escapeHtml(a.name)}">
                    <span class="msg-file-icon">${icon}</span>
                    <span class="msg-file-info">
                        <div class="msg-file-name">${Util.escapeHtml(a.name)}</div>
                        <div class="msg-file-size">${Util.formatFileSize(a.size)}</div>
                    </span>
                </a>`;
            }
        }

        let statusHtml = '';
        if (mine && m.from !== CONFIG.AI_ID) {
            const st = m._status || (m._delivered ? 'delivered' : (m._pending ? 'pending' : 'sent'));
            if (st === 'read') statusHtml = '<span class="msg-status read" title="Прочитано">✓✓</span>';
            else if (st === 'delivered') statusHtml = '<span class="msg-status delivered" title="Доставлено">✓</span>';
            else if (st === 'pending') statusHtml = '<span class="msg-status pending" title="В очереди">⏳</span>';
            else if (st === 'failed') statusHtml = '<span class="msg-status failed" title="Ошибка доставки">⚠</span>';
            else statusHtml = '<span class="msg-status pending" title="Отправлено">•</span>';
        }
        el.innerHTML = `${html}<div class="msg-time">${Util.formatTime(m.ts)}${statusHtml}</div>`;
        row.appendChild(el);
        return row;
    },

    updateChatStatus() {
        if (!state.activePeerId) return;
        const sub = document.getElementById('chatSub');
        if (state.activePeerId === CONFIG.AI_ID) {
            sub.textContent = 'ИИ-помощник · всегда готов помочь';
            sub.className = 'chat-header__sub online';
            return;
        }
        const isGroup = !!(state.db.groups || []).find(g => g.id === state.activePeerId);
        if (isGroup) {
            const g = state.db.groups.find(x => x.id === state.activePeerId);
            sub.textContent = `👥 ${(g.memberCodes?.length || 0) + 1} участников · E2E`;
            sub.className = 'chat-header__sub p2p';
            return;
        }
        const peer = state.db.users.find(u => u.id === state.activePeerId) || state.db.p2pPeers?.[state.activePeerId];
        if (!peer) return;
        const status = Presence.get(peer);
        const statusInfo = CONFIG.STATUS[status] || CONFIG.STATUS.offline;
        const isRemote = !!peer._remote || !!peer._p2p;
        if (isRemote && peer.friendCode) {
            const entry = state.p2pPeers.get(peer.friendCode);
            if (entry && entry.connected) {
                sub.textContent = `🔗 P2P · ${statusInfo.label} · 🆔 ${peer.friendCode}`;
                sub.className = 'chat-header__sub p2p';
            } else {
                sub.textContent = `${statusInfo.label} · 🆔 ${peer.friendCode}`;
                sub.className = 'chat-header__sub ' + (statusInfo.className || 'online');
            }
            return;
        }
        sub.textContent = `${statusInfo.label} · 🆔 ${peer.friendCode || '—'}`;
        sub.className = 'chat-header__sub ' + (statusInfo.className || 'online');
    },
    showTyping() {
        const el = document.getElementById('typingIndicator');
        if (!el) return;
        el.innerHTML = 'печатает <span class="typing-dots"><span></span><span></span><span></span></span>';
        clearTimeout(state.typingTimer);
        state.typingTimer = setTimeout(() => { el.innerHTML = ''; }, 2000);
    },
    openModal(id) { document.getElementById(id).classList.add('show'); },
    closeModal(id) { document.getElementById(id).classList.remove('show'); },
    openProfileModal() {
        if (!state.currentUser) return;
        state.pendingColor = state.currentUser.color;
        state.pendingAvatar = state.currentUser.avatar || null;
        state.pendingName = state.currentUser.name;
        const pAv = document.getElementById('profileAvatar');
        if (state.pendingAvatar) {
            pAv.innerHTML = `<img src="${state.pendingAvatar}" alt="avatar">`;
            pAv.style.background = 'transparent';
        } else {
            pAv.textContent = Util.initials(state.pendingName);
            pAv.style.background = state.pendingColor;
        }
        document.getElementById('profileNameInput').value = state.pendingName;
        document.getElementById('profileBio').value = state.currentUser.bio || '';
        document.getElementById('profileFriendCode').textContent = state.currentUser.friendCode || '—';
        const wrap = document.getElementById('colorPicker');
        wrap.innerHTML = '';
        CONFIG.COLORS.forEach(c => {
            const sw = document.createElement('div');
            sw.className = 'color-swatch' + (c === state.currentUser.color ? ' selected' : '');
            sw.style.background = c;
            sw.addEventListener('click', () => {
                state.pendingColor = c;
                wrap.querySelectorAll('.color-swatch').forEach(s => s.classList.remove('selected'));
                sw.classList.add('selected');
                if (!state.pendingAvatar) pAv.style.background = c;
            });
            wrap.appendChild(sw);
        });
        this.openModal('profileModal');
    },
    openStatusModal() {
        this.openModal('statusModal');
        document.querySelectorAll('.status-option').forEach(o => {
            o.classList.toggle('selected', o.dataset.status === (state.currentUser.status || 'online'));
        });
    },
    openGroupModal() {
        this.openModal('groupModal');
        document.getElementById('groupName').value = '';
        state.pendingGroupMembers = new Set();
        const list = document.getElementById('groupMembers');
        list.innerHTML = '';
        const contacts = state.db.users.filter(u => u.id !== state.currentUser.id && u.friendCode && !u._pendingRequest);
        if (contacts.length === 0) {
            list.innerHTML = '<div style="color:var(--text-muted);font-size:.85rem;">Нет контактов</div>';
        } else {
            contacts.forEach(u => {
                const chip = document.createElement('div');
                chip.className = 'member-chip';
                chip.style.cursor = 'pointer';
                chip.innerHTML = `<span class="mini-avatar" style="background:${u.color}">${Util.initials(u.name)}</span>${Util.escapeHtml(u.name)}`;
                chip.addEventListener('click', () => {
                    if (state.pendingGroupMembers.has(u.friendCode)) {
                        state.pendingGroupMembers.delete(u.friendCode);
                        chip.style.background = '';
                    } else {
                        state.pendingGroupMembers.add(u.friendCode);
                        chip.style.background = 'var(--primary-soft)';
                    }
                });
                list.appendChild(chip);
            });
        }
    },
    openAddUserModal() {
        this.openModal('addUserModal');
        document.getElementById('addUserCode').value = '';
        document.getElementById('addUserError').classList.remove('is-visible');
        document.getElementById('foundUserCard').classList.remove('show');
        document.getElementById('searchingIndicator').classList.remove('show');
        document.getElementById('p2pConnectStatus').classList.remove('show', 'success', 'error');
        document.getElementById('codeCounter').textContent = '0/10';
        state.foundUser = null;
        setTimeout(() => document.getElementById('addUserCode').focus(), 100);
    }
};

/* =====================================================================
   ХЕЛПЕРЫ
   ===================================================================== */
function getConversation(a, b) {
    return state.db.messages
        .filter(m => (m.from === a && m.to === b) || (m.from === b && m.to === a))
        .sort((x, y) => x.ts - y.ts);
}
function isPinned(userId, peerId) {
    const pins = (state.db.pins && state.db.pins[userId]) || [];
    return pins.includes(peerId);
}
function isReadByMe(msg) {
    if (msg.to !== state.currentUser.id) return true;
    if (msg.from === state.activePeerId) return true;
    return !!msg._readBy?.includes(state.currentUser.id);
}
function markRead(userId, peerId) {
    if (peerId === CONFIG.AI_ID) return;
    let changed = false;
    state.db.messages.forEach(m => {
        if (m.from === peerId && m.to === userId) {
            m._readBy = m._readBy || [];
            if (!m._readBy.includes(userId)) { m._readBy.push(userId); changed = true; }
        }
    });
    if (changed) Store.save(state.db);
}

/* =====================================================================
   AI
   ===================================================================== */
const AI = {
    greeting() {
        const hour = new Date().getHours();
        const greet = hour < 5 ? 'Доброй ночи' : hour < 12 ? 'Доброе утро' : hour < 18 ? 'Добрый день' : 'Добрый вечер';
        const name = state.currentUser?.name || 'друг';
        return `${greet}, ${name}! 👋 Я — zero AI.

Добро пожаловать в **zero v22** — исправлены все критические ошибки доставки.

✅ Исправлено:
• Гонка подписок
• Кэш E2E-ключей
• Буферизация до currentUser
• ACK 5 сек × 3 попытки
• Retry очистки retained
• Валидация toCode
• Показ уведомлений вне чата
• Fallback вложений

🔐 E2E AES-GCM 256-bit
🔗 P2P через WebRTC
🆔 Код дружбы
👥 Группы
🟢 Статусы

Спросите: «инструкция», «мой код», «статистика».`;
    },
    shortGuide() {
        return `📖 **Инструкция zero v22**

• ➕ — найти по коду
• 🔐 — E2E AES-GCM 256
• 📬 — доставка даже офлайн (retained)
• 🔗 — P2P через WebRTC
• 👥 — группы
• 🟢 — статусы

Статусы: ⏳ → ✓ → ✓✓`;
    },
    chips() { return ['📖 Инструкция', '🆔 Мой код', '🔐 Шифрование', '📊 Статистика']; },
    async respond(text) {
        const t = text.toLowerCase().trim();
        if (t.includes('инструкц') || t.includes('📖') || t === '?') return this.shortGuide();
        if (t.includes('мой код') || t.includes('🆔')) return `🆔 **Ваш код:** ${state.currentUser.friendCode}\n\nПоделитесь — по нему вас найдут.`;
        if (t.includes('шифров') || t.includes('🔐')) return `🔐 **E2E:** AES-GCM 256-bit. Ключ из кодов дружбы.`;
        if (t.includes('статистик') || t.includes('📊')) return this.stats();
        if (/^(привет|хай|hi)/.test(t)) return this.greeting();
        return `Спросите: «инструкция», «мой код», «статистика».`;
    },
    stats() {
        const me = state.currentUser.id;
        const peers = state.db.users.filter(u => u.id !== me);
        const p2pActive = [...state.p2pPeers.values()].filter(e => e.connected).length;
        const totalMsgs = state.db.messages.filter(m => m.from === me || m.to === me).length;
        const onlineCount = peers.filter(u => Presence.get(u) !== 'offline').length;
        const netState = state.mqttConnected ? '🟢 MQTT' : '🔴 офлайн';
        const pendingCount = state.db.messages.filter(m => m.from === me && m._status === 'pending').length;
        const deliveredCount = state.db.messages.filter(m => m.from === me && m._status === 'delivered').length;
        const readCount = state.db.messages.filter(m => m.from === me && m._status === 'read').length;
        return `📊 **Статистика**\n\n🆔 ${state.currentUser.friendCode}\n🌐 Сеть: ${netState}\n📚 В каталоге: ${Directory.size()}\n🔗 P2P: ${p2pActive}\n👥 Контактов: ${peers.length}\n🟢 Онлайн: ${onlineCount}\n💬 Сообщений: ${totalMsgs}\n⏳ В очереди: ${pendingCount}\n✓ Доставлено: ${deliveredCount}\n✓✓ Прочитано: ${readCount}`;
    }
};

/* =====================================================================
   APP
   ===================================================================== */
const App = {
    async doAuth() {
        const name = document.getElementById('authName').value.trim();
        const password = document.getElementById('authPassword').value;
        const btn = document.getElementById('authSubmit');
        document.getElementById('authError').classList.remove('is-visible');
        if (!name || !password) { UI.showAuthError('Заполните имя и пароль'); return; }
        btn.disabled = true;
        btn.textContent = 'Подождите...';
        try {
            state.db = Store.load();
            if (state.authMode === 'register') {
                if (name.length < 2) throw new Error('Имя слишком короткое');
                if (password.length < 4) throw new Error('Пароль минимум 4 символа');
                if (state.db.users.some(u => u.name.toLowerCase() === name.toLowerCase() && !u._remote)) throw new Error('Такое имя уже занято');
                const { salt, hash } = await Crypto.hashPassword(password);
                let friendCode;
                do { friendCode = Util.generateFriendCode(); }
                while (state.db.users.some(u => u.friendCode === friendCode));
                const user = {
                    id: Util.uid(), name: name.slice(0, 24),
                    color: CONFIG.COLORS[state.db.users.length % CONFIG.COLORS.length],
                    avatar: null, bio: '',
                    salt, hash, friendCode,
                    status: 'online', createdAt: Util.now()
                };
                state.db.users.push(user);
                const token = Util.uid();
                state.db.sessions[token] = user.id;
                Store.save(state.db);
                Store.setSession({ token, userId: user.id });
                state.currentUser = user;
                rebuildMessageIds();
                this.broadcast('db-update');
                this.broadcast('user-joined', { userId: user.id });
            } else {
                const user = state.db.users.find(u => u.name.toLowerCase() === name.toLowerCase() && !u._remote);
                if (!user) throw new Error('Неверное имя или пароль');
                const ok = await Crypto.verifyPassword(password, user.salt, user.hash);
                if (!ok) throw new Error('Неверное имя или пароль');
                const token = Util.uid();
                state.db.sessions[token] = user.id;
                Store.save(state.db);
                Store.setSession({ token, userId: user.id });
                state.currentUser = user;
                rebuildMessageIds();
                this.broadcast('db-update');
                this.broadcast('user-joined', { userId: user.id });
            }
            await this.enterApp();
        } catch (err) { UI.showAuthError(err.message); }
        finally {
            btn.disabled = false;
            btn.textContent = state.authMode === 'login' ? 'Войти' : 'Создать аккаунт';
        }
    },

    /* ✅ ИСПРАВЛЕНИЕ 7: обработка буфера сообщений */
    async enterApp() {
        const doEnter = () => {
            document.getElementById('authScreen').style.display = 'none';
            document.getElementById('appScreen').style.display = 'grid';
            document.getElementById('appScreen').classList.add('show-list');
            UI.renderMe();
        };
        if (document.startViewTransition) document.startViewTransition(doEnter);
        else doEnter();

        Presence.ping();
        UI.renderContacts();
        MQTT.connect();
        Notifications.request();

        Directory.put(state.currentUser.friendCode, {
            id: state.currentUser.id, code: state.currentUser.friendCode,
            name: state.currentUser.name, color: state.currentUser.color,
            bio: state.currentUser.bio || '', avatar: state.currentUser.avatar || null,
            status: state.currentUser.status || 'online', online: true, ts: Util.now()
        });

        setTimeout(() => {
            if (state.mqttConnected) {
                MQTT.publishOnlinePresence();
                MQTT.publishDirectoryCard();
            }
        }, 500);

        /* ✅ Обработка буфера сообщений, полученных до currentUser */
        if (state.messageBuffer.length > 0) {
            console.log('[App] Processing', state.messageBuffer.length, 'buffered messages');
            const buffer = [...state.messageBuffer];
            state.messageBuffer = [];
            buffer.forEach(({ topic, data }) => {
                try { MQTT.handleMessage(topic, data); }
                catch (e) { console.error('[App] Buffer process error:', e); }
            });
        }

        const hasAIConv = getConversation(state.currentUser.id, CONFIG.AI_ID).length > 0;
        if (!hasAIConv) {
            setTimeout(async () => {
                if (!state.activePeerId) this.openChat(CONFIG.AI_ID, true);
                await Util.delay(300);
                await this.AIRespond(AI.greeting(), true);
            }, 600);
        }

        if (state.activePeerId && (state.db.users.some(u => u.id === state.activePeerId) || state.activePeerId === CONFIG.AI_ID)) {
            this.openChat(state.activePeerId, false);
        }
    },

    openChat(peerId, animate = true) {
        state.activePeerId = peerId;
        localStorage.setItem(CONFIG.PEER_KEY, peerId);
        const isAI = peerId === CONFIG.AI_ID;
        const isGroup = !!(state.db.groups || []).find(g => g.id === peerId);
        let peer;
        if (isAI) peer = AI_USER;
        else if (isGroup) peer = state.db.groups.find(g => g.id === peerId);
        else peer = state.db.users.find(u => u.id === peerId) || state.db.p2pPeers?.[peerId];
        if (!peer) return;

        markRead(state.currentUser.id, peerId);
        if (peer._pendingRequest) {
            state.db = Store.load();
            const u = state.db.users.find(x => x.id === peerId);
            if (u) { u._pendingRequest = false; Store.save(state.db); }
        }
        state.db = Store.load();
        let readChanged = false;
        const toSendReadAcks = [];
        state.db.messages.forEach(m => {
            if (m.from === peerId && m.to === state.currentUser.id && m._status !== 'read') {
                m._status = 'read';
                m._readBy = m._readBy || [];
                if (!m._readBy.includes(state.currentUser.id)) m._readBy.push(state.currentUser.id);
                readChanged = true;
                toSendReadAcks.push(m.id);
            }
        });
        if (readChanged) Store.save(state.db);
        if (toSendReadAcks.length > 0 && !isGroup && peer.friendCode) {
            toSendReadAcks.forEach(msgId => MQTT.publishReadAck(msgId, peer.friendCode));
        }

        const doOpen = () => {
            document.getElementById('emptyChat').style.display = 'none';
            document.getElementById('activeChat').hidden = false;
            document.getElementById('appScreen').classList.remove('show-list');
            const av = document.getElementById('chatAvatar');
            const isRemote = !!peer._remote || !!peer._p2p;
            if (isAI) {
                av.innerHTML = `🤖<span class="presence-badge"></span>`;
                av.className = 'avatar ai-avatar';
                av.style.background = 'linear-gradient(135deg, #6366f1, #2563eb)';
            } else if (isGroup) {
                av.innerHTML = Util.initials(peer.name);
                av.className = 'avatar group-avatar';
                av.style.background = 'linear-gradient(135deg, #10b981, #059669)';
            } else if (peer.avatar) {
                const status = Presence.get(peer);
                const statusInfo = CONFIG.STATUS[status] || CONFIG.STATUS.offline;
                av.innerHTML = `<img src="${peer.avatar}" alt="avatar"><span class="presence-badge ${statusInfo.className}"></span>`;
                av.className = 'avatar' + (isRemote ? ' p2p-avatar' : '');
                av.style.background = 'transparent';
            } else {
                const status = Presence.get(peer);
                const statusInfo = CONFIG.STATUS[status] || CONFIG.STATUS.offline;
                av.innerHTML = `${Util.initials(peer.name)}<span class="presence-badge ${statusInfo.className}"></span>`;
                av.className = 'avatar' + (isRemote ? ' p2p-avatar' : '');
                av.style.background = peer.color;
            }
            document.getElementById('chatName').innerHTML = isAI
                ? `zero AI <span class="ai-badge">AI</span>`
                : isGroup
                    ? `${Util.escapeHtml(peer.name)} <span class="group-badge">👥 ${(peer.memberCodes?.length || 0) + 1}</span>`
                    : isRemote
                        ? `${Util.escapeHtml(peer.name)} <span class="p2p-badge">P2P</span><span class="e2e-badge">E2E</span>`
                        : `${Util.escapeHtml(peer.name)} <span class="e2e-badge">E2E</span>`;
            UI.updateChatStatus();
            this.updateChatPinButton();
            UI.renderMessages();
            const chipsWrap = document.getElementById('aiChips');
            if (isAI) {
                chipsWrap.hidden = false;
                chipsWrap.innerHTML = '';
                AI.chips().forEach(chip => {
                    const btn = document.createElement('button');
                    btn.className = 'ai-chip';
                    btn.textContent = chip;
                    btn.addEventListener('click', () => {
                        document.getElementById('messageInput').value = chip;
                        this.sendCurrent();
                    });
                    chipsWrap.appendChild(btn);
                });
            } else chipsWrap.hidden = true;
            UI.renderContacts(document.getElementById('searchContacts').value);
            document.getElementById('messageInput').focus();
        };
        if (animate && document.startViewTransition) document.startViewTransition(doOpen);
        else doOpen();
    },
    startChatWith(peer) {
        this.openChat(peer.id);
        Toast.show(`💬 Чат с ${peer.name} открыт`);
    },
    togglePin(peerId) {
        if (!state.currentUser) return;
        state.db = Store.load();
        state.db.pins = state.db.pins || {};
        state.db.pins[state.currentUser.id] = state.db.pins[state.currentUser.id] || [];
        const idx = state.db.pins[state.currentUser.id].indexOf(peerId);
        const wasPinned = idx !== -1;
        if (wasPinned) state.db.pins[state.currentUser.id].splice(idx, 1);
        else state.db.pins[state.currentUser.id].push(peerId);
        Store.save(state.db);
        this.broadcast('pins-update', { userId: state.currentUser.id });
        UI.renderContacts(document.getElementById('searchContacts').value);
        if (state.activePeerId === peerId) this.updateChatPinButton();
        Toast.show(wasPinned ? 'Чат откреплён' : '📌 Чат закреплён');
    },
    updateChatPinButton() {
        const btn = document.getElementById('chatPinBtn');
        if (!btn || !state.activePeerId) return;
        const pinned = isPinned(state.currentUser.id, state.activePeerId);
        btn.classList.toggle('active', pinned);
        btn.title = pinned ? 'Открепить чат' : 'Закрепить чат';
    },

    /* ✅ ИСПРАВЛЕНИЕ 11: обработка отсутствия friendCode */
    async sendCurrent() {
        const input = document.getElementById('messageInput');
        const text = input.value.trim();
        if (!text && !state.pendingAttachment) return;
        if (!state.activePeerId) return;
        if (!RateLimit.check(state.activePeerId)) {
            Toast.show('⚠️ Слишком много сообщений', 'offline');
            return;
        }

        state.db = Store.load();
        const isGroup = !!(state.db.groups || []).find(g => g.id === state.activePeerId);
        const peer = state.db.users.find(u => u.id === state.activePeerId) || state.db.p2pPeers?.[state.activePeerId];
        const group = isGroup ? state.db.groups.find(g => g.id === state.activePeerId) : null;

        const msg = {
            id: Util.uid(),
            from: state.currentUser.id,
            to: state.activePeerId,
            text: text.slice(0, 2000),
            ts: Util.now(),
            _readBy: [state.currentUser.id],
            _status: state.mqttConnected ? 'sent' : 'pending',
            _e2e: true
        };
        if (state.pendingAttachment) msg.attachment = { ...state.pendingAttachment };
        if (isGroup) msg._groupId = state.activePeerId;

        state.db.messages.push(msg);
        state.messageIds.add(msg.id);
        Store.save(state.db);
        this.broadcast('message', { message: msg });

        if (state.mqttConnected) {
            if (isGroup && group) {
                await E2E.publishToGroup(group, msg);
            } else if (peer && peer.friendCode) {
                await E2E.publishToRoom(peer.friendCode, msg);
                MQTT.publishToQueue(msg, peer.friendCode);
                P2P.send(msg);
                Messages.startAckTimer(msg.id, peer.friendCode, msg);
            } else if (peer && !peer.friendCode) {
                /* ✅ ИСПРАВЛЕНИЕ 11: сообщить, если нет friendCode */
                console.error('[MSG] ❌ Peer has no friendCode:', peer);
                Toast.show('⚠️ Не удалось отправить — нет кода дружбы', 'offline');
                msg._status = 'failed';
                Store.save(state.db);
            }
        } else {
            if (peer && peer.friendCode) {
                Outbox.add({
                    id: msg.id,
                    message: msg,
                    toCode: peer.friendCode,
                    ts: Util.now(),
                    acked: false
                });
            }
            Toast.show('📤 В очереди — отправим при подключении', 'offline');
        }

        input.value = '';
        input.style.height = 'auto';
        this.clearAttachment();
        UI.appendMessage(msg);
        UI.renderContacts(document.getElementById('searchContacts').value);

        if (state.activePeerId === CONFIG.AI_ID) this.AIRespond(text || '[вложение]', false);
    },

    async AIRespond(userText, isGreeting = false) {
        const ind = document.getElementById('typingIndicator');
        if (state.activePeerId === CONFIG.AI_ID) {
            ind.innerHTML = 'zero AI печатает <span class="typing-dots"><span></span><span></span><span></span></span>';
        }
        const thinkTime = isGreeting ? 400 : 500 + Math.random() * 600;
        await Util.delay(thinkTime);
        const answer = isGreeting ? userText : await AI.respond(userText);
        state.db = Store.load();
        const aiMsg = {
            id: Util.uid(), from: CONFIG.AI_ID, to: state.currentUser.id,
            text: answer, ts: Util.now(), _isAI: true,
            _readBy: [state.currentUser.id], _status: 'read'
        };
        state.db.messages.push(aiMsg);
        state.messageIds.add(aiMsg.id);
        Store.save(state.db);
        ind.innerHTML = '';
        if (state.activePeerId === CONFIG.AI_ID) UI.appendMessage(aiMsg);
        UI.renderContacts(document.getElementById('searchContacts').value);
    },
    async handleFileSelect(file) {
        if (!file) return;
        if (file.size > CONFIG.MAX_FILE_SIZE) { Toast.show('Файл больше 2 МБ'); return; }
        try {
            const dataUrl = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject(new Error('Ошибка чтения'));
                reader.readAsDataURL(file);
            });
            state.pendingAttachment = {
                name: file.name, size: file.size,
                type: file.type || 'application/octet-stream',
                dataUrl, isImage: file.type.startsWith('image/')
            };
            const prev = document.getElementById('attachPreview');
            const img = document.getElementById('attachPreviewImg');
            if (state.pendingAttachment.isImage) { img.src = dataUrl; img.hidden = false; }
            else img.hidden = true;
            document.getElementById('attachPreviewName').textContent = file.name;
            document.getElementById('attachPreviewSize').textContent = Util.formatFileSize(file.size);
            prev.hidden = false;
        } catch (e) { Toast.show('Не удалось прочитать файл'); }
    },
    clearAttachment() {
        state.pendingAttachment = null;
        document.getElementById('attachPreview').hidden = true;
        document.getElementById('fileInput').value = '';
    },
    refreshAfterExternalChange() {
        if (!state.currentUser) return;
        const freshUser = state.db.users.find(u => u.id === state.currentUser.id);
        if (!freshUser) { location.reload(); return; }
        state.currentUser = freshUser;
        UI.renderMe();
        UI.renderContacts(document.getElementById('searchContacts').value);
        if (state.activePeerId) {
            UI.renderMessages();
            UI.updateChatStatus();
            this.updateChatPinButton();
        }
    },
    broadcast(type, payload = {}) {
        if (state.channel) state.channel.postMessage({ type, ...payload, _from: state.session?.userId });
    },
    async searchByCode() {
        const input = document.getElementById('addUserCode');
        const code = Util.normalizeCode(input.value);
        const errorEl = document.getElementById('addUserError');
        const searchInd = document.getElementById('searchingIndicator');
        const p2pStatus = document.getElementById('p2pConnectStatus');
        errorEl.classList.remove('is-visible');
        document.getElementById('foundUserCard').classList.remove('show');
        p2pStatus.classList.remove('show', 'success', 'error');
        state.foundUser = null;

        if (code.length !== CONFIG.CODE_LENGTH) {
            errorEl.textContent = `Код должен содержать ${CONFIG.CODE_LENGTH} символов (сейчас ${code.length})`;
            errorEl.classList.add('is-visible');
            return;
        }
        if (code === state.currentUser.friendCode) {
            errorEl.textContent = 'Это ваш собственный код дружбы 🙂';
            errorEl.classList.add('is-visible');
            return;
        }
        searchInd.classList.add('show');
        try {
            const found = await this.searchUserByCode(code);
            searchInd.classList.remove('show');
            state.foundUser = found;
            const offline = found.offline !== undefined ? found.offline : (Presence.get(found) === 'offline');
            const avatarEl = document.getElementById('foundUserAvatar');
            if (found.avatar) {
                avatarEl.innerHTML = `<img src="${found.avatar}" alt="avatar" style="width:100%;height:100%;object-fit:cover;border-radius:50%;">`;
                avatarEl.style.background = 'transparent';
            } else {
                avatarEl.textContent = Util.initials(found.name);
                avatarEl.style.background = found.color || '#2563eb';
            }
            document.getElementById('foundUserName').textContent = found.name + (offline ? ' (не в сети)' : '');
            document.getElementById('foundUserCode').textContent = '🆔 ' + found.friendCode + (found.bio ? ' · ' + found.bio : '');
            document.getElementById('foundUserCard').classList.add('show');

            state.db = Store.load();
            let localUser = state.db.users.find(u => u.friendCode === found.friendCode);
            if (!localUser) {
                localUser = {
                    id: found.id || ('remote_' + found.friendCode),
                    name: found.name, color: found.color || '#2563eb',
                    bio: found.bio || '', avatar: found.avatar || null,
                    friendCode: found.friendCode,
                    salt: '', hash: '', createdAt: Util.now(),
                    _remote: true
                };
                state.db.users.push(localUser);
                Store.save(state.db);
                state.foundUser = localUser;
                UI.renderContacts();
            } else {
                state.foundUser = localUser;
            }

            Directory.put(found.friendCode, {
                id: found.id || localUser.id, code: found.friendCode,
                name: found.name, color: found.color || '#2563eb',
                bio: found.bio || '', avatar: found.avatar || null,
                status: 'online', online: true
            });
            Presence.update(found.friendCode, 'online', Util.now());

            MQTT.publishFriendRequest(code, found);
            await E2E.subscribeRoom(code);
            if (!offline) P2P.initiate(code, found);
            else P2P.updateStatus('error', '📴 Пользователь офлайн');

            Toast.show(offline ? `📴 ${found.name} не в сети` : `✅ ${found.name} найден(а)`, offline ? 'offline' : 'friend');
        } catch (err) {
            searchInd.classList.remove('show');
            errorEl.textContent = err.message;
            errorEl.classList.add('is-visible');
        }
    },
    async searchUserByCode(code) {
        state.db = Store.load();
        const local = state.db.users.find(u => u.friendCode === code && u.id !== state.currentUser?.id);
        if (local) return { ...local, source: 'local', offline: Presence.get(local) === 'offline' };

        const cached = Directory.get(code);
        if (cached && cached.id && cached.name) return { ...cached, source: 'cache', offline: Presence.get(cached) === 'offline' };

        if (!state.mqttConnected || !state.mqttClient) throw new Error('Нет соединения с сервером');

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                state.pendingLookups.delete(code);
                this.liveLookup(code).then(resolve).catch(reject);
            }, 2500);
            state.pendingLookups.set(code, { resolve, reject, timer });
            state.mqttClient.subscribe(`${CONFIG.MQTT_PREFIX}/directory/${code}`, { qos: 1 }, (err) => {
                if (err) {
                    clearTimeout(timer);
                    state.pendingLookups.delete(code);
                    reject(new Error('Ошибка подписки'));
                }
            });
        });
    },
    async liveLookup(code) {
        return new Promise((resolve, reject) => {
            if (!state.mqttConnected || !state.mqttClient) return reject(new Error('Нет соединения'));
            const timer = setTimeout(() => {
                state.pendingLookups.delete(code);
                reject(new Error('Пользователь не найден'));
            }, 4000);
            state.pendingLookups.set(code, { resolve, reject, timer });
            MQTT.publishLookup(code);
        });
    },
    async saveProfile() {
        const newName = document.getElementById('profileNameInput').value.trim();
        const bio = document.getElementById('profileBio').value.slice(0, 200);
        if (!newName || newName.length < 2) { Toast.show('Имя слишком короткое (мин. 2)'); return; }
        if (newName.length > 24) { Toast.show('Имя слишком длинное (макс. 24)'); return; }
        state.db = Store.load();
        if (state.db.users.some(u => u.id !== state.currentUser.id && !u._remote && u.name.toLowerCase() === newName.toLowerCase())) {
            Toast.show('Такое имя уже занято');
            return;
        }
        const me = state.db.users.find(u => u.id === state.currentUser.id);
        if (me) {
            me.name = newName;
            me.bio = bio;
            me.color = state.pendingColor;
            me.avatar = state.pendingAvatar;
            Store.save(state.db);
            state.currentUser = me;
            UI.renderMe();
            UI.renderContacts(document.getElementById('searchContacts').value);
            this.broadcast('db-update');
            MQTT.publishDirectoryCard();
            MQTT.publishProfileUpdate();
            MQTT.publishOnlinePresence();
            Toast.show('✅ Профиль обновлён', 'friend');
        }
        UI.closeModal('profileModal');
    },
    async createGroup() {
        const name = document.getElementById('groupName').value.trim();
        if (!name) { Toast.show('Введите название группы'); return; }
        if (state.pendingGroupMembers.size === 0) { Toast.show('Выберите хотя бы одного участника'); return; }
        const groupId = 'group_' + Util.uid();
        const memberCodes = [...state.pendingGroupMembers];
        const group = {
            id: groupId, name: name.slice(0, 40),
            memberCodes, createdBy: state.currentUser.friendCode, createdAt: Util.now()
        };
        state.db = Store.load();
        state.db.groups = state.db.groups || [];
        state.db.groups.push(group);
        Store.save(state.db);
        await E2E.subscribeGroup(group);
        UI.closeModal('groupModal');
        UI.renderContacts();
        this.openChat(groupId);
        Toast.show(`👥 Группа "${name}" создана`, 'group');
    }
};

/* =====================================================================
   ИНИЦИАЛИЗАЦИЯ
   ===================================================================== */
function init() {
    state.db = Store.load();
    state.session = Store.getSession();
    rebuildMessageIds();

    const savedTheme = localStorage.getItem(CONFIG.THEME_KEY) || 'light';
    document.documentElement.setAttribute('data-theme', savedTheme);
    document.getElementById('themeToggle').textContent = savedTheme === 'dark' ? '☀️' : '🌙';

    try { state.channel = new BroadcastChannel(CONFIG.CHANNEL); } catch {}
    if (state.channel) {
        state.channel.addEventListener('message', e => {
            const d = e.data;
            if (d.type === 'db-update' || d.type === 'pins-update' || d.type === 'user-joined' || d.type === 'user-left') {
                state.db = Store.load();
                rebuildMessageIds();
                App.refreshAfterExternalChange();
            }
            if (d.type === 'message' && d.message) {
                state.db = Store.load();
                if (!state.messageIds.has(d.message.id)) {
                    state.messageIds.add(d.message.id);
                }
                Messages.handleIncoming(d.message);
                if (state.activePeerId === d.message.from) UI.appendMessage(d.message);
            }
            if (d.type === 'typing' && d.from === state.activePeerId) UI.showTyping();
        });
    }
    window.addEventListener('storage', e => {
        if (e.key === CONFIG.DB_KEY) {
            state.db = Store.load();
            rebuildMessageIds();
            App.refreshAfterExternalChange();
        }
    });

    document.getElementById('themeToggle').addEventListener('click', () => {
        const current = document.documentElement.getAttribute('data-theme');
        const next = current === 'dark' ? 'light' : 'dark';
        const apply = () => {
            document.documentElement.setAttribute('data-theme', next);
            document.getElementById('themeToggle').textContent = next === 'dark' ? '☀️' : '🌙';
            localStorage.setItem(CONFIG.THEME_KEY, next);
        };
        if (document.startViewTransition) document.startViewTransition(apply);
        else apply();
    });

    document.getElementById('tabLogin').addEventListener('click', () => UI.switchAuth('login'));
    document.getElementById('tabRegister').addEventListener('click', () => UI.switchAuth('register'));
    document.getElementById('authSubmit').addEventListener('click', () => App.doAuth());
    ['authName', 'authPassword'].forEach(id => {
        document.getElementById(id).addEventListener('keydown', e => { if (e.key === 'Enter') App.doAuth(); });
    });

    document.getElementById('openProfile').addEventListener('click', () => UI.openProfileModal());
    document.getElementById('openStatus').addEventListener('click', (e) => { e.stopPropagation(); UI.openStatusModal(); });
    document.getElementById('closeProfile').addEventListener('click', () => UI.closeModal('profileModal'));
    document.getElementById('cancelProfile').addEventListener('click', () => UI.closeModal('profileModal'));
    document.getElementById('saveProfile').addEventListener('click', () => App.saveProfile());

    document.getElementById('btnUploadAvatar').addEventListener('click', () => document.getElementById('avatarInput').click());
    document.getElementById('profileAvatar').addEventListener('click', () => document.getElementById('avatarInput').click());
    document.getElementById('btnRemoveAvatar').addEventListener('click', () => {
        state.pendingAvatar = null;
        const pAv = document.getElementById('profileAvatar');
        pAv.innerHTML = '';
        pAv.textContent = Util.initials(state.pendingName);
        pAv.style.background = state.pendingColor;
        Toast.show('Аватар будет удалён при сохранении');
    });
    document.getElementById('avatarInput').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        if (file.size > CONFIG.MAX_AVATAR_SIZE) { Toast.show('Файл больше 200 КБ'); e.target.value = ''; return; }
        if (!file.type.startsWith('image/')) { Toast.show('Только изображения'); e.target.value = ''; return; }
        try {
            const dataUrl = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject(new Error('Ошибка'));
                reader.readAsDataURL(file);
            });
            state.pendingAvatar = dataUrl;
            const pAv = document.getElementById('profileAvatar');
            pAv.innerHTML = `<img src="${dataUrl}" alt="avatar">`;
            pAv.style.background = 'transparent';
            Toast.show('📷 Аватар загружен');
        } catch { Toast.show('Не удалось прочитать файл'); }
        e.target.value = '';
    });

    document.getElementById('btnCopyFriendCode').addEventListener('click', async () => {
        if (!state.currentUser?.friendCode) return;
        try { await navigator.clipboard.writeText(state.currentUser.friendCode); Toast.show('📋 Код скопирован'); } catch {}
    });
    document.getElementById('btnShareFriendCode').addEventListener('click', async () => {
        if (!state.currentUser?.friendCode) return;
        const text = `Мой код дружбы в zero: ${state.currentUser.friendCode}\n\nОткрой zero → ➕ → вставь код → чат появится автоматически 👋`;
        if (navigator.share) { try { await navigator.share({ title: 'Мой код дружбы', text }); } catch {} }
        else { try { await navigator.clipboard.writeText(text); Toast.show('📋 Текст скопирован'); } catch {} }
    });
    document.getElementById('profileFriendCode').addEventListener('click', async () => {
        if (!state.currentUser?.friendCode) return;
        try { await navigator.clipboard.writeText(state.currentUser.friendCode); Toast.show('📋 Код скопирован'); } catch {}
    });

    document.getElementById('closeStatus').addEventListener('click', () => UI.closeModal('statusModal'));
    document.querySelectorAll('.status-option').forEach(opt => {
        opt.addEventListener('click', () => {
            const newStatus = opt.dataset.status;
            state.db = Store.load();
            const me = state.db.users.find(u => u.id === state.currentUser.id);
            if (me) { me.status = newStatus; Store.save(state.db); state.currentUser = me; }
            MQTT.publishStatus(newStatus);
            MQTT.publishOnlinePresence();
            UI.renderMe();
            UI.renderContacts();
            UI.closeModal('statusModal');
            Toast.show(`Статус: ${CONFIG.STATUS[newStatus].label}`, 'friend');
        });
    });

    document.getElementById('btnNewGroup').addEventListener('click', () => UI.openGroupModal());
    document.getElementById('closeGroup').addEventListener('click', () => UI.closeModal('groupModal'));
    document.getElementById('cancelGroup').addEventListener('click', () => UI.closeModal('groupModal'));
    document.getElementById('createGroup').addEventListener('click', () => App.createGroup());

    document.getElementById('btnAddUser').addEventListener('click', () => UI.openAddUserModal());
    document.getElementById('closeAddUser').addEventListener('click', () => UI.closeModal('addUserModal'));
    document.getElementById('cancelAddUser').addEventListener('click', () => UI.closeModal('addUserModal'));
    const codeInput = document.getElementById('addUserCode');
    codeInput.addEventListener('input', (e) => {
        e.target.value = Util.normalizeCode(e.target.value);
        document.getElementById('codeCounter').textContent = e.target.value.length + '/10';
        document.getElementById('addUserError').classList.remove('is-visible');
        document.getElementById('foundUserCard').classList.remove('show');
        state.foundUser = null;
    });
    codeInput.addEventListener('keydown', e => { if (e.key === 'Enter') App.searchByCode(); });
    document.getElementById('btnSearchCode').addEventListener('click', () => App.searchByCode());
    document.getElementById('btnStartChat').addEventListener('click', () => {
        if (!state.foundUser) return;
        UI.closeModal('addUserModal');
        App.startChatWith(state.foundUser);
    });

    document.getElementById('searchContacts').addEventListener('input', Util.debounce(e => UI.renderContacts(e.target.value), 150));

    document.getElementById('btnBack').addEventListener('click', () => {
        document.getElementById('appScreen').classList.add('show-list');
        document.getElementById('emptyChat').style.display = 'flex';
        document.getElementById('activeChat').hidden = true;
        state.activePeerId = null;
        localStorage.removeItem(CONFIG.PEER_KEY);
        UI.renderContacts();
    });

    document.getElementById('btnAttach').addEventListener('click', () => document.getElementById('fileInput').click());
    document.getElementById('fileInput').addEventListener('change', e => {
        const f = e.target.files[0];
        if (f) App.handleFileSelect(f);
    });
    document.getElementById('attachRemove').addEventListener('click', () => App.clearAttachment());

    document.getElementById('chatPinBtn').addEventListener('click', () => {
        if (state.activePeerId && state.activePeerId !== CONFIG.AI_ID) App.togglePin(state.activePeerId);
        else if (state.activePeerId === CONFIG.AI_ID) Toast.show('AI-чат всегда сверху');
    });

    const input = document.getElementById('messageInput');
    input.addEventListener('input', () => {
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 140) + 'px';
        if (state.activePeerId && state.activePeerId !== CONFIG.AI_ID) {
            App.broadcast('typing', { from: state.currentUser.id, to: state.activePeerId });
            P2P.sendTyping();
        }
    });
    input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            App.sendCurrent();
        }
    });
    document.getElementById('btnSend').addEventListener('click', () => App.sendCurrent());

    document.getElementById('btnLogout').addEventListener('click', () => {
        if (!confirm('Выйти из аккаунта?')) return;
        if (state.mqttConnected && state.mqttClient && state.currentUser) {
            try { state.mqttClient.publish(`${CONFIG.MQTT_PREFIX}/online/${state.currentUser.friendCode}`, '', { retain: true }); } catch {}
            try { state.mqttClient.publish(`${CONFIG.MQTT_PREFIX}/status/${state.currentUser.friendCode}`, '', { retain: true }); } catch {}
            try { state.mqttClient.publish(`${CONFIG.MQTT_PREFIX}/presence/${state.currentUser.friendCode}/${state.currentUser.friendCode}`, '', { retain: true }); } catch {}
        }
        for (const entry of state.p2pPeers.values()) { try { entry.pc.close(); } catch {} }
        state.p2pPeers.clear();
        state.db = Store.load();
        if (state.session?.token) {
            delete state.db.sessions[state.session.token];
            Store.save(state.db);
        }
        Store.clearSession();
        localStorage.removeItem(CONFIG.PEER_KEY);
        App.broadcast('db-update');
        App.broadcast('user-left', { userId: state.currentUser?.id });
        location.reload();
    });

    document.querySelectorAll('.modal-overlay').forEach(overlay => {
        overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.classList.remove('show'); });
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') document.querySelectorAll('.modal-overlay.show').forEach(m => m.classList.remove('show'));
    });

    setInterval(() => {
        if (state.currentUser) {
            UI.renderContacts(document.getElementById('searchContacts')?.value || '');
            if (state.activePeerId) UI.updateChatStatus();
        }
    }, 10000);

    if (state.session?.token) {
        const userId = state.db.sessions[state.session.token];
        if (userId) {
            const user = state.db.users.find(u => u.id === userId);
            if (user) { state.currentUser = user; App.enterApp(); }
            else Store.clearSession();
        } else Store.clearSession();
    }

    /* ✅ Диагностика */
    window.zeroDebug = {
        state, CONFIG, Store, Directory, Outbox, MQTT, P2P, E2E, Messages, Crypto, UI, App, AI, Presence,
        diagnose() {
            const d = {
                mqttConnected: state.mqttConnected,
                mqttClientConnected: state.mqttClient?.connected,
                brokerIndex: state.mqttBrokerIndex,
                currentUser: state.currentUser?.name,
                friendCode: state.currentUser?.friendCode,
                activePeer: state.activePeerId,
                messageIdsSize: state.messageIds.size,
                renderedMsgIdsSize: state.renderedMsgIds.size,
                deliveredQueueSize: state.deliveredQueue.size,
                outboxSize: Outbox.all().length,
                ackTimersActive: state.ackTimers.size,
                presenceMapSize: state.presenceMap.size,
                roomKeysSize: state.roomKeys.size,
                keyPromisesSize: state.keyPromises.size,
                pendingLookups: state.pendingLookups.size,
                bufferSize: state.messageBuffer.length,
                contactsCount: state.db?.users?.length || 0,
                messagesCount: state.db?.messages?.length || 0
            };
            console.table(d);
            return d;
        }
    };
    console.log('%czero v22 (delivery fixed)', 'color:#2563eb;font-weight:900;font-size:1.5em');
    console.log('Debug: window.zeroDebug.diagnose()');
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
