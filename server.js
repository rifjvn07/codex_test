const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const db = require('./db');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'public/uploads')));

// File upload config
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, 'public/uploads')),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${uuidv4()}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

// Track online users: { socketId: { userId, username } }
const onlineUsers = new Map();

function getUserSockets(userId) {
  const sockets = [];
  for (const [socketId, user] of onlineUsers) {
    if (user.userId === userId) sockets.push(socketId);
  }
  return sockets;
}

function broadcastOnlineUsers() {
  const users = [];
  const seen = new Set();
  for (const [, user] of onlineUsers) {
    if (!seen.has(user.userId)) {
      seen.add(user.userId);
      users.push({ userId: user.userId, username: user.username });
    }
  }
  io.emit('online-users', users);
}

// ─── AUTH ROUTES ───

app.post('/api/register', (req, res) => {
  const { username, password, displayName } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
  try {
    const result = db.createUser(username, password, displayName || username);
    res.json({ userId: result.userId, username, displayName: displayName || username });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
  const user = db.loginUser(username, password);
  if (!user) return res.status(401).json({ error: 'Invalid credentials' });
  res.json(user);
});

// ─── ROOM ROUTES ───

app.post('/api/rooms', (req, res) => {
  const { name, type, creatorId, memberIds } = req.body;
  try {
    const room = db.createRoom(name, type || 'group', creatorId, memberIds || []);
    res.json(room);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/rooms/:userId', (req, res) => {
  const rooms = db.getUserRooms(req.params.userId);
  res.json(rooms);
});

app.get('/api/rooms/:roomId/members', (req, res) => {
  const members = db.getRoomMembers(req.params.roomId);
  res.json(members);
});

app.post('/api/rooms/:roomId/join', (req, res) => {
  const { userId } = req.body;
  db.addRoomMember(req.params.roomId, userId);
  res.json({ success: true });
});

// ─── DM ROUTE ───

app.post('/api/dm', (req, res) => {
  const { userId1, userId2 } = req.body;
  const room = db.getOrCreateDM(userId1, userId2);
  res.json(room);
});

// ─── MESSAGE ROUTES ───

app.get('/api/messages/:roomId', (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  const before = req.query.before || null;
  const messages = db.getMessages(req.params.roomId, limit, before);
  res.json(messages);
});

// ─── FILE UPLOAD ───

app.post('/api/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const fileUrl = `/uploads/${req.file.filename}`;
  const fileType = req.file.mimetype.startsWith('image/') ? 'image' : 'file';
  res.json({ fileUrl, fileName: req.file.originalname, fileType, mimeType: req.file.mimetype });
});

// ─── USER SEARCH ───

app.get('/api/users/search', (req, res) => {
  const q = req.query.q || '';
  if (q.length < 1) return res.json([]);
  const users = db.searchUsers(q);
  res.json(users);
});

// ─── SOCKET.IO ───

io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id);

  socket.on('user-login', ({ userId, username }) => {
    onlineUsers.set(socket.id, { userId, username });
    // Join all user's rooms
    const rooms = db.getUserRooms(userId);
    rooms.forEach(room => socket.join(`room:${room.id}`));
    broadcastOnlineUsers();
  });

  socket.on('join-room', ({ roomId }) => {
    socket.join(`room:${roomId}`);
  });

  socket.on('send-message', (data) => {
    const { roomId, senderId, senderName, content, type, fileUrl, fileName } = data;
    const message = db.addMessage(roomId, senderId, senderName, content, type || 'text', fileUrl, fileName);
    io.to(`room:${roomId}`).emit('new-message', message);
  });

  socket.on('typing', ({ roomId, username }) => {
    socket.to(`room:${roomId}`).emit('user-typing', { roomId, username });
  });

  socket.on('stop-typing', ({ roomId, username }) => {
    socket.to(`room:${roomId}`).emit('user-stop-typing', { roomId, username });
  });

  socket.on('read-message', ({ messageId, roomId, userId }) => {
    db.markAsRead(messageId, userId);
    const readBy = db.getReadReceipts(messageId);
    io.to(`room:${roomId}`).emit('message-read', { messageId, readBy });
  });

  socket.on('add-reaction', ({ messageId, roomId, userId, emoji }) => {
    db.addReaction(messageId, userId, emoji);
    const reactions = db.getReactions(messageId);
    io.to(`room:${roomId}`).emit('reaction-updated', { messageId, reactions });
  });

  socket.on('remove-reaction', ({ messageId, roomId, userId, emoji }) => {
    db.removeReaction(messageId, userId, emoji);
    const reactions = db.getReactions(messageId);
    io.to(`room:${roomId}`).emit('reaction-updated', { messageId, reactions });
  });

  socket.on('disconnect', () => {
    onlineUsers.delete(socket.id);
    broadcastOnlineUsers();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Messenger server running on http://localhost:${PORT}`);
});
