// ─── STATE ───
let currentUser = null;
let currentRoom = null;
let socket = null;
let onlineUserIds = new Set();
let typingTimeout = null;
let selectedGroupMembers = [];

// ─── DOM REFS ───
const $ = id => document.getElementById(id);

const authScreen = $('authScreen');
const appContainer = $('appContainer');
const loginForm = $('loginForm');
const registerForm = $('registerForm');
const authError = $('authError');
const roomList = $('roomList');
const chatPlaceholder = $('chatPlaceholder');
const chatView = $('chatView');
const messagesContainer = $('messagesContainer');
const messageInput = $('messageInput');
const typingIndicator = $('typingIndicator');

// ─── AUTH ───

function showError(msg) {
  authError.textContent = msg;
  authError.style.display = 'block';
  setTimeout(() => authError.style.display = 'none', 3000);
}

$('switchToRegister').addEventListener('click', () => {
  loginForm.style.display = 'none';
  registerForm.style.display = 'block';
  $('switchToRegister').style.display = 'none';
  $('switchToLogin').style.display = 'inline';
});

$('switchToLogin').addEventListener('click', () => {
  loginForm.style.display = 'block';
  registerForm.style.display = 'none';
  $('switchToRegister').style.display = 'inline';
  $('switchToLogin').style.display = 'none';
});

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('loginUsername').value.trim();
  const password = $('loginPassword').value;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    enterApp(data);
  } catch (err) {
    showError(err.message);
  }
});

registerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('regUsername').value.trim();
  const displayName = $('regDisplayName').value.trim() || username;
  const password = $('regPassword').value;
  try {
    const res = await fetch('/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, displayName })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    enterApp(data);
  } catch (err) {
    showError(err.message);
  }
});

$('logoutBtn').addEventListener('click', () => {
  currentUser = null;
  currentRoom = null;
  if (socket) socket.disconnect();
  authScreen.style.display = '';
  appContainer.classList.remove('active');
});

// ─── ENTER APP ───

function enterApp(user) {
  currentUser = user;
  authScreen.style.display = 'none';
  appContainer.classList.add('active');
  $('currentUserName').textContent = user.displayName;

  // Connect socket
  socket = io();
  socket.emit('user-login', { userId: user.userId, username: user.displayName });

  setupSocketListeners();
  loadRooms();
}

// ─── SOCKET LISTENERS ───

function setupSocketListeners() {
  socket.on('online-users', (users) => {
    onlineUserIds = new Set(users.map(u => u.userId));
  });

  socket.on('new-message', (msg) => {
    if (currentRoom && msg.roomId === currentRoom.id) {
      appendMessage(msg);
      scrollToBottom();
      // Mark as read
      if (msg.senderId !== currentUser.userId) {
        socket.emit('read-message', { messageId: msg.id, roomId: msg.roomId, userId: currentUser.userId });
      }
    }
    loadRooms(); // Update sidebar
  });

  socket.on('user-typing', ({ roomId, username }) => {
    if (currentRoom && roomId === currentRoom.id) {
      typingIndicator.textContent = `${username}님이 입력 중...`;
    }
  });

  socket.on('user-stop-typing', ({ roomId }) => {
    if (currentRoom && roomId === currentRoom.id) {
      typingIndicator.textContent = '';
    }
  });

  socket.on('message-read', ({ messageId, readBy }) => {
    const el = document.querySelector(`[data-msg-id="${messageId}"] .message-read`);
    if (el) {
      const others = readBy.filter(r => r.userId !== currentUser.userId);
      if (others.length > 0) {
        el.textContent = `읽음 ${others.length}`;
      }
    }
  });

  socket.on('reaction-updated', ({ messageId, reactions }) => {
    updateReactions(messageId, reactions);
  });
}

// ─── ROOMS ───

async function loadRooms() {
  if (!currentUser) return;
  const res = await fetch(`/api/rooms/${currentUser.userId}`);
  const rooms = await res.json();
  renderRoomList(rooms);
}

function renderRoomList(rooms) {
  roomList.innerHTML = '';
  if (rooms.length === 0) {
    roomList.innerHTML = '<div style="padding:40px;text-align:center;color:#9ca3af;">채팅방이 없습니다.<br>새 채팅을 시작해보세요!</div>';
    return;
  }
  rooms.forEach(room => {
    const isActive = currentRoom && currentRoom.id === room.id;
    const initial = (room.name || '?')[0].toUpperCase();
    const lastMsg = room.lastMessage
      ? `${room.lastMessageSender}: ${room.lastMessage}`
      : '메시지가 없습니다';
    const time = room.lastMessageAt ? formatTime(room.lastMessageAt) : '';

    const div = document.createElement('div');
    div.className = `room-item${isActive ? ' active' : ''}`;
    div.innerHTML = `
      <div class="room-avatar ${room.type === 'dm' ? 'dm' : ''}">${initial}</div>
      <div class="room-info">
        <div class="room-name">${escapeHtml(room.name || 'Unknown')}</div>
        <div class="room-last-msg">${escapeHtml(lastMsg)}</div>
      </div>
      <div class="room-meta">
        <div class="room-time">${time}</div>
        ${room.type === 'group' ? `<div style="font-size:11px;color:#9ca3af;">${room.memberCount}명</div>` : ''}
      </div>
    `;
    div.addEventListener('click', () => openRoom(room));
    roomList.appendChild(div);
  });
}

async function openRoom(room) {
  currentRoom = room;
  appContainer.classList.add('chat-open');

  chatPlaceholder.style.display = 'none';
  chatView.style.display = 'flex';

  $('chatRoomName').textContent = room.name || 'Chat';
  $('chatRoomStatus').textContent = room.type === 'dm' ? '' : `${room.memberCount || 0}명 참여 중`;

  socket.emit('join-room', { roomId: room.id });

  // Load messages
  const res = await fetch(`/api/messages/${room.id}`);
  const messages = await res.json();
  messagesContainer.innerHTML = '';
  messages.forEach(msg => appendMessage(msg));
  scrollToBottom();

  // Mark all as read
  messages.forEach(msg => {
    if (msg.sender_id !== currentUser.userId) {
      socket.emit('read-message', { messageId: msg.id, roomId: room.id, userId: currentUser.userId });
    }
  });

  loadRooms(); // Refresh sidebar highlight
}

// ─── MESSAGES ───

function appendMessage(msg) {
  const senderId = msg.senderId || msg.sender_id;
  const senderName = msg.senderName || msg.sender_name;
  const content = msg.content;
  const type = msg.type;
  const fileUrl = msg.fileUrl || msg.file_url;
  const fileName = msg.fileName || msg.file_name;
  const createdAt = msg.createdAt || msg.created_at;
  const isOutgoing = senderId === currentUser.userId;

  const div = document.createElement('div');
  div.className = `message ${isOutgoing ? 'outgoing' : 'incoming'}`;
  div.setAttribute('data-msg-id', msg.id);

  const initial = (senderName || '?')[0].toUpperCase();
  const timeStr = formatTime(createdAt);

  let contentHtml = '';
  if (type === 'image' && fileUrl) {
    contentHtml = `<img class="message-image" src="${escapeHtml(fileUrl)}" alt="image" onclick="viewImage('${escapeHtml(fileUrl)}')">`;
    if (content) contentHtml += `<div style="margin-top:6px">${escapeHtml(content)}</div>`;
  } else if (type === 'file' && fileUrl) {
    contentHtml = `
      <a class="message-file" href="${escapeHtml(fileUrl)}" download="${escapeHtml(fileName || 'file')}">
        <span class="file-icon">📄</span>
        <span class="file-name">${escapeHtml(fileName || 'File')}</span>
      </a>`;
    if (content) contentHtml += `<div style="margin-top:6px">${escapeHtml(content)}</div>`;
  } else {
    contentHtml = formatMessageContent(content || '');
  }

  const reactionEmojis = ['👍', '❤️', '😂', '😮', '😢', '🔥'];

  div.innerHTML = `
    ${!isOutgoing ? `<div class="message-avatar">${initial}</div>` : ''}
    <div class="message-content">
      ${!isOutgoing ? `<div class="message-sender">${escapeHtml(senderName)}</div>` : ''}
      <div class="message-bubble">${contentHtml}</div>
      <div class="message-reactions" id="reactions-${msg.id}"></div>
      <div class="reaction-picker">
        ${reactionEmojis.map(e => `<span onclick="toggleReaction('${msg.id}', '${e}')">${e}</span>`).join('')}
      </div>
      <div style="display:flex;justify-content:${isOutgoing ? 'flex-end' : 'flex-start'};gap:8px;align-items:center;">
        <div class="message-time">${timeStr}</div>
        ${isOutgoing ? '<div class="message-read"></div>' : ''}
      </div>
    </div>
  `;

  messagesContainer.appendChild(div);
}

function formatMessageContent(text) {
  // Convert URLs to links
  const urlRegex = /(https?:\/\/[^\s]+)/g;
  let escaped = escapeHtml(text);
  escaped = escaped.replace(urlRegex, '<a href="$1" target="_blank" style="color:inherit;text-decoration:underline;">$1</a>');
  // Convert newlines
  escaped = escaped.replace(/\n/g, '<br>');
  return escaped;
}

function scrollToBottom() {
  setTimeout(() => {
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }, 50);
}

// ─── SEND MESSAGE ───

$('sendBtn').addEventListener('click', sendMessage);
messageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

// Typing indicator
messageInput.addEventListener('input', () => {
  if (!currentRoom) return;
  socket.emit('typing', { roomId: currentRoom.id, username: currentUser.displayName });
  clearTimeout(typingTimeout);
  typingTimeout = setTimeout(() => {
    socket.emit('stop-typing', { roomId: currentRoom.id, username: currentUser.displayName });
  }, 1500);

  // Auto-resize textarea
  messageInput.style.height = 'auto';
  messageInput.style.height = Math.min(messageInput.scrollHeight, 120) + 'px';
});

function sendMessage() {
  const content = messageInput.value.trim();
  if (!content || !currentRoom) return;

  socket.emit('send-message', {
    roomId: currentRoom.id,
    senderId: currentUser.userId,
    senderName: currentUser.displayName,
    content,
    type: 'text'
  });

  messageInput.value = '';
  messageInput.style.height = 'auto';
  socket.emit('stop-typing', { roomId: currentRoom.id, username: currentUser.displayName });
}

// ─── FILE UPLOAD ───

$('fileBtn').addEventListener('click', () => $('fileInput').click());

$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file || !currentRoom) return;

  const formData = new FormData();
  formData.append('file', file);

  try {
    const res = await fetch('/api/upload', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    socket.emit('send-message', {
      roomId: currentRoom.id,
      senderId: currentUser.userId,
      senderName: currentUser.displayName,
      content: '',
      type: data.fileType,
      fileUrl: data.fileUrl,
      fileName: data.fileName
    });
  } catch (err) {
    alert('파일 업로드 실패: ' + err.message);
  }

  $('fileInput').value = '';
});

// ─── REACTIONS ───

function toggleReaction(messageId, emoji) {
  if (!currentRoom) return;
  socket.emit('add-reaction', {
    messageId,
    roomId: currentRoom.id,
    userId: currentUser.userId,
    emoji
  });
}

function updateReactions(messageId, reactions) {
  const container = document.getElementById(`reactions-${messageId}`);
  if (!container) return;
  container.innerHTML = reactions.map(r => `
    <span class="reaction-badge" onclick="toggleReaction('${messageId}', '${r.emoji}')">
      ${r.emoji} ${r.count}
    </span>
  `).join('');
}

// ─── IMAGE VIEWER ───

function viewImage(url) {
  $('viewerImage').src = url;
  $('imageViewer').classList.add('active');
}

// ─── DM MODAL ───

$('newDmBtn').addEventListener('click', () => {
  $('dmModal').classList.add('active');
  $('dmSearchInput').value = '';
  $('dmSearchResults').innerHTML = '';
  $('dmSearchInput').focus();
});

function closeDmModal() {
  $('dmModal').classList.remove('active');
}

$('dmSearchInput').addEventListener('input', async (e) => {
  const q = e.target.value.trim();
  if (q.length < 1) { $('dmSearchResults').innerHTML = ''; return; }
  const res = await fetch(`/api/users/search?q=${encodeURIComponent(q)}`);
  const users = await res.json();
  $('dmSearchResults').innerHTML = users
    .filter(u => u.userId !== currentUser.userId)
    .map(u => `
      <div class="user-item" onclick="startDM('${u.userId}')">
        <div class="user-avatar">${(u.displayName || u.username)[0].toUpperCase()}</div>
        <div>
          <div class="user-name">${escapeHtml(u.displayName)}</div>
          <div class="user-username">@${escapeHtml(u.username)}</div>
        </div>
      </div>
    `).join('');
});

async function startDM(otherUserId) {
  const res = await fetch('/api/dm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId1: currentUser.userId, userId2: otherUserId })
  });
  const room = await res.json();
  closeDmModal();
  await loadRooms();
  openRoom(room);
}

// ─── GROUP MODAL ───

$('newGroupBtn').addEventListener('click', () => {
  $('groupModal').classList.add('active');
  $('groupName').value = '';
  $('groupSearchInput').value = '';
  $('groupSearchResults').innerHTML = '';
  selectedGroupMembers = [];
  renderSelectedMembers();
  $('groupName').focus();
});

function closeGroupModal() {
  $('groupModal').classList.remove('active');
}

$('groupSearchInput').addEventListener('input', async (e) => {
  const q = e.target.value.trim();
  if (q.length < 1) { $('groupSearchResults').innerHTML = ''; return; }
  const res = await fetch(`/api/users/search?q=${encodeURIComponent(q)}`);
  const users = await res.json();
  $('groupSearchResults').innerHTML = users
    .filter(u => u.userId !== currentUser.userId && !selectedGroupMembers.find(m => m.userId === u.userId))
    .map(u => `
      <div class="user-item" onclick="addGroupMember('${u.userId}', '${escapeHtml(u.displayName)}')">
        <div class="user-avatar">${(u.displayName || u.username)[0].toUpperCase()}</div>
        <div>
          <div class="user-name">${escapeHtml(u.displayName)}</div>
          <div class="user-username">@${escapeHtml(u.username)}</div>
        </div>
      </div>
    `).join('');
});

function addGroupMember(userId, displayName) {
  if (selectedGroupMembers.find(m => m.userId === userId)) return;
  selectedGroupMembers.push({ userId, displayName });
  renderSelectedMembers();
  $('groupSearchInput').value = '';
  $('groupSearchResults').innerHTML = '';
}

function removeGroupMember(userId) {
  selectedGroupMembers = selectedGroupMembers.filter(m => m.userId !== userId);
  renderSelectedMembers();
}

function renderSelectedMembers() {
  $('selectedUsers').innerHTML = selectedGroupMembers.map(m => `
    <span class="selected-user-tag">
      ${escapeHtml(m.displayName)}
      <span class="remove" onclick="removeGroupMember('${m.userId}')">&times;</span>
    </span>
  `).join('');
}

$('createGroupBtn').addEventListener('click', async () => {
  const name = $('groupName').value.trim();
  if (!name) return alert('그룹 이름을 입력하세요.');
  if (selectedGroupMembers.length === 0) return alert('멤버를 추가하세요.');

  const res = await fetch('/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      type: 'group',
      creatorId: currentUser.userId,
      memberIds: selectedGroupMembers.map(m => m.userId)
    })
  });
  const room = await res.json();
  closeGroupModal();
  await loadRooms();
  openRoom(room);
});

// ─── MEMBERS MODAL ───

$('membersBtn').addEventListener('click', async () => {
  if (!currentRoom) return;
  const res = await fetch(`/api/rooms/${currentRoom.id}/members`);
  const members = await res.json();
  $('membersList').innerHTML = members.map(m => `
    <div class="user-item">
      <div class="user-avatar">${(m.displayName || m.username)[0].toUpperCase()}</div>
      <div>
        <div class="user-name">${escapeHtml(m.displayName)} ${onlineUserIds.has(m.userId) ? '<span class="online-dot"></span>' : ''}</div>
        <div class="user-username">@${escapeHtml(m.username)}</div>
      </div>
    </div>
  `).join('');
  $('membersModal').classList.add('active');
});

function closeMembersModal() {
  $('membersModal').classList.remove('active');
}

// ─── INVITE MODAL ───

$('inviteBtn').addEventListener('click', () => {
  if (!currentRoom) return;
  $('inviteModal').classList.add('active');
  $('inviteSearchInput').value = '';
  $('inviteSearchResults').innerHTML = '';
  $('inviteSearchInput').focus();
});

function closeInviteModal() {
  $('inviteModal').classList.remove('active');
}

$('inviteSearchInput').addEventListener('input', async (e) => {
  const q = e.target.value.trim();
  if (q.length < 1) { $('inviteSearchResults').innerHTML = ''; return; }
  const res = await fetch(`/api/users/search?q=${encodeURIComponent(q)}`);
  const users = await res.json();
  $('inviteSearchResults').innerHTML = users
    .filter(u => u.userId !== currentUser.userId)
    .map(u => `
      <div class="user-item" onclick="inviteUser('${u.userId}')">
        <div class="user-avatar">${(u.displayName || u.username)[0].toUpperCase()}</div>
        <div>
          <div class="user-name">${escapeHtml(u.displayName)}</div>
          <div class="user-username">@${escapeHtml(u.username)}</div>
        </div>
      </div>
    `).join('');
});

async function inviteUser(userId) {
  if (!currentRoom) return;
  await fetch(`/api/rooms/${currentRoom.id}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId })
  });
  closeInviteModal();
  alert('멤버가 초대되었습니다!');
}

// ─── BACK BUTTON (MOBILE) ───

$('backBtn').addEventListener('click', () => {
  appContainer.classList.remove('chat-open');
  currentRoom = null;
});

// ─── HELPERS ───

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function formatTime(dateStr) {
  const date = new Date(dateStr);
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();
  if (isToday) {
    return date.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) {
    return '어제';
  }
  return date.toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' });
}

// Close modals on overlay click
document.querySelectorAll('.modal-overlay').forEach(overlay => {
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.classList.remove('active');
  });
});
