const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const db = new Database(path.join(__dirname, 'messenger.db'));

// Enable WAL mode for better concurrent performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ─── SCHEMA ───

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    avatar_url TEXT DEFAULT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    name TEXT,
    type TEXT NOT NULL DEFAULT 'group',
    created_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS room_members (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (room_id, user_id),
    FOREIGN KEY (room_id) REFERENCES rooms(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    content TEXT,
    type TEXT NOT NULL DEFAULT 'text',
    file_url TEXT,
    file_name TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (room_id) REFERENCES rooms(id),
    FOREIGN KEY (sender_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS read_receipts (
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    read_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (message_id, user_id),
    FOREIGN KEY (message_id) REFERENCES messages(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS reactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(message_id, user_id, emoji),
    FOREIGN KEY (message_id) REFERENCES messages(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_room_members_user ON room_members(user_id);
`);

// ─── USER OPERATIONS ───

function createUser(username, password, displayName) {
  const id = uuidv4();
  const passwordHash = bcrypt.hashSync(password, 10);
  try {
    db.prepare('INSERT INTO users (id, username, password_hash, display_name) VALUES (?, ?, ?, ?)')
      .run(id, username, passwordHash, displayName);
    return { userId: id, username, displayName };
  } catch (e) {
    if (e.message.includes('UNIQUE')) throw new Error('Username already exists');
    throw e;
  }
}

function loginUser(username, password) {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user) return null;
  if (!bcrypt.compareSync(password, user.password_hash)) return null;
  return { userId: user.id, username: user.username, displayName: user.display_name };
}

function searchUsers(query) {
  return db.prepare('SELECT id as userId, username, display_name as displayName FROM users WHERE username LIKE ? OR display_name LIKE ? LIMIT 20')
    .all(`%${query}%`, `%${query}%`);
}

// ─── ROOM OPERATIONS ───

function createRoom(name, type, creatorId, memberIds) {
  const id = uuidv4();
  db.prepare('INSERT INTO rooms (id, name, type, created_by) VALUES (?, ?, ?, ?)').run(id, name, type, creatorId);
  const addMember = db.prepare('INSERT OR IGNORE INTO room_members (room_id, user_id) VALUES (?, ?)');
  const insertMembers = db.transaction((members) => {
    addMember.run(id, creatorId);
    for (const memberId of members) {
      addMember.run(id, memberId);
    }
  });
  insertMembers(memberIds);
  return { id, name, type, createdBy: creatorId };
}

function getUserRooms(userId) {
  return db.prepare(`
    SELECT r.id, r.name, r.type, r.created_by as createdBy,
      (SELECT COUNT(*) FROM room_members WHERE room_id = r.id) as memberCount,
      (SELECT content FROM messages WHERE room_id = r.id ORDER BY created_at DESC LIMIT 1) as lastMessage,
      (SELECT created_at FROM messages WHERE room_id = r.id ORDER BY created_at DESC LIMIT 1) as lastMessageAt,
      (SELECT sender_name FROM messages WHERE room_id = r.id ORDER BY created_at DESC LIMIT 1) as lastMessageSender
    FROM rooms r
    JOIN room_members rm ON r.id = rm.room_id
    WHERE rm.user_id = ?
    ORDER BY lastMessageAt DESC NULLS LAST
  `).all(userId);
}

function getRoomMembers(roomId) {
  return db.prepare(`
    SELECT u.id as userId, u.username, u.display_name as displayName
    FROM users u
    JOIN room_members rm ON u.id = rm.user_id
    WHERE rm.room_id = ?
  `).all(roomId);
}

function addRoomMember(roomId, userId) {
  db.prepare('INSERT OR IGNORE INTO room_members (room_id, user_id) VALUES (?, ?)').run(roomId, userId);
}

function getOrCreateDM(userId1, userId2) {
  // Check if DM room already exists between these two users
  const existing = db.prepare(`
    SELECT r.id, r.name, r.type FROM rooms r
    WHERE r.type = 'dm'
    AND EXISTS (SELECT 1 FROM room_members WHERE room_id = r.id AND user_id = ?)
    AND EXISTS (SELECT 1 FROM room_members WHERE room_id = r.id AND user_id = ?)
  `).get(userId1, userId2);

  if (existing) return existing;

  const user2 = db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId2);
  const user1 = db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId1);
  const roomName = `${user1.display_name}, ${user2.display_name}`;

  return createRoom(roomName, 'dm', userId1, [userId2]);
}

// ─── MESSAGE OPERATIONS ───

function addMessage(roomId, senderId, senderName, content, type, fileUrl, fileName) {
  const id = uuidv4();
  const createdAt = new Date().toISOString();
  db.prepare('INSERT INTO messages (id, room_id, sender_id, sender_name, content, type, file_url, file_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, roomId, senderId, senderName, content, type, fileUrl || null, fileName || null, createdAt);
  return { id, roomId, senderId, senderName, content, type, fileUrl, fileName, createdAt };
}

function getMessages(roomId, limit, before) {
  if (before) {
    return db.prepare('SELECT * FROM messages WHERE room_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?')
      .all(roomId, before, limit).reverse();
  }
  return db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(roomId, limit).reverse();
}

// ─── READ RECEIPTS ───

function markAsRead(messageId, userId) {
  db.prepare('INSERT OR IGNORE INTO read_receipts (message_id, user_id) VALUES (?, ?)').run(messageId, userId);
}

function getReadReceipts(messageId) {
  return db.prepare(`
    SELECT u.id as userId, u.display_name as displayName, rr.read_at as readAt
    FROM read_receipts rr JOIN users u ON rr.user_id = u.id
    WHERE rr.message_id = ?
  `).all(messageId);
}

// ─── REACTIONS ───

function addReaction(messageId, userId, emoji) {
  db.prepare('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)').run(messageId, userId, emoji);
}

function removeReaction(messageId, userId, emoji) {
  db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(messageId, userId, emoji);
}

function getReactions(messageId) {
  return db.prepare(`
    SELECT emoji, COUNT(*) as count, GROUP_CONCAT(u.display_name) as users
    FROM reactions r JOIN users u ON r.user_id = u.id
    WHERE r.message_id = ?
    GROUP BY emoji
  `).all(messageId);
}

module.exports = {
  createUser, loginUser, searchUsers,
  createRoom, getUserRooms, getRoomMembers, addRoomMember, getOrCreateDM,
  addMessage, getMessages,
  markAsRead, getReadReceipts,
  addReaction, removeReaction, getReactions
};
