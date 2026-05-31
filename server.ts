import express, { Request, Response, NextFunction } from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { createServer as createViteServer } from "vite";
import path from "path";
import fs from "fs";
import multer from "multer";
import Database from "better-sqlite3";
import Sentiment from "sentiment";
import { fileURLToPath } from "url";
import jwt from "jsonwebtoken";
import { GoogleGenAI } from "@google/genai";
import bcrypt from "bcryptjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const db = new Database("database.sqlite");
// @ts-ignore
const sentiment = new (Sentiment.default || Sentiment)();

const JWT_SECRET = process.env.JWT_SECRET || "zintox_secret_key_change_in_prod";

let aiClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY environment variable is required");
    }
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  }
  return aiClient;
}

interface AuthRequest extends Request {
  user?: any;
}

function authenticateToken(req: AuthRequest, res: Response, next: NextFunction) {
  // const authHeader = req.headers['authorization'];
  // const token = authHeader && authHeader.split(' ')[1];


  const authHeader = req.headers.authorization;

const token =
  typeof authHeader === "string"
    ? authHeader.split(" ")[1]
    : undefined;


  if (!token) return res.status(401).json({ error: "Access denied. Token missing." });

  jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
    if (err) return res.status(403).json({ error: "Invalid or expired token." });
    req.user = user;
    next();
  });
}

function generateToken(user: any) {
  return jwt.sign({ id: user.id, handle: user.handle }, JWT_SECRET, { expiresIn: '7d' });
}

function analyzeEmotion(text: string): 'happy' | 'sad' | 'angry' | 'neutral' {
  try {
    if (!text || typeof text !== 'string') return 'neutral';
    const result = sentiment.analyze(text);
    const score = result?.score || 0;

    const angryKeywords = ['hate', 'angry', 'mad', 'annoyed', 'furious', 'stop', 'shut up'];
    const lowercaseText = text.toLowerCase();
    const isAngry = angryKeywords.some(word => lowercaseText.includes(word));

    if (isAngry || score <= -4) return 'angry';
    if (score > 1) return 'happy';
    if (score < -1) return 'sad';
  } catch (e) {
    console.error("Sentiment analysis error:", e);
  }
  return 'neutral';
}
db.pragma('journal_mode = WAL');

// Initialize Database
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT,
    email TEXT UNIQUE,
    handle TEXT,
    avatarColor TEXT,
    accountType TEXT DEFAULT 'public', -- 'public', 'private'
    lastSeen DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_users_handle ON users(handle);
  
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    senderId TEXT,
    receiverId TEXT,
    content TEXT,
    isSnap INTEGER DEFAULT 0,
    snapTimer INTEGER DEFAULT 0,
    openedAt DATETIME,
    emotion TEXT DEFAULT 'neutral',
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Migration for existing databases
try {
  db.exec("ALTER TABLE messages ADD COLUMN emotion TEXT DEFAULT 'neutral'");
} catch (e) {}
try {
  db.exec("ALTER TABLE users ADD COLUMN accountType TEXT DEFAULT 'public'");
} catch (e) {}
try {
  db.exec("ALTER TABLE users ADD COLUMN handle TEXT");
} catch (e) {}
try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_handle_unique ON users(handle)");
} catch (e) {}
try {
  db.exec("ALTER TABLE stories ADD COLUMN seenBy TEXT DEFAULT '[]'");
} catch (e) {}

try {
  db.exec("ALTER TABLE users ADD COLUMN password TEXT");
} catch (e) {}

db.exec(`
  CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userOne TEXT,
    userTwo TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(userOne, userTwo)
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS stories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId TEXT,
    content TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    expiresAt DATETIME,
    seenBy TEXT DEFAULT '[]' -- JSON array of user IDs
  );
  CREATE TABLE IF NOT EXISTS streaks (
    userA TEXT,
    userB TEXT,
    count INTEGER DEFAULT 0,
    lastActivity DATETIME,
    PRIMARY KEY (userA, userB)
  );
  CREATE TABLE IF NOT EXISTS follows (
    followerId TEXT,
    followingId TEXT,
    PRIMARY KEY (followerId, followingId)
  );
  CREATE TABLE IF NOT EXISTS friend_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    senderId TEXT,
    receiverId TEXT,
    status TEXT DEFAULT 'pending', -- 'pending', 'accepted', 'rejected'
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(senderId, receiverId)
  );
  CREATE TABLE IF NOT EXISTS follow_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    senderId TEXT,
    receiverId TEXT,
    status TEXT DEFAULT 'pending',
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(senderId, receiverId)
  );
  CREATE TABLE IF NOT EXISTS blocks (
    blockerId TEXT,
    blockedId TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (blockerId, blockedId)
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId TEXT,
    fromUserId TEXT,
    type TEXT, -- 'follow', 'friend_request', 'friend_accept', 'follow_request', 'follow_accept'
    isRead INTEGER DEFAULT 0,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId TEXT,
    imageUrl TEXT,
    caption TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    expiresAt DATETIME
  );
  CREATE TABLE IF NOT EXISTS likes (
    userId TEXT,
    postId INTEGER,
    PRIMARY KEY (userId, postId)
  );
  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId TEXT,
    postId INTEGER,
    content TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// --- Social Helpers ---
function getRelationshipStatus(followerId: string, followingId: string): string {
  if (followerId === followingId) return 'following';
  
  // Check if either user has blocked the other
  const blocked = db.prepare("SELECT 1 FROM blocks WHERE (blockerId = ? AND blockedId = ?) OR (blockerId = ? AND blockedId = ?)").get(followerId, followingId, followingId, followerId);
  if (blocked) return 'blocked';

  const following = db.prepare("SELECT 1 FROM follows WHERE followerId = ? AND followingId = ?").get(followerId, followingId);
  if (following) return 'following';
  const requested = db.prepare("SELECT 1 FROM follow_requests WHERE senderId = ? AND receiverId = ?").get(followerId, followingId);
  if (requested) return 'requested';
  return 'not_following';
}

function isBlocked(userId: string, targetId: string): boolean {
  const result = db.prepare("SELECT 1 FROM blocks WHERE (blockerId = ? AND blockedId = ?) OR (blockerId = ? AND blockedId = ?)").get(userId, targetId, targetId, userId);
  return !!result;
}

function checkAccess(viewerId: string, targetId: string): boolean {
  if (viewerId === targetId) return true;
  if (isBlocked(viewerId, targetId)) return false;
  
  const targetUser = db.prepare("SELECT accountType FROM users WHERE id = ?").get(targetId) as any;
  if (!targetUser || targetUser.accountType === 'public') return true;
  return getRelationshipStatus(viewerId, targetId) === 'following';
}

function createNotification(userId: string, fromUserId: string, type: string, io: Server, activeUsers: Map<string, string>) {
  const info = db.prepare("INSERT INTO notifications (userId, fromUserId, type) VALUES (?, ?, ?)").run(userId, fromUserId, type);
  const fromUser = db.prepare("SELECT * FROM users WHERE id = ?").get(fromUserId) as any;
  const payload = {
    id: info.lastInsertRowid,
    userId,
    fromUserId,
    fromUsername: fromUser?.username,
    fromAvatarColor: fromUser?.avatarColor,
    type,
    timestamp: new Date().toISOString(),
    isRead: 0
  };
  
  const socketId = activeUsers.get(userId);
  if (socketId) {
    io.to(socketId).emit("notification", payload);
  }
}

// --- Handle Helpers ---
function generateHandle(username: string): string {
  const base = username.toLowerCase().replace(/\s+/g, '');
  const suffix = "@gmail.com";
  let handle = `${base}${suffix}`;
  let counter = 1;
  
  while (db.prepare("SELECT 1 FROM users WHERE handle = ?").get(handle)) {
    handle = `${base}${counter}${suffix}`;
    counter++;
  }
  
  return handle;
}

// Seed AI and Demo Users
const seedUsers = [
  ['ai-assistant', 'Zintox AI', 'ai@zintox.app', '#10b981', 'ai-assistant@gmail.com'],
];

seedUsers.forEach(([id, name, email, color, handle]) => {
  db.prepare("INSERT OR IGNORE INTO users (id, username, email, avatarColor, handle) VALUES (?, ?, ?, ?, ?)").run(id, name, email, color, handle);
});

// --- Streaks Logic ---
function updateStreak(userA: string, userB: string) {
  const [u1, u2] = [userA, userB].sort();
  const existing = db.prepare("SELECT * FROM streaks WHERE userA = ? AND userB = ?").get(u1, u2) as any;
  const now = new Date();
  
  if (!existing) {
    db.prepare("INSERT INTO streaks (userA, userB, count, lastActivity) VALUES (?, ?, ?, ?)")
      .run(u1, u2, 1, now.toISOString());
    return 1;
  }
  
  const lastDate = new Date(existing.lastActivity);
  const hoursSince = (now.getTime() - lastDate.getTime()) / 3600000;
  
  if (hoursSince < 24) return existing.count;
  if (hoursSince < 48) {
    const newCount = existing.count + 1;
    db.prepare("UPDATE streaks SET count = ?, lastActivity = ? WHERE userA = ? AND userB = ?")
      .run(newCount, now.toISOString(), u1, u2);
    return newCount;
  }
  
  db.prepare("UPDATE streaks SET count = 1, lastActivity = ? WHERE userA = ? AND userB = ?")
    .run(now.toISOString(), u1, u2);
  return 1;
}

async function startServer() {
  const app = express();
  const httpServer = createServer(app);
  const io = new Server(httpServer, {
    cors: { origin: "*" },
    maxHttpBufferSize: 1e8 // 100MB to handle large snap photos
  });

  const activeUsers = new Map<string, string>();

  const PORT = 3000;

  app.use(express.json({ limit: '10mb' }));
  app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

  app.use("/api", (req, res, next) => {
    const publicPaths = ["/login", "/signup", "/health"];
    if (publicPaths.includes(req.path)) {
      return next();
    }
    authenticateToken(req as AuthRequest, res, next);
  });

  // Ensure uploads directory exists
  const uploadsDir = path.join(__dirname, 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir);
  }

  const storage = multer.diskStorage({
    destination: (req, file, cb) => {
      cb(null, uploadsDir);
    },
    filename: (req, file, cb) => {
      cb(null, Date.now() + '-' + file.originalname);
    }
  });
  const upload = multer({ storage });

  // API Routes
  app.get("/api/stories", authenticateToken, (req, res) => {
    const viewerId = (req.query.viewerId as string) || (req as AuthRequest).user?.id;
    if (!viewerId) return res.status(400).json({ error: "viewerId required" });

    try {
      const stories = db.prepare(`
        SELECT s.*, u.username, u.avatarColor 
        FROM stories s 
        JOIN users u ON s.userId = u.id 
        WHERE s.expiresAt > datetime('now')
        ORDER BY s.timestamp DESC
      `).all() as any[];

      const filteredStories = stories.filter(s => checkAccess(viewerId as string, s.userId));
      res.json(filteredStories);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/stories", authenticateToken, (req, res) => {
    const { userId, content } = req.body;
    try {
      db.prepare("INSERT INTO stories (userId, content, expiresAt) VALUES (?, ?, datetime('now', '+1 day'))")
        .run(userId, content);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/messages/:msgId/open", authenticateToken, (req, res) => {
    try {
      db.prepare("UPDATE messages SET openedAt = datetime('now') WHERE id = ?").run(req.params.msgId);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/streaks/:userA/:userB", authenticateToken, (req, res) => {
    const [u1, u2] = [req.params.userA, req.params.userB].sort();
    const streak = db.prepare("SELECT * FROM streaks WHERE userA = ? AND userB = ?").get(u1, u2);
    res.json(streak || { count: 0 });
  });

  // --- Follow System ---
  app.post("/api/follow/:userId", authenticateToken, (req, res) => {
    const { followerId } = req.body;
    const { userId: followingId } = req.params;
    if (followerId === followingId) return res.status(400).json({ error: "Cannot follow yourself" });

    try {
      const targetUser = db.prepare("SELECT accountType FROM users WHERE id = ?").get(followingId) as any;
      if (!targetUser) return res.status(404).json({ error: "User not found" });

      if (targetUser.accountType === 'private') {
        db.prepare("INSERT OR IGNORE INTO follow_requests (senderId, receiverId) VALUES (?, ?)").run(followerId, followingId);
        createNotification(followingId, followerId, 'follow_request', io, activeUsers);
        res.json({ success: true, status: 'requested' });
      } else {
        db.prepare("INSERT OR IGNORE INTO follows (followerId, followingId) VALUES (?, ?)").run(followerId, followingId);
        createNotification(followingId, followerId, 'follow', io, activeUsers);
        res.json({ success: true, status: 'following' });
      }
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/unfollow/:userId", authenticateToken, (req: AuthRequest, res) => {
    const { followerId } = req.body;
    if (req.user.id !== followerId) return res.status(403).json({ error: "Unauthorized unfollow" });
    const { userId: followingId } = req.params;
    if (followerId === followingId) return res.status(400).json({ error: "Cannot unfollow yourself" });

    try {
      db.prepare("DELETE FROM follows WHERE followerId = ? AND followingId = ?").run(followerId, followingId);
      db.prepare("DELETE FROM follow_requests WHERE senderId = ? AND receiverId = ?").run(followerId, followingId);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/relationship-status/:followerId/:followingId", (req, res) => {
    const { followerId, followingId } = req.params;
    
    const chatReq = db.prepare("SELECT * FROM friend_requests WHERE (senderId = ? AND receiverId = ?) OR (senderId = ? AND receiverId = ?)").get(followerId, followingId, followingId, followerId) as any;
    let chatStatus = 'none';
    if (chatReq) {
      if (chatReq.status === 'accepted') {
        chatStatus = 'friends';
      } else if (chatReq.senderId === followerId) {
        chatStatus = 'pending_sent';
      } else {
        chatStatus = 'pending_received';
      }
    }
    
    res.json({ 
      status: getRelationshipStatus(followerId, followingId), 
      chatStatus 
    });
  });

  app.post("/api/follow-request/:requestId/accept", authenticateToken, (req, res) => {
    const { requestId } = req.params;
    try {
      const request = db.prepare("SELECT * FROM follow_requests WHERE id = ?").get(requestId) as any;
      if (request) {
        db.prepare("INSERT OR IGNORE INTO follows (followerId, followingId) VALUES (?, ?)").run(request.senderId, request.receiverId);
        db.prepare("DELETE FROM follow_requests WHERE id = ?").run(requestId);
        createNotification(request.senderId, request.receiverId, 'follow_accept', io, activeUsers);
      }
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/follow-request/:requestId/reject", authenticateToken, (req, res) => {
    const { requestId } = req.params;
    try {
      db.prepare("DELETE FROM follow_requests WHERE id = ?").run(requestId);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/follow-requests/:userId", authenticateToken, (req, res) => {
    const { userId } = req.params;
    const requests = db.prepare(`
      SELECT r.*, u.username, u.avatarColor 
      FROM follow_requests r 
      JOIN users u ON r.senderId = u.id 
      WHERE r.receiverId = ? AND r.status = 'pending'
    `).all(userId);
    res.json(requests);
  });
  
  // --- Block System ---
  app.post("/api/block/:userId", authenticateToken, (req, res) => {
    const { blockerId } = req.body;
    const { userId: blockedId } = req.params;
    if (blockerId === blockedId) return res.status(400).json({ error: "Cannot block yourself" });

    try {
      db.transaction(() => {
        db.prepare("INSERT OR IGNORE INTO blocks (blockerId, blockedId) VALUES (?, ?)").run(blockerId, blockedId);
        // Automatically unfollow both ways
        db.prepare("DELETE FROM follows WHERE (followerId = ? AND followingId = ?) OR (followerId = ? AND followingId = ?)").run(blockerId, blockedId, blockedId, blockerId);
        // Remove pending follow requests both ways
        db.prepare("DELETE FROM follow_requests WHERE (senderId = ? AND receiverId = ?) OR (senderId = ? AND receiverId = ?)").run(blockerId, blockedId, blockedId, blockerId);
      })();
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/unblock/:userId", authenticateToken, (req: AuthRequest, res) => {
    const { blockerId } = req.body;
    if (req.user.id !== blockerId) return res.status(403).json({ error: "Unauthorized unblock" });
    const { userId: blockedId } = req.params;
    try {
      db.prepare("DELETE FROM blocks WHERE blockerId = ? AND blockedId = ?").run(blockerId, blockedId);
      
      // Notify both parties for real-time update
      const blockerSocket = activeUsers.get(blockerId);
      const blockedSocket = activeUsers.get(blockedId);
      if (blockerSocket) io.to(blockerSocket).emit("relationshipUpdate", { targetId: blockedId, status: getRelationshipStatus(blockerId, blockedId) });
      if (blockedSocket) io.to(blockedSocket).emit("relationshipUpdate", { targetId: blockerId, status: getRelationshipStatus(blockedId, blockerId) });
      
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/blocked-users/:userId", authenticateToken, (req, res) => {
    const { userId } = req.params;
    const blockedList = db.prepare(`
      SELECT u.id, u.username, u.avatarColor 
      FROM blocks b 
      JOIN users u ON b.blockedId = u.id 
      WHERE b.blockerId = ?
    `).all(userId);
    res.json(blockedList);
  });

  app.get("/api/following/:userId", authenticateToken, (req, res) => {
    const { userId } = req.params;
    const following = db.prepare(`
      SELECT u.id, u.username, u.avatarColor 
      FROM follows f
      JOIN users u ON f.followingId = u.id
      WHERE f.followerId = ?
    `).all(userId);
    res.json(following);
  });

  app.get("/api/social-counts/:userId", (req, res) => {
    const { userId } = req.params;
    const followers = db.prepare("SELECT COUNT(*) as count FROM follows WHERE followingId = ?").get(userId) as any;
    const following = db.prepare("SELECT COUNT(*) as count FROM follows WHERE followerId = ?").get(userId) as any;
    res.json({ followers: followers.count, following: following.count });
  });

  app.get("/api/is-following/:followerId/:followingId", (req, res) => {
    const { followerId, followingId } = req.params;
    const exists = db.prepare("SELECT 1 FROM follows WHERE followerId = ? AND followingId = ?").get(followerId, followingId);
    res.json({ isFollowing: !!exists });
  });

  // --- Friend Requests ---
  app.post("/api/friend-request/:userId", authenticateToken, (req, res) => {
    const { senderId } = req.body;
    const { userId: receiverId } = req.params;
    try {
      db.prepare("INSERT OR IGNORE INTO friend_requests (senderId, receiverId) VALUES (?, ?)").run(senderId, receiverId);
      createNotification(receiverId, senderId, 'friend_request', io, activeUsers);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/friend-request/:requestId/accept", authenticateToken, (req, res) => {
    const { requestId } = req.params;
    const { userId } = req.body; // The user who is accepting
    try {
      const request = db.prepare("SELECT * FROM friend_requests WHERE id = ?").get(requestId) as any;
      if (request) {
        db.prepare("UPDATE friend_requests SET status = 'accepted' WHERE id = ?").run(requestId);
        // Mutual follow for friends
        db.prepare("INSERT OR IGNORE INTO follows (followerId, followingId) VALUES (?, ?)").run(request.senderId, request.receiverId);
        db.prepare("INSERT OR IGNORE INTO follows (followerId, followingId) VALUES (?, ?)").run(request.receiverId, request.senderId);
        createNotification(request.senderId, request.receiverId, 'friend_accept', io, activeUsers);
      }
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/friend-request/:requestId/reject", authenticateToken, (req, res) => {
    const { requestId } = req.params;
    try {
      db.prepare("DELETE FROM friend_requests WHERE id = ?").run(requestId);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/friend-requests/:userId", authenticateToken, (req, res) => {
    const { userId } = req.params;
    const requests = db.prepare(`
      SELECT r.*, u.username, u.avatarColor 
      FROM friend_requests r 
      JOIN users u ON r.senderId = u.id 
      WHERE r.receiverId = ? AND r.status = 'pending'
    `).all(userId);
    res.json(requests);
  });

  // --- Core Chat & Friend Request APIs ---

  const sendRequestHandler = (req: AuthRequest, res: Response) => {
    const senderId = req.user.id;
    const { receiverId } = req.body;

    if (!receiverId) {
      return res.status(400).json({ error: "Receiver ID is required" });
    }
    if (senderId === receiverId) {
      return res.status(400).json({ error: "You cannot send a request to yourself" });
    }

    try {
      if (isBlocked(senderId, receiverId) || isBlocked(receiverId, senderId)) {
        return res.status(400).json({ error: "Cannot send request. Blocking relation exists." });
      }

      // Check if they are already connected as friends or in chats
      const existingChat = db.prepare("SELECT 1 FROM chats WHERE (userOne = ? AND userTwo = ?) OR (userOne = ? AND userTwo = ?)").get(senderId, receiverId, receiverId, senderId);
      if (existingChat) {
        return res.status(400).json({ error: "You are already chatting with this user." });
      }

      // Check existing pending request
      const existingRequest = db.prepare("SELECT * FROM friend_requests WHERE (senderId = ? AND receiverId = ?) OR (senderId = ? AND receiverId = ?)").get(senderId, receiverId, receiverId, senderId) as any;
      if (existingRequest) {
        if (existingRequest.status === 'accepted') {
          return res.status(400).json({ error: "Request already accepted" });
        }
        if (existingRequest.senderId === senderId) {
          return res.status(400).json({ error: "You have already sent a pending request to this user" });
        } else {
          return res.status(400).json({ error: "This user has already sent a request to you" });
        }
      }

      const stmt = db.prepare("INSERT OR IGNORE INTO friend_requests (senderId, receiverId, status) VALUES (?, ?, 'pending')");
      const info = stmt.run(senderId, receiverId);

      createNotification(receiverId, senderId, 'friend_request', io, activeUsers);

      // Emit realtime socket event so the receiver learns about this request instantly
      const receiverSocketId = activeUsers.get(receiverId);


      const handle = req.user?.handle;


      if (receiverSocketId) {
        io.to(receiverSocketId).emit("friendRequestReceived", {
          id: Number(info.lastInsertRowid),
          senderId,
          receiverId,
          status: 'pending',
          username: handle ? String(handle).split('@')[0] : req.user?.id,
          // username: req.user.handle ? req.user.handle.split('@')[0] : req.user.id,
          avatarColor: '#4f46e5',
          timestamp: new Date().toISOString()
        });
      }

      res.json({ success: true, message: "Chat request sent successfully!" });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  };

  const getRequestsHandler = (req: AuthRequest, res: Response) => {
    const userId = req.user.id;
    try {
      const requests = db.prepare(`
        SELECT r.*, u.username, u.avatarColor, u.email, u.handle 
        FROM friend_requests r 
        JOIN users u ON r.senderId = u.id 
        WHERE r.receiverId = ? AND r.status = 'pending'
      `).all(userId);
      res.json(requests);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  };

  const acceptRequestHandler = (req: AuthRequest, res: Response) => {
    const userId = req.user.id;
    const { requestId, senderId } = req.body;

    try {
      let request: any;
      if (requestId) {
        request = db.prepare("SELECT * FROM friend_requests WHERE id = ?").get(requestId) as any;
      } else if (senderId) {
        request = db.prepare("SELECT * FROM friend_requests WHERE senderId = ? AND receiverId = ? AND status = 'pending'").get(senderId, userId) as any;
      }

      if (!request) {
        return res.status(404).json({ error: "Chat request not found" });
      }

      if (request.receiverId !== userId) {
        return res.status(403).json({ error: "You are not authorized to accept this request" });
      }

      // Update friend request status
      db.prepare("UPDATE friend_requests SET status = 'accepted' WHERE id = ?").run(request.id);

      // Create entries in chats table
      const u1 = request.senderId;
      const u2 = request.receiverId;
      const first = u1 < u2 ? u1 : u2;
      const second = u1 < u2 ? u2 : u1;
      
      db.prepare("INSERT OR IGNORE INTO chats (userOne, userTwo) VALUES (?, ?)").run(first, second);

      // Mutual follow for compatibility
      db.prepare("INSERT OR IGNORE INTO follows (followerId, followingId) VALUES (?, ?)").run(u1, u2);
      db.prepare("INSERT OR IGNORE INTO follows (followerId, followingId) VALUES (?, ?)").run(u2, u1);

      createNotification(request.senderId, request.receiverId, 'friend_accept', io, activeUsers);

      const senderUser = db.prepare("SELECT id, username, email, handle, avatarColor FROM users WHERE id = ?").get(u1) as any;
      const receiverUser = db.prepare("SELECT id, username, email, handle, avatarColor FROM users WHERE id = ?").get(u2) as any;

      // Socket IO realtime notify
      const senderSocketId = activeUsers.get(u1);
      const receiverSocketId = activeUsers.get(u2);
      
      if (senderSocketId) {
        io.to(senderSocketId).emit("chatRequestAccepted", {
          chatWith: receiverUser,
          requestId: request.id
        });
      }
      if (receiverSocketId) {
        io.to(receiverSocketId).emit("chatRequestAccepted", {
          chatWith: senderUser,
          requestId: request.id
        });
      }

      res.json({ success: true, message: "Chat request accepted!" });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  };

  const rejectRequestHandler = (req: AuthRequest, res: Response) => {
    const userId = req.user.id;
    const { requestId, senderId } = req.body;

    try {
      let request: any;
      if (requestId) {
        request = db.prepare("SELECT * FROM friend_requests WHERE id = ?").get(requestId) as any;
      } else if (senderId) {
        request = db.prepare("SELECT * FROM friend_requests WHERE senderId = ? AND receiverId = ? AND status = 'pending'").get(senderId, userId) as any;
      }

      if (!request) {
        return res.status(404).json({ error: "Request not found" });
      }

      if (request.receiverId !== userId) {
        return res.status(403).json({ error: "You are not authorized to reject this request" });
      }

      db.prepare("DELETE FROM friend_requests WHERE id = ?").run(request.id);

      res.json({ success: true, message: "Chat request rejected" });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  };

  const getChatsHandler = (req: AuthRequest, res: Response) => {
    const userId = req.user.id;
    try {
      const activeChats = db.prepare(`
        SELECT u.*, r.status
        FROM users u
        JOIN friend_requests r ON (r.senderId = u.id AND r.receiverId = ?) OR (r.receiverId = u.id AND r.senderId = ?)
        WHERE r.status = 'accepted'
      `).all(userId, userId) as any[];
      
      // Always include 'ai-assistant'
      const aiAssistant = db.prepare("SELECT * FROM users WHERE id = 'ai-assistant'").get() as any;
      if (aiAssistant) {
        const exists = activeChats.some(u => u.id === 'ai-assistant');
        if (!exists) {
          activeChats.push(aiAssistant);
        }
      }
      
      res.json(activeChats);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  };

  // Mount with prefixed and clean paths
  app.post("/api/send-request", authenticateToken, sendRequestHandler);
  app.post("/send-request", authenticateToken, sendRequestHandler);

  app.get("/api/requests", authenticateToken, getRequestsHandler);
  app.get("/requests", authenticateToken, getRequestsHandler);

  app.post("/api/accept-request", authenticateToken, acceptRequestHandler);
  app.post("/accept-request", authenticateToken, acceptRequestHandler);

  app.post("/api/reject-request", authenticateToken, rejectRequestHandler);
  app.post("/reject-request", authenticateToken, rejectRequestHandler);

  app.get("/api/chats", authenticateToken, getChatsHandler);
  app.get("/chats", authenticateToken, getChatsHandler);

  // --- Notifications ---
  app.get("/api/notifications/:userId", authenticateToken, (req, res) => {
    const { userId } = req.params;
    const notifications = db.prepare(`
      SELECT n.*, u.username as fromUsername, u.avatarColor as fromAvatarColor 
      FROM notifications n 
      JOIN users u ON n.fromUserId = u.id 
      WHERE n.userId = ? 
      ORDER BY n.timestamp DESC LIMIT 20
    `).all(userId);
    res.json(notifications);
  });

  app.post("/api/notifications/:userId/read", (req, res) => {
    const { userId } = req.params;
    db.prepare("UPDATE notifications SET isRead = 1 WHERE userId = ?").run(userId);
    res.json({ success: true });
  });

  app.get("/api/users", authenticateToken, (req, res) => {
    const viewerId = (req.query.viewerId as string) || (req as AuthRequest).user?.id;
    try {
      let users = db.prepare("SELECT * FROM users").all() as any[];
      if (viewerId) {
        users = users.filter(u => !isBlocked(viewerId, u.id));
      }
      res.json(users);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/me", authenticateToken, (req: AuthRequest, res: Response) => {
    try {
      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id) as any;
      if (!user) return res.status(404).json({ error: "User not found" });
      res.json(user);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/login", (req, res) => {
    const { username, email, identifier, password } = req.body;
    
    // Support identifier-based login (new) or legacy email/username
    const loginIdentifier = identifier || email;
    
    if (!loginIdentifier) return res.status(400).json({ error: "Identifier required" });

    const colors = ["#4f46e5", "#10b981", "#3b82f6", "#f59e0b", "#ef4444", "#8b5cf6"];
    const avatarColor = colors[Math.floor(Math.random() * colors.length)];
    
    try {
      let finalIdentifier = loginIdentifier.toLowerCase().trim();
      
      // Auto-convert to handle if it doesn't look like an email or a full handle
      if (!finalIdentifier.includes("@")) {
        finalIdentifier = `${finalIdentifier}@gmail.com`;
      }

      // Strictly finding by handle only
      let user = db.prepare("SELECT * FROM users WHERE handle = ?").get(finalIdentifier) as any;
      
      if (user) {
        // If user has a password, verify it using bcrypt
        if (user.password) {
          if (!password) {
            return res.status(400).json({ error: "Password is required for this account" });
          }
          const isMatch = bcrypt.compareSync(password, user.password);
          if (!isMatch) {
            return res.status(401).json({ error: "Incorrect password" });
          }
        }
        // If login by identifier succeeded, return the user and token
        const token = generateToken(user);
        res.json({ user, token });
      } else {
        // This is where signup happens if the user doesn't exist
        // Note: In a production app, we should have a separate signup flow, 
        // but for this prototype we'll keep the auto-signup logic if username/email are provided.
        if (username && email) {
          const id = Math.random().toString(36).substr(2, 9);
          const handle = generateHandle(username);
          const passwordHash = password ? bcrypt.hashSync(password, 10) : null;
          db.prepare("INSERT INTO users (id, username, email, handle, avatarColor, password) VALUES (?, ?, ?, ?, ?, ?)")
            .run(id, username, email.toLowerCase(), handle, avatarColor, passwordHash);
          const newUser = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as any;
          const token = generateToken(newUser);
          res.json({ user: newUser, token });
        } else {
          res.status(404).json({ error: "User not found. Please sign up." });
        }
      }
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: "Database error" });
    }
  });



  

  app.post("/api/signup", (req, res) => {
    const { username, email, password } = req.body;
    if (!username || !email) return res.status(400).json({ error: "Username and email required" });

    const colors = ["#4f46e5", "#10b981", "#3b82f6", "#f59e0b", "#ef4444", "#8b5cf6"];
    const avatarColor = colors[Math.floor(Math.random() * colors.length)];

    try {
      // Check if email already exists
      const existingUser = db.prepare("SELECT 1 FROM users WHERE email = ?").get(email);
      if (existingUser) return res.status(400).json({ error: "Email already exists" });

      const id = Math.random().toString(36).substr(2, 9);
      const handle = generateHandle(username);
      const passwordHash = password ? bcrypt.hashSync(password, 10) : null;
      db.prepare("INSERT INTO users (id, username, email, handle, avatarColor, password) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, username, email.toLowerCase(), handle, avatarColor, passwordHash);
      
      const newUser = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as any;
      const token = generateToken(newUser);
      res.json({ user: newUser, token });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: "Database error during signup" });
    }
  });

  app.get("/api/messages/:u1/:u2", authenticateToken, (req, res) => {
    const { u1, u2 } = req.params;
    
    // Check if there is an accepted friend request (meaning they can chat)
    const isFriend = db.prepare("SELECT 1 FROM friend_requests WHERE ((senderId = ? AND receiverId = ?) OR (senderId = ? AND receiverId = ?)) AND status = 'accepted'").get(u1, u2, u2, u1);
    const isAi = u1 === 'ai-assistant' || u2 === 'ai-assistant';
    if (!isFriend && u1 !== u2 && !isAi) {
      return res.json([]);
    }

    const messages = db.prepare(`
      SELECT * FROM messages 
      WHERE (senderId = ? AND receiverId = ?) 
      OR (senderId = ? AND receiverId = ?)
      ORDER BY timestamp ASC
    `).all(u1, u2, u2, u1);
    res.json(messages);
  });

  // Socket logic
  // activeUsers is already defined above

  // Delete messages
  app.delete("/api/messages/item/:msgId", authenticateToken, (req: AuthRequest, res) => {
    const { msgId } = req.params;
    const userId = req.user.id;
    try {
      const message = db.prepare("SELECT * FROM messages WHERE id = ?").get(msgId) as any;
      if (!message) {
        return res.status(404).json({ error: "Message not found" });
      }
      
      if (message.senderId !== userId && message.receiverId !== userId) {
        return res.status(403).json({ error: "Unauthorized to delete this message" });
      }

      db.prepare("DELETE FROM messages WHERE id = ?").run(msgId);

      // Emit socket update so other user receives real-time delete event
      const otherId = message.senderId === userId ? message.receiverId : message.senderId;
      const otherSocketId = activeUsers.get(otherId);
      if (otherSocketId) {
        io.to(otherSocketId).emit("messageDeleted", { msgId: Number(msgId) });
      }

      res.json({ success: true, msgId: Number(msgId) });
    } catch (e: any) {
      console.error("Delete single message error:", e);
      res.status(500).json({ error: "Failed to delete message: " + e.message });
    }
  });

  app.delete("/api/messages/:otherId", authenticateToken, (req: AuthRequest, res) => {
    const userId = req.user.id;
    const { otherId } = req.params;
    console.log(`Deleting messages between authenticated user ${userId} and target ${otherId}`);
    try {
      const stmt = db.prepare(`
        DELETE FROM messages 
        WHERE (senderId = ? AND receiverId = ?) 
        OR (senderId = ? AND receiverId = ?)
      `);
      const info = stmt.run(userId, otherId, otherId, userId);
      console.log(`Deleted ${info.changes} messages`);
      res.json({ success: true, count: info.changes });
    } catch (e: any) {
      console.error("Delete messages error:", e);
      res.status(500).json({ error: "Failed to delete messages: " + e.message });
    }
  });

  const handleAIAssistantResponse = async (userId: string, userMessage: string) => {
    try {
      const aiInstance = getGeminiClient();
      
      const response = await aiInstance.models.generateContent({
        model: "gemini-2.0-flash",
        contents: userMessage,
      });
      
      const aiText = response.text || "I'm thinking...";
      const emotion = analyzeEmotion(aiText);
      const stmt = db.prepare("INSERT INTO messages (senderId, receiverId, content, isSnap, snapTimer, emotion) VALUES (?, ?, ?, ?, ?, ?)");
      const info = stmt.run('ai-assistant', userId, aiText, 0, 0, emotion);
      
      const aiPayload = {
        id: Number(info.lastInsertRowid),
        senderId: 'ai-assistant',
        receiverId: userId,
        content: aiText,
        isSnap: false,
        snapTimer: 0,
        emotion,
        timestamp: new Date().toISOString()
      };
      
      const userSocketId = activeUsers.get(userId);
      if (userSocketId) {
        io.to(userSocketId).emit("newMessage", aiPayload);
      }
    } catch (err: any) {
      console.error("Gemini AI generation failed:", err);
      const fallbackText = `Sorry, I encountered an issue: ${err.message || "Please check your GEMINI_API_KEY."}`;
      const emotion = 'sad';
      const stmt = db.prepare("INSERT INTO messages (senderId, receiverId, content, isSnap, snapTimer, emotion) VALUES (?, ?, ?, ?, ?, ?)");
      const info = stmt.run('ai-assistant', userId, fallbackText, 0, 0, emotion);
      
      const fallbackPayload = {
        id: Number(info.lastInsertRowid),
        senderId: 'ai-assistant',
        receiverId: userId,
        content: fallbackText,
        isSnap: false,
        snapTimer: 0,
        emotion,
        timestamp: new Date().toISOString()
      };
      
      const userSocketId = activeUsers.get(userId);
      if (userSocketId) {
        io.to(userSocketId).emit("newMessage", fallbackPayload);
      }
    }
  };

  io.on("connection", (socket) => {
    socket.on("join", (userId) => {
      activeUsers.set(userId, socket.id);
      io.emit("userStatus", { userId, status: "online" });
    });

    socket.on("sendMessage", (data) => {
      console.log("Received sendMessage:", data);
      try {
        const { senderId, receiverId, content, isSnap, snapTimer } = data;
        if (!senderId || !receiverId || !content) {
          console.error("Missing required message fields:", { senderId, receiverId, hasContent: !!content });
          return;
        }

        if (isBlocked(senderId, receiverId)) {
          console.log(`Message blocked between ${senderId} and ${receiverId}`);
          return;
        }

        // Message restrictions: Only allow sending if there's an accepted chat/friend request or is AI-assistant
        const isFriend = db.prepare("SELECT 1 FROM friend_requests WHERE ((senderId = ? AND receiverId = ?) OR (senderId = ? AND receiverId = ?)) AND status = 'accepted'").get(senderId, receiverId, receiverId, senderId);
        const isAi = senderId === 'ai-assistant' || receiverId === 'ai-assistant';
        if (!isFriend && senderId !== receiverId && !isAi) {
          console.log(`Chat blocked: no accepted request between ${senderId} and ${receiverId}`);
          return;
        }

        const emotion = analyzeEmotion(content);
        console.log("Analyzed emotion:", emotion);
        const stmt = db.prepare("INSERT INTO messages (senderId, receiverId, content, isSnap, snapTimer, emotion) VALUES (?, ?, ?, ?, ?, ?)");
        const info = stmt.run(senderId, receiverId, content, isSnap ? 1 : 0, snapTimer || 0, emotion);
        
        const payload = { 
          ...data, 
          id: Number(info.lastInsertRowid), 
          isSnap: !!isSnap, 
          snapTimer: snapTimer || 0,
          emotion,
          timestamp: new Date().toISOString() 
        };
        
        console.log("Emitting newMessage:", payload);
        // Update streak
        updateStreak(senderId, receiverId);
        
        const receiverSocketId = activeUsers.get(receiverId);
        if (receiverSocketId) {
          io.to(receiverSocketId).emit("newMessage", payload);
        }
        
        // Also send to sender so they get the DB ID and timestamp
        socket.emit("newMessage", payload); 

        if (receiverId === 'ai-assistant') {
          handleAIAssistantResponse(senderId, content);
        }
      } catch (err) {
        console.error("Socket error in sendMessage:", err);
      }
    });

    socket.on("messageOpened", ({ msgId, receiverId }) => {
      const receiverSocketId = activeUsers.get(receiverId);
      if (receiverSocketId) {
        io.to(receiverSocketId).emit("snapOpened", { msgId });
      }
    });

    socket.on("typing", (data) => {
      const receiverSocketId = activeUsers.get(data.receiverId);
      if (receiverSocketId) {
        io.to(receiverSocketId).emit("userTyping", { userId: data.senderId });
      }
    });

    socket.on("deleteChat", (data) => {
      const { userId, otherId } = data;
      const receiverSocketId = activeUsers.get(otherId);
      if (receiverSocketId) {
        io.to(receiverSocketId).emit("chatDeleted", { fromId: userId });
      }
    });

    // --- Audio Call Signaling ---
    socket.on("call-user", (data) => {
      const { to, from, offer, callerName } = data;
      if (isBlocked(from, to)) return;
      const receiverSocketId = activeUsers.get(to);
      if (receiverSocketId) {
        io.to(receiverSocketId).emit("incoming-call", { from, offer, callerName });
      }
    });

    socket.on("answer-call", (data) => {
      const { to, answer } = data;
      const callerSocketId = activeUsers.get(to);
      if (callerSocketId) {
        io.to(callerSocketId).emit("call-accepted", { answer });
      }
    });

    socket.on("ice-candidate", (data) => {
      const { to, candidate } = data;
      const receiverSocketId = activeUsers.get(to);
      if (receiverSocketId) {
        io.to(receiverSocketId).emit("ice-candidate", { candidate });
      }
    });

    socket.on("reject-call", (data) => {
      const { to } = data;
      const callerSocketId = activeUsers.get(to);
      if (callerSocketId) {
        io.to(callerSocketId).emit("call-rejected");
      }
    });

    socket.on("end-call", (data) => {
      const { to } = data;
      const otherSocketId = activeUsers.get(to);
      if (otherSocketId) {
        io.to(otherSocketId).emit("call-ended");
      }
    });

    socket.on("disconnect", () => {
      let disconnectedId = null;
      for (const [userId, socketId] of activeUsers.entries()) {
        if (socketId === socket.id) {
          disconnectedId = userId;
          activeUsers.delete(userId);
          break;
        }
      }
      if (disconnectedId) {
        io.emit("userStatus", { userId: disconnectedId, status: "offline" });
      }
    });
  });

  // --- Feed APIs ---
  app.post("/api/posts", upload.single('image'), (req, res) => {
    const { userId, caption } = req.body;
    const imageUrl = `/uploads/${req.file?.filename}`;
    
    const info = db.prepare("INSERT INTO posts (userId, imageUrl, caption) VALUES (?, ?, ?)")
      .run(userId, imageUrl, caption);
    
    res.json({ id: info.lastInsertRowid, userId, imageUrl, caption, likes: [], comments: [] });
  });

  app.get("/api/posts", authenticateToken, (req, res) => {
    const viewerId = (req.query.viewerId as string) || (req as AuthRequest).user?.id;
    if (!viewerId) return res.status(400).json({ error: "viewerId required" });

    const posts = db.prepare(`
      SELECT p.*, u.username, u.avatarColor 
      FROM posts p 
      JOIN users u ON p.userId = u.id 
      ORDER BY p.timestamp DESC
    `).all() as any[];

    const result = posts
      .filter(post => checkAccess(viewerId as string, post.userId))
      .map(post => {
        const likes = db.prepare("SELECT userId FROM likes WHERE postId = ?").all(post.id);
        const comments = db.prepare(`
          SELECT c.*, u.username 
          FROM comments c 
          JOIN users u ON c.userId = u.id 
          WHERE c.postId = ? 
          ORDER BY c.timestamp ASC
        `).all(post.id);
        return { ...post, likes: likes.map((l: any) => l.userId), comments };
      });

    res.json(result);
  });

  app.delete("/api/posts/:postId", authenticateToken, (req: AuthRequest, res) => {
    const { postId } = req.params;
    try {
      const id = Number(postId);
      const post = db.prepare("SELECT userId, imageUrl FROM posts WHERE id = ?").get(id) as any;
      if (!post) return res.status(404).json({ error: "Post not found" });
      if (post.userId !== req.user.id) return res.status(403).json({ error: "Unauthorized" });

      if (post.imageUrl) {
        const filename = post.imageUrl.split('/').pop();
        if (filename) {
          const filePath = path.join(uploadsDir, filename);
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        }
      }
      db.prepare("DELETE FROM likes WHERE postId = ?").run(id);
      db.prepare("DELETE FROM comments WHERE postId = ?").run(id);
      db.prepare("DELETE FROM posts WHERE id = ?").run(id);
      console.log(`Deleted post ${id} and associated likes/comments`);
      res.json({ success: true });
    } catch (err: any) {
      console.error("Delete post error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/stories/:storyId", authenticateToken, (req: AuthRequest, res) => {
    const { storyId } = req.params;
    try {
      const id = Number(storyId);
      const story = db.prepare("SELECT userId FROM stories WHERE id = ?").get(id) as any;
      if (!story) return res.status(404).json({ error: "Story not found" });
      if (story.userId !== req.user.id) return res.status(403).json({ error: "Unauthorized" });

      db.prepare("DELETE FROM stories WHERE id = ?").run(id);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/posts/:postId/like", authenticateToken, (req, res) => {
    const { userId } = req.body;
    const { postId } = req.params;
    
    try {
      db.prepare("INSERT INTO likes (userId, postId) VALUES (?, ?)").run(userId, postId);
      res.json({ success: true, liked: true });
    } catch (err) {
      db.prepare("DELETE FROM likes WHERE userId = ? AND postId = ?").run(userId, postId);
      res.json({ success: true, liked: false });
    }
  });

  app.post("/api/posts/:postId/comments", (req, res) => {
    const { userId, content } = req.body;
    const { postId } = req.params;
    
    const info = db.prepare("INSERT INTO comments (userId, postId, content) VALUES (?, ?, ?)")
      .run(userId, postId, content);
    
    const comment = db.prepare(`
      SELECT c.*, u.username 
      FROM comments c 
      JOIN users u ON c.userId = u.id 
      WHERE c.id = ?
    `).get(info.lastInsertRowid);
    
    res.json(comment);
  });

  app.get("/api/users/:userId/posts", authenticateToken, (req, res) => {
    const { userId } = req.params;
    const viewerId = (req.query.viewerId as string) || (req as AuthRequest).user?.id;
    if (!viewerId) return res.status(400).json({ error: "viewerId required" });

    if (!checkAccess(viewerId as string, userId)) {
      return res.json([]); // Or handle as empty if not authorized
    }

    const posts = db.prepare(`
      SELECT p.*, u.username, u.avatarColor 
      FROM posts p 
      JOIN users u ON p.userId = u.id 
      WHERE p.userId = ?
      ORDER BY p.timestamp DESC
    `).all(userId) as any[];

    const result = posts.map(post => {
      const likes = db.prepare("SELECT userId FROM likes WHERE postId = ?").all(post.id);
      const comments = db.prepare(`
        SELECT c.*, u.username 
        FROM comments c 
        JOIN users u ON c.userId = u.id 
        WHERE c.postId = ? 
        ORDER BY c.timestamp ASC
      `).all(post.id);
      return { ...post, likes: likes.map((l: any) => l.userId), comments };
    });

    res.json(result);
  });

  app.patch("/api/users/:userId/privacy", authenticateToken, (req, res) => {
    const { userId } = req.params;
    const { accountType } = req.body;
    if (accountType !== 'public' && accountType !== 'private') {
      return res.status(400).json({ error: "Invalid account type" });
    }
    try {
      db.prepare("UPDATE users SET accountType = ? WHERE id = ?").run(accountType, userId);
      res.json({ success: true, accountType });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post("/api/stories/:storyId/seen", authenticateToken, (req, res) => {
    const { storyId } = req.params;
    const { userId } = req.body;
    try {
      const story = db.prepare("SELECT seenBy FROM stories WHERE id = ?").get(storyId) as any;
      if (story) {
        const seenBy = JSON.parse(story.seenBy || '[]');
        if (!seenBy.includes(userId)) {
          seenBy.push(userId);
          db.prepare("UPDATE stories SET seenBy = ? WHERE id = ?").run(JSON.stringify(seenBy), storyId);
        }
      }
      res.json({ success: true });
    } catch (eValue: any) { res.status(500).json({ error: eValue.message }); }
  });

  app.get("/api/stories/:storyId/viewers", (req, res) => {
    const { storyId } = req.params;
    try {
      const story = db.prepare("SELECT seenBy FROM stories WHERE id = ?").get(storyId) as any;
      if (!story) return res.status(404).json({ error: "Story not found" });
      
      const seenBy = JSON.parse(story.seenBy || '[]');
      if (seenBy.length === 0) return res.json([]);

      const viewers = db.prepare(`
        SELECT id, username, avatarColor FROM users WHERE id IN (${seenBy.map(() => '?').join(',')})
      `).all(...seenBy);
      
      res.json(viewers);
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.put("/api/users/:userId", authenticateToken, (req: AuthRequest, res) => {
    const { userId } = req.params;
    if (req.user.id !== userId) return res.status(403).json({ error: "Unauthorized profile update" });
    const { username, email, avatarColor } = req.body;
    try {
      db.prepare("UPDATE users SET username = ?, email = ?, avatarColor = ? WHERE id = ?")
        .run(username, email, avatarColor, userId);
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/users/:userId", authenticateToken, (req: AuthRequest, res) => {
    const { userId } = req.params;
    if (req.user.id !== userId) return res.status(403).json({ error: "Unauthorized account termination" });
    console.log(`Backend: Received request to delete user ${userId}`);
    
    try {
      const deleteTransaction = db.transaction((id) => {
        // Delete everything associated with the user
        db.prepare("DELETE FROM comments WHERE userId = ?").run(id);
        db.prepare("DELETE FROM likes WHERE userId = ?").run(id);
        
        // Find user's posts to delete their images if they exist
        const posts = db.prepare("SELECT imageUrl FROM posts WHERE userId = ?").all(id) as any[];
        posts.forEach(post => {
          if (post.imageUrl) {
            const filename = post.imageUrl.split('/').pop();
            const filePath = filename ? path.join(uploadsDir, filename) : null;
            if (filePath && fs.existsSync(filePath)) {
              try {
                fs.unlinkSync(filePath);
              } catch (err) {
                console.error(`Failed to delete file ${filePath}:`, err);
              }
            }
          }
        });
        
        db.prepare("DELETE FROM posts WHERE userId = ?").run(id);
        db.prepare("DELETE FROM stories WHERE userId = ?").run(id);
        db.prepare("DELETE FROM follows WHERE followerId = ? OR followingId = ?").run(id, id);
        db.prepare("DELETE FROM follow_requests WHERE senderId = ? OR receiverId = ?").run(id, id);
        db.prepare("DELETE FROM friend_requests WHERE senderId = ? OR receiverId = ?").run(id, id);
        db.prepare("DELETE FROM blocks WHERE blockerId = ? OR blockedId = ?").run(id, id);
        db.prepare("DELETE FROM streaks WHERE userA = ? OR userB = ?").run(id, id);
        db.prepare("DELETE FROM notifications WHERE userId = ? OR fromUserId = ?").run(id, id);
        db.prepare("DELETE FROM messages WHERE senderId = ? OR receiverId = ?").run(id, id);
        
        // Delete the user record itself
        db.prepare("DELETE FROM users WHERE id = ?").run(id);
      });

      deleteTransaction(userId);
      
      console.log(`Backend: Successfully deleted user ${userId}`);
      res.json({ success: true });
    } catch (e: any) {
      console.error("Account deletion error at backend:", e);
      res.status(500).json({ error: e.message || "Internal server error during deletion" });
    }
  });

  // Notification Clean-up task (every hour)
  setInterval(() => {
    try {
      const result = db.prepare("DELETE FROM notifications WHERE timestamp < datetime('now', '-1 day')").run();
      if (result.changes > 0) console.log(`Deleted ${result.changes} old notifications`);
    } catch (e) {
      console.error("Cleanup error:", e);
    }
  }, 3600000);

  // Vite Integration
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Zintox Server running on http://localhost:${PORT}`);
  });
}

startServer();
