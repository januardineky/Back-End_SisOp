import { Server, Socket } from 'socket.io';
import { pool } from '../../config/db';
import { MIN_PLAYERS, PLAYERS_REQUIRED_MESSAGE, ROOM_MAX_PLAYERS } from '../../config/gameRules';
import {
  getRoomIdByCode,
  getRoomPlayersWithUsers,
  addPlayerToRoom,
  removePlayerFromRoom,
  setPlayerReady,
  kickPlayer,
  startTournament,
  checkAllPlayersReady,
  getPlayerCount,
  transferRoomHost,
} from '../../modules/rooms/rooms.service';
import {
  abortMinigameRoom,
  markMinigameDisconnected,
  markMinigameReconnected,
  removeMinigamePlayer,
  transferMinigameHost,
} from './minigame.handler';
import {
  abortStickBrawlRoom,
  markStickBrawlDisconnected,
  markStickBrawlReconnected,
  removeStickBrawlPlayer,
  transferStickBrawlHost,
} from './stickbrawl.handler';
import {
  abortJellyfishRoom,
  markJellyfishDisconnected,
  markJellyfishReconnected,
  removeJellyfishPlayer,
  transferJellyfishHost,
} from './jellyfish.handler';
import { SOCKET_EVENTS } from '../events';
import { notifyRoomsUpdated } from '../notify';
import { getUserById } from '../../modules/auth/auth.service';
import { ServerToClientEvents, ClientToServerEvents, InterServerEvents, SocketData, RoomState, RoomPlayerWithUser } from '../../types';

type LobbySocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
type LobbyServer = Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;


const userSocketMap = new Map<string, Map<string, string>>(); 

function getUserSockets(roomCode: string): Map<string, string> {
  if (!userSocketMap.has(roomCode)) {
    userSocketMap.set(roomCode, new Map());
  }
  return userSocketMap.get(roomCode)!;
}

function removeUserSocket(roomCode: string, userId: string): void {
  const roomMap = userSocketMap.get(roomCode);
  if (roomMap) {
    roomMap.delete(userId);
    if (roomMap.size === 0) {
      userSocketMap.delete(roomCode);
    }
  }
}

const PLAYER_GRACE_MS = 10_000;
const ACTIVE_ROOM_STATUSES = new Set(['starting', 'playing']);
const playerGraceTimers = new Map<
  string,
  { timer: ReturnType<typeof setTimeout>; userId: string; isHost: boolean }
>();

const graceKey = (code: string, userId: string): string => `${code}:${userId}`;

function cancelPlayerGrace(code: string, userId: string): { isHost: boolean } | null {
  const key = graceKey(code, userId);
  const pending = playerGraceTimers.get(key);
  if (!pending || pending.userId !== userId) return null;
  clearTimeout(pending.timer);
  playerGraceTimers.delete(key);
  return { isHost: pending.isHost };
}

function markGameDisconnected(code: string, userId: string): void {
  markMinigameDisconnected(code, userId);
  markStickBrawlDisconnected(code, userId);
  markJellyfishDisconnected(code, userId);
}

function markGameReconnected(code: string, userId: string): void {
  markMinigameReconnected(code, userId);
  markStickBrawlReconnected(code, userId);
  markJellyfishReconnected(code, userId);
}

function removeGamePlayer(code: string, userId: string): void {
  removeMinigamePlayer(code, userId);
  removeStickBrawlPlayer(code, userId);
  removeJellyfishPlayer(code, userId);
}

async function broadcastRoomState(
  io: LobbyServer,
  code: string,
  roomId: string,
): Promise<void> {
  const [players, roomResult] = await Promise.all([
    getRoomPlayersWithUsers(roomId),
    pool.query<{ name: string; status: RoomState['room']['status'] }>(
      `SELECT name, status FROM rooms WHERE id = $1`,
      [roomId],
    ),
  ]);
  const remotes = await io.in(code).fetchSockets();
  const room = roomResult.rows[0];

  for (const remote of remotes) {
    const userId = (remote.data as SocketData).userId;
    if (!userId) continue;
    remote.emit(SOCKET_EVENTS.SERVER.ROOM_STATE, {
      room: {
        roomId,
        code,
        name: room?.name || '',
        status: room?.status || 'playing',
        maxPlayers: ROOM_MAX_PLAYERS,
      },
      players,
      me: {
        userId,
        isHost: players.some((player) => player.userId === userId && player.isHost),
      },
    });
  }
}

function abortActiveGames(code: string, message: string): void {
  abortMinigameRoom(code, message);
  abortStickBrawlRoom(code, message);
  abortJellyfishRoom(code, message);
}

async function finalizePlayerExit(
  io: LobbyServer,
  code: string,
  roomId: string,
  userId: string,
  isHost: boolean,
  reason: string,
  notifyLeave = true,
): Promise<void> {
  const players = await getRoomPlayersWithUsers(roomId);
  const exiting = players.find((player) => player.userId === userId);
  const remaining = players.filter((player) => player.userId !== userId);

  await removePlayerFromRoom(roomId, userId);
  removeUserSocket(code, userId);
  removeGamePlayer(code, userId);

  if (exiting && notifyLeave) {
    io.to(code).emit(SOCKET_EVENTS.SERVER.ROOM_PLAYER_LEFT, {
      userId,
      name: exiting.name,
    });
  }

  const currentStatus = await pool.query<{ status: RoomState['room']['status'] }>(
    `SELECT status FROM rooms WHERE id = $1`,
    [roomId],
  );
  if (currentStatus.rows[0]?.status === 'finished') {
    notifyRoomsUpdated();
    return;
  }

  if (remaining.length < MIN_PLAYERS) {
    await pool.query(`UPDATE rooms SET status = 'finished' WHERE id = $1`, [roomId]);
    abortActiveGames(code, `Pemain kurang dari ${MIN_PLAYERS}. Permainan dibatalkan.`);
    io.to(code).emit(SOCKET_EVENTS.SERVER.ROOM_DISBANDED, { reason });
    userSocketMap.delete(code);
  } else {
    if (isHost) {
      const newHost = remaining[0];
      const transferred = await transferRoomHost(roomId, newHost.userId);
      if (transferred) {
        transferMinigameHost(code, newHost.userId);
        transferStickBrawlHost(code, newHost.userId);
        transferJellyfishHost(code, newHost.userId);
        io.to(code).emit(SOCKET_EVENTS.SERVER.TOAST, {
          type: 'info',
          message: `${newHost.name} sekarang menjadi host`,
        });
      }
    }
    await broadcastRoomState(io, code, roomId);
  }

  notifyRoomsUpdated();
}

function startPlayerGrace(
  io: LobbyServer,
  code: string,
  roomId: string,
  userId: string,
  isHost: boolean,
  playerName: string,
): void {
  const key = graceKey(code, userId);
  if (playerGraceTimers.has(key)) return;

  io.to(code).emit(SOCKET_EVENTS.SERVER.TOAST, {
    type: 'info',
    message: `${isHost ? 'Host' : playerName} terputus. Menunggu ${
      PLAYER_GRACE_MS / 1000
    } detik untuk reconnect...`,
  });

  const timer = setTimeout(() => {
    playerGraceTimers.delete(key);
    void finalizePlayerExit(
      io,
      code,
      roomId,
      userId,
      isHost,
      isHost ? 'HOST_DISCONNECTED' : 'PLAYER_DISCONNECTED',
    ).catch((error) => {
      console.error('Player grace expiry error:', error);
    });
  }, PLAYER_GRACE_MS);

  playerGraceTimers.set(key, { timer, userId, isHost });
}

export function setupLobbyHandlers(io: LobbyServer, socket: LobbySocket) {
  
  socket.on(SOCKET_EVENTS.CLIENT.AUTH, async (userId: string) => {
    socket.data.userId = userId;

    const user = await getUserById(userId);
    if (user) {
      socket.data.userName = user.name;
      socket.data.avatarColor = user.avatarColor;
      console.log(`🔐 Socket authenticated: ${userId} (${user.name})`);
    } else {
      
      console.log(`⚠️ Socket auth FAILED (user not found): ${userId}`);
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: 'Sesi tamu kedaluwarsa. Refresh halaman dan masukkan nama lagi.',
      });
    }
  });

  
  socket.on(SOCKET_EVENTS.CLIENT.ROOM_JOIN, async ({ code }) => {
    const userId = socket.data.userId;
    if (!userId) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: 'Silakan login terlebih dahulu',
      });
      return;
    }

    const upperCode = code.toUpperCase();
    const roomId = await getRoomIdByCode(upperCode);

    if (!roomId) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: 'Kode room tidak ditemukan',
      });
      return;
    }

    const roomStatusResult = await pool.query(
      `SELECT status FROM rooms WHERE id = $1`,
      [roomId]
    );
    const roomStatus = roomStatusResult.rows[0]?.status;

    
    const existing = await pool.query(
      `SELECT 1 FROM room_players WHERE room_id = $1 AND user_id = $2`,
      [roomId, userId]
    );
    const isRejoin = existing.rows.length > 0;

    
    const playerCount = await getPlayerCount(roomId);
    if (playerCount >= ROOM_MAX_PLAYERS && !isRejoin) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: `Room sudah penuh (maksimal ${ROOM_MAX_PLAYERS} pemain)`,
      });
      return;
    }

    if (roomStatus !== 'waiting' && !isRejoin) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: 'Room sedang bermain. Pemain baru tidak bisa masuk.',
      });
      return;
    }

    const graceInfo = isRejoin ? cancelPlayerGrace(upperCode, userId) : null;
    if (graceInfo) {
      markGameReconnected(upperCode, userId);
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'info',
        message: graceInfo.isHost
          ? 'Kamu kembali sebagai host. Permainan dilanjutkan.'
          : 'Kamu kembali ke permainan.',
      });
      io.to(upperCode).emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'info',
        message: graceInfo.isHost
          ? 'Host kembali. Permainan dilanjutkan.'
          : 'Pemain kembali ke permainan.',
      });
    }

    
    const player = await addPlayerToRoom(roomId, userId);
    if (!player) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: 'Gagal bergabung ke room',
      });
      return;
    }

    
    socket.join(upperCode);

    
    getUserSockets(upperCode).set(userId, socket.id);

    
    const players = await getRoomPlayersWithUsers(roomId);
    const isHost = players.some(p => p.userId === userId && p.isHost);

    
    const roomState: RoomState = {
      room: {
        roomId,
        code: upperCode,
        name: '', 
        status: 'waiting',
        maxPlayers: ROOM_MAX_PLAYERS,
      },
      players,
      me: { userId, isHost },
    };

    
    const roomNameResult = await pool.query(
      `SELECT name FROM rooms WHERE id = $1`,
      [roomId]
    );
    roomState.room.name = roomNameResult.rows[0]?.name || '';

    socket.emit(SOCKET_EVENTS.SERVER.ROOM_STATE, roomState);

    
    if (!isRejoin) {
      socket.to(upperCode).emit(SOCKET_EVENTS.SERVER.ROOM_PLAYER_JOINED, player);

      
      io.to(upperCode).emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'info',
        message: `${player.name} bergabung ke room`,
      });
    }

    console.log(`👤 ${player.name} joined room ${upperCode}`);

    
    notifyRoomsUpdated();
  });

  
  socket.on(SOCKET_EVENTS.CLIENT.ROOM_LEAVE, async ({ code }) => {
    const startedAt = Date.now();
    const userId = socket.data.userId;
    if (!userId || !code) return;

    const upperCode = code.toUpperCase();
    const roomId = await getRoomIdByCode(upperCode);
    if (!roomId) return;

    
    const playerResult = await pool.query(
      `SELECT name FROM users WHERE id = $1`,
      [userId]
    );
    const playerName = playerResult.rows[0]?.name || 'Unknown';

    
    const hostCheck = await pool.query<{ hostId: string; status: RoomState['room']['status'] }>(
      `SELECT host_id as "hostId", status FROM rooms WHERE id = $1`,
      [roomId]
    );
    const isHost = hostCheck.rows[0]?.hostId === userId;
    const roomStatus = hostCheck.rows[0]?.status;
    const gameRunning = Boolean(roomStatus && ACTIVE_ROOM_STATUSES.has(roomStatus));

    if (gameRunning) {
      // Klik "Keluar" saat game: langsung hapus, tanpa grace period.
      cancelPlayerGrace(upperCode, userId);
      await finalizePlayerExit(
        io,
        upperCode,
        roomId,
        userId,
        isHost,
        isHost ? 'HOST_LEFT' : 'PLAYER_LEFT',
      );
      if (!isHost) {
        io.to(upperCode).emit(SOCKET_EVENTS.SERVER.TOAST, {
          type: 'info',
          message: `${playerName} keluar dari room`,
        });
      }
    } else {
      await removePlayerFromRoom(roomId, userId);
      removeUserSocket(upperCode, userId);

      if (isHost) {
        await pool.query(`UPDATE rooms SET status = 'finished' WHERE id = $1`, [roomId]);
        io.to(upperCode).emit(SOCKET_EVENTS.SERVER.ROOM_DISBANDED, { reason: 'HOST_LEFT' });
        userSocketMap.delete(upperCode);
      } else {
        io.to(upperCode).emit(SOCKET_EVENTS.SERVER.ROOM_PLAYER_LEFT, {
          userId,
          name: playerName,
        });
        io.to(upperCode).emit(SOCKET_EVENTS.SERVER.TOAST, {
          type: 'info',
          message: `${playerName} keluar dari room`,
        });
      }
    }

    socket.leave(upperCode);

    console.log(`👋 ${playerName} left room ${upperCode}`);

    
    
    console.log(`⏱ room:leave ${upperCode} selesai dalam ${Date.now() - startedAt} ms`);

    
    notifyRoomsUpdated();
  });

  
  socket.on(SOCKET_EVENTS.CLIENT.ROOM_SET_READY, async ({ code, isReady }) => {
    const userId = socket.data.userId;
    if (!userId) return;

    const upperCode = code.toUpperCase();
    const roomId = await getRoomIdByCode(upperCode);
    if (!roomId) return;

    
    const hostCheck = await pool.query(
      `SELECT 1 FROM room_players WHERE room_id = $1 AND user_id = $2 AND is_host = true`,
      [roomId, userId]
    );
    if (hostCheck.rows.length > 0) return; 

    await setPlayerReady(roomId, userId, isReady);

    
    io.to(upperCode).emit(SOCKET_EVENTS.SERVER.ROOM_PLAYER_READY, { userId, isReady });

    io.to(upperCode).emit(SOCKET_EVENTS.SERVER.TOAST, {
      type: 'info',
      message: isReady ? 'Pemain siap' : 'Pemain batal siap',
    });
  });

  
  socket.on(SOCKET_EVENTS.CLIENT.ROOM_KICK, async ({ code, targetUserId }) => {
    const userId = socket.data.userId;
    if (!userId) return;

    const upperCode = code.toUpperCase();
    const roomId = await getRoomIdByCode(upperCode);
    if (!roomId) return;

    const success = await kickPlayer(roomId, userId, targetUserId);
    if (!success) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: 'Gagal mengeluarkan pemain (bukan host atau target adalah host)',
      });
      return;
    }

    
    const targetSocketId = getUserSockets(upperCode).get(targetUserId);
    if (targetSocketId) {
      io.to(targetSocketId).emit(SOCKET_EVENTS.SERVER.ROOM_KICKED, { reason: 'KICKED_BY_HOST' });
      removeUserSocket(upperCode, targetUserId);
    }

    
    const targetResult = await pool.query(`SELECT name FROM users WHERE id = $1`, [targetUserId]);
    const targetName = targetResult.rows[0]?.name || 'Unknown';

    io.to(upperCode).emit(SOCKET_EVENTS.SERVER.ROOM_PLAYER_LEFT, {
      userId: targetUserId,
      name: targetName,
      reason: 'KICKED',
    });

    io.to(upperCode).emit(SOCKET_EVENTS.SERVER.TOAST, {
      type: 'info',
      message: `${targetName} dikeluarkan oleh host`,
    });

    const roomStatus = await pool.query<{ status: RoomState['room']['status'] }>(
      `SELECT status FROM rooms WHERE id = $1`,
      [roomId],
    );
    if (roomStatus.rows[0]?.status && ACTIVE_ROOM_STATUSES.has(roomStatus.rows[0].status)) {
      removeGamePlayer(upperCode, targetUserId);
      const remaining = await getPlayerCount(roomId);
      if (remaining < MIN_PLAYERS) {
        await pool.query(`UPDATE rooms SET status = 'finished' WHERE id = $1`, [roomId]);
        abortActiveGames(upperCode, `Pemain kurang dari ${MIN_PLAYERS}. Permainan dibatalkan.`);
        io.to(upperCode).emit(SOCKET_EVENTS.SERVER.ROOM_DISBANDED, { reason: 'PLAYER_KICKED' });
      }
    }

    notifyRoomsUpdated();
  });

  
  socket.on(SOCKET_EVENTS.CLIENT.TOURNAMENT_START, async ({ code }) => {
    const userId = socket.data.userId;
    if (!userId) return;

    const upperCode = code.toUpperCase();
    const roomId = await getRoomIdByCode(upperCode);
    if (!roomId) return;

    
    const hostCheck = await pool.query(
      `SELECT host_id FROM rooms WHERE id = $1`,
      [roomId]
    );
    if (hostCheck.rows[0]?.host_id !== userId) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: 'Hanya host yang bisa memulai turnamen',
      });
      return;
    }

    
    const playerCount = await getPlayerCount(roomId);
    if (playerCount < MIN_PLAYERS || playerCount > ROOM_MAX_PLAYERS) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: PLAYERS_REQUIRED_MESSAGE,
      });
      return;
    }

    
    const allReady = await checkAllPlayersReady(roomId);
    if (!allReady) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: 'Semua pemain harus siap',
      });
      return;
    }

    const started = await startTournament(roomId, userId);
    if (!started) {
      socket.emit(SOCKET_EVENTS.SERVER.TOAST, {
        type: 'error',
        message: 'Gagal memulai turnamen',
      });
      return;
    }

    
    io.to(upperCode).emit(SOCKET_EVENTS.SERVER.TOURNAMENT_STARTING, {
      countdown: 1,
      firstMinigame: 1,
    });

    
    notifyRoomsUpdated();
  });

  
  socket.on('disconnect', async () => {
    const userId = socket.data.userId;
    if (!userId) return;

    let roomsChanged = false;

    
    for (const [roomCode, userMap] of userSocketMap.entries()) {
      if (userMap.get(userId) === socket.id) {
        const roomId = await getRoomIdByCode(roomCode);
        if (roomId) {
          roomsChanged = true;

          const hostCheck = await pool.query<{ hostId: string; status: RoomState['room']['status'] }>(
            `SELECT host_id as "hostId", status FROM rooms WHERE id = $1`,
            [roomId]
          );
          const isHost = hostCheck.rows[0]?.hostId === userId;
          const roomStatus = hostCheck.rows[0]?.status;
          const gameRunning = Boolean(roomStatus && ACTIVE_ROOM_STATUSES.has(roomStatus));

          if (gameRunning) {
            // Putus koneksi saat game: semua pemain dapat grace; game tetap lanjut.
            removeUserSocket(roomCode, userId);
            markGameDisconnected(roomCode, userId);

            const playerResult = await pool.query(
              `SELECT name FROM users WHERE id = $1`,
              [userId],
            );
            startPlayerGrace(
              io,
              roomCode,
              roomId,
              userId,
              isHost,
              playerResult.rows[0]?.name || 'Pemain',
            );
          } else {
            await removePlayerFromRoom(roomId, userId);
            removeUserSocket(roomCode, userId);

            const playerResult = await pool.query(
              `SELECT name FROM users WHERE id = $1`,
              [userId]
            );
            const playerName = playerResult.rows[0]?.name || 'Unknown';

            if (isHost) {
              await pool.query(`UPDATE rooms SET status = 'finished' WHERE id = $1`, [roomId]);
              io.to(roomCode).emit(SOCKET_EVENTS.SERVER.ROOM_DISBANDED, { reason: 'HOST_DISCONNECTED' });
              userSocketMap.delete(roomCode);
            } else {
              io.to(roomCode).emit(SOCKET_EVENTS.SERVER.ROOM_PLAYER_LEFT, {
                userId,
                name: playerName,
              });
            }
          }
        } else {
          
          removeUserSocket(roomCode, userId);
        }
        
        
        
      }
    }

    
    if (roomsChanged) notifyRoomsUpdated();
  });
}