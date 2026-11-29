import express from 'express';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Server } from 'socket.io';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';

function generateAnonymousName() {
  const n = Math.floor(Math.random() * 10000);
  return `Anonymous#${String(n).padStart(4, '0')}`;
}

function sanitizeNickname(raw) {
  if (typeof raw !== 'string') return 'Anonymous';
  const cleaned = raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  return cleaned || 'Anonymous';
}

async function addSystemMessage(text) {
  const result = await db.run(
    "INSERT INTO messages (content, username, type) VALUES (?, NULL, 'system')",
    text
  );
  return result.lastID;
}

const db = await open({
  filename: 'chat.db',
  driver: sqlite3.Database
});

await db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_offset TEXT UNIQUE,
      content TEXT,
      username TEXT,
      type TEXT NOT NULL DEFAULT 'chat'
  );
`);

const app = express();
const server = createServer(app);

const io = new Server(server, {
  connectionStateRecovery: {},
});

const __dirname = dirname(fileURLToPath(import.meta.url));

app.get('/', (req, res) => {
  res.sendFile(join(__dirname, 'index.html'));
});

io.on('connection', async (socket) => {
  if (!socket.data.username) {
    let authName = '';

    if (
      socket.handshake.auth?.username &&
      typeof socket.handshake.auth.username === 'string'
    ) {
      authName = socket.handshake.auth.username.trim();
    }

    //set nickname or generate anonymous#
    if (authName) {
      socket.data.username = sanitizeNickname(authName);
    } else {
      socket.data.username = generateAnonymousName();
    }
  }

  //send nickname
  socket.emit('nickname', socket.data.username);

  //recieve nickname
  socket.on('set nickname', (rawName, callback) => {
    const ack = typeof callback === 'function' ? callback : () => {};

    //cooldown
    const now = Date.now();
    if (socket.data.lastNickChange && now - socket.data.lastNickChange < 5000) {
      return ack({ ok: false, error: 'Please wait a few seconds before changing again'});
    }

    const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
    const newName = trimmed ? sanitizeNickname(trimmed) : generateAnonymousName();

    socket.data.username = newName;

    socket.data.lastNickChange = now;
    ack({ ok: true, username: newName });
  });

  //recieve message
  socket.on('chat message', async (msg, clientOffset, callback) => {
    const username = socket.data.username;
    let result;
    try {
      result = await db.run(
        'INSERT INTO messages (content, client_offset, username) VALUES (?, ?, ?)', 
        msg, clientOffset, username
      );
    } catch (e) {
      if (e.errno === 19) {
        callback();
      } else {
        console.error(e);
      }
      return;
    }
    io.emit('chat message', msg, result.lastID, username);
    callback();
  });

  //joined announcement
  if (!socket.recovered) {
    const text = `${socket.data.username} joined`;
    const id = await addSystemMessage(text);
    socket.broadcast.emit('system message', text, id);
  }

  //left announcement
  socket.on('disconnect', async () => {
    const text = `${socket.data.username} left`;
    const id = await addSystemMessage(text);
    io.emit('system message', text, id);
  });

  //send message history
  if (!socket.recovered) {
    try {
      await db.each('SELECT id, content, username, type FROM messages WHERE id > ? ORDER BY id ASC',
        [socket.handshake.auth.serverOffset || 0],
        (_err, row) => {
          if (row.type === 'system') {
            socket.emit('system message', row.content, row.id);
          } else {
            socket.emit('chat message', row.content, row.id, row.username || 'Anonymous');
          }
        }
      );
    } catch (e) {
      console.error(e);
    }
  }
});

server.listen(3000, () => {
  console.log(`server running at http://localhost:3000`);
});