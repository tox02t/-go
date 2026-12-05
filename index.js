const { Client, GatewayIntentBits, Partials, ChannelType, AuditLogEvent } = require('discord.js');
const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 10000;

const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/var/data') ? '/var/data' : __dirname);
try {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
} catch (err) {
    console.error('Failed ensuring data directory:', err.message);
}

const PERMS_FILE = path.join(DATA_DIR, 'permissions-data.json');
const PERMS_BACKUP_FILE = path.join(DATA_DIR, 'permissions-data.bak.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs-data.json');
const ALERTS_FILE = path.join(DATA_DIR, 'alerts-data.json');
const REQUESTS_FILE = path.join(DATA_DIR, 'requests-data.json');
const PROFILES_FILE = path.join(DATA_DIR, 'profiles-data.json');
const ATTENDANCE_FILE = path.join(DATA_DIR, 'attendance-data.json');
const ALERT_CHANNEL_ID = '1572146302039367741';
const STORAGE_CHANNEL_ID = process.env.STORAGE_CHANNEL_ID || '';
const STORAGE_CHANNEL_NAME = 'tox-panel-storage';

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildBans,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages
    ],
    partials: [Partials.Channel, Partials.Message, Partials.GuildMember]
});

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function writeJsonAtomic(filePath, data) {
    const tempFile = `${filePath}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempFile, filePath);
}

function loadLogsStore() {
    try {
        if (!fs.existsSync(LOGS_FILE)) return [];
        const raw = fs.readFileSync(LOGS_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.slice(0, 200).map(item => ({
            type: String(item.type || 'INFO'),
            message: String(item.message || ''),
            time: String(item.time || ''),
            category: String(item.category || 'SYSTEM')
        }));
    } catch (err) {
        console.error('Failed loading logs store:', err.message);
        return [];
    }
}

const liveLogs = loadLogsStore();

function saveLogsStore() {
    try {
        writeJsonAtomic(LOGS_FILE, liveLogs.slice(0, 200));
    } catch (err) {
        console.error('Failed saving logs store:', err.message);
    }
}

function addLog(type, message, category = 'SYSTEM') {
    const time = new Date().toLocaleTimeString('en-US', { hour12: true });
    liveLogs.unshift({ type, message, time, category });
    if (liveLogs.length > 200) liveLogs.pop();
    saveLogsStore();
}

function loadAlertsStore() {
    try {
        if (!fs.existsSync(ALERTS_FILE)) return [];
        const parsed = JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return [];
        return parsed.slice(0, 200);
    } catch (err) {
        console.error('Failed loading alerts store:', err.message);
        return [];
    }
}

const securityAlerts = loadAlertsStore();

function saveAlertsStore() {
    try {
        writeJsonAtomic(ALERTS_FILE, securityAlerts.slice(0, 200));
    } catch (err) {
        console.error('Failed saving alerts store:', err.message);
    }
}

function parseRequestsPayload(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    return {
        savedAt: Number(parsed.savedAt) || 0,
        counter: Number.isFinite(parsed.counter) ? parsed.counter : 1000,
        items: Array.isArray(parsed.items) ? parsed.items : []
    };
}

function loadRequestsStore() {
    try {
        if (!fs.existsSync(REQUESTS_FILE)) return { savedAt: 0, hadLocalFile: false, counter: 1000, items: [] };
        const parsed = JSON.parse(fs.readFileSync(REQUESTS_FILE, 'utf8'));
        const clean = parseRequestsPayload(parsed);
        if (clean) return { ...clean, hadLocalFile: true };
    } catch (err) {
        console.error('Failed loading requests store:', err.message);
    }
    return { savedAt: 0, hadLocalFile: false, counter: 1000, items: [] };
}

const initialRequests = loadRequestsStore();
let requestsStore = { counter: initialRequests.counter, items: initialRequests.items };
let localRequestsSavedAt = initialRequests.savedAt;
const hadLocalRequestsAtBoot = initialRequests.hadLocalFile;

function parseProfilesPayload(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items)) {
        return { savedAt: Number(parsed.savedAt) || 0, items: parsed.items };
    }
    return { savedAt: 0, items: parsed };
}

function loadProfilesStore() {
    try {
        if (!fs.existsSync(PROFILES_FILE)) return { savedAt: 0, hadLocalFile: false, items: {} };
        const parsed = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
        const clean = parseProfilesPayload(parsed);
        if (clean) return { ...clean, hadLocalFile: true };
    } catch (err) {
        console.error('Failed loading profiles store:', err.message);
    }
    return { savedAt: 0, hadLocalFile: false, items: {} };
}

const initialProfiles = loadProfilesStore();
let staffProfiles = initialProfiles.items;
let localProfilesSavedAt = initialProfiles.savedAt;
const hadLocalProfilesAtBoot = initialProfiles.hadLocalFile;

function parseAttendancePayload(parsed) {
    if (Array.isArray(parsed)) {
        return { savedAt: 0, items: parsed };
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) {
        return { savedAt: Number(parsed.savedAt) || 0, items: parsed.items };
    }
    return null;
}

function loadAttendanceStore() {
    try {
        if (!fs.existsSync(ATTENDANCE_FILE)) return { savedAt: 0, hadLocalFile: false, items: [] };
        const parsed = JSON.parse(fs.readFileSync(ATTENDANCE_FILE, 'utf8'));
        const clean = parseAttendancePayload(parsed);
        if (clean) return { ...clean, hadLocalFile: true };
    } catch (err) {
        console.error('Failed loading attendance store:', err.message);
    }
    return { savedAt: 0, hadLocalFile: false, items: [] };
}

const initialAttendance = loadAttendanceStore();
let attendanceRecords = initialAttendance.items;
let localAttendanceSavedAt = initialAttendance.savedAt;
const hadLocalAttendanceAtBoot = initialAttendance.hadLocalFile;

function formatDurationHMS(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function ensureStaffProfile(userId, username = '', avatar = '') {
    const id = String(userId || '').trim();
    if (!id) return null;
    if (!staffProfiles[id]) {
        staffProfiles[id] = {
            userId: id,
            username: username || `Admin_${id.slice(-4)}`,
            avatar: avatar || '',
            department: 'General Staff',
            joinedAt: new Date().toLocaleDateString('en-US'),
            actionsCount: 0,
            ticketsClosed: 0,
            rating: 5,
            honors: [],
            notes: [],
            history: []
        };
    } else {
        if (username) staffProfiles[id].username = username;
        if (avatar) staffProfiles[id].avatar = avatar;
    }
    return staffProfiles[id];
}

function recordStaffAction(user) {
    if (!user || !user.id) return;
    const avatarUrl = user.avatar
        ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`
        : '';
    const profile = ensureStaffProfile(user.id, user.username, avatarUrl);
    if (!profile) return;
    profile.actionsCount = (Number(profile.actionsCount) || 0) + 1;
    saveProfilesStore();
}

const recentBanAlertKeys = new Map();

async function sendBanWarning(guild, targetUser, reason, executorLabel) {
    if (!ALERT_CHANNEL_ID) return;

    const dedupeKey = `${guild ? guild.id : 'guild'}:${targetUser ? targetUser.id : 'unknown'}`;
    const now = Date.now();
    const lastSent = recentBanAlertKeys.get(dedupeKey);
    if (lastSent && now - lastSent < 4000) return;
    recentBanAlertKeys.set(dedupeKey, now);

    if (recentBanAlertKeys.size > 300) {
        for (const [k, ts] of recentBanAlertKeys.entries()) {
            if (now - ts > 15000) recentBanAlertKeys.delete(k);
        }
    }

    try {
        let channel = client.channels.cache.get(ALERT_CHANNEL_ID);
        if (!channel) {
            channel = await client.channels.fetch(ALERT_CHANNEL_ID).catch(() => null);
        }
        if (!channel || !channel.isTextBased()) return;

        const timeNow = new Date().toLocaleString('en-US');
        const targetTag = targetUser ? (targetUser.tag || targetUser.username || targetUser.id) : 'Unknown';
        const targetId = targetUser ? targetUser.id : 'Unknown';
        const cleanReason = reason && String(reason).trim() ? String(reason).trim() : 'No reason provided';
        const cleanExecutor = executorLabel && String(executorLabel).trim() ? String(executorLabel).trim() : 'Unknown';

        await channel.send(
            `Ban Notice: A new ban has been issued\n` +
            `Moderator: ${cleanExecutor}\n` +
            `Banned User: ${targetTag} (${targetId})\n` +
            `Reason: ${cleanReason}\n` +
            `Time: ${timeNow}`
        );
    } catch (err) {
        console.error('Failed sending ban warning:', err.message);
    }
}

async function createSecurityAlert({ title, description, executorName, executorId, eventName, targetLabel, sendDiscord = true }) {
    const timeText = new Date().toLocaleTimeString('en-US', { hour12: true });
    const fullTimeText = new Date().toLocaleString('en-US');
    const alertItem = {
        id: `ALT-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        title: String(title || 'Security Alert'),
        description: String(description || 'Unusual activity detected'),
        executorName: String(executorName || 'Unknown'),
        executorId: executorId ? String(executorId) : '',
        eventName: String(eventName || 'System Event'),
        targetLabel: String(targetLabel || 'Unknown'),
        time: timeText,
        fullTime: fullTimeText,
        suspendedAccess: false
    };

    securityAlerts.unshift(alertItem);
    if (securityAlerts.length > 200) securityAlerts.pop();
    saveAlertsStore();

    addLog('ALERT', `${alertItem.title} - Actor: ${alertItem.executorName} (${alertItem.targetLabel})`, 'SYSTEM');

    if (sendDiscord && ALERT_CHANNEL_ID) {
        try {
            let channel = client.channels.cache.get(ALERT_CHANNEL_ID);
            if (!channel) {
                channel = await client.channels.fetch(ALERT_CHANNEL_ID).catch(() => null);
            }
            if (channel && channel.isTextBased()) {
                await channel.send(
                    `Security Alert Center\n` +
                    `${alertItem.title}\n` +
                    `${alertItem.description}\n` +
                    `Event Details\n` +
                    `Actor: ${alertItem.executorName}\n` +
                    `Event: ${alertItem.eventName}\n` +
                    `Target: ${alertItem.targetLabel}\n` +
                    `Time: ${alertItem.fullTime}`
                );
            }
        } catch (err) {
            console.error('Failed sending security alert to Discord:', err.message);
        }
    }

    return alertItem;
}

const channelDeleteTracker = [];
const banSpikeTracker = [];

async function fetchRecentAuditExecutor(guild, auditType, targetId = null) {
    try {
        if (!guild || !guild.members || !guild.members.me || !guild.members.me.permissions.has('ViewAuditLog')) {
            return { name: 'Unknown', id: '', reason: '' };
        }
        const logs = await guild.fetchAuditLogs({ type: auditType, limit: 5 }).catch(() => null);
        if (!logs || !logs.entries) return { name: 'Unknown', id: '', reason: '' };
        const now = Date.now();
        const entry = logs.entries.find(e =>
            now - e.createdTimestamp < 15000 &&
            (!targetId || (e.target && e.target.id === targetId))
        );
        if (!entry) return { name: 'Unknown', id: '', reason: '' };
        return {
            name: entry.executor ? (entry.executor.tag || entry.executor.username) : 'Unknown',
            id: entry.executor ? entry.executor.id : '',
            reason: entry.reason || ''
        };
    } catch (e) {
        return { name: 'Unknown', id: '', reason: '' };
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

const rateBuckets = new Map();
function rateLimit(maxRequests = 30, windowMs = 60000) {
    return (req, res, next) => {
        const key = `${(req.session && req.session.user && req.session.user.id) || req.ip || 'anon'}:${req.path}`;
        const now = Date.now();
        const entry = rateBuckets.get(key);

        if (!entry || now - entry.start > windowMs) {
            rateBuckets.set(key, { start: now, count: 1 });
            return next();
        }

        if (entry.count >= maxRequests) {
            return res.status(429).json({ message: 'Too many requests, please wait a moment.' });
        }

        entry.count += 1;
        return next();
    };
}

const PERMISSION_KEYS = [
    { key: 'actions_view', label: 'Access Moderation & Actions' },
    { key: 'member_lookup', label: 'Lookup Member Info' },
    { key: 'punish_basic', label: 'Kick, Timeout & Untimeout' },
    { key: 'ban_manage', label: 'Ban & Unban Members' },
    { key: 'roles_manage', label: 'Assign & Remove Roles' },
    { key: 'nickname_manage', label: 'Change Nicknames' },
    { key: 'channels_manage', label: 'Lock, Unlock & Create Channels' },
    { key: 'messages_send', label: 'Send Channel Messages, DMs & Broadcasts' },
    { key: 'suspend_manage', label: 'Suspend & Unsuspend Services' },
    { key: 'logs_view', label: 'View & Export Live Logs' },
    { key: 'alerts_view', label: 'View Security Alerts' },
    { key: 'alerts_access_manage', label: 'Suspend & Restore Panel Access from Alerts' },
    { key: 'requests_use', label: 'Submit Internal Requests' },
    { key: 'profiles_view', label: 'View Staff Profiles' },
    { key: 'profiles_manage', label: 'Edit Staff Profiles' },
    { key: 'permissions_manage', label: 'Manage Panel Permissions' },
    { key: 'attendance_use', label: 'Access Shift Check-In' }
];

const ALL_PERMS = PERMISSION_KEYS.reduce((acc, p) => {
    acc[p.key] = true;
    return acc;
}, {});

const DEFAULT_CUSTOM_ROLES = {
    'supervisor': {
        name: 'Supervisor',
        permissions: {
            actions_view: true,
            member_lookup: true,
            punish_basic: true,
            ban_manage: false,
            roles_manage: false,
            nickname_manage: true,
            channels_manage: true,
            messages_send: false,
            suspend_manage: false,
            logs_view: true,
            alerts_view: true,
            alerts_access_manage: false,
            requests_use: true,
            profiles_view: true,
            profiles_manage: false,
            permissions_manage: false,
            attendance_use: true
        }
    }
};

function sanitizePermissions(rawPerms) {
    const clean = {};
    PERMISSION_KEYS.forEach(p => {
        clean[p.key] = Boolean(rawPerms && rawPerms[p.key]);
    });
    return clean;
}

function parsePermissionsPayload(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;

    const rolesOut = {};
    if (parsed.customRoles && typeof parsed.customRoles === 'object') {
        for (const [roleId, roleData] of Object.entries(parsed.customRoles)) {
            if (roleData && typeof roleData.name === 'string' && roleData.name.trim()) {
                rolesOut[roleId] = {
                    name: roleData.name.trim().slice(0, 40),
                    permissions: sanitizePermissions(roleData.permissions)
                };
            }
        }
    }

    const assignmentsOut = {};
    if (parsed.userRoleAssignments && typeof parsed.userRoleAssignments === 'object') {
        for (const [uid, rid] of Object.entries(parsed.userRoleAssignments)) {
            const cleanUid = String(uid || '').trim();
            if (cleanUid && typeof rid === 'string' && rolesOut[rid]) {
                assignmentsOut[cleanUid] = rid;
            }
        }
    }

    return {
        savedAt: Number(parsed.savedAt) || 0,
        customRoles: Object.keys(rolesOut).length ? rolesOut : JSON.parse(JSON.stringify(DEFAULT_CUSTOM_ROLES)),
        userRoleAssignments: assignmentsOut
    };
}

function loadPermissionsStore() {
    const fallback = {
        savedAt: 0,
        hadLocalFile: false,
        customRoles: JSON.parse(JSON.stringify(DEFAULT_CUSTOM_ROLES)),
        userRoleAssignments: {}
    };

    const candidates = [PERMS_FILE, PERMS_BACKUP_FILE];
    for (const filePath of candidates) {
        try {
            if (!fs.existsSync(filePath)) continue;
            const raw = fs.readFileSync(filePath, 'utf8');
            const parsed = JSON.parse(raw);
            const clean = parsePermissionsPayload(parsed);
            if (clean) {
                return {
                    ...clean,
                    hadLocalFile: true
                };
            }
        } catch (err) {
            console.error(`Failed loading permissions from ${filePath}:`, err.message);
        }
    }

    return fallback;
}

const initialStore = loadPermissionsStore();
let customRoles = initialStore.customRoles;
let userRoleAssignments = initialStore.userRoleAssignments;
let localPermsSavedAt = initialStore.savedAt;
const hadLocalPermsAtBoot = initialStore.hadLocalFile;

async function getStorageChannel() {
    if (!client.isReady()) return null;

    try {
        if (STORAGE_CHANNEL_ID) {
            let ch = client.channels.cache.get(STORAGE_CHANNEL_ID);
            if (!ch) ch = await client.channels.fetch(STORAGE_CHANNEL_ID).catch(() => null);
            if (ch && ch.isTextBased()) return ch;
        }

        if (!GUILD_ID) return null;
        const guild = await client.guilds.fetch(GUILD_ID).catch(() => null);
        if (!guild) return null;

        await guild.channels.fetch().catch(() => null);
        let storageChannel = guild.channels.cache.find(
            c => c.type === ChannelType.GuildText && c.name === STORAGE_CHANNEL_NAME
        );

        if (!storageChannel && guild.members.me && guild.members.me.permissions.has('ManageChannels')) {
            const overwrites = [
                {
                    id: guild.roles.everyone.id,
                    deny: ['ViewChannel', 'SendMessages']
                },
                {
                    id: client.user.id,
                    allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageMessages']
                }
            ];
            storageChannel = await guild.channels.create({
                name: STORAGE_CHANNEL_NAME,
                type: ChannelType.GuildText,
                permissionOverwrites: overwrites
            }).catch(() => null);
        }

        return storageChannel && storageChannel.isTextBased() ? storageChannel : null;
    } catch (err) {
        console.error('Failed getting storage channel:', err.message);
        return null;
    }
}

let discordSyncQueue = Promise.resolve();

function queueDiscordStoreBackup(prefix, filename, payload) {
    discordSyncQueue = discordSyncQueue.then(async () => {
        try {
            const channel = await getStorageChannel();
            if (!channel) return;

            const oldMsgs = await channel.messages.fetch({ limit: 30 }).catch(() => null);
            const buffer = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');

            await channel.send({
                content: `${prefix}:${payload.savedAt}`,
                files: [{ attachment: buffer, name: filename }]
            });

            if (oldMsgs && oldMsgs.size) {
                for (const [, msg] of oldMsgs) {
                    if (msg.author && msg.author.id === client.user.id && msg.content && msg.content.startsWith(prefix)) {
                        await msg.delete().catch(() => null);
                    }
                }
            }
        } catch (err) {
            console.error(`Failed backing up ${filename} to Discord:`, err.message);
        }
    });
}

async function fetchLatestBackupJson(msgs, prefix, filename) {
    const backupMsg = msgs.find(
        m => m.content && m.content.startsWith(prefix) && m.attachments && m.attachments.size > 0
    );
    if (!backupMsg) return null;
    const attachment = backupMsg.attachments.find(a => a.name === filename) || backupMsg.attachments.first();
    if (!attachment || !attachment.url) return null;
    const resp = await fetch(attachment.url);
    if (!resp.ok) return null;
    return JSON.parse(await resp.text());
}

async function syncAllStoresFromDiscord() {
    try {
        const channel = await getStorageChannel();
        if (!channel) return;

        const msgs = await channel.messages.fetch({ limit: 35 }).catch(() => null);
        if (!msgs) return;

        const permsParsed = await fetchLatestBackupJson(msgs, 'TOX_PERMS_BACKUP', 'permissions-data.json').catch(() => null);
        if (permsParsed) {
            const restored = parsePermissionsPayload(permsParsed);
            if (restored && (!hadLocalPermsAtBoot || restored.savedAt > localPermsSavedAt)) {
                customRoles = restored.customRoles;
                userRoleAssignments = restored.userRoleAssignments;
                localPermsSavedAt = restored.savedAt || Date.now();
                writeJsonAtomic(PERMS_FILE, { savedAt: localPermsSavedAt, customRoles, userRoleAssignments });
                console.log('[SYNC] Restored permissions from Discord backup.');
            }
        }

        const attParsed = await fetchLatestBackupJson(msgs, 'TOX_ATTENDANCE_BACKUP', 'attendance-data.json').catch(() => null);
        if (attParsed) {
            const restored = parseAttendancePayload(attParsed);
            if (restored && (!hadLocalAttendanceAtBoot || restored.savedAt > localAttendanceSavedAt)) {
                attendanceRecords = restored.items;
                localAttendanceSavedAt = restored.savedAt || Date.now();
                writeJsonAtomic(ATTENDANCE_FILE, { savedAt: localAttendanceSavedAt, items: attendanceRecords.slice(0, 1000) });
                console.log('[SYNC] Restored attendance from Discord backup.');
            }
        }

        const reqParsed = await fetchLatestBackupJson(msgs, 'TOX_REQUESTS_BACKUP', 'requests-data.json').catch(() => null);
        if (reqParsed) {
            const restored = parseRequestsPayload(reqParsed);
            if (restored && (!hadLocalRequestsAtBoot || restored.savedAt > localRequestsSavedAt)) {
                requestsStore = { counter: restored.counter, items: restored.items };
                localRequestsSavedAt = restored.savedAt || Date.now();
                writeJsonAtomic(REQUESTS_FILE, { savedAt: localRequestsSavedAt, counter: requestsStore.counter, items: requestsStore.items });
                console.log('[SYNC] Restored requests from Discord backup.');
            }
        }

        const profParsed = await fetchLatestBackupJson(msgs, 'TOX_PROFILES_BACKUP', 'profiles-data.json').catch(() => null);
        if (profParsed) {
            const restored = parseProfilesPayload(profParsed);
            if (restored && (!hadLocalProfilesAtBoot || restored.savedAt > localProfilesSavedAt)) {
                staffProfiles = restored.items;
                localProfilesSavedAt = restored.savedAt || Date.now();
                writeJsonAtomic(PROFILES_FILE, { savedAt: localProfilesSavedAt, items: staffProfiles });
                console.log('[SYNC] Restored profiles from Discord backup.');
            }
        }
    } catch (err) {
        console.error('Failed syncing stores from Discord:', err.message);
    }
}

function savePermissionsStore(syncCloud = true) {
    try {
        localPermsSavedAt = Date.now();
        const payload = {
            savedAt: localPermsSavedAt,
            customRoles,
            userRoleAssignments
        };
        if (fs.existsSync(PERMS_FILE)) {
            try { fs.copyFileSync(PERMS_FILE, PERMS_BACKUP_FILE); } catch (e) {}
        }
        writeJsonAtomic(PERMS_FILE, payload);
        if (syncCloud && client.isReady()) {
            queueDiscordStoreBackup('TOX_PERMS_BACKUP', 'permissions-data.json', payload);
        }
    } catch (err) {
        console.error('Failed saving permissions store:', err.message);
        addLog('SYSTEM', `Failed saving permissions: ${err.message}`, 'SYSTEM');
    }
}

function saveAttendanceStore(syncCloud = true) {
    try {
        localAttendanceSavedAt = Date.now();
        const payload = {
            savedAt: localAttendanceSavedAt,
            items: attendanceRecords.slice(0, 1000)
        };
        writeJsonAtomic(ATTENDANCE_FILE, payload);
        if (syncCloud && client.isReady()) {
            queueDiscordStoreBackup('TOX_ATTENDANCE_BACKUP', 'attendance-data.json', payload);
        }
    } catch (err) {
        console.error('Failed saving attendance store:', err.message);
    }
}

function saveRequestsStore(syncCloud = true) {
    try {
        localRequestsSavedAt = Date.now();
        const payload = {
            savedAt: localRequestsSavedAt,
            counter: requestsStore.counter,
            items: requestsStore.items
        };
        writeJsonAtomic(REQUESTS_FILE, payload);
        if (syncCloud && client.isReady()) {
            queueDiscordStoreBackup('TOX_REQUESTS_BACKUP', 'requests-data.json', payload);
        }
    } catch (err) {
        console.error('Failed saving requests store:', err.message);
    }
}

function saveProfilesStore(syncCloud = true) {
    try {
        localProfilesSavedAt = Date.now();
        const payload = {
            savedAt: localProfilesSavedAt,
            items: staffProfiles
        };
        writeJsonAtomic(PROFILES_FILE, payload);
        if (syncCloud && client.isReady()) {
            queueDiscordStoreBackup('TOX_PROFILES_BACKUP', 'profiles-data.json', payload);
        }
    } catch (err) {
        console.error('Failed saving profiles store:', err.message);
    }
}

function makeRoleId(name) {
    const base = String(name || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'role';
    if (!customRoles[base]) return base;
    return `${base}-${Date.now().toString(36).slice(-4)}`;
}

async function getUserAccess(userId) {
    if (!userId) return { isOwnerAdmin: false, roleId: null, roleName: 'Unauthorized', permissions: {} };

    if (GUILD_ID) {
        try {
            const guild = await client.guilds.fetch(GUILD_ID);
            const member = await guild.members.fetch(userId).catch(() => null);
            if (member) {
                const hasRoleById = member.roles.cache.has(REQUIRED_ROLE_ID);
                const hasRoleByName = member.roles.cache.some(r => r.name.toLowerCase() === REQUIRED_ROLE_NAME.toLowerCase());
                if (hasRoleById || hasRoleByName) {
                    return {
                        isOwnerAdmin: true,
                        roleId: 'management',
                        roleName: REQUIRED_ROLE_NAME,
                        permissions: { ...ALL_PERMS }
                    };
                }
            }
        } catch (e) {}
    }

    const assignedRoleId = userRoleAssignments[userId];
    if (assignedRoleId && customRoles[assignedRoleId]) {
        const roleObj = customRoles[assignedRoleId];
        return {
            isOwnerAdmin: false,
            roleId: assignedRoleId,
            roleName: roleObj.name,
            permissions: { ...roleObj.permissions }
        };
    }

    return {
        isOwnerAdmin: false,
        roleId: null,
        roleName: 'Unauthorized',
        permissions: {}
    };
}

function hasPerm(access, permKey) {
    if (!access) return false;
    if (access.isOwnerAdmin) return true;
    return Boolean(access.permissions && access.permissions[permKey]);
}

function canGrantPermissions(actorAccess, targetPermissions) {
    if (actorAccess && actorAccess.isOwnerAdmin) return true;
    for (const p of PERMISSION_KEYS) {
        if (targetPermissions && targetPermissions[p.key] && !hasPerm(actorAccess, p.key)) {
            return false;
        }
    }
    return true;
}

async function checkTargetHierarchy(actorId, targetUserId) {
    if (!GUILD_ID) return { ok: false, status: 500, message: 'GUILD_ID is not configured.' };
    if (actorId === targetUserId) {
        return { ok: false, status: 400, message: 'You cannot modify your own permissions.' };
    }

    const guild = await client.guilds.fetch(GUILD_ID);
    const actorMember = await guild.members.fetch(actorId).catch(() => null);
    const targetMember = await guild.members.fetch(targetUserId).catch(() => null);

    if (!actorMember) {
        return { ok: false, status: 403, message: 'Unable to verify your server role.' };
    }
    if (!targetMember) {
        return { ok: false, status: 404, message: 'This user is not in the server.' };
    }

    if (actorMember.id === guild.ownerId) {
        return { ok: true, targetMember };
    }

    if (targetMember.id === guild.ownerId) {
        return { ok: false, status: 403, message: 'You cannot modify the server owner permissions.' };
    }

    if (targetMember.roles.highest.position >= actorMember.roles.highest.position) {
        return { ok: false, status: 403, message: 'You cannot modify permissions for someone with an equal or higher role.' };
    }

    return { ok: true, targetMember };
}

function requirePerm(permKey, jsonMode = false) {
    return async (req, res, next) => {
        const access = req.access || await getUserAccess(req.session && req.session.user && req.session.user.id);
        req.access = access;
        if (hasPerm(access, permKey)) return next();
        if (jsonMode) {
            return res.status(403).json({ message: 'You do not have permission to perform this action.' });
        }
        return res.status(403).send(`
            <html lang="en" dir="ltr">
            <head><meta charset="UTF-8"><title>Access Denied</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@600;700&display=swap" rel="stylesheet"></head>
            <body style="background:#060913;color:#f8fafc;font-family:'Inter',sans-serif;text-align:center;padding-top:100px;">
                <h1 style="color:#f87171;">Access Denied</h1>
                <p style="color:#94a3b8;margin-top:10px;">Your account does not have permission to view this section.</p>
                <a href="/" style="display:inline-block;margin-top:20px;padding:10px 22px;background:#38bdf8;color:#060913;text-decoration:none;border-radius:10px;font-weight:700;">Back to Home</a>
            </body>
            </html>
        `);
    };
}

app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(session({
    secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: 'auto',
        maxAge: 24 * 60 * 60 * 1000
    }
}));

const CLIENT_ID = process.env.CLIENT_ID;
const CLIENT_SECRET = process.env.CLIENT_SECRET;
const GUILD_ID = process.env.GUILD_ID;

const REQUIRED_ROLE_ID = '1488188549529342182';
const REQUIRED_ROLE_NAME = 'Management';
const SUSPEND_ROLE_ID = '1487265600307728535';

function getRedirectUri(req) {
    if (process.env.RENDER_EXTERNAL_URL) {
        return `${process.env.RENDER_EXTERNAL_URL}/auth/discord/callback`;
    }
    const protocol = req.headers['x-forwarded-proto'] || 'http';
    const host = req.headers.host;
    return `${protocol}://${host}/auth/discord/callback`;
}

async function checkAuth(req, res, next) {
    if (!req.session.user) {
        return res.send(getLoginPage());
    }

    try {
        if (!GUILD_ID) {
            return res.status(500).send("Error: GUILD_ID environment variable is not configured.");
        }

        const access = await getUserAccess(req.session.user.id);
        req.access = access;

        const hasAssignedPanelRole = !access.isOwnerAdmin && Boolean(access.roleId);

        if (!access.isOwnerAdmin && !hasAssignedPanelRole) {
            const guild = await client.guilds.fetch(GUILD_ID);
            const member = await guild.members.fetch(req.session.user.id).catch(() => null);

            if (!member) {
                return res.status(403).send(`
                    <html lang="en" dir="ltr">
                    <head><meta charset="UTF-8"><title>Unauthorized</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@600;700&display=swap" rel="stylesheet"></head>
                    <body style="background:#060913;color:#f8fafc;font-family:'Inter',sans-serif;text-align:center;padding-top:100px;">
                        <h1 style="color:#f87171;">Access Denied</h1>
                        <p style="color:#94a3b8;margin-top:10px;">Your account has no panel permission assigned and does not hold the (${escapeHtml(REQUIRED_ROLE_NAME)}) role.</p>
                        <a href="/logout" style="display:inline-block;margin-top:20px;padding:10px 22px;background:#38bdf8;color:#060913;text-decoration:none;border-radius:10px;font-weight:700;">Switch Account</a>
                    </body>
                    </html>
                `);
            }

            return res.send(`
                <html lang="en" dir="ltr">
                <head><meta charset="UTF-8"><title>Unauthorized</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@600;700&display=swap" rel="stylesheet"></head>
                <body style="background:#060913;color:#f8fafc;font-family:'Inter',sans-serif;text-align:center;padding-top:100px;">
                    <h1 style="color:#f87171;">Access Denied</h1>
                    <p style="color:#94a3b8;margin-top:10px;">Your account has not been granted access and does not have the (${escapeHtml(REQUIRED_ROLE_NAME)}) role.</p>
                    <a href="/logout" style="display:inline-block;margin-top:20px;padding:10px 22px;background:#38bdf8;color:#060913;text-decoration:none;border-radius:10px;font-weight:700;">Switch Account</a>
                </body>
                </html>
            `);
        }

        const avatarUrl = req.session.user.avatar
            ? `https://cdn.discordapp.com/avatars/${req.session.user.id}/${req.session.user.avatar}.png?size=128`
            : '';
        ensureStaffProfile(req.session.user.id, req.session.user.username, avatarUrl);
        saveProfilesStore();

        if (!req.session.loggedAccess) {
            req.session.loggedAccess = true;
            addLog('LOGIN', `${req.session.user.username} (${req.session.user.id}) signed in - Role: ${access.roleName}`, 'AUTH');
        }

        next();
    } catch (e) {
        return res.status(500).send("Server Error: " + escapeHtml(e.message));
    }
}

function getLoginPage() {
    return `
    <!DOCTYPE html>
    <html lang="en" dir="ltr">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Sign In | TOX Panel</title>
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800;900&display=swap" rel="stylesheet">
        <style>
            * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Inter', sans-serif; }
            body {
                min-height: 100vh;
                background:
                    radial-gradient(circle at 20% 15%, rgba(56, 189, 248, 0.14), transparent 40%),
                    radial-gradient(circle at 80% 85%, rgba(88, 101, 242, 0.16), transparent 45%),
                    #060913;
                color: #f8fafc;
                display: flex;
                justify-content: center;
                align-items: center;
                padding: 20px;
            }
            .login-card {
                width: 100%;
                max-width: 430px;
                background: rgba(12, 18, 34, 0.88);
                backdrop-filter: blur(16px);
                border: 1px solid rgba(148, 163, 184, 0.16);
                border-radius: 20px;
                padding: 42px 32px;
                text-align: center;
                box-shadow: 0 25px 60px rgba(0, 0, 0, 0.65);
            }
            .brand-tag {
                display: inline-block;
                padding: 5px 14px;
                border-radius: 999px;
                background: rgba(56, 189, 248, 0.12);
                border: 1px solid rgba(56, 189, 248, 0.28);
                color: #38bdf8;
                font-size: 12px;
                font-weight: 700;
                margin-bottom: 18px;
            }
            h1 {
                color: #f8fafc;
                font-size: 28px;
                font-weight: 900;
                margin-bottom: 10px;
                letter-spacing: 0.4px;
            }
            p {
                color: #94a3b8;
                font-size: 14px;
                line-height: 1.75;
                margin-bottom: 28px;
            }
            .btn-discord {
                display: block;
                width: 100%;
                background: linear-gradient(135deg, #5865F2 0%, #4752C4 100%);
                color: #ffffff;
                padding: 14px 20px;
                border-radius: 12px;
                text-decoration: none;
                font-weight: 800;
                font-size: 15px;
                box-shadow: 0 10px 25px rgba(88, 101, 242, 0.35);
                transition: transform 0.18s ease, box-shadow 0.18s ease;
            }
            .btn-discord:hover {
                transform: translateY(-2px);
                box-shadow: 0 14px 30px rgba(88, 101, 242, 0.48);
            }
            .login-foot {
                margin-top: 22px;
                padding-top: 16px;
                border-top: 1px solid rgba(148, 163, 184, 0.12);
                font-size: 12px;
                color: #64748b;
            }
        </style>
    </head>
    <body>
        <div class="login-card">
            <span class="brand-tag">Server Control Panel</span>
            <h1>TOX Panel</h1>
            <p>Access is restricted. Sign in with Discord to verify your panel permissions or (${escapeHtml(REQUIRED_ROLE_NAME)}) role.</p>
            <a href="/auth/discord" class="btn-discord">Sign in with Discord</a>
            <div class="login-foot">Discord Server Management & Protection System</div>
        </div>
    </body>
    </html>`;
}

app.get('/auth/discord', (req, res) => {
    if (!CLIENT_ID) {
        return res.status(500).send("Error: CLIENT_ID is not configured.");
    }
    const state = crypto.randomBytes(16).toString('hex');
    req.session.oauthState = state;
    const redirectUri = getRedirectUri(req);
    const authUrl = `https://discord.com/api/oauth2/authorize?client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=identify%20guilds.members.read&state=${encodeURIComponent(state)}`;
    res.redirect(authUrl);
});

app.get('/auth/discord/callback', async (req, res) => {
    const code = req.query.code;
    const returnedState = req.query.state;
    const expectedState = req.session.oauthState;
    delete req.session.oauthState;

    if (!code || !expectedState || returnedState !== expectedState) {
        return res.redirect('/');
    }

    if (!CLIENT_ID || !CLIENT_SECRET) {
        return res.status(500).send("Error: CLIENT_ID or CLIENT_SECRET is not configured.");
    }

    try {
        const redirectUri = getRedirectUri(req);
        const tokenResponse = await fetch('https://discord.com/api/oauth2/token', {
            method: 'POST',
            body: new URLSearchParams({
                client_id: CLIENT_ID,
                client_secret: CLIENT_SECRET,
                grant_type: 'authorization_code',
                code: code,
                redirect_uri: redirectUri,
            }),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });

        const oauthData = await tokenResponse.json();
        if (!oauthData.access_token) {
            console.error("OAuth Token Error:", oauthData);
            return res.redirect('/');
        }

        const userResponse = await fetch('https://discord.com/api/users/@me', {
            headers: { authorization: `Bearer ${oauthData.access_token}` },
        });

        const userData = await userResponse.json();
        req.session.user = userData;
        req.session.loggedAccess = false;
        res.redirect('/');
    } catch (error) {
        console.error("Auth Callback Exception:", error);
        res.redirect('/');
    }
});

app.get('/logout', (req, res) => {
    const currentUser = req.session.user;
    req.session.destroy(() => {
        if (currentUser) {
            addLog('LOGOUT', `${currentUser.username} (${currentUser.id}) signed out`, 'AUTH');
        }
        res.redirect('/');
    });
});

function getLayout(title, activePage, content, user, access) {
    const botName = escapeHtml(client.user ? client.user.username : 'TOX Shield');
    const isReady = client.isReady();
    const status = isReady ? 'Online' : 'Offline';
    const userName = escapeHtml(user ? user.username : 'Staff');
    const roleLabel = escapeHtml(access ? access.roleName : REQUIRED_ROLE_NAME);
    const safeTitle = escapeHtml(title);

    const canActions = hasPerm(access, 'actions_view') ||
        hasPerm(access, 'member_lookup') ||
        hasPerm(access, 'punish_basic') ||
        hasPerm(access, 'ban_manage') ||
        hasPerm(access, 'roles_manage') ||
        hasPerm(access, 'nickname_manage') ||
        hasPerm(access, 'channels_manage') ||
        hasPerm(access, 'messages_send');
    const canSuspend = hasPerm(access, 'suspend_manage');
    const canLogs = hasPerm(access, 'logs_view');
    const canAlerts = hasPerm(access, 'alerts_view');
    const canRequests = hasPerm(access, 'requests_use');
    const isOwner = Boolean(access && access.isOwnerAdmin);
    const canProfiles = hasPerm(access, 'profiles_view');
    const canPermissions = hasPerm(access, 'permissions_manage');
    const canAttendance = hasPerm(access, 'attendance_use');

    return `
    <!DOCTYPE html>
    <html lang="en" dir="ltr">
    <head>
        <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${safeTitle} | ${botName}</title>
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
        <style>
            * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Inter', system-ui, -apple-system, sans-serif; }
            body {
                background:
                    radial-gradient(circle at 15% 0%, rgba(56, 189, 248, 0.08), transparent 35%),
                    radial-gradient(circle at 85% 100%, rgba(99, 102, 241, 0.08), transparent 40%),
                    #060913;
                color: #f1f5f9;
                display: flex;
                height: 100vh;
                overflow: hidden;
            }
            .sidebar-backdrop {
                display: none;
                position: fixed;
                inset: 0;
                background: rgba(2, 6, 23, 0.68);
                backdrop-filter: blur(4px);
                z-index: 990;
            }
            .sidebar-backdrop.show { display: block; }
            .sidebar {
                width: 268px;
                background: rgba(10, 16, 30, 0.96);
                border-right: 1px solid rgba(148, 163, 184, 0.12);
                display: flex;
                flex-direction: column;
                position: fixed;
                left: 0;
                top: 0;
                height: 100%;
                z-index: 1000;
                transition: left 0.25s ease;
                box-shadow: 8px 0 30px rgba(0, 0, 0, 0.35);
            }
            .sidebar-header {
                padding: 20px 22px;
                font-size: 19px;
                font-weight: 900;
                color: #f8fafc;
                border-bottom: 1px solid rgba(148, 163, 184, 0.12);
                display: flex;
                justify-content: space-between;
                align-items: center;
                letter-spacing: 0.3px;
            }
            .sidebar-header span b { color: #38bdf8; }
            .close-menu {
                background: rgba(239, 68, 68, 0.12);
                border: 1px solid rgba(239, 68, 68, 0.25);
                color: #f87171;
                width: 30px;
                height: 30px;
                border-radius: 8px;
                font-size: 14px;
                font-weight: 800;
                cursor: pointer;
                display: none;
            }
            .sidebar-menu { list-style: none; padding: 16px 12px; flex: 1; overflow-y: auto; }
            .sidebar-menu li {
                margin-bottom: 5px;
                border-radius: 10px;
                font-weight: 600;
                font-size: 13.5px;
                color: #94a3b8;
                transition: all 0.2s ease;
            }
            .sidebar-menu li a {
                color: inherit;
                text-decoration: none;
                display: block;
                padding: 11px 14px;
                border-radius: 10px;
                border-left: 3px solid transparent;
            }
            .sidebar-menu li:hover {
                background: rgba(56, 189, 248, 0.08);
                color: #e2e8f0;
            }
            .sidebar-menu li.active {
                background: linear-gradient(90deg, rgba(56, 189, 248, 0.16) 0%, rgba(56, 189, 248, 0.05) 100%);
                color: #38bdf8;
            }
            .sidebar-menu li.active a {
                border-left-color: #38bdf8;
            }

            .sidebar-info {
                padding: 15px 18px;
                border-top: 1px solid rgba(148, 163, 184, 0.12);
                background: rgba(6, 10, 20, 0.9);
                font-size: 12px;
                color: #94a3b8;
            }
            .sidebar-info p { margin-bottom: 7px; display: flex; justify-content: space-between; align-items: center; }
            .sidebar-info p:last-child { margin-bottom: 0; }
            .sidebar-info span { color: #e2e8f0; font-weight: 700; }

            .main-content {
                flex: 1;
                margin-left: 268px;
                display: flex;
                flex-direction: column;
                height: 100vh;
                overflow-y: auto;
                width: calc(100% - 268px);
            }
            .topbar {
                background: rgba(10, 16, 30, 0.85);
                backdrop-filter: blur(12px);
                padding: 14px 26px;
                display: flex;
                justify-content: space-between;
                align-items: center;
                border-bottom: 1px solid rgba(148, 163, 184, 0.12);
                position: sticky;
                top: 0;
                z-index: 900;
            }
            .menu-toggle {
                background: rgba(30, 41, 59, 0.8);
                border: 1px solid rgba(148, 163, 184, 0.2);
                color: #e2e8f0;
                padding: 5px 12px;
                border-radius: 9px;
                font-size: 16px;
                font-weight: 800;
                cursor: pointer;
                display: none;
            }
            .status-pill {
                font-size: 12px;
                font-weight: 700;
                padding: 5px 14px;
                border-radius: 999px;
                display: inline-flex;
                align-items: center;
                gap: 7px;
                background: ${isReady ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)'};
                border: 1px solid ${isReady ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'};
                color: ${isReady ? '#34d399' : '#f87171'};
            }
            .status-dot {
                width: 8px;
                height: 8px;
                border-radius: 50%;
                background: ${isReady ? '#34d399' : '#f87171'};
            }
            .container { padding: 26px; max-width: 1200px; margin: 0 auto; width: 100%; }

            .box {
                background: rgba(12, 18, 34, 0.9);
                border: 1px solid rgba(148, 163, 184, 0.13);
                padding: 22px;
                border-radius: 16px;
                margin-bottom: 18px;
                box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
            }
            .box h2 {
                font-size: 15.5px;
                font-weight: 800;
                margin-bottom: 15px;
                color: #f8fafc;
                border-bottom: 1px solid rgba(148, 163, 184, 0.12);
                padding-bottom: 10px;
                display: flex;
                align-items: center;
                gap: 8px;
            }
            .box h2::before {
                content: '';
                width: 4px;
                height: 16px;
                border-radius: 4px;
                background: #38bdf8;
                display: inline-block;
            }
            .stats-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin-bottom: 22px; }
            .stat-card {
                background: rgba(7, 11, 22, 0.85);
                border: 1px solid rgba(148, 163, 184, 0.12);
                padding: 20px 16px;
                border-radius: 14px;
                text-align: center;
            }
            .stat-card .label { color: #94a3b8; font-size: 12px; font-weight: 700; margin-bottom: 6px; }
            .stat-card .value { color: #38bdf8; font-size: 26px; font-weight: 900; }

            input, select, textarea {
                width: 100%;
                padding: 11px 14px;
                margin-bottom: 11px;
                background: rgba(7, 11, 22, 0.92);
                border: 1px solid rgba(148, 163, 184, 0.18);
                color: #f8fafc;
                border-radius: 10px;
                font-size: 13px;
                outline: none;
                transition: border-color 0.2s ease, box-shadow 0.2s ease;
            }
            input:focus, select:focus, textarea:focus {
                border-color: #38bdf8;
                box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.12);
            }
            textarea { resize: vertical; height: 86px; }
            .btn-group { display: flex; gap: 8px; flex-wrap: wrap; }
            button.action-btn {
                flex: 1;
                padding: 11px 14px;
                border: none;
                border-radius: 10px;
                font-weight: 700;
                cursor: pointer;
                color: #fff;
                font-size: 13px;
                transition: filter 0.2s ease, transform 0.15s ease;
                min-width: 90px;
            }
            button.action-btn:hover { filter: brightness(1.08); transform: translateY(-1px); }
            .btn-ban { background: linear-gradient(135deg, #ef4444, #dc2626); }
            .btn-kick { background: linear-gradient(135deg, #f59e0b, #d97706); }
            .btn-timeout { background: linear-gradient(135deg, #8b5cf6, #7c3aed); }
            .btn-green { background: linear-gradient(135deg, #10b981, #059669); }
            .btn-blue { background: linear-gradient(135deg, #0ea5e9, #0284c7); }
            .btn-gray { background: linear-gradient(135deg, #475569, #334155); }

            .log-list {
                list-style: none;
                overflow-y: auto;
                max-height: 260px;
                background: rgba(7, 11, 22, 0.9);
                padding: 10px 12px;
                border-radius: 12px;
                border: 1px solid rgba(148, 163, 184, 0.12);
            }
            .log-list li {
                padding: 9px 8px;
                border-bottom: 1px solid rgba(148, 163, 184, 0.08);
                font-size: 12px;
                color: #cbd5e1;
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 10px;
            }
            .log-list li:last-child { border-bottom: none; }
            .log-list .time {
                color: #94a3b8;
                font-size: 11px;
                background: rgba(30, 41, 59, 0.8);
                padding: 3px 8px;
                border-radius: 6px;
                white-space: nowrap;
            }
            .member-card {
                background: rgba(7, 11, 22, 0.9);
                border: 1px solid rgba(148, 163, 184, 0.16);
                padding: 13px 15px;
                border-radius: 11px;
                margin-top: 10px;
                font-size: 12.5px;
                line-height: 1.85;
                color: #cbd5e1;
                display: none;
            }
            .perm-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(225px, 1fr)); gap: 9px; margin-bottom: 15px; }
            .perm-item {
                display: flex;
                align-items: center;
                gap: 9px;
                background: rgba(7, 11, 22, 0.88);
                border: 1px solid rgba(148, 163, 184, 0.14);
                padding: 10px 12px;
                border-radius: 10px;
                font-size: 12.5px;
                color: #e2e8f0;
                cursor: pointer;
                transition: border-color 0.2s ease;
            }
            .perm-item:hover { border-color: rgba(56, 189, 248, 0.45); }
            .perm-item input[type="checkbox"] { width: auto; margin: 0; cursor: pointer; accent-color: #38bdf8; }
            .perm-tags-wrap { display: flex; flex-wrap: wrap; gap: 6px; }
            .perm-tag {
                display: inline-block;
                padding: 3px 9px;
                border-radius: 7px;
                font-size: 11px;
                font-weight: 700;
                background: rgba(56, 189, 248, 0.1);
                border: 1px solid rgba(56, 189, 248, 0.22);
                color: #7dd3fc;
                white-space: nowrap;
            }
            .table-wrap { overflow-x: auto; border-radius: 12px; border: 1px solid rgba(148, 163, 184, 0.12); }
            .data-table { width: 100%; min-width: 620px; border-collapse: collapse; font-size: 12.5px; }
            .data-table th, .data-table td {
                padding: 12px 14px;
                border-bottom: 1px solid rgba(148, 163, 184, 0.1);
                text-align: left;
                color: #cbd5e1;
                vertical-align: middle;
            }
            .data-table th { color: #38bdf8; font-weight: 800; background: rgba(7, 11, 22, 0.95); white-space: nowrap; }
            .data-table tr:last-child td { border-bottom: none; }
            .alert-card {
                background: rgba(7, 11, 22, 0.9);
                border: 1px solid rgba(148, 163, 184, 0.14);
                border-left: 4px solid #ef4444;
                padding: 15px 17px;
                border-radius: 12px;
                margin-bottom: 12px;
            }
            .req-card {
                background: rgba(7, 11, 22, 0.9);
                border: 1px solid rgba(148, 163, 184, 0.14);
                padding: 15px 17px;
                border-radius: 12px;
                margin-bottom: 12px;
            }
            .profile-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
            .profile-card {
                background: rgba(7, 11, 22, 0.9);
                border: 1px solid rgba(148, 163, 184, 0.14);
                padding: 18px;
                border-radius: 14px;
            }
            .profile-head { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; padding-bottom: 10px; border-bottom: 1px solid rgba(148, 163, 184, 0.1); }
            .profile-avatar { width: 52px; height: 52px; border-radius: 50%; object-fit: cover; background: #132038; border: 1px solid #223557; display: flex; align-items: center; justify-content: center; font-weight: 800; color: #38bdf8; }
            .mini-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 12px 0; }
            .mini-stat { background: rgba(12, 18, 34, 0.95); border: 1px solid rgba(148, 163, 184, 0.12); padding: 9px; border-radius: 10px; text-align: center; }
            .mini-stat .num { color: #38bdf8; font-weight: 900; font-size: 15px; }
            .mini-stat .txt { color: #94a3b8; font-size: 11px; }
            .badge-status { display: inline-block; padding: 3px 10px; border-radius: 7px; font-size: 11px; font-weight: 700; background: #132038; color: #38bdf8; }

            @media(max-width: 900px) {
                .sidebar { left: -268px; }
                .sidebar.open { left: 0; }
                .main-content { margin-left: 0; width: 100%; }
                .menu-toggle { display: inline-block; }
                .close-menu { display: inline-flex; align-items: center; justify-content: center; }
                .stats-grid { grid-template-columns: 1fr; }
                .container { padding: 14px; }
                .topbar { padding: 12px 16px; }
                .box { padding: 16px; border-radius: 14px; }
            }
        </style>
    </head>
    <body>
        <div class="sidebar-backdrop" id="sidebarBackdrop" onclick="toggleSidebar()"></div>
        <div class="sidebar" id="sidebar">
            <div class="sidebar-header">
                <span><b>TOX</b> Panel</span>
                <button class="close-menu" onclick="toggleSidebar()">X</button>
            </div>
            <ul class="sidebar-menu">
                <li class="${activePage === 'home' ? 'active' : ''}"><a href="/">Home</a></li>
                ${canActions ? `<li class="${activePage === 'actions' ? 'active' : ''}"><a href="/actions">Moderation & Actions</a></li>` : ''}
                ${canSuspend ? `<li class="${activePage === 'suspend' ? 'active' : ''}"><a href="/suspend">Service Suspension</a></li>` : ''}
                ${canAlerts ? `<li class="${activePage === 'alerts' ? 'active' : ''}"><a href="/alerts">Security Alerts</a></li>` : ''}
                ${canRequests ? `<li class="${activePage === 'requests' ? 'active' : ''}"><a href="/requests">Submit Request</a></li>` : ''}
                ${isOwner ? `<li class="${activePage === 'requests-log' ? 'active' : ''}"><a href="/requests-log">Requests Log</a></li>` : ''}
                ${canProfiles ? `<li class="${activePage === 'profiles' ? 'active' : ''}"><a href="/profiles">Staff Profiles</a></li>` : ''}
                ${canAttendance ? `<li class="${activePage === 'attendance' ? 'active' : ''}"><a href="/attendance">Shift Check-In</a></li>` : ''}
                ${isOwner ? `<li class="${activePage === 'attendance-log' ? 'active' : ''}"><a href="/attendance-log">Attendance Log</a></li>` : ''}
                ${canLogs ? `<li class="${activePage === 'logs' ? 'active' : ''}"><a href="/logs">Live Logs</a></li>` : ''}
                ${canPermissions ? `<li class="${activePage === 'permissions' ? 'active' : ''}"><a href="/permissions">Permissions</a></li>` : ''}
                <li style="margin-top: 22px; background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.18); text-align: center;"><a href="/logout" style="color: #f87171;">Sign Out</a></li>
            </ul>
            <div class="sidebar-info">
                <p>Bot: <span>${botName}</span></p>
                <p>Staff: <span>${userName}</span></p>
                <p>Access: <span>${roleLabel}</span></p>
            </div>
        </div>
        <main class="main-content">
            <header class="topbar">
                <button class="menu-toggle" onclick="toggleSidebar()">=</button>
                <div style="font-weight: 800; color: #f8fafc; font-size: 14px;">${safeTitle}</div>
                <div class="status-pill"><span class="status-dot"></span>${status}</div>
            </header>
            <div class="container">${content}</div>
        </main>
        <script>
            function toggleSidebar() {
                document.getElementById('sidebar').classList.toggle('open');
                document.getElementById('sidebarBackdrop').classList.toggle('show');
            }
        </script>
    </body>
    </html>`;
}

app.get('/', checkAuth, async (req, res) => {
    let memberCount = 0;
    let roleCount = 0;
    let staffCount = 0;

    try {
        if (GUILD_ID) {
            const guild = await client.guilds.fetch(GUILD_ID);
            await guild.members.fetch().catch(() => {});
            memberCount = guild.memberCount || guild.members.cache.size || 0;
            roleCount = guild.roles.cache.size || 0;
            staffCount = guild.members.cache.filter(m =>
                !m.user.bot && m.roles.cache.some(r =>
                    r.id === REQUIRED_ROLE_ID ||
                    ['admin', 'moderator', 'staff', 'management'].some(k => r.name.toLowerCase().includes(k))
                )
            ).size;
        }
    } catch (e) {}

    const content = `
        <div class="box" style="text-align: center; padding: 40px 24px; background: linear-gradient(155deg, rgba(14, 23, 44, 0.96) 0%, rgba(8, 13, 26, 0.96) 100%); margin-top: 6px;">
            <div style="display:inline-block;padding:4px 14px;border-radius:999px;background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.25);color:#38bdf8;font-size:12px;font-weight:700;margin-bottom:14px;">Central Control Dashboard</div>
            <div style="color: #f8fafc; font-size: 24px; font-weight: 900; margin-bottom: 8px;">Welcome to the Staff Control Panel</div>
            <p style="color: #94a3b8; font-size: 14px; margin-bottom: 26px; line-height: 1.7;">Developed by <strong style="color:#e2e8f0;">Mohammed Al-Shammari</strong></p>
            <div class="stats-grid">
                <div class="stat-card">
                    <div class="label">Total Members</div>
                    <div class="value">${memberCount}</div>
                </div>
                <div class="stat-card">
                    <div class="label">Total Roles</div>
                    <div class="value">${roleCount}</div>
                </div>
                <div class="stat-card">
                    <div class="label">Staff Members</div>
                    <div class="value">${staffCount}</div>
                </div>
            </div>
            <a href="https://discord.gg/BfwgJXUsQR" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #5865F2, #4752C4); color: #fff; padding: 12px 26px; border-radius: 11px; text-decoration: none; font-weight: 800; font-size: 13.5px; box-shadow: 0 10px 24px rgba(88, 101, 242, 0.3);">Support & Reports Discord</a>
        </div>
    `;
    res.send(getLayout('Home', 'home', content, req.session.user, req.access));
});

app.get('/actions', checkAuth, async (req, res) => {
    const acc = req.access;
    const canLookup = hasPerm(acc, 'member_lookup');
    const canPunishBasic = hasPerm(acc, 'punish_basic');
    const canBan = hasPerm(acc, 'ban_manage');
    const canRoles = hasPerm(acc, 'roles_manage');
    const canNick = hasPerm(acc, 'nickname_manage');
    const canChannels = hasPerm(acc, 'channels_manage');
    const canMessages = hasPerm(acc, 'messages_send');
    const canLogs = hasPerm(acc, 'logs_view');

    const allowAnyAction = acc.isOwnerAdmin ||
        hasPerm(acc, 'actions_view') ||
        canLookup || canPunishBasic || canBan || canRoles || canNick || canChannels || canMessages;

    if (!allowAnyAction) {
        return requirePerm('actions_view', false)(req, res, () => {});
    }

    let roleOptionsHtml = '<option value="">No roles available</option>';
    let allChannelOptionsHtml = '<option value="">No channels available</option>';
    let textChannelOptionsHtml = '<option value="">No text channels available</option>';

    try {
        if (GUILD_ID) {
            const guild = await client.guilds.fetch(GUILD_ID);
            await guild.roles.fetch().catch(() => {});
            await guild.channels.fetch().catch(() => {});

            const roles = guild.roles.cache
                .filter(r => r.id !== guild.id && !r.managed)
                .sort((a, b) => b.position - a.position);
            if (roles.size) {
                roleOptionsHtml = roles.map(r => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>`).join('');
            }

            const allChannels = guild.channels.cache
                .filter(c => c.isTextBased() || c.type === ChannelType.GuildVoice)
                .sort((a, b) => (a.rawPosition || 0) - (b.rawPosition || 0));
            if (allChannels.size) {
                allChannelOptionsHtml = allChannels.map(c => {
                    const prefix = c.type === ChannelType.GuildVoice ? '[Voice] ' : '#';
                    return `<option value="${escapeHtml(c.id)}">${prefix}${escapeHtml(c.name)}</option>`;
                }).join('');
            }

            const textChannels = guild.channels.cache
                .filter(c => c.isTextBased())
                .sort((a, b) => (a.rawPosition || 0) - (b.rawPosition || 0));
            if (textChannels.size) {
                textChannelOptionsHtml = textChannels.map(c => `<option value="${escapeHtml(c.id)}">#${escapeHtml(c.name)}</option>`).join('');
            }
        }
    } catch (e) {}

    const renderLogs = (cat) => {
        const filtered = liveLogs.filter(l => l.category === cat);
        if (filtered.length === 0) return '<li style="color:#64748b;text-align:center;padding:12px;">No logs recorded yet.</li>';
        return filtered.map(l => `<li><span><strong>[${escapeHtml(l.type)}]</strong> ${escapeHtml(l.message)}</span> <span class="time">${escapeHtml(l.time)}</span></li>`).join('');
    };

    const lookupSection = canLookup ? `
        <div class="box" style="margin-bottom: 18px;">
            <h2>Member Lookup</h2>
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                <input type="text" id="lookupUserId" placeholder="Enter Discord User ID..." style="flex: 1; margin-bottom: 0; min-width: 200px;">
                <button class="action-btn btn-blue" onclick="lookupMember()" style="flex: 0 0 140px;">Check Member</button>
            </div>
            <div id="memberInfoBox" class="member-card"></div>
        </div>
    ` : '';

    const quickPunishSection = (canPunishBasic || canBan) ? `
        <div class="box" style="margin-bottom: 0;">
            <h2>Quick Moderation</h2>
            <input type="text" id="targetId" placeholder="Member User ID...">
            <input type="text" id="reason" placeholder="Reason...">
            ${canPunishBasic ? `
                <select id="timeoutDuration">
                    <option value="5">Timeout: 5 Minutes</option>
                    <option value="10" selected>Timeout: 10 Minutes</option>
                    <option value="60">Timeout: 1 Hour</option>
                    <option value="1440">Timeout: 24 Hours</option>
                </select>
            ` : ''}
            <div class="btn-group">
                ${canBan ? `<button class="action-btn btn-ban" onclick="executeAction('ban')">Ban</button>` : ''}
                ${canPunishBasic ? `
                    <button class="action-btn btn-kick" onclick="executeAction('kick')">Kick</button>
                    <button class="action-btn btn-timeout" onclick="executeAction('timeout')">Timeout</button>
                    <button class="action-btn btn-gray" onclick="executeAction('untimeout')">Remove Timeout</button>
                ` : ''}
            </div>
        </div>
    ` : '';

    const rolesAndUnbanSection = (canRoles || canBan) ? `
        <div class="box" style="margin-bottom: 0;">
            <h2>${canRoles && canBan ? 'Roles & Unban' : (canRoles ? 'Manage Member Roles' : 'Ban Lookup & Unban')}</h2>
            ${canRoles ? `
                <input type="text" id="roleUserId" placeholder="Member User ID...">
                <select id="roleId">${roleOptionsHtml}</select>
                <div class="btn-group" style="margin-bottom: 12px;">
                    <button class="action-btn btn-green" onclick="manageRole('add')">Add Role</button>
                    <button class="action-btn btn-ban" onclick="manageRole('remove')">Remove Role</button>
                </div>
            ` : ''}
            ${canBan ? `
                <input type="text" id="unbanUserId" placeholder="User ID to check ban or unban...">
                <div class="btn-group">
                    <button class="action-btn btn-gray" onclick="checkBan()">Check Ban</button>
                    <button class="action-btn btn-blue" onclick="unbanUser()">Unban</button>
                </div>
                <div id="banInfoBox" class="member-card"></div>
            ` : ''}
        </div>
    ` : '';

    const nickSection = canNick ? `
        <div class="box" style="margin-bottom: 0;">
            <h2>Change Member Nickname</h2>
            <input type="text" id="nickUserId" placeholder="Member User ID...">
            <input type="text" id="nickValue" placeholder="New nickname (leave blank to reset)...">
            <button class="action-btn btn-blue" onclick="updateNickname()" style="width: 100%;">Update Nickname</button>
        </div>
    ` : '';

    const channelsSection = canChannels ? `
        <div class="box" style="margin-bottom: 0;">
            <h2>Channel Management</h2>
            <select id="channelId">${allChannelOptionsHtml}</select>
            <div class="btn-group" style="margin-bottom: 12px;">
                <button class="action-btn btn-ban" onclick="lockChannel('lock')">Lock Channel</button>
                <button class="action-btn btn-green" onclick="lockChannel('unlock')">Unlock Channel</button>
            </div>
            <input type="text" id="newChannelName" placeholder="New channel name...">
            <select id="newChannelType">
                <option value="text">Text Channel</option>
                <option value="voice">Voice Channel</option>
            </select>
            <button class="action-btn btn-blue" onclick="createChannel()" style="width: 100%;">Create Channel</button>
        </div>
    ` : '';

    const messagesSection = canMessages ? `
        <div class="box" style="margin-bottom: 18px;">
            <h2>Send Message to Channel</h2>
            <select id="msgChannelId">${textChannelOptionsHtml}</select>
            <textarea id="channelMsgContent" placeholder="Write the message to send to the channel..."></textarea>
            <button class="action-btn btn-blue" onclick="sendChannelMessage()" style="width: 100%;">Send to Channel</button>
        </div>

        <div class="box" style="margin-bottom: 18px;">
            <h2>Send Direct Message (DM)</h2>
            <input type="text" id="dmUserId" placeholder="Member User ID...">
            <textarea id="dmMsg" placeholder="Write your direct message..."></textarea>
            <button class="action-btn btn-blue" onclick="sendDirectMessage()" style="width: 100%;">Send DM</button>
        </div>

        <div class="box" style="margin-bottom: 18px;">
            <h2>Server-Wide Broadcast (DM)</h2>
            <textarea id="broadcastMsg" placeholder="Write your announcement message..."></textarea>
            <button class="action-btn btn-green" onclick="sendBroadcast()" style="width: 100%;">Send to All Members</button>
        </div>
    ` : '';

    const logsSection = canLogs ? `
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px;">
            <div class="box" style="margin-bottom: 0;"><h2>Role Logs</h2><ul class="log-list">${renderLogs('ROLES')}</ul></div>
            <div class="box" style="margin-bottom: 0;"><h2>Action Logs</h2><ul class="log-list">${renderLogs('ACTIONS')}</ul></div>
        </div>
    ` : '';

    const content = `
        ${lookupSection}
        ${(quickPunishSection || rolesAndUnbanSection) ? `<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; margin-bottom: 18px;">${quickPunishSection}${rolesAndUnbanSection}</div>` : ''}
        ${(nickSection || channelsSection) ? `<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; margin-bottom: 18px;">${nickSection}${channelsSection}</div>` : ''}
        ${messagesSection}
        ${logsSection}

        <script>
            function esc(str) {
                return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            }

            function lookupMember() {
                const userId = document.getElementById('lookupUserId').value.trim();
                const box = document.getElementById('memberInfoBox');
                if (!userId) return alert('Please enter a User ID');
                box.style.display = 'block';
                box.innerHTML = 'Searching...';

                fetch('/api/member/' + encodeURIComponent(userId))
                    .then(res => res.json().then(d => ({ ok: res.ok, data: d })))
                    .then(({ ok, data }) => {
                        if (!ok) {
                            box.innerHTML = '<span style="color:#f87171;">' + esc(data.message) + '</span>';
                            return;
                        }
                        box.innerHTML =
                            '<p><strong>Username:</strong> ' + esc(data.tag) + ' (' + esc(data.id) + ')</p>' +
                            '<p><strong>Nickname:</strong> ' + esc(data.nickname) + '</p>' +
                            '<p><strong>Joined Server:</strong> ' + esc(data.joinedAt) + '</p>' +
                            '<p><strong>Roles:</strong> ' + (data.roles.length ? data.roles.map(esc).join(', ') : 'No roles') + '</p>';
                    })
                    .catch(() => {
                        box.innerHTML = '<span style="color:#f87171;">Failed to fetch member details.</span>';
                    });
            }

            function executeAction(type) {
                const userId = document.getElementById('targetId').value.trim();
                const reason = document.getElementById('reason').value.trim() || 'No reason provided';
                const durEl = document.getElementById('timeoutDuration');
                const minutes = durEl ? (parseInt(durEl.value, 10) || 10) : 10;
                if (!userId) return alert('Please enter a User ID');
                if (confirm('Confirm action?')) {
                    fetch('/api/action', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ type, userId, reason, minutes })
                    }).then(res => res.json()).then(d => { alert(d.message); location.reload(); });
                }
            }

            function manageRole(action) {
                const userId = document.getElementById('roleUserId').value.trim();
                const roleId = document.getElementById('roleId').value;
                if (!userId || !roleId) return alert('Enter the User ID and select a role');
                fetch('/api/role', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action, userId, roleId })
                }).then(res => res.json()).then(d => { alert(d.message); location.reload(); });
            }

            function checkBan() {
                const userId = document.getElementById('unbanUserId').value.trim();
                const box = document.getElementById('banInfoBox');
                if (!userId) return alert('Please enter a User ID');
                box.style.display = 'block';
                box.innerHTML = 'Checking ban status...';

                fetch('/api/ban/' + encodeURIComponent(userId))
                    .then(res => res.json().then(d => ({ ok: res.ok, data: d })))
                    .then(({ ok, data }) => {
                        if (!ok) {
                            box.innerHTML = '<span style="color:#f87171;">' + esc(data.message) + '</span>';
                            return;
                        }
                        box.innerHTML =
                            '<p><strong>Status:</strong> Banned (' + esc(data.tag) + ')</p>' +
                            '<p><strong>Ban Reason:</strong> ' + esc(data.reason) + '</p>';
                    })
                    .catch(() => {
                        box.innerHTML = '<span style="color:#f87171;">Failed to check ban status.</span>';
                    });
            }

            function unbanUser() {
                const userId = document.getElementById('unbanUserId').value.trim();
                if (!userId) return alert('Please enter a User ID');
                if (confirm('Confirm unbanning this member?')) {
                    fetch('/api/unban', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ userId })
                    }).then(res => res.json()).then(d => { alert(d.message); location.reload(); });
                }
            }

            function updateNickname() {
                const userId = document.getElementById('nickUserId').value.trim();
                const nickname = document.getElementById('nickValue').value.trim();
                if (!userId) return alert('Please enter a User ID');
                fetch('/api/nickname', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ userId, nickname })
                }).then(res => res.json()).then(d => { alert(d.message); location.reload(); });
            }

            function lockChannel(mode) {
                const channelId = document.getElementById('channelId').value;
                if (!channelId) return alert('Please select a channel');
                fetch('/api/channel/lock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ channelId, mode })
                }).then(res => res.json()).then(d => { alert(d.message); location.reload(); });
            }

            function createChannel() {
                const name = document.getElementById('newChannelName').value.trim();
                const type = document.getElementById('newChannelType').value;
                if (!name) return alert('Please enter a channel name');
                fetch('/api/channel/create', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name, type })
                })
                .then(res => res.json().then(d => ({ ok: res.ok, data: d })))
                .then(({ ok, data }) => {
                    alert(data.message);
                    if (ok) document.getElementById('newChannelName').value = '';
                    location.reload();
                });
            }

            function sendChannelMessage() {
                const channelId = document.getElementById('msgChannelId').value;
                const message = document.getElementById('channelMsgContent').value.trim();
                if (!channelId || !message) return alert('Select a channel and enter a message');
                fetch('/api/channel/message', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ channelId, message })
                })
                .then(res => res.json().then(d => ({ ok: res.ok, data: d })))
                .then(({ ok, data }) => {
                    alert(data.message);
                    if (ok) document.getElementById('channelMsgContent').value = '';
                    location.reload();
                });
            }

            function sendDirectMessage() {
                const userId = document.getElementById('dmUserId').value.trim();
                const message = document.getElementById('dmMsg').value.trim();
                if (!userId || !message) return alert('Enter a User ID and write a message');
                fetch('/api/dm', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ userId, message })
                })
                .then(res => res.json().then(d => ({ ok: res.ok, data: d })))
                .then(({ ok, data }) => {
                    alert(data.message);
                    if (ok) document.getElementById('dmMsg').value = '';
                    location.reload();
                });
            }

            function sendBroadcast() {
                const message = document.getElementById('broadcastMsg').value.trim();
                if (!message) return alert('Write a message first');
                if (confirm('Send this message to all server members?')) {
                    fetch('/api/broadcast', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ message })
                    }).then(res => res.json()).then(d => { alert(d.message); document.getElementById('broadcastMsg').value = ''; });
                }
            }
        </script>
    `;
    res.send(getLayout('Moderation & Actions', 'actions', content, req.session.user, req.access));
});

app.get('/suspend', checkAuth, requirePerm('suspend_manage', false), (req, res) => {
    const content = `
        <div class="box" style="max-width: 600px; margin: 12px auto;">
            <h2>Service Suspension System</h2>
            <p style="color: #94a3b8; font-size: 13px; margin-bottom: 16px; line-height: 1.7;">Strip all roles from a member and assign the suspended role with an automatic DM notice, or restore their service access.</p>
            <input type="text" id="suspendUserId" placeholder="Enter Member User ID...">
            <input type="text" id="suspendReason" placeholder="Reason for suspension or restoration...">
            <div class="btn-group">
                <button class="action-btn btn-ban" onclick="suspendUser('suspend')" style="padding: 12px;">Suspend Member</button>
                <button class="action-btn btn-green" onclick="suspendUser('unsuspend')" style="padding: 12px;">Unsuspend Member</button>
            </div>
        </div>

        <script>
            function suspendUser(mode) {
                const userId = document.getElementById('suspendUserId').value.trim();
                const reason = document.getElementById('suspendReason').value.trim() || 'No reason provided';
                if (!userId) return alert('Please enter a User ID');
                const confirmText = mode === 'suspend'
                    ? 'Are you sure you want to suspend this member and strip all their roles?'
                    : 'Are you sure you want to restore services for this member?';
                if (confirm(confirmText)) {
                    fetch('/api/suspend', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ userId, reason, mode })
                    }).then(res => res.json()).then(d => { alert(d.message); location.reload(); });
                }
            }
        </script>
    `;
    res.send(getLayout('Service Suspension', 'suspend', content, req.session.user, req.access));
});

app.get('/alerts', checkAuth, requirePerm('alerts_view', false), (req, res) => {
    const canManageAlertAccess = hasPerm(req.access, 'alerts_access_manage');

    const cardsHtml = securityAlerts.length
        ? securityAlerts.map(a => {
            const canSuspendAccess = canManageAlertAccess && a.executorId && userRoleAssignments[a.executorId];
            const suspendBtn = canSuspendAccess
                ? (a.suspendedAccess
                    ? `<button class="action-btn btn-green" style="flex:0 0 auto;padding:7px 14px;font-size:12px;" onclick="toggleAlertAccess('${escapeHtml(a.id)}', 'restore')">Restore Panel Access</button>`
                    : `<button class="action-btn btn-ban" style="flex:0 0 auto;padding:7px 14px;font-size:12px;" onclick="toggleAlertAccess('${escapeHtml(a.id)}', 'suspend')">Suspend Staff Panel Access</button>`)
                : '';

            return `
                <div class="alert-card">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:6px;">
                        <strong style="color:#f87171;font-size:14px;">${escapeHtml(a.title)}</strong>
                        <span class="badge-status">${escapeHtml(a.time)}</span>
                    </div>
                    <p style="color:#cbd5e1;font-size:12px;margin-bottom:10px;">${escapeHtml(a.description)}</p>
                    <div style="font-size:12px;color:#94a3b8;line-height:1.8;margin-bottom:10px;">
                        <div><strong>Event Details:</strong></div>
                        <div>Actor: <span style="color:#e2e8f0;">${escapeHtml(a.executorName)}</span></div>
                        <div>Event: <span style="color:#e2e8f0;">${escapeHtml(a.eventName)}</span></div>
                        <div>Target: <span style="color:#e2e8f0;">${escapeHtml(a.targetLabel)}</span></div>
                        <div>Time: <span style="color:#e2e8f0;">${escapeHtml(a.fullTime)}</span></div>
                    </div>
                    ${suspendBtn ? `<div class="btn-group">${suspendBtn}</div>` : ''}
                </div>
            `;
        }).join('')
        : '<p style="color:#64748b;text-align:center;padding:18px;font-size:13px;">No security alerts recorded.</p>';

    const content = `
        <div class="box">
            <h2>Automatic Security Alert Center</h2>
            <p style="color:#94a3b8;font-size:12px;margin-bottom:14px;line-height:1.7;">Monitors mass channel deletions, Management or critical role modifications, ban spikes, and bot disconnects, forwarding alerts to the configured Discord channel.</p>
            <div style="margin-bottom:14px;">
                <button class="action-btn btn-blue" onclick="testAlert()" style="max-width:220px;">Send Test Alert</button>
            </div>
            <div>${cardsHtml}</div>
        </div>
        <script>
            function testAlert() {
                fetch('/api/alerts/test', { method: 'POST' })
                    .then(res => res.json())
                    .then(d => { alert(d.message); location.reload(); });
            }

            function toggleAlertAccess(alertId, mode) {
                const msg = mode === 'suspend'
                    ? 'Temporarily suspend panel access for the actor of this event?'
                    : 'Restore previous panel access for this account?';
                if (!confirm(msg)) return;
                fetch('/api/alerts/access', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ alertId, mode })
                }).then(res => res.json()).then(d => { alert(d.message); location.reload(); });
            }
        </script>
    `;
    res.send(getLayout('Security Alerts', 'alerts', content, req.session.user, req.access));
});

app.get('/requests', checkAuth, requirePerm('requests_use', false), (req, res) => {
    const requestTypes = [
        'Promotion Request',
        'Leave of Absence',
        'Role Addition Request',
        'Department Transfer',
        'Permission Removal Request',
        'Compensation / Reward Request',
        'Management Meeting Request'
    ];

    const typeOptions = requestTypes.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');

    const content = `
        <div class="box" style="max-width: 680px; margin: 12px auto;">
            <h2>Submit Internal Request</h2>
            <p style="color:#94a3b8;font-size:12.5px;margin-bottom:14px;line-height:1.7;">Select a request type and provide full details. Your submission will go directly to the Management requests log.</p>
            <select id="reqType">${typeOptions}</select>
            <textarea id="reqDetails" placeholder="Write the request details and reason here..." style="height: 120px;"></textarea>
            <button class="action-btn btn-blue" onclick="submitInternalRequest()" style="width:100%;">Submit Request</button>
            <div id="reqResultBox" class="member-card"></div>
        </div>

        <script>
            function submitInternalRequest() {
                const type = document.getElementById('reqType').value;
                const details = document.getElementById('reqDetails').value.trim();
                const resultBox = document.getElementById('reqResultBox');
                if (!details) return alert('Please write the request details');
                fetch('/api/requests/create', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ type, details })
                })
                .then(res => res.json().then(d => ({ ok: res.ok, data: d })))
                .then(({ ok, data }) => {
                    resultBox.style.display = 'block';
                    resultBox.innerHTML = '<span style="color:' + (ok ? '#34d399' : '#f87171') + ';">' + data.message + '</span>';
                    if (ok) {
                        document.getElementById('reqDetails').value = '';
                    }
                });
            }
        </script>
    `;
    res.send(getLayout('Submit Request', 'requests', content, req.session.user, req.access));
});

app.get('/requests-log', checkAuth, (req, res) => {
    if (!req.access || !req.access.isOwnerAdmin) {
        return res.status(403).send(`
            <html lang="en" dir="ltr">
            <head><meta charset="UTF-8"><title>Restricted</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@600;700&display=swap" rel="stylesheet"></head>
            <body style="background:#060913;color:#f8fafc;font-family:'Inter',sans-serif;text-align:center;padding-top:100px;">
                <h1 style="color:#f87171;">Management Only</h1>
                <p style="color:#94a3b8;margin-top:10px;">The Requests Log is restricted to (${escapeHtml(REQUIRED_ROLE_NAME)}) role holders.</p>
                <a href="/" style="display:inline-block;margin-top:20px;padding:10px 22px;background:#38bdf8;color:#060913;text-decoration:none;border-radius:10px;font-weight:700;">Back to Home</a>
            </body>
            </html>
        `);
    }

    const totalCount = requestsStore.items.length;
    const pendingCount = requestsStore.items.filter(r => r.status === 'Pending').length;
    const approvedCount = requestsStore.items.filter(r => r.status === 'Approved').length;
    const rejectedCount = requestsStore.items.filter(r => r.status === 'Rejected').length;

    const cardsHtml = requestsStore.items.length
        ? requestsStore.items.map(r => {
            const statusColor = r.status === 'Approved' ? '#34d399' : (r.status === 'Rejected' ? '#f87171' : '#38bdf8');
            const reviewControls = r.status === 'Pending'
                ? `
                    <div style="margin-top:10px;padding-top:10px;border-top:1px solid rgba(148,163,184,0.12);">
                        <input type="text" id="note-${escapeHtml(r.id)}" placeholder="Admin note (optional)..." style="margin-bottom:8px;">
                        <div class="btn-group">
                            <button class="action-btn btn-green" onclick="reviewRequest('${escapeHtml(r.id)}', 'Approved')">Approve</button>
                            <button class="action-btn btn-ban" onclick="reviewRequest('${escapeHtml(r.id)}', 'Rejected')">Reject</button>
                        </div>
                    </div>
                `
                : `
                    <div style="margin-top:8px;font-size:12px;color:#94a3b8;">
                        <div><strong>Reviewed By:</strong> ${escapeHtml(r.reviewedBy || 'Not reviewed yet')}</div>
                        <div><strong>Admin Note:</strong> ${escapeHtml(r.adminNote || 'None')}</div>
                    </div>
                `;

            return `
                <div class="req-card" data-status="${escapeHtml(r.status)}" data-search="${escapeHtml((r.type + ' ' + r.requesterName + ' ' + r.requesterId + ' ' + r.details + ' ' + r.number).toLowerCase())}">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:8px;">
                        <strong style="color:#38bdf8;font-size:14px;">Request #${escapeHtml(r.number)} - ${escapeHtml(r.type)}</strong>
                        <span style="color:${statusColor};font-weight:800;font-size:12px;">${escapeHtml(r.status)}</span>
                    </div>
                    <div style="font-size:12px;color:#cbd5e1;line-height:1.8;">
                        <div><strong>Submitted By:</strong> ${escapeHtml(r.requesterName)} (${escapeHtml(r.requesterId)})</div>
                        <div><strong>Date:</strong> ${escapeHtml(r.createdAt)}</div>
                        <div><strong>Details:</strong> ${escapeHtml(r.details)}</div>
                    </div>
                    ${reviewControls}
                </div>
            `;
        }).join('')
        : '<p style="color:#64748b;text-align:center;padding:18px;font-size:13px;">No internal requests found.</p>';

    const content = `
        <div class="box" style="margin-bottom: 18px;">
            <h2>Requests Overview</h2>
            <div class="stats-grid" style="grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); margin-bottom: 14px;">
                <div class="stat-card"><div class="label">Total Requests</div><div class="value">${totalCount}</div></div>
                <div class="stat-card"><div class="label">Pending</div><div class="value">${pendingCount}</div></div>
                <div class="stat-card"><div class="label">Approved</div><div class="value" style="color:#34d399;">${approvedCount}</div></div>
                <div class="stat-card"><div class="label">Rejected</div><div class="value" style="color:#f87171;">${rejectedCount}</div></div>
            </div>
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                <input type="text" id="reqSearch" placeholder="Search by request #, name, or type..." oninput="filterRequests()" style="flex: 1; margin-bottom: 0; min-width: 180px;">
                <select id="reqStatusFilter" onchange="filterRequests()" style="flex: 0 0 180px; margin-bottom: 0;">
                    <option value="all">All Statuses</option>
                    <option value="Pending">Pending</option>
                    <option value="Approved">Approved</option>
                    <option value="Rejected">Rejected</option>
                </select>
            </div>
        </div>

        <div class="box" style="margin-bottom: 0;">
            <h2>Internal Requests Log</h2>
            <div id="requestsListContainer">${cardsHtml}</div>
        </div>

        <script>
            function filterRequests() {
                const q = document.getElementById('reqSearch').value.trim().toLowerCase();
                const status = document.getElementById('reqStatusFilter').value;
                document.querySelectorAll('#requestsListContainer .req-card').forEach(card => {
                    const matchStatus = status === 'all' || card.getAttribute('data-status') === status;
                    const matchText = !q || card.getAttribute('data-search').includes(q);
                    card.style.display = (matchStatus && matchText) ? 'block' : 'none';
                });
            }

            function reviewRequest(id, status) {
                const noteEl = document.getElementById('note-' + id);
                const adminNote = noteEl ? noteEl.value.trim() : '';
                fetch('/api/requests/review', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id, status, adminNote })
                }).then(res => res.json()).then(d => {
                    alert(d.message);
                    location.reload();
                });
            }
        </script>
    `;
    res.send(getLayout('Requests Log', 'requests-log', content, req.session.user, req.access));
});

app.get('/profiles', checkAuth, requirePerm('profiles_view', false), (req, res) => {
    const canManageProfiles = hasPerm(req.access, 'profiles_manage');
    const allProfiles = Object.values(staffProfiles);

    const profileCards = allProfiles.length
        ? allProfiles.map(p => {
            const initials = escapeHtml((p.username || 'A').slice(0, 2).toUpperCase());
            const avatarHtml = p.avatar
                ? `<img src="${escapeHtml(p.avatar)}" alt="${escapeHtml(p.username)}" class="profile-avatar">`
                : `<div class="profile-avatar">${initials}</div>`;
            const honorsText = (p.honors && p.honors.length) ? p.honors.map(escapeHtml).join(', ') : 'No honors recorded';
            const notesText = (p.notes && p.notes.length) ? p.notes.map(escapeHtml).join(' | ') : 'No notes';
            const historyText = (p.history && p.history.length) ? p.history.map(escapeHtml).join(' / ') : 'No promotion or transfer history';

            return `
                <div class="profile-card">
                    <div class="profile-head">
                        ${avatarHtml}
                        <div>
                            <div style="font-weight:800;color:#f8fafc;font-size:14px;">${escapeHtml(p.username)}</div>
                            <div style="font-size:11px;color:#94a3b8;">Department: <span style="color:#38bdf8;">${escapeHtml(p.department || 'General Staff')}</span> | Joined: ${escapeHtml(p.joinedAt || '-')}</div>
                        </div>
                    </div>
                    <div class="mini-stats">
                        <div class="mini-stat">
                            <div class="num">${Number(p.actionsCount) || 0}</div>
                            <div class="txt">Actions</div>
                        </div>
                        <div class="mini-stat">
                            <div class="num">${Number(p.ticketsClosed) || 0}</div>
                            <div class="txt">Tickets</div>
                        </div>
                        <div class="mini-stat">
                            <div class="num">${escapeHtml(String(p.rating || 5))}/5</div>
                            <div class="txt">Rating</div>
                        </div>
                    </div>
                    <div style="font-size:12px;color:#cbd5e1;line-height:1.8;">
                        <div><strong>Honors:</strong> ${honorsText}</div>
                        <div><strong>Admin Notes:</strong> ${notesText}</div>
                        <div><strong>History:</strong> ${historyText}</div>
                    </div>
                </div>
            `;
        }).join('')
        : '<p style="color:#64748b;text-align:center;padding:18px;font-size:13px;">No staff profiles recorded yet.</p>';

    const ownerEditorBox = canManageProfiles
        ? `
            <div class="box" style="margin-bottom: 18px;">
                <h2>Update Staff Profile</h2>
                <input type="text" id="profUserId" placeholder="Staff Discord User ID...">
                <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;">
                    <input type="text" id="profDept" placeholder="Department (e.g. Moderation, Support)...">
                    <input type="number" id="profRating" min="1" max="5" placeholder="Rating (1 to 5)...">
                    <input type="number" id="profTickets" min="0" placeholder="Tickets Closed...">
                </div>
                <input type="text" id="profHonor" placeholder="Add new honor or achievement...">
                <input type="text" id="profNote" placeholder="Add admin note...">
                <input type="text" id="profHistory" placeholder="Record promotion or transfer...">
                <button class="action-btn btn-blue" onclick="saveStaffProfile()" style="width:100%;">Save Profile Updates</button>
            </div>
        `
        : '';

    const content = `
        ${ownerEditorBox}
        <div class="box" style="margin-bottom: 0;">
            <h2>Staff Identity Profiles</h2>
            <div class="profile-grid">${profileCards}</div>
        </div>
        <script>
            function saveStaffProfile() {
                const userId = document.getElementById('profUserId').value.trim();
                if (!userId) return alert('Enter the staff User ID');
                const department = document.getElementById('profDept').value.trim();
                const ratingRaw = document.getElementById('profRating').value.trim();
                const ticketsRaw = document.getElementById('profTickets').value.trim();
                const honor = document.getElementById('profHonor').value.trim();
                const note = document.getElementById('profNote').value.trim();
                const historyItem = document.getElementById('profHistory').value.trim();

                const payload = {
                    userId,
                    department,
                    rating: ratingRaw ? Number(ratingRaw) : undefined,
                    ticketsClosed: ticketsRaw !== '' ? Number(ticketsRaw) : undefined,
                    honor,
                    note,
                    historyItem
                };

                fetch('/api/profiles/update', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                }).then(res => res.json()).then(d => {
                    alert(d.message);
                    location.reload();
                });
            }
        </script>
    `;
    res.send(getLayout('Staff Profiles', 'profiles', content, req.session.user, req.access));
});

app.get('/logs', checkAuth, requirePerm('logs_view', false), (req, res) => {
    const allItems = liveLogs.map((l) =>
        `<li data-cat="${escapeHtml(l.category.toLowerCase())}" data-text="${escapeHtml((l.type + ' ' + l.message).toLowerCase())}"><span><strong>[${escapeHtml(l.category)}]</strong> ${escapeHtml(l.message)}</span> <span class="time">${escapeHtml(l.time)}</span></li>`
    ).join('');

    const content = `
        <div class="box">
            <h2>Full Activity Logs</h2>
            <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px;">
                <input type="text" id="logSearch" placeholder="Search logs..." oninput="filterLogs()" style="flex: 1; margin-bottom: 0; min-width: 180px;">
                <select id="logCategoryFilter" onchange="filterLogs()" style="flex: 0 0 160px; margin-bottom: 0;">
                    <option value="all">All Categories</option>
                    <option value="actions">ACTIONS</option>
                    <option value="roles">ROLES</option>
                    <option value="auth">AUTH</option>
                    <option value="bots">BOTS</option>
                    <option value="system">SYSTEM</option>
                </select>
                <button class="action-btn btn-blue" onclick="exportLogs()" style="flex: 0 0 140px;">Export Logs</button>
            </div>
            <ul class="log-list" id="fullLogList" style="max-height:450px;">${allItems || '<li style="color:#64748b;text-align:center;padding:12px;">No logs recorded yet.</li>'}</ul>
        </div>
        <script>
            function filterLogs() {
                const q = document.getElementById('logSearch').value.trim().toLowerCase();
                const cat = document.getElementById('logCategoryFilter').value;
                const items = document.querySelectorAll('#fullLogList li[data-cat]');
                items.forEach(li => {
                    const matchCat = cat === 'all' || li.getAttribute('data-cat') === cat;
                    const matchText = !q || li.getAttribute('data-text').includes(q);
                    li.style.display = (matchCat && matchText) ? 'flex' : 'none';
                });
            }

            function exportLogs() {
                window.location.href = '/api/logs/export';
            }
        </script>
    `;
    res.send(getLayout('Live Logs', 'logs', content, req.session.user, req.access));
});

app.get('/permissions', checkAuth, (req, res) => {
    if (!hasPerm(req.access, 'permissions_manage')) {
        return res.status(403).send(`
            <html lang="en" dir="ltr">
            <head><meta charset="UTF-8"><title>Access Denied</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@600;700&display=swap" rel="stylesheet"></head>
            <body style="background:#060913;color:#f8fafc;font-family:'Inter',sans-serif;text-align:center;padding-top:100px;">
                <h1 style="color:#f87171;">Access Denied</h1>
                <p style="color:#94a3b8;margin-top:10px;">Your account does not have permission to manage panel roles.</p>
                <a href="/" style="display:inline-block;margin-top:20px;padding:10px 22px;background:#38bdf8;color:#060913;text-decoration:none;border-radius:10px;font-weight:700;">Back to Home</a>
            </body>
            </html>
        `);
    }

    const permCheckboxes = PERMISSION_KEYS
        .filter(p => hasPerm(req.access, p.key))
        .map(p =>
            `<label class="perm-item"><input type="checkbox" class="perm-cb" value="${escapeHtml(p.key)}"><span>${escapeHtml(p.label)}</span></label>`
        ).join('');

    const roleOptions = Object.entries(customRoles)
        .filter(([, r]) => canGrantPermissions(req.access, r.permissions))
        .map(([id, r]) =>
            `<option value="${escapeHtml(id)}">${escapeHtml(r.name)} (${escapeHtml(id)})</option>`
        ).join('');

    const rolesTableRows = Object.entries(customRoles).map(([id, r]) => {
        const enabledNames = PERMISSION_KEYS.filter(p => r.permissions[p.key]).map(p => p.label);
        const tagsHtml = enabledNames.length
            ? `<div class="perm-tags-wrap">${enabledNames.map(n => `<span class="perm-tag">${escapeHtml(n)}</span>`).join('')}</div>`
            : '<span style="color:#64748b;">No permissions</span>';
        return `
            <tr>
                <td style="white-space:nowrap;"><strong>${escapeHtml(r.name)}</strong></td>
                <td style="white-space:nowrap;color:#94a3b8;">${escapeHtml(id)}</td>
                <td>${tagsHtml}</td>
                <td style="white-space:nowrap;">
                    <div class="btn-group">
                        <button class="action-btn btn-blue" style="padding:6px 12px;min-width:65px;font-size:11.5px;" onclick="editCustomRole('${escapeHtml(id)}')">Edit</button>
                        <button class="action-btn btn-ban" style="padding:6px 12px;min-width:65px;font-size:11.5px;" onclick="deleteCustomRole('${escapeHtml(id)}')">Delete</button>
                    </div>
                </td>
            </tr>
        `;
    }).join('');

    const assignedRows = Object.entries(userRoleAssignments).map(([uid, rid]) => {
        const rName = customRoles[rid] ? `${customRoles[rid].name} (${rid})` : rid;
        return `
            <tr>
                <td>${escapeHtml(uid)}</td>
                <td>${escapeHtml(rName)}</td>
                <td><button class="action-btn btn-ban" style="padding:6px 12px;min-width:65px;font-size:11.5px;" onclick="revokeUserPerm('${escapeHtml(uid)}')">Revoke</button></td>
            </tr>
        `;
    }).join('');

    const safeRolesJson = JSON.stringify(customRoles).replace(/</g, '\\u003c');

    const content = `
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; margin-bottom: 18px;">
            <div class="box" style="margin-bottom: 0;" id="roleEditorBox">
                <h2 id="roleFormTitle">Create Panel Role</h2>
                <input type="hidden" id="editingRoleId" value="">
                <input type="text" id="newRoleName" placeholder="Role name (e.g. Moderator, Support)...">
                <div class="perm-grid">${permCheckboxes}</div>
                <div class="btn-group">
                    <button class="action-btn btn-blue" id="saveRoleBtn" onclick="saveCustomRole()">Save Role</button>
                    <button class="action-btn btn-gray" id="cancelEditBtn" onclick="cancelEditRole()" style="display:none;flex:0 0 120px;">Cancel Edit</button>
                </div>
            </div>

            <div class="box" style="margin-bottom: 0;">
                <h2>Assign Permission by User ID</h2>
                <p style="color:#94a3b8;font-size:12.5px;margin-bottom:12px;line-height:1.7;">The ${escapeHtml(REQUIRED_ROLE_NAME)} role is reserved for top leadership. You can only grant or revoke permissions for members ranked below you.</p>
                <input type="text" id="targetAdminId" placeholder="Paste Discord User ID here...">
                <select id="assignRoleSelect">
                    ${roleOptions || '<option value="">No saved roles</option>'}
                </select>
                <div class="btn-group">
                    <button class="action-btn btn-green" onclick="assignUserRole()">Grant Access</button>
                    <button class="action-btn btn-ban" onclick="revokeUserPerm()">Revoke Access</button>
                </div>
            </div>
        </div>

        <div class="box" style="margin-bottom: 18px;">
            <h2>Configured Panel Roles</h2>
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>Name</th>
                            <th>ID</th>
                            <th>Enabled Permissions</th>
                            <th>Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${rolesTableRows || '<tr><td colspan="4" style="text-align:center;color:#64748b;">No roles created yet.</td></tr>'}
                    </tbody>
                </table>
            </div>
        </div>

        <div class="box" style="margin-bottom: 0;">
            <h2>Assigned Staff Accounts</h2>
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>User ID</th>
                            <th>Assigned Role</th>
                            <th>Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${assignedRows || '<tr><td colspan="3" style="text-align:center;color:#64748b;">No assigned users yet.</td></tr>'}
                    </tbody>
                </table>
            </div>
        </div>

        <script>
            const customRolesData = ${safeRolesJson};

            function editCustomRole(roleId) {
                const role = customRolesData[roleId];
                if (!role) return;
                document.getElementById('editingRoleId').value = roleId;
                document.getElementById('newRoleName').value = role.name || '';
                document.getElementById('roleFormTitle').textContent = 'Edit Role: ' + (role.name || roleId);
                document.getElementById('saveRoleBtn').textContent = 'Save Changes';
                document.getElementById('cancelEditBtn').style.display = 'inline-block';

                document.querySelectorAll('.perm-cb').forEach(cb => {
                    cb.checked = Boolean(role.permissions && role.permissions[cb.value]);
                });

                document.getElementById('roleEditorBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
            }

            function cancelEditRole() {
                document.getElementById('editingRoleId').value = '';
                document.getElementById('newRoleName').value = '';
                document.getElementById('roleFormTitle').textContent = 'Create Panel Role';
                document.getElementById('saveRoleBtn').textContent = 'Save Role';
                document.getElementById('cancelEditBtn').style.display = 'none';
                document.querySelectorAll('.perm-cb').forEach(cb => {
                    cb.checked = false;
                });
            }

            function saveCustomRole() {
                const editingRoleId = document.getElementById('editingRoleId').value.trim();
                const name = document.getElementById('newRoleName').value.trim();
                if (!name) return alert('Please enter a role name');
                const permissions = {};
                document.querySelectorAll('.perm-cb').forEach(cb => {
                    permissions[cb.value] = cb.checked;
                });

                const endpoint = editingRoleId ? '/api/permissions/role/update' : '/api/permissions/role/create';
                const payload = editingRoleId ? { roleId: editingRoleId, name, permissions } : { name, permissions };

                fetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                }).then(res => res.json()).then(d => {
                    alert(d.message);
                    location.reload();
                });
            }

            function deleteCustomRole(roleId) {
                if (!confirm('Delete this role?')) return;
                fetch('/api/permissions/role/delete', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ roleId })
                }).then(res => res.json()).then(d => {
                    alert(d.message);
                    location.reload();
                });
            }

            function assignUserRole() {
                const userId = document.getElementById('targetAdminId').value.trim();
                const roleId = document.getElementById('assignRoleSelect').value;
                if (!userId || !roleId) return alert('Enter a User ID and select a role');
                fetch('/api/permissions/user/assign', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ userId, roleId })
                }).then(res => res.json()).then(d => {
                    alert(d.message);
                    location.reload();
                });
            }

            function revokeUserPerm(specificId) {
                const userId = specificId || document.getElementById('targetAdminId').value.trim();
                if (!userId) return alert('Enter a User ID');
                if (!confirm('Revoke panel permissions for this user?')) return;
                fetch('/api/permissions/user/revoke', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ userId })
                }).then(res => res.json()).then(d => {
                    alert(d.message);
                    location.reload();
                });
            }
        </script>
    `;
    res.send(getLayout('Permissions', 'permissions', content, req.session.user, req.access));
});

app.get('/attendance', checkAuth, requirePerm('attendance_use', false), (req, res) => {
    const currentUser = req.session.user;
    const myProfile = staffProfiles[currentUser.id] || {};
    const myDept = myProfile.department || 'General Staff';
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const myRecords = attendanceRecords.filter(r => r.userId === currentUser.id);
    const myMonthRecords = myRecords.filter(r => new Date(r.checkInTs) >= startOfMonth);

    const myActiveShift = attendanceRecords.find(r => r.userId === currentUser.id && !r.checkOutTs);
    const uniquePresentDays = new Set(myMonthRecords.map(r => r.dateKey)).size;
    const totalMs = myMonthRecords.reduce((sum, r) => {
        const end = r.checkOutTs ? r.checkOutTs : Date.now();
        return sum + Math.max(0, end - r.checkInTs);
    }, 0);
    const baseTotalMs = Math.max(0, totalMs - (myActiveShift ? Math.max(0, Date.now() - myActiveShift.checkInTs) : 0));

    const totalPeriodDays = now.getDate();
    const absentDays = Math.max(0, totalPeriodDays - uniquePresentDays);

    const initials = escapeHtml((currentUser.username || 'A').slice(0, 2).toUpperCase());
    const avatarUrl = currentUser.avatar
        ? `https://cdn.discordapp.com/avatars/${currentUser.id}/${currentUser.avatar}.png?size=128`
        : '';
    const avatarHtml = avatarUrl
        ? `<img src="${escapeHtml(avatarUrl)}" alt="${escapeHtml(currentUser.username)}" style="width:58px;height:58px;border-radius:50%;object-fit:cover;border:2px solid #38bdf8;">`
        : `<div style="width:58px;height:58px;border-radius:50%;background:rgba(56,189,248,0.14);border:2px solid #38bdf8;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:18px;color:#38bdf8;">${initials}</div>`;

    const myRowsHtml = myRecords.length
        ? myRecords.slice(0, 50).map((r, i) => {
            const durText = formatDurationHMS((r.checkOutTs || Date.now()) - r.checkInTs);
            const statusBadge = r.checkOutTs
                ? '<span style="padding:3px 10px;border-radius:7px;background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.28);color:#38bdf8;font-size:11px;font-weight:800;">Completed</span>'
                : '<span style="padding:3px 10px;border-radius:7px;background:rgba(16,185,129,0.14);border:1px solid rgba(16,185,129,0.3);color:#34d399;font-size:11px;font-weight:800;">Active Now</span>';

            return `
                <tr>
                    <td>${i + 1}</td>
                    <td>${escapeHtml(r.dateKey)}</td>
                    <td><span style="padding:3px 9px;border-radius:7px;background:rgba(16,185,129,0.12);color:#34d399;font-weight:700;font-size:11.5px;">${escapeHtml(r.checkInTime)}</span></td>
                    <td>${r.checkOutTime
                        ? `<span style="padding:3px 9px;border-radius:7px;background:rgba(239,68,68,0.12);color:#f87171;font-weight:700;font-size:11.5px;">${escapeHtml(r.checkOutTime)}</span>`
                        : '<span style="color:#64748b;">-</span>'}</td>
                    <td><span class="perm-tag">${durText}</span></td>
                    <td>${statusBadge}</td>
                </tr>
            `;
        }).join('')
        : '<tr><td colspan="6" style="text-align:center;color:#64748b;">No shift records found yet.</td></tr>';

    const content = `
        <div class="box" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:16px;margin-bottom:18px;">
            <div style="display:flex;align-items:center;gap:14px;">
                ${avatarHtml}
                <div>
                    <div style="font-size:17px;font-weight:900;color:#f8fafc;">${escapeHtml(currentUser.username)}</div>
                    <div style="font-size:12px;color:#94a3b8;">ID: ${escapeHtml(currentUser.id)} | Department: <span style="color:#38bdf8;">${escapeHtml(myDept)}</span></div>
                </div>
            </div>
            <div style="text-align:center;">
                <div style="font-size:11.5px;color:#94a3b8;margin-bottom:3px;">Current Shift Duration</div>
                <div id="liveShiftTimer" style="font-size:20px;font-weight:900;color:${myActiveShift ? '#34d399' : '#64748b'};font-variant-numeric:tabular-nums;">
                    ${myActiveShift ? formatDurationHMS(Date.now() - myActiveShift.checkInTs) : '00:00:00'}
                </div>
            </div>
            <div style="display:flex;align-items:center;gap:10px;min-width:210px;">
                ${myActiveShift
                    ? `<button class="action-btn btn-ban" onclick="checkOutShift()">Check Out</button>`
                    : `<button class="action-btn btn-green" onclick="checkInShift()">Check In</button>`}
            </div>
        </div>

        <div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(190px,1fr));margin-bottom:18px;">
            <div class="stat-card">
                <div class="label">Days This Month</div>
                <div class="value">${totalPeriodDays}</div>
            </div>
            <div class="stat-card">
                <div class="label">Present Days</div>
                <div class="value" style="color:#34d399;">${uniquePresentDays}</div>
            </div>
            <div class="stat-card">
                <div class="label">Total Working Hours</div>
                <div class="value" id="liveTotalWork" style="font-variant-numeric:tabular-nums;">${formatDurationHMS(totalMs)}</div>
            </div>
            <div class="stat-card">
                <div class="label">Absent Days</div>
                <div class="value" style="color:#f87171;">${absentDays}</div>
            </div>
        </div>

        <div class="box" style="margin-bottom:0;">
            <h2>My Shift History</h2>
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>#</th>
                            <th>Date</th>
                            <th>Check In</th>
                            <th>Check Out</th>
                            <th>Duration</th>
                            <th>Status</th>
                        </tr>
                    </thead>
                    <tbody>${myRowsHtml}</tbody>
                </table>
            </div>
        </div>

        <script>
            const activeCheckInTs = ${myActiveShift ? Number(myActiveShift.checkInTs) : 'null'};
            const baseTotalMs = ${baseTotalMs};
            function fmtHMS(ms) {
                const totalSec = Math.max(0, Math.floor(ms / 1000));
                const hrs = Math.floor(totalSec / 3600);
                const mins = Math.floor((totalSec % 3600) / 60);
                const secs = totalSec % 60;
                return String(hrs).padStart(2, '0') + ':' + String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
            }
            function updateShiftTimers() {
                if (!activeCheckInTs) return;
                const diff = Math.max(0, Date.now() - activeCheckInTs);
                const el = document.getElementById('liveShiftTimer');
                if (el) el.textContent = fmtHMS(diff);
                const totalEl = document.getElementById('liveTotalWork');
                if (totalEl) totalEl.textContent = fmtHMS(baseTotalMs + diff);
            }
            if (activeCheckInTs) {
                updateShiftTimers();
                setInterval(updateShiftTimers, 1000);
            }

            function checkInShift() {
                fetch('/api/attendance/checkin', { method: 'POST' })
                    .then(res => res.json())
                    .then(d => { alert(d.message); location.reload(); });
            }

            function checkOutShift() {
                if (!confirm('Confirm check-out and calculate working hours?')) return;
                fetch('/api/attendance/checkout', { method: 'POST' })
                    .then(res => res.json())
                    .then(d => { alert(d.message); location.reload(); });
            }
        </script>
    `;
    res.send(getLayout('Shift Check-In', 'attendance', content, req.session.user, req.access));
});

app.get('/attendance-log', checkAuth, (req, res) => {
    if (!req.access || !req.access.isOwnerAdmin) {
        return res.status(403).send(`
            <html lang="en" dir="ltr">
            <head><meta charset="UTF-8"><title>Restricted</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@600;700&display=swap" rel="stylesheet"></head>
            <body style="background:#060913;color:#f8fafc;font-family:'Inter',sans-serif;text-align:center;padding-top:100px;">
                <h1 style="color:#f87171;">Management Only</h1>
                <p style="color:#94a3b8;margin-top:10px;">The Attendance Log is restricted to (${escapeHtml(REQUIRED_ROLE_NAME)}) role holders.</p>
                <a href="/" style="display:inline-block;margin-top:20px;padding:10px 22px;background:#38bdf8;color:#060913;text-decoration:none;border-radius:10px;font-weight:700;">Back to Home</a>
            </body>
            </html>
        `);
    }

    const period = req.query.period === 'week' ? 'week' : (req.query.period === 'all' ? 'all' : 'month');
    const fromDate = String(req.query.from || '').trim();
    const toDate = String(req.query.to || '').trim();
    const searchQ = String(req.query.q || '').trim().toLowerCase();

    const now = new Date();
    let startRange = new Date(now.getFullYear(), now.getMonth(), 1);
    if (period === 'week') {
        startRange = new Date(now);
        startRange.setDate(now.getDate() - 6);
        startRange.setHours(0, 0, 0, 0);
    } else if (period === 'all') {
        startRange = new Date(2020, 0, 1);
    }

    const filteredRecords = attendanceRecords.filter(r => {
        if (fromDate && r.dateKey < fromDate) return false;
        if (toDate && r.dateKey > toDate) return false;
        if (!fromDate && !toDate && period !== 'all') {
            if (new Date(r.checkInTs) < startRange) return false;
        }
        if (searchQ) {
            const hay = `${r.username} ${r.userId} ${r.department || ''}`.toLowerCase();
            if (!hay.includes(searchQ)) return false;
        }
        return true;
    });

    const activeShiftsAll = attendanceRecords.filter(r => !r.checkOutTs);
    const totalPeriodDays = period === 'week' ? 7 : now.getDate();

    const trendDays = [];
    for (let i = 6; i >= 0; i--) {
        const d = new Date(now);
        d.setDate(now.getDate() - i);
        const key = d.toISOString().slice(0, 10);
        const dayHours = filteredRecords
            .filter(r => r.dateKey === key)
            .reduce((s, r) => s + Math.max(0, (r.checkOutTs || Date.now()) - r.checkInTs) / 3600000, 0);
        trendDays.push({ label: key.slice(5), hours: Math.min(12, Math.round(dayHours * 10) / 10) });
    }
    const maxTrend = Math.max(4, ...trendDays.map(t => t.hours));
    const svgPoints = trendDays.map((t, idx) => {
        const x = 20 + idx * 46;
        const y = 85 - Math.round((t.hours / maxTrend) * 65);
        return `${x},${y}`;
    }).join(' ');
    const svgDots = trendDays.map((t, idx) => {
        const x = 20 + idx * 46;
        const y = 85 - Math.round((t.hours / maxTrend) * 65);
        return `<circle cx="${x}" cy="${y}" r="3.5" fill="#38bdf8" /><text x="${x}" y="103" text-anchor="middle" fill="#94a3b8" font-size="9">${escapeHtml(t.label)}</text>`;
    }).join('');

    const activeBannerHtml = `
        <div class="box" style="margin-bottom:18px;">
            <h2>Currently Active Staff (${activeShiftsAll.length})</h2>
            ${activeShiftsAll.length
                ? `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:10px;">
                    ${activeShiftsAll.map(s => `
                        <div style="background:rgba(7,11,22,0.9);border:1px solid rgba(52,211,153,0.28);padding:12px 14px;border-radius:11px;display:flex;justify-content:space-between;align-items:center;gap:10px;">
                            <div>
                                <div style="font-weight:800;color:#f8fafc;font-size:13px;">${escapeHtml(s.username)}</div>
                                <div style="font-size:11px;color:#94a3b8;">Checked in: ${escapeHtml(s.checkInTime)}</div>
                            </div>
                            <div style="display:flex;align-items:center;gap:6px;">
                                <span style="padding:4px 9px;border-radius:999px;font-size:11px;font-weight:800;background:rgba(16,185,129,0.14);color:#34d399;border:1px solid rgba(16,185,129,0.3);">Active</span>
                                <button class="action-btn btn-ban" style="flex:0 0 auto;min-width:auto;padding:5px 10px;font-size:11px;" onclick="forceEndShift('${escapeHtml(s.id)}')">End Shift</button>
                            </div>
                        </div>
                    `).join('')}
                </div>`
                : '<p style="color:#64748b;font-size:13px;">No staff members are currently checked in.</p>'}
        </div>
    `;

    const staffSummaryMap = {};
    filteredRecords.forEach(r => {
        if (!staffSummaryMap[r.userId]) {
            staffSummaryMap[r.userId] = { username: r.username, days: new Set(), ms: 0, active: false };
        }
        staffSummaryMap[r.userId].days.add(r.dateKey);
        staffSummaryMap[r.userId].ms += Math.max(0, (r.checkOutTs || Date.now()) - r.checkInTs);
        if (!r.checkOutTs) staffSummaryMap[r.userId].active = true;
    });

    const summaryTableHtml = `
        <div class="box" style="margin-bottom:18px;">
            <h2>Staff Hours & Absence Summary</h2>
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>Staff Member</th>
                            <th>Current Status</th>
                            <th>Present Days</th>
                            <th>Absent Days</th>
                            <th>Total Hours</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${Object.keys(staffSummaryMap).length
                            ? Object.entries(staffSummaryMap).map(([uid, st]) => {
                                const empAbsent = period === 'all' ? 0 : Math.max(0, totalPeriodDays - st.days.size);
                                return `
                                    <tr>
                                        <td><strong>${escapeHtml(st.username)}</strong> <span style="color:#64748b;font-size:11px;">(${escapeHtml(uid)})</span></td>
                                        <td>${st.active
                                            ? '<span style="padding:3px 9px;border-radius:7px;background:rgba(16,185,129,0.14);color:#34d399;font-weight:800;font-size:11px;">Active Now</span>'
                                            : '<span style="padding:3px 9px;border-radius:7px;background:rgba(148,163,184,0.12);color:#94a3b8;font-weight:700;font-size:11px;">Off Shift</span>'}</td>
                                        <td>${st.days.size} days</td>
                                        <td style="color:#f87171;">${empAbsent} days</td>
                                        <td><span class="perm-tag">${formatDurationHMS(st.ms)}</span></td>
                                    </tr>
                                `;
                            }).join('')
                            : '<tr><td colspan="5" style="text-align:center;color:#64748b;">No records match this filter.</td></tr>'}
                    </tbody>
                </table>
            </div>
        </div>
    `;

    const rowsHtml = filteredRecords.length
        ? filteredRecords.slice(0, 120).map((r, i) => {
            const durText = formatDurationHMS((r.checkOutTs || Date.now()) - r.checkInTs);
            const statusBadge = r.checkOutTs
                ? '<span style="padding:3px 10px;border-radius:7px;background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.28);color:#38bdf8;font-size:11px;font-weight:800;">Completed</span>'
                : '<span style="padding:3px 10px;border-radius:7px;background:rgba(16,185,129,0.14);border:1px solid rgba(16,185,129,0.3);color:#34d399;font-size:11px;font-weight:800;">Active Now</span>';

            return `
                <tr>
                    <td>${i + 1}</td>
                    <td>${escapeHtml(r.dateKey)}</td>
                    <td><strong>${escapeHtml(r.username)}</strong></td>
                    <td><span style="padding:3px 9px;border-radius:7px;background:rgba(16,185,129,0.12);color:#34d399;font-weight:700;font-size:11.5px;">${escapeHtml(r.checkInTime)}</span></td>
                    <td>${r.checkOutTime
                        ? `<span style="padding:3px 9px;border-radius:7px;background:rgba(239,68,68,0.12);color:#f87171;font-weight:700;font-size:11.5px;">${escapeHtml(r.checkOutTime)}</span>`
                        : '<span style="color:#64748b;">-</span>'}</td>
                    <td><span class="perm-tag">${durText}</span></td>
                    <td>${statusBadge}</td>
                </tr>
            `;
        }).join('')
        : '<tr><td colspan="7" style="text-align:center;color:#64748b;">No attendance records found.</td></tr>';

    const exportParams = new URLSearchParams({ period, from: fromDate, to: toDate, q: req.query.q || '' }).toString();

    const content = `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;margin-bottom:18px;">
            <div class="box" style="margin-bottom:0;">
                <h2>Filter Attendance</h2>
                <form method="GET" action="/attendance-log">
                    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;">
                        <select name="period">
                            <option value="month" ${period === 'month' ? 'selected' : ''}>This Month</option>
                            <option value="week" ${period === 'week' ? 'selected' : ''}>Last 7 Days</option>
                            <option value="all" ${period === 'all' ? 'selected' : ''}>All Records</option>
                        </select>
                        <input type="date" name="from" value="${escapeHtml(fromDate)}">
                        <input type="date" name="to" value="${escapeHtml(toDate)}">
                    </div>
                    <input type="text" name="q" placeholder="Search by staff name or ID..." value="${escapeHtml(req.query.q || '')}">
                    <div class="btn-group">
                        <button type="submit" class="action-btn btn-blue">Apply Filter</button>
                        <a href="/api/attendance/export?${escapeHtml(exportParams)}" class="action-btn btn-green" style="text-align:center;text-decoration:none;padding:11px 14px;border-radius:10px;font-weight:700;font-size:13px;color:#fff;">Export CSV</a>
                    </div>
                </form>
            </div>

            <div class="box" style="margin-bottom:0;">
                <h2>Attendance Trend (Last 7 Days)</h2>
                <svg viewBox="0 0 320 112" style="width:100%;height:130px;background:rgba(7,11,22,0.88);border:1px solid rgba(148,163,184,0.12);border-radius:10px;">
                    <polyline fill="none" stroke="#38bdf8" stroke-width="2.5" points="${svgPoints}" />
                    ${svgDots}
                </svg>
            </div>
        </div>

        ${activeBannerHtml}
        ${summaryTableHtml}

        <div class="box" style="margin-bottom:0;">
            <h2>Attendance Records</h2>
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>#</th>
                            <th>Date</th>
                            <th>Staff</th>
                            <th>Check In</th>
                            <th>Check Out</th>
                            <th>Working Hours</th>
                            <th>Status</th>
                        </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
            </div>
        </div>

        <script>
            function forceEndShift(recordId) {
                if (!confirm('Force end this active shift now?')) return;
                fetch('/api/attendance/force-checkout', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ recordId })
                }).then(res => res.json()).then(d => {
                    alert(d.message);
                    location.reload();
                });
            }
        </script>
    `;
    res.send(getLayout('Attendance Log', 'attendance-log', content, req.session.user, req.access));
});

app.get('/api/attendance/export', checkAuth, (req, res) => {
    if (!req.access || !req.access.isOwnerAdmin) {
        return res.status(403).json({ message: 'Management role required.' });
    }
    const period = req.query.period === 'week' ? 'week' : (req.query.period === 'all' ? 'all' : 'month');
    const fromDate = String(req.query.from || '').trim();
    const toDate = String(req.query.to || '').trim();
    const searchQ = String(req.query.q || '').trim().toLowerCase();

    const now = new Date();
    let startRange = new Date(now.getFullYear(), now.getMonth(), 1);
    if (period === 'week') {
        startRange = new Date(now);
        startRange.setDate(now.getDate() - 6);
        startRange.setHours(0, 0, 0, 0);
    } else if (period === 'all') {
        startRange = new Date(2020, 0, 1);
    }

    const filteredRecords = attendanceRecords.filter(r => {
        if (fromDate && r.dateKey < fromDate) return false;
        if (toDate && r.dateKey > toDate) return false;
        if (!fromDate && !toDate && period !== 'all') {
            if (new Date(r.checkInTs) < startRange) return false;
        }
        if (searchQ) {
            const hay = `${r.username} ${r.userId} ${r.department || ''}`.toLowerCase();
            if (!hay.includes(searchQ)) return false;
        }
        return true;
    });

    const csvCell = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const rows = [
        ['Date', 'Staff Username', 'User ID', 'Department', 'Check In', 'Check Out', 'Duration', 'Status'].map(csvCell).join(',')
    ];
    filteredRecords.forEach(r => {
        const dur = formatDurationHMS((r.checkOutTs || Date.now()) - r.checkInTs);
        const st = r.checkOutTs ? 'Completed' : 'Active';
        rows.push([r.dateKey, r.username, r.userId, r.department || 'General Staff', r.checkInTime, r.checkOutTime || '-', dur, st].map(csvCell).join(','));
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="attendance-report.csv"');
    res.send('\uFEFF' + rows.join('\n'));
});

app.post('/api/attendance/checkin', checkAuth, rateLimit(20, 60000), requirePerm('attendance_use', true), (req, res) => {
    const user = req.session.user;
    const existing = attendanceRecords.find(r => r.userId === user.id && !r.checkOutTs);
    if (existing) {
        return res.status(400).json({ message: 'You are already checked in.' });
    }

    const now = new Date();
    const profile = staffProfiles[user.id] || {};
    const record = {
        id: `ATT-${Date.now().toString(36)}`,
        userId: user.id,
        username: user.username,
        department: profile.department || 'General Staff',
        dateKey: now.toISOString().slice(0, 10),
        checkInTs: now.getTime(),
        checkInTime: now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
        checkOutTs: null,
        checkOutTime: ''
    };

    attendanceRecords.unshift(record);
    saveAttendanceStore();
    recordStaffAction(user);
    addLog('ATTENDANCE_IN', `${user.username} (${user.id}) checked in`, 'ACTIONS');
    res.json({ message: 'Checked in successfully. Have a productive shift.' });
});

app.post('/api/attendance/checkout', checkAuth, rateLimit(20, 60000), requirePerm('attendance_use', true), (req, res) => {
    const user = req.session.user;
    const active = attendanceRecords.find(r => r.userId === user.id && !r.checkOutTs);
    if (!active) {
        return res.status(400).json({ message: 'No active shift found for your account.' });
    }

    const now = new Date();
    active.checkOutTs = now.getTime();
    active.checkOutTime = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    saveAttendanceStore();

    const worked = formatDurationHMS(active.checkOutTs - active.checkInTs);
    addLog('ATTENDANCE_OUT', `${user.username} checked out - Duration: ${worked}`, 'ACTIONS');
    res.json({ message: `Checked out successfully. Total shift duration: ${worked}` });
});

app.post('/api/attendance/force-checkout', checkAuth, rateLimit(20, 60000), (req, res) => {
    if (!req.access || !req.access.isOwnerAdmin) {
        return res.status(403).json({ message: 'Management role required.' });
    }
    const { recordId } = req.body;
    const active = attendanceRecords.find(r => r.id === recordId && !r.checkOutTs);
    if (!active) {
        return res.status(404).json({ message: 'Active shift record not found.' });
    }

    const now = new Date();
    active.checkOutTs = now.getTime();
    active.checkOutTime = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    saveAttendanceStore();

    const worked = formatDurationHMS(active.checkOutTs - active.checkInTs);
    addLog('ATTENDANCE_FORCE_OUT', `${req.session.user.username} ended shift for ${active.username} (${worked})`, 'ACTIONS');
    res.json({ message: `Ended active shift for ${active.username}. Duration: ${worked}` });
});

app.post('/api/alerts/test', checkAuth, requirePerm('alerts_view', true), async (req, res) => {
    const actor = req.session.user ? `${req.session.user.username} (${req.session.user.id})` : 'Staff';
    await createSecurityAlert({
        title: 'Security Alert Test',
        description: 'Test alert triggered to verify Discord channel and panel delivery.',
        executorName: actor,
        executorId: req.session.user ? req.session.user.id : '',
        eventName: 'Alert System Test',
        targetLabel: 'TOX Panel',
        sendDiscord: true
    });
    res.json({ message: 'Test alert sent successfully.' });
});

app.post('/api/alerts/access', checkAuth, rateLimit(20, 60000), async (req, res) => {
    if (!hasPerm(req.access, 'alerts_access_manage')) {
        return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }
    const { alertId, mode } = req.body;
    const item = securityAlerts.find(a => a.id === alertId);
    if (!item || !item.executorId) {
        return res.status(404).json({ message: 'Alert or actor account unavailable.' });
    }

    if (mode === 'suspend') {
        const currentRole = userRoleAssignments[item.executorId];
        if (!currentRole) {
            return res.status(400).json({ message: 'This account has no custom panel role assigned.' });
        }
        item.suspendedRoleId = currentRole;
        item.suspendedAccess = true;
        delete userRoleAssignments[item.executorId];
        savePermissionsStore();
        saveAlertsStore();
        addLog('ALERT_ACCESS', `Suspended panel access for ${item.executorId} by ${req.session.user.username}`, 'AUTH');
        return res.json({ message: 'Panel access temporarily suspended for this account.' });
    }

    if (mode === 'restore' && item.suspendedRoleId && customRoles[item.suspendedRoleId]) {
        userRoleAssignments[item.executorId] = item.suspendedRoleId;
        item.suspendedAccess = false;
        delete item.suspendedRoleId;
        savePermissionsStore();
        saveAlertsStore();
        addLog('ALERT_ACCESS', `Restored panel access for ${item.executorId} by ${req.session.user.username}`, 'AUTH');
        return res.json({ message: 'Panel access restored successfully.' });
    }

    return res.status(400).json({ message: 'Unable to update account access.' });
});

app.post('/api/requests/create', checkAuth, rateLimit(20, 60000), requirePerm('requests_use', true), (req, res) => {
    const { type, details } = req.body;
    const cleanType = String(type || '').trim();
    const cleanDetails = String(details || '').trim();
    if (!cleanType || !cleanDetails) {
        return res.status(400).json({ message: 'Select a request type and enter details.' });
    }

    requestsStore.counter = (Number(requestsStore.counter) || 1000) + 1;
    const newItem = {
        id: `REQ-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        number: requestsStore.counter,
        type: cleanType.slice(0, 60),
        details: cleanDetails.slice(0, 1500),
        requesterName: req.session.user.username,
        requesterId: req.session.user.id,
        createdAt: new Date().toLocaleString('en-US'),
        status: 'Pending',
        reviewedBy: '',
        adminNote: ''
    };

    requestsStore.items.unshift(newItem);
    saveRequestsStore();
    addLog('REQUEST', `${newItem.requesterName} submitted ${newItem.type} #${newItem.number}`, 'ACTIONS');
    res.json({ message: `Request #${newItem.number} submitted successfully.` });
});

app.post('/api/requests/review', checkAuth, rateLimit(25, 60000), (req, res) => {
    if (!req.access || !req.access.isOwnerAdmin) {
        return res.status(403).json({ message: 'Reviewing requests is restricted to Management role.' });
    }
    const { id, status, adminNote } = req.body;
    const item = requestsStore.items.find(r => r.id === id);
    if (!item) {
        return res.status(404).json({ message: 'Request not found.' });
    }
    if (status !== 'Approved' && status !== 'Rejected') {
        return res.status(400).json({ message: 'Invalid decision status.' });
    }

    item.status = status;
    item.reviewedBy = `${req.session.user.username} (${req.session.user.id})`;
    item.adminNote = String(adminNote || '').trim().slice(0, 500);
    saveRequestsStore();

    addLog('REQUEST_REVIEW', `${status} request #${item.number} by ${req.session.user.username}`, 'ACTIONS');
    res.json({ message: `Request #${item.number} updated to (${status}).` });
});

app.post('/api/profiles/update', checkAuth, rateLimit(25, 60000), (req, res) => {
    if (!hasPerm(req.access, 'profiles_manage')) {
        return res.status(403).json({ message: 'You do not have permission to edit staff profiles.' });
    }
    const { userId, department, rating, ticketsClosed, honor, note, historyItem } = req.body;
    const cleanId = String(userId || '').trim();
    if (!cleanId) {
        return res.status(400).json({ message: 'Staff User ID is required.' });
    }

    const profile = ensureStaffProfile(cleanId);
    if (!profile) {
        return res.status(400).json({ message: 'Unable to open staff profile.' });
    }

    if (department && String(department).trim()) {
        profile.department = String(department).trim().slice(0, 50);
    }
    if (Number.isFinite(rating) && rating >= 1 && rating <= 5) {
        profile.rating = rating;
    }
    if (Number.isFinite(ticketsClosed) && ticketsClosed >= 0) {
        profile.ticketsClosed = Math.floor(ticketsClosed);
    }
    if (honor && String(honor).trim()) {
        profile.honors.unshift(String(honor).trim().slice(0, 120));
        profile.honors = profile.honors.slice(0, 20);
    }
    if (note && String(note).trim()) {
        profile.notes.unshift(String(note).trim().slice(0, 180));
        profile.notes = profile.notes.slice(0, 20);
    }
    if (historyItem && String(historyItem).trim()) {
        profile.history.unshift(`${String(historyItem).trim().slice(0, 140)} (${new Date().toLocaleDateString('en-US')})`);
        profile.history = profile.history.slice(0, 25);
    }

    saveProfilesStore();
    addLog('PROFILE_UPDATE', `Updated staff profile for ${cleanId} by ${req.session.user.username}`, 'ACTIONS');
    res.json({ message: 'Staff profile updated successfully.' });
});

app.post('/api/permissions/role/create', checkAuth, rateLimit(20, 60000), (req, res) => {
    if (!hasPerm(req.access, 'permissions_manage')) {
        return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }
    const { name, permissions } = req.body;
    if (!name || !String(name).trim()) {
        return res.status(400).json({ message: 'Role name is required.' });
    }

    const cleanPerms = sanitizePermissions(permissions);
    if (!canGrantPermissions(req.access, cleanPerms)) {
        return res.status(403).json({ message: 'You cannot create a role with permissions you do not hold.' });
    }

    const roleId = makeRoleId(name);
    customRoles[roleId] = {
        name: String(name).trim().slice(0, 40),
        permissions: cleanPerms
    };
    savePermissionsStore();

    recordStaffAction(req.session.user);
    addLog('PERM_ROLE', `Created role [${customRoles[roleId].name}] by ${req.session.user.username}`, 'AUTH');
    res.json({ message: `Role [${customRoles[roleId].name}] created successfully.` });
});

app.post('/api/permissions/role/update', checkAuth, rateLimit(20, 60000), (req, res) => {
    if (!hasPerm(req.access, 'permissions_manage')) {
        return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }
    const { roleId, name, permissions } = req.body;
    if (!roleId || !customRoles[roleId]) {
        return res.status(404).json({ message: 'Role not found.' });
    }
    if (!name || !String(name).trim()) {
        return res.status(400).json({ message: 'Role name is required.' });
    }

    const cleanPerms = sanitizePermissions(permissions);
    if (!canGrantPermissions(req.access, customRoles[roleId].permissions) || !canGrantPermissions(req.access, cleanPerms)) {
        return res.status(403).json({ message: 'You cannot edit a role with permissions higher than yours.' });
    }

    customRoles[roleId] = {
        name: String(name).trim().slice(0, 40),
        permissions: cleanPerms
    };
    savePermissionsStore();

    recordStaffAction(req.session.user);
    addLog('PERM_ROLE', `Updated role [${customRoles[roleId].name}] by ${req.session.user.username}`, 'AUTH');
    res.json({ message: `Role [${customRoles[roleId].name}] updated successfully.` });
});

app.post('/api/permissions/role/delete', checkAuth, rateLimit(20, 60000), (req, res) => {
    if (!hasPerm(req.access, 'permissions_manage')) {
        return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }
    const { roleId } = req.body;
    if (!roleId || !customRoles[roleId]) {
        return res.status(404).json({ message: 'Role not found.' });
    }
    if (!canGrantPermissions(req.access, customRoles[roleId].permissions)) {
        return res.status(403).json({ message: 'You cannot delete a role with permissions higher than yours.' });
    }

    const deletedName = customRoles[roleId].name;
    delete customRoles[roleId];
    Object.keys(userRoleAssignments).forEach(uid => {
        if (userRoleAssignments[uid] === roleId) {
            delete userRoleAssignments[uid];
        }
    });
    savePermissionsStore();

    recordStaffAction(req.session.user);
    addLog('PERM_ROLE', `Deleted role [${deletedName}] by ${req.session.user.username}`, 'AUTH');
    res.json({ message: 'Role deleted successfully.' });
});

app.post('/api/permissions/user/assign', checkAuth, rateLimit(25, 60000), async (req, res) => {
    if (!hasPerm(req.access, 'permissions_manage')) {
        return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }
    const { userId, roleId } = req.body;
    const cleanId = String(userId || '').trim();
    if (!cleanId || !customRoles[roleId]) {
        return res.status(400).json({ message: 'Verify the User ID and selected role.' });
    }

    if (!canGrantPermissions(req.access, customRoles[roleId].permissions)) {
        return res.status(403).json({ message: 'You cannot grant a role with permissions you do not hold.' });
    }

    try {
        const hierarchy = await checkTargetHierarchy(req.session.user.id, cleanId);
        if (!hierarchy.ok) {
            return res.status(hierarchy.status).json({ message: hierarchy.message });
        }
    } catch (err) {
        return res.status(500).json({ message: 'Failed verifying server role hierarchy.' });
    }

    userRoleAssignments[cleanId] = roleId;
    savePermissionsStore();

    recordStaffAction(req.session.user);
    addLog('PERM_USER', `Granted [${customRoles[roleId].name}] to ${cleanId} by ${req.session.user.username}`, 'AUTH');
    res.json({ message: `Granted ${customRoles[roleId].name} to ${cleanId}.` });
});

app.post('/api/permissions/user/revoke', checkAuth, rateLimit(25, 60000), async (req, res) => {
    if (!hasPerm(req.access, 'permissions_manage')) {
        return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }
    const { userId } = req.body;
    const cleanId = String(userId || '').trim();
    if (!cleanId || !userRoleAssignments[cleanId]) {
        return res.status(404).json({ message: 'This User ID has no custom permission assigned.' });
    }

    try {
        const hierarchy = await checkTargetHierarchy(req.session.user.id, cleanId);
        if (!hierarchy.ok && hierarchy.status !== 404) {
            return res.status(hierarchy.status).json({ message: hierarchy.message });
        }
    } catch (err) {
        return res.status(500).json({ message: 'Failed verifying server role hierarchy.' });
    }

    delete userRoleAssignments[cleanId];
    savePermissionsStore();

    recordStaffAction(req.session.user);
    addLog('PERM_USER', `Revoked custom role from ${cleanId} by ${req.session.user.username}`, 'AUTH');
    res.json({ message: 'Permissions revoked successfully.' });
});

app.get('/api/logs/export', checkAuth, requirePerm('logs_view', true), (req, res) => {
    const lines = liveLogs.map(l => `[${l.time}] [${l.category}] [${l.type}] ${l.message}`);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="tox-panel-logs.txt"');
    res.send(lines.length ? lines.join('\n') : 'No logs recorded.');
});

app.get('/api/member/:id', checkAuth, requirePerm('member_lookup', true), async (req, res) => {
    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const member = await guild.members.fetch(req.params.id).catch(() => null);
        if (!member) {
            return res.status(404).json({ message: 'Member not found in the server.' });
        }

        const roles = member.roles.cache
            .filter(r => r.id !== guild.id)
            .sort((a, b) => b.position - a.position)
            .map(r => r.name);

        res.json({
            id: member.id,
            tag: member.user.tag,
            nickname: member.nickname || 'None',
            joinedAt: member.joinedAt ? member.joinedAt.toLocaleDateString('en-US') : 'Unknown',
            roles
        });
    } catch (e) {
        res.status(500).json({ message: 'Error fetching member details.' });
    }
});

app.get('/api/ban/:id', checkAuth, requirePerm('ban_manage', true), async (req, res) => {
    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const banInfo = await guild.bans.fetch(req.params.id).catch(() => null);
        if (!banInfo) {
            return res.status(404).json({ message: 'This user is not currently banned.' });
        }

        res.json({
            id: banInfo.user.id,
            tag: banInfo.user.tag,
            reason: banInfo.reason || 'No reason recorded'
        });
    } catch (e) {
        res.status(500).json({ message: 'Error checking ban status.' });
    }
});

app.post('/api/action', checkAuth, rateLimit(30, 60000), async (req, res) => {
    const { type, userId, reason, minutes } = req.body;
    const neededPerm = type === 'ban' ? 'ban_manage' : 'punish_basic';
    if (!hasPerm(req.access, neededPerm)) {
        return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }

    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member) return res.status(404).json({ message: 'Member not found.' });

        if (type === 'ban') {
            await member.ban({ reason });
            addLog('BAN', `Banned ${member.user.tag} - Reason: ${reason}`, 'ACTIONS');
            const panelExecutor = req.session && req.session.user
                ? `${req.session.user.username} (${req.session.user.id})`
                : 'Panel Staff';
            await sendBanWarning(guild, member.user, reason, panelExecutor);
        } else if (type === 'kick') {
            await member.kick(reason);
            addLog('KICK', `Kicked ${member.user.tag} - Reason: ${reason}`, 'ACTIONS');
        } else if (type === 'timeout') {
            const mins = Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 40320) : 10;
            await member.timeout(mins * 60 * 1000, reason);
            addLog('TIMEOUT', `Timed out (${mins}m) ${member.user.tag} - Reason: ${reason}`, 'ACTIONS');
        } else if (type === 'untimeout') {
            await member.timeout(null, reason);
            addLog('UNTIMEOUT', `Removed timeout from ${member.user.tag} - Reason: ${reason}`, 'ACTIONS');
        } else {
            return res.status(400).json({ message: 'Unknown action type.' });
        }

        recordStaffAction(req.session.user);
        res.json({ message: 'Action executed successfully.' });
    } catch (e) {
        res.status(500).json({ message: 'Action failed. Check bot permissions.' });
    }
});

app.post('/api/role', checkAuth, rateLimit(30, 60000), requirePerm('roles_manage', true), async (req, res) => {
    const { action, userId, roleId } = req.body;
    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const member = await guild.members.fetch(userId).catch(() => null);
        const role = await guild.roles.fetch(roleId).catch(() => null);

        if (!member || !role) return res.status(404).json({ message: 'Member or role not found.' });

        if (action === 'add') {
            await member.roles.add(role);
            addLog('ROLE', `Added role [${role.name}] to ${member.user.tag}`, 'ROLES');
            recordStaffAction(req.session.user);
            res.json({ message: `Role ${role.name} added successfully.` });
        } else {
            await member.roles.remove(role);
            addLog('ROLE', `Removed role [${role.name}] from ${member.user.tag}`, 'ROLES');
            recordStaffAction(req.session.user);
            res.json({ message: `Role ${role.name} removed successfully.` });
        }
    } catch (e) {
        res.status(500).json({ message: 'Failed updating role. Ensure bot role is higher.' });
    }
});

app.post('/api/unban', checkAuth, rateLimit(25, 60000), requirePerm('ban_manage', true), async (req, res) => {
    const { userId } = req.body;
    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const banInfo = await guild.bans.fetch(userId).catch(() => null);
        if (!banInfo) {
            return res.status(404).json({ message: 'This user is not banned or ID is invalid.' });
        }

        await guild.members.unban(userId);
        addLog('UNBAN', `Unbanned ${banInfo.user ? banInfo.user.tag : userId}`, 'ACTIONS');
        recordStaffAction(req.session.user);
        res.json({ message: 'Member unbanned successfully.' });
    } catch (e) {
        res.status(500).json({ message: 'Failed to unban. Check bot permissions.' });
    }
});

app.post('/api/nickname', checkAuth, rateLimit(30, 60000), requirePerm('nickname_manage', true), async (req, res) => {
    const { userId, nickname } = req.body;
    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member) return res.status(404).json({ message: 'Member not found in the server.' });

        const newNick = nickname ? nickname.slice(0, 32) : null;
        await member.setNickname(newNick);
        addLog('NICKNAME', `Updated nickname for ${member.user.tag} to: ${newNick || 'Default'}`, 'ACTIONS');
        recordStaffAction(req.session.user);
        res.json({ message: 'Nickname updated successfully.' });
    } catch (e) {
        res.status(500).json({ message: 'Failed to update nickname. Check bot permissions.' });
    }
});

app.post('/api/channel/lock', checkAuth, rateLimit(25, 60000), requirePerm('channels_manage', true), async (req, res) => {
    const { channelId, mode } = req.body;
    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const channel = await guild.channels.fetch(channelId).catch(() => null);
        if (!channel || !channel.permissionOverwrites) {
            return res.status(404).json({ message: 'Channel not found or does not support locking.' });
        }

        const allowSend = mode === 'unlock' ? null : false;
        await channel.permissionOverwrites.edit(guild.roles.everyone, {
            SendMessages: allowSend
        });

        recordStaffAction(req.session.user);

        if (mode === 'unlock') {
            addLog('UNLOCK', `Unlocked channel #${channel.name} (${channel.id})`, 'ACTIONS');
            return res.json({ message: 'Channel unlocked successfully.' });
        }

        addLog('LOCK', `Locked channel #${channel.name} (${channel.id})`, 'ACTIONS');
        res.json({ message: 'Channel locked successfully.' });
    } catch (e) {
        res.status(500).json({ message: 'Failed updating channel permissions.' });
    }
});

app.post('/api/channel/create', checkAuth, rateLimit(15, 60000), requirePerm('channels_manage', true), async (req, res) => {
    const { name, type } = req.body;
    if (!name) return res.status(400).json({ message: 'Channel name is required.' });

    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const channelType = type === 'voice' ? ChannelType.GuildVoice : ChannelType.GuildText;
        const created = await guild.channels.create({
            name: name.slice(0, 100),
            type: channelType
        });

        addLog('CHANNEL_CREATE', `Created channel ${created.name} (${created.id})`, 'ACTIONS');
        recordStaffAction(req.session.user);
        res.json({ message: `Channel ${created.name} created successfully.` });
    } catch (e) {
        res.status(500).json({ message: 'Failed creating channel. Check bot permissions.' });
    }
});

app.post('/api/channel/message', checkAuth, rateLimit(25, 60000), requirePerm('messages_send', true), async (req, res) => {
    const { channelId, message } = req.body;
    if (!channelId || !message) {
        return res.status(400).json({ message: 'Select a channel and enter a message.' });
    }

    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const channel = await guild.channels.fetch(channelId).catch(() => null);
        if (!channel || !channel.isTextBased()) {
            return res.status(404).json({ message: 'Channel not found or does not accept text messages.' });
        }

        await channel.send(message);
        addLog('CHANNEL_MSG', `Sent message to #${channel.name} (${channel.id})`, 'ACTIONS');
        recordStaffAction(req.session.user);
        res.json({ message: 'Message sent to channel successfully.' });
    } catch (e) {
        res.status(500).json({ message: 'Failed sending message to channel.' });
    }
});

app.post('/api/dm', checkAuth, rateLimit(25, 60000), requirePerm('messages_send', true), async (req, res) => {
    const { userId, message } = req.body;
    if (!userId || !message) {
        return res.status(400).json({ message: 'Enter User ID and message text.' });
    }

    try {
        const user = await client.users.fetch(userId).catch(() => null);
        if (!user) {
            return res.status(404).json({ message: 'User not found.' });
        }

        await user.send(`Staff Message:\n\n${message}`);
        addLog('DM', `Sent DM to ${user.tag} (${user.id})`, 'ACTIONS');
        recordStaffAction(req.session.user);
        res.json({ message: 'Direct message sent successfully.' });
    } catch (e) {
        res.status(500).json({ message: 'Failed to send DM. The user may have DMs disabled.' });
    }
});

app.post('/api/suspend', checkAuth, rateLimit(25, 60000), requirePerm('suspend_manage', true), async (req, res) => {
    const { userId, reason, mode } = req.body;
    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member) return res.status(404).json({ message: 'Member not found in the server.' });

        if (mode === 'unsuspend') {
            await member.roles.remove(SUSPEND_ROLE_ID);
            try {
                await member.send(`Notice:\nYour server services have been restored.\nReason: ${reason}`);
            } catch (err) {}

            addLog('UNSUSPEND', `Unsuspended ${member.user.tag} - Reason: ${reason}`, 'ACTIONS');
            recordStaffAction(req.session.user);
            return res.json({ message: 'Member services restored successfully.' });
        }

        const rolesToRemove = member.roles.cache.filter(r => r.id !== guild.id && r.managed === false && r.id !== SUSPEND_ROLE_ID);
        await member.roles.remove(rolesToRemove);
        await member.roles.add(SUSPEND_ROLE_ID);

        try {
            await member.send(`Notice:\nYour server services have been suspended.\nReason: ${reason}`);
        } catch (err) {}

        addLog('SUSPEND', `Suspended ${member.user.tag} - Reason: ${reason}`, 'ACTIONS');
        recordStaffAction(req.session.user);
        res.json({ message: 'Member suspended and roles stripped successfully.' });
    } catch (e) {
        res.status(500).json({ message: 'Failed to suspend member. Ensure bot role is higher than all roles.' });
    }
});

app.post('/api/broadcast', checkAuth, rateLimit(5, 60000), requirePerm('messages_send', true), async (req, res) => {
    const { message } = req.body;
    if (!message) return res.status(400).json({ message: 'Message cannot be empty.' });

    try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const members = await guild.members.fetch();
        let successCount = 0;
        let failedCount = 0;

        for (const [, member] of members) {
            if (!member.user.bot) {
                try {
                    await member.send(`Staff Announcement:\n\n${message}`);
                    successCount++;
                } catch (err) {
                    failedCount++;
                }
                await sleep(250);
            }
        }
        addLog('BROADCAST', `Broadcast sent to ${successCount} members (Failed: ${failedCount})`, 'ACTIONS');
        recordStaffAction(req.session.user);
        res.json({ message: `Sent to ${successCount} members (Failed: ${failedCount}).` });
    } catch (e) {
        res.status(500).json({ message: 'Error occurred during broadcast.' });
    }
});

client.on('guildBanAdd', async (ban) => {
    try {
        const guild = ban.guild;
        let executorLabel = 'Unknown';
        let reason = ban.reason || 'No reason recorded';

        if (guild && guild.members && guild.members.me && guild.members.me.permissions.has('ViewAuditLog')) {
            const logs = await guild.fetchAuditLogs({
                type: AuditLogEvent.MemberBanAdd,
                limit: 5
            }).catch(() => null);

            if (logs && logs.entries) {
                const now = Date.now();
                const entry = logs.entries.find(e =>
                    e.target &&
                    e.target.id === ban.user.id &&
                    now - e.createdTimestamp < 15000
                );
                if (entry) {
                    if (entry.executor) {
                        executorLabel = `${entry.executor.tag} (${entry.executor.id})`;
                    }
                    if (entry.reason) {
                        reason = entry.reason;
                    }
                }
            }
        }

        await sendBanWarning(guild, ban.user, reason, executorLabel);

        const now = Date.now();
        banSpikeTracker.push({ time: now, executor: executorLabel });
        while (banSpikeTracker.length && now - banSpikeTracker[0].time > 60000) {
            banSpikeTracker.shift();
        }
        if (banSpikeTracker.length >= 5) {
            banSpikeTracker.length = 0;
            await createSecurityAlert({
                title: 'Mass Ban Spike Detected',
                description: '5 or more bans detected within one minute.',
                executorName: executorLabel,
                eventName: 'Mass Ban',
                targetLabel: ban.user ? `${ban.user.tag} (${ban.user.id})` : 'Multiple Members',
                sendDiscord: true
            });
        }
    } catch (err) {
        console.error('guildBanAdd warning error:', err.message);
    }
});

client.on('channelDelete', async (channel) => {
    try {
        const guild = channel.guild;
        const actor = await fetchRecentAuditExecutor(guild, AuditLogEvent.ChannelDelete, channel.id);
        const now = Date.now();
        channelDeleteTracker.push({ time: now, executor: actor.name || 'Unknown' });
        while (channelDeleteTracker.length && now - channelDeleteTracker[0].time > 60000) {
            channelDeleteTracker.shift();
        }
        if (channelDeleteTracker.length >= 5) {
            channelDeleteTracker.length = 0;
            await createSecurityAlert({
                title: 'Mass Channel Deletion',
                description: '5 or more channels deleted within one minute.',
                executorName: actor.name || 'Unknown',
                executorId: actor.id || '',
                eventName: 'Channel Deletion',
                targetLabel: `#${channel.name || channel.id}`,
                sendDiscord: true
            });
        }
    } catch (err) {
        console.error('channelDelete alert error:', err.message);
    }
});

client.on('roleUpdate', async (oldRole, newRole) => {
    try {
        const isManagementRole =
            newRole.id === REQUIRED_ROLE_ID ||
            newRole.name.toLowerCase() === REQUIRED_ROLE_NAME.toLowerCase();
        if (!isManagementRole) return;
        if (oldRole.permissions.bitfield === newRole.permissions.bitfield) return;

        const actor = await fetchRecentAuditExecutor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
        await createSecurityAlert({
            title: 'Sensitive Role Modified',
            description: 'Permissions on the Management role were changed.',
            executorName: actor.name || 'Unknown',
            executorId: actor.id || '',
            eventName: 'Role Permission Update',
            targetLabel: newRole.name,
            sendDiscord: true
        });
    } catch (err) {
        console.error('roleUpdate alert error:', err.message);
    }
});

client.on('roleDelete', async (role) => {
    try {
        const isImportantRole =
            role.id === REQUIRED_ROLE_ID ||
            role.id === SUSPEND_ROLE_ID ||
            role.permissions.has('Administrator') ||
            ['admin', 'management', 'staff'].some(k => role.name.toLowerCase().includes(k));
        if (!isImportantRole) return;

        const actor = await fetchRecentAuditExecutor(role.guild, AuditLogEvent.RoleDelete, role.id);
        await createSecurityAlert({
            title: 'Important Role Deleted',
            description: 'A critical server role was deleted.',
            executorName: actor.name || 'Unknown',
            executorId: actor.id || '',
            eventName: 'Role Deletion',
            targetLabel: `${role.name} (${role.id})`,
            sendDiscord: true
        });
    } catch (err) {
        console.error('roleDelete alert error:', err.message);
    }
});

client.on('shardDisconnect', (event, shardId) => {
    createSecurityAlert({
        title: 'Bot Disconnected',
        description: `Bot disconnected from Discord (Shard ${shardId}).`,
        executorName: 'System',
        eventName: 'Bot Disconnect',
        targetLabel: client.user ? client.user.tag : 'TOX Shield',
        sendDiscord: false
    });
});

client.on('guildMemberUpdate', (oldM, newM) => {
    newM.roles.cache.filter(r => !oldM.roles.cache.has(r.id)).forEach(r => {
        if (['admin', 'streamer', 'staff', 'management'].some(n => r.name.toLowerCase().includes(n))) {
            addLog('ROLE', `Updated role [${r.name}] for ${newM.user.tag}`, 'ROLES');
        }
    });
});

client.on('guildMemberAdd', m => {
    if (m.user.bot) addLog('BOT', `Bot joined: ${m.user.tag}`, 'BOTS');
});

client.once('clientReady', async () => {
    console.log(`[BOT] ${client.user.tag} connected and ready`);
    await syncAllStoresFromDiscord();
});
app.listen(PORT, () => console.log(`[WEB] Running on port ${PORT}`));
client.login(process.env.TOKEN);