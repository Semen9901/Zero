/* =====================================================================
   zero v16 — server.js
   Сигнальный сервер: комнаты, присутствие, маршрутизация, P2P-сигналинг
   ===================================================================== */

import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(express.static(__dirname));

/* =====================================================================
   ХРАНИЛИЩЕ НА СЕРВЕРЕ (в памяти)
   ===================================================================== */
const serverState = {
    // userId -> { socketId, code, name, color, avatar, status, rooms: Set }
    users: new Map(),
    // roomId -> { members: Set<userId>, createdAt, createdBy }
    rooms: new Map(),
    // socketId -> userId
    sockets: new Map()
};

/* =====================================================================
   УТИЛИТЫ
   ===================================================================== */
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

function broadcastToRoom(roomId, event, data, excludeSocketId = null) {
    const room = serverState.rooms.get(roomId);
    if (!room) return;
    room.members.forEach(userId => {
        const user = serverState.users.get(userId);
        if (user && user.socketId !== excludeSocketId) {
            io.to(user.socketId).emit(event, data);
        }
    });
}

function getRoomMembers(roomId) {
    const room = serverState.rooms.get(roomId);
    if (!room) return [];
    return [...room.members].map(id => {
        const u = serverState.users.get(id);
        return u ? { id: u.userId, code: u.code, name: u.name, color: u.color, avatar: u.avatar, status: u.status } : null;
    }).filter(Boolean);
}

function getUserByCode(code) {
    for (const [userId, user] of serverState.users) {
        if (user.code === code) return user;
    }
    return null;
}

/* =====================================================================
   SOCKET.IO — ОСНОВНАЯ ЛОГИКА
   ===================================================================== */
io.on('connection', (socket) => {
    console.log(`[WS] Connected: ${socket.id}`);

    /* ============ РЕГИСТРАЦИЯ ПОЛЬЗОВАТЕЛЯ ============ */
    socket.on('register', (data) => {
        const { userId, code, name, color, avatar, status } = data || {};
        if (!userId || !code) return;

        // Убираем старую сессию этого пользователя, если была
        const oldUser = serverState.users.get(userId);
        if (oldUser && oldUser.socketId !== socket.id) {
            io.to(oldUser.socketId).emit('force-disconnect', { reason: 'duplicate-session' });
            serverState.sockets.delete(oldUser.socketId);
        }

        // Регистрируем
        const user = {
            userId, code, name: name || 'Пользователь',
            color: color || '#2563eb', avatar: avatar || null,
            status: status || 'online',
            socketId: socket.id,
            rooms: new Set()
        };
        serverState.users.set(userId, user);
        serverState.sockets.set(socket.id, userId);

        // Уведомляем всех о новом онлайне
        io.emit('presence', { userId, code, status: user.status, online: true });

        // Отправляем пользователю список онлайн
        const onlineUsers = [];
        for (const [id, u] of serverState.users) {
            if (id !== userId) {
                onlineUsers.push({ userId: id, code: u.code, name: u.name, color: u.color, avatar: u.avatar, status: u.status });
            }
        }
        socket.emit('online-list', { users: onlineUsers });

        console.log(`[WS] Registered: ${name} (${code})`);
    });

    /* ============ ПРИСУТСТВИЕ ============ */
    socket.on('presence-update', (data) => {
        const userId = serverState.sockets.get(socket.id);
        if (!userId) return;
        const user = serverState.users.get(userId);
        if (!user) return;

        user.status = data.status || 'online';
        if (data.name) user.name = data.name;
        if (data.color) user.color = data.color;
        if (data.avatar !== undefined) user.avatar = data.avatar;

        io.emit('presence', { userId, code: user.code, status: user.status, online: true });
    });

    /* ============ ПОИСК ПОЛЬЗОВАТЕЛЯ ПО КОДУ ============ */
    socket.on('lookup', (data) => {
        const { code } = data || {};
        if (!code) return;
        const target = getUserByCode(code);
        if (target) {
            socket.emit('lookup-result', {
                found: true,
                user: {
                    userId: target.userId, code: target.code, name: target.name,
                    color: target.color, avatar: target.avatar, status: target.status
                }
            });
        } else {
            socket.emit('lookup-result', { found: false });
        }
    });

    /* ============ КОМНАТЫ (1-на-1 и группы) ============ */
    socket.on('room-join', (data) => {
        const { roomId } = data || {};
        const userId = serverState.sockets.get(socket.id);
        if (!userId || !roomId) return;

        if (!serverState.rooms.has(roomId)) {
            serverState.rooms.set(roomId, {
                members: new Set(),
                createdAt: Date.now(),
                createdBy: userId
            });
        }
        const room = serverState.rooms.get(roomId);
        room.members.add(userId);
        const user = serverState.users.get(userId);
        if (user) user.rooms.add(roomId);

        socket.join(roomId);

        // Отправляем участнику список членов комнаты
        socket.emit('room-members', { roomId, members: getRoomMembers(roomId) });

        // Уведомляем остальных
        socket.to(roomId).emit('room-peer-joined', {
            roomId,
            user: user ? { id: user.userId, code: user.code, name: user.name, color: user.color, avatar: user.avatar, status: user.status } : null
        });

        console.log(`[WS] ${user?.name} joined room ${roomId}`);
    });

    socket.on('room-leave', (data) => {
        const { roomId } = data || {};
        const userId = serverState.sockets.get(socket.id);
        if (!userId || !roomId) return;

        const room = serverState.rooms.get(roomId);
        if (room) {
            room.members.delete(userId);
            if (room.members.size === 0) serverState.rooms.delete(roomId);
        }
        const user = serverState.users.get(userId);
        if (user) user.rooms.delete(roomId);

        socket.leave(roomId);
        socket.to(roomId).emit('room-peer-left', { roomId, userId });
    });

    /* ============ СООБЩЕНИЯ В КОМНАТУ ============ */
    socket.on('room-message', (data) => {
        const { roomId, message } = data || {};
        const userId = serverState.sockets.get(socket.id);
        if (!userId || !roomId || !message) return;

        const user = serverState.users.get(userId);
        if (!user) return;

        const room = serverState.rooms.get(roomId);
        if (!room || !room.members.has(userId)) {
            socket.emit('error', { code: 'NOT_IN_ROOM', message: 'Вы не в комнате' });
            return;
        }

        // Пересылаем всем в комнате, кроме отправителя
        socket.to(roomId).emit('room-message', {
            roomId,
            message: {
                ...message,
                from: user.userId,
                fromName: user.name,
                fromColor: user.color,
                fromCode: user.code,
                fromAvatar: user.avatar
            }
        });

        // Подтверждение отправителю
        socket.emit('room-message-ack', { roomId, msgId: message.id });
    });

    /* ============ P2P СИГНАЛИНГ (через сервер) ============ */
    socket.on('p2p-signal', (data) => {
        const { toUserId, payload } = data || {};
        const fromUserId = serverState.sockets.get(socket.id);
        if (!fromUserId || !toUserId || !payload) return;

        const target = serverState.users.get(toUserId);
        if (!target) {
            socket.emit('p2p-signal-error', { toUserId, error: 'Пользователь не в сети' });
            return;
        }

        io.to(target.socketId).emit('p2p-signal', {
            fromUserId,
            fromUser: serverState.users.get(fromUserId),
            payload
        });
    });

    /* ============ ЗАПРОСЫ В ДРУЗЬЯ (через сервер) ============ */
    socket.on('friend-request', (data) => {
        const { toCode, fromUser } = data || {};
        const target = getUserByCode(toCode);
        if (!target) {
            socket.emit('friend-request-error', { toCode, error: 'Пользователь не найден' });
            return;
        }
        io.to(target.socketId).emit('friend-request', { fromCode: fromUser.code, fromUser });
        socket.emit('friend-request-sent', { toCode });
    });

    socket.on('friend-accept', (data) => {
        const { toCode, fromUser } = data || {};
        const target = getUserByCode(toCode);
        if (!target) return;
        io.to(target.socketId).emit('friend-accept', { fromCode: fromUser.code, fromUser });
    });

    /* ============ ОТКЛЮЧЕНИЕ ============ */
    socket.on('disconnect', () => {
        const userId = serverState.sockets.get(socket.id);
        serverState.sockets.delete(socket.id);

        if (userId) {
            const user = serverState.users.get(userId);
            if (user) {
                // Убираем из всех комнат
                user.rooms.forEach(roomId => {
                    const room = serverState.rooms.get(roomId);
                    if (room) {
                        room.members.delete(userId);
                        if (room.members.size === 0) serverState.rooms.delete(roomId);
                    }
                    socket.to(roomId).emit('room-peer-left', { roomId, userId });
                });

                serverState.users.delete(userId);
                io.emit('presence', { userId, code: user.code, online: false });
                console.log(`[WS] Disconnected: ${user.name} (${user.code})`);
            }
        }
    });
});

/* =====================================================================
   ЗАПУСК
   ===================================================================== */
httpServer.listen(PORT, () => {
    console.log(`✅ zero server: http://localhost:${PORT}`);
    console.log(`   WebSocket: ws://localhost:${PORT}`);
});