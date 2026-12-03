const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e8 }); // Hỗ trợ truyền tải lớn

const JWT_SECRET = process.env.JWT_SECRET || 'KHOA_BAO_MAT_NOI_BO_CONG_TY_2026';
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Cấu hình lưu trữ file ảnh/video
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) => {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, unique + path.extname(file.originalname));
  }
});
const upload = multer({ 
  storage,
  limits: { fileSize: 100 * 1024 * 1024 } // Giới hạn 100MB/video hoặc ảnh
});

// Khởi tạo Database SQLite
const db = new sqlite3.Database('./database.sqlite');

db.serialize(() => {
  // Bảng nhân viên
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    password TEXT,
    fullname TEXT,
    department TEXT,
    role TEXT DEFAULT 'staff'
  )`);

  // Bảng phòng chat (Nhóm phòng ban hoặc Chat cá nhân)
  db.run(`CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    name TEXT,
    type TEXT
  )`);

  // Bảng tin nhắn
  db.run(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT,
    sender_username TEXT,
    sender_name TEXT,
    content TEXT,
    file_url TEXT,
    file_type TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Tạo sẵn phòng chung & tài khoản Admin mặc định nếu chưa có
  db.run(`INSERT OR IGNORE INTO rooms (id, name, type) VALUES ('phong-chung', 'Thông báo Chung Toàn Công Ty', 'group')`);
  
  db.get(`SELECT * FROM users WHERE username = 'admin'`, (err, row) => {
    if (!row) {
      const hash = bcrypt.hashSync('admin123', 10);
      db.run(`INSERT INTO users (username, password, fullname, department, role) VALUES (?, ?, ?, ?, ?)`,
        ['admin', hash, 'Quản Trị Viên', 'Ban Giám Đốc', 'admin']);
      console.log('Đã tạo tài khoản mặc định: admin / admin123');
    }
  });
});

// Middleware kiểm tra Token
function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Chưa đăng nhập' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(403).json({ error: 'Phiên đăng nhập hết hạn' });
  }
}

// API Đăng nhập
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, user) => {
    if (!user || !bcrypt.compareSync(password, user.password)) {
      return res.status(401).json({ error: 'Sai tên đăng nhập hoặc mật khẩu' });
    }
    const token = jwt.sign(
      { id: user.id, username: user.username, fullname: user.fullname, department: user.department, role: user.role },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    res.json({ token, user: { username: user.username, fullname: user.fullname, department: user.department, role: user.role } });
  });
});

// API Cấp tài khoản nhân viên mới (Chỉ Admin)
app.post('/api/users', authMiddleware, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin mới có quyền cấp tài khoản' });
  const { username, password, fullname, department } = req.body;
  if (!username || !password || !fullname) return res.status(400).json({ error: 'Thiếu thông tin' });

  const hash = bcrypt.hashSync(password, 10);
  db.run(`INSERT INTO users (username, password, fullname, department, role) VALUES (?, ?, ?, ?, 'staff')`,
    [username, hash, fullname, department || 'Nhân viên'],
    function(err) {
      if (err) return res.status(400).json({ error: 'Tên đăng nhập đã tồn tại' });
      res.json({ success: true, message: 'Đã cấp tài khoản thành công' });
    }
  );
});

// API Lấy danh sách nhân viên và nhóm chat
app.get('/api/directory', authMiddleware, (req, res) => {
  db.all(`SELECT username, fullname, department, role FROM users`, [], (err, users) => {
    db.all(`SELECT * FROM rooms WHERE type = 'group'`, [], (err2, groups) => {
      res.json({ users, groups });
    });
  });
});

// API Tạo nhóm phòng ban mới
app.post('/api/groups', authMiddleware, (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Tên nhóm không được trống' });
  const id = 'group-' + Date.now();
  db.run(`INSERT INTO rooms (id, name, type) VALUES (?, ?, 'group')`, [id, name], (err) => {
    if (err) return res.status(500).json({ error: 'Lỗi tạo nhóm' });
    io.emit('new_group', { id, name, type: 'group' });
    res.json({ id, name, type: 'group' });
  });
});

// API Lấy lịch sử tin nhắn của phòng
app.get('/api/messages/:roomId', authMiddleware, (req, res) => {
  db.all(`SELECT * FROM messages WHERE room_id = ? ORDER BY id ASC LIMIT 200`, [req.params.roomId], (err, rows) => {
    res.json(rows || []);
  });
});

// API Upload ảnh / video
app.post('/api/upload', authMiddleware, upload.single('media'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Không có file' });
  const isVideo = req.file.mimetype.startsWith('video/');
  res.json({
    file_url: `/uploads/${req.file.filename}`,
    file_type: isVideo ? 'video' : 'image'
  });
});

// Xử lý Socket.io thời gian thực
io.on('connection', (socket) => {
  socket.on('join_room', (roomId) => {
    socket.join(roomId);
  });

  socket.on('send_message', (data) => {
    const { room_id, sender_username, sender_name, content, file_url, file_type } = data;
    db.run(
      `INSERT INTO messages (room_id, sender_username, sender_name, content, file_url, file_type) VALUES (?, ?, ?, ?, ?, ?)`,
      [room_id, sender_username, sender_name, content || '', file_url || '', file_type || ''],
      function(err) {
        if (!err) {
          io.to(room_id).emit('receive_message', {
            id: this.lastID,
            room_id,
            sender_username,
            sender_name,
            content,
            file_url,
            file_type,
            created_at: new Date().toISOString()
          });
        }
      }
    );
  });
});

server.listen(PORT, () => {
  console.log(`Server chạy tại http://localhost:${PORT}`);
});
