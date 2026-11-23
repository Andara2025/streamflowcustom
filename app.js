const path = require('path');

// Ensure system paths are in PATH on Windows
if (process.platform === 'win32') {
  const systemPaths = [
    'C:\\Windows\\system32',
    'C:\\Windows',
    'C:\\Windows\\System32\\Wbem',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\'
  ];
  const currentPaths = (process.env.PATH || '').split(path.delimiter);
  const pathsToAdd = systemPaths.filter(p => !currentPaths.some(cp => cp.toLowerCase() === p.toLowerCase()));
  if (pathsToAdd.length > 0) {
    process.env.PATH = [...currentPaths, ...pathsToAdd].join(path.delimiter);
  }
}

// Global safety error handling
process.on('uncaughtException', (err) => {
  console.error('[SERVER] Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('[SERVER] Unhandled Rejection at:', promise, 'reason:', reason);
});

require('dotenv').config({ path: path.join(__dirname, '.env') });

const fs = require('fs-extra');
const dbDir = path.join(__dirname, 'db');
const backupDir = path.join(__dirname, 'backups');
if (!fs.existsSync(dbDir)) fs.ensureDirSync(dbDir);
if (!fs.existsSync(backupDir)) fs.ensureDirSync(backupDir);

require('./services/logger.js');
const express = require('express');
const engine = require('ejs-mate');
const os = require('os');
const multer = require('multer');
const csrf = require('csrf');
const { v4: uuidv4 } = require('uuid');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const bcrypt = require('bcrypt');
const { body, validationResult } = require('express-validator');
const rateLimit = require('express-rate-limit');
const User = require('./models/User');
const { db, checkIfUsersExist, initializeDatabase } = require('./db/database');
const systemMonitor = require('./services/systemMonitor');
const { uploadVideo, upload, uploadThumbnail, uploadAudio, uploadBackup, uploadCsv } = require('./middleware/uploadMiddleware');
const chunkUploadService = require('./services/chunkUploadService');
const audioConverter = require('./services/audioConverter');
const { ensureDirectories } = require('./utils/storage');
const { getVideoInfo, generateThumbnail, generateImageThumbnail } = require('./utils/videoProcessor');
const Video = require('./models/Video');
const MediaFolder = require('./models/MediaFolder');
const Playlist = require('./models/Playlist');
const Stream = require('./models/Stream');
const ffmpeg = require('fluent-ffmpeg');

function cleanTitle(title) {
  if (!title) return '';
  let cleaned = String(title).replace(/\s*(?:\((?:Copy(?:\s*\d+)?|Imported)\))+/gi, '').trim();
  if (cleaned.length > 100) {
    cleaned = cleaned.substring(0, 100).trim();
  }
  return cleaned;
}
function parseUniversalScheduleDate(dateTimeString, clientOffset = null) {
  if (!dateTimeString) return null;
  const str = String(dateTimeString).trim();
  if (!str) return null;
  if (str.includes('Z') || /[+-]\d{2}(:?\d{2})?$/.test(str)) {
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  }
  const [datePart, timePart] = str.split('T');
  if (!datePart) {
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  }
  const [year, month, day] = datePart.split('-').map(Number);
  const [hours, minutes] = (timePart || '00:00').split(':').map(Number);
  if (clientOffset !== null && clientOffset !== undefined && !isNaN(Number(clientOffset))) {
    const utcMs = Date.UTC(year, month - 1, day, hours || 0, minutes || 0) + (Number(clientOffset) * 60000);
    return new Date(utcMs);
  }
  return new Date(year, month - 1, day, hours || 0, minutes || 0);
}
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const streamingService = require('./services/streamingService');
const schedulerService = require('./services/schedulerService');
const packageJson = require('./package.json');

const { execSync } = require('child_process');
let globalFfmpegPath = ffmpegInstaller.path;
try {
  globalFfmpegPath = execSync(process.platform === 'win32' ? 'where ffmpeg' : 'which ffmpeg', { stdio: 'pipe' }).toString().split('\n')[0].trim() || globalFfmpegPath;
} catch (e) {}
ffmpeg.setFfmpegPath(globalFfmpegPath);
process.env.FFMPEG_PATH = globalFfmpegPath;

let globalFfprobePath;
try {
  globalFfprobePath = require('@ffprobe-installer/ffprobe').path;
} catch (e) {}
try {
  const systemFfprobe = execSync(process.platform === 'win32' ? 'where ffprobe' : 'which ffprobe', { stdio: 'pipe' }).toString().split('\n')[0].trim();
  if (systemFfprobe) globalFfprobePath = systemFfprobe;
} catch (e) {}
if (globalFfprobePath) {
  ffmpeg.setFfprobePath(globalFfprobePath);
  process.env.FFPROBE_PATH = globalFfprobePath;
}
process.on('unhandledRejection', (reason, promise) => {
  console.error('-----------------------------------');
  console.error('UNHANDLED REJECTION AT:', promise);
  console.error('REASON:', reason);
  console.error('-----------------------------------');
});
process.on('uncaughtException', (error) => {
  console.error('-----------------------------------');
  console.error('UNCAUGHT EXCEPTION:', error);
  console.error('-----------------------------------');
});
const app = express();
app.set("trust proxy", 1);

let cachedBroadcastBanner = null;
let lastBannerFetchTime = 0;
async function getGlobalBroadcastBanner() {
  const now = Date.now();
  if (cachedBroadcastBanner !== null && (now - lastBannerFetchTime < 10000)) {
    return cachedBroadcastBanner;
  }
  try {
    const AppSettings = require('./models/AppSettings');
    cachedBroadcastBanner = await AppSettings.getBroadcastBanner();
    lastBannerFetchTime = now;
  } catch (e) {
    cachedBroadcastBanner = { enabled: false, message: '', type: 'warning' };
  }
  return cachedBroadcastBanner;
}
const port = process.env.PORT || 7575;
const tokens = new csrf();

ensureDirectories();
app.locals.helpers = {
  getUsername: function (req) {
    if (req.session && req.session.username) {
      return req.session.username;
    }
    return 'User';
  },
  getAvatar: function (req) {
    if (req.session && req.session.userId) {
      const avatarPath = req.session.avatar_path;
      if (avatarPath) {
        return `<img src="${avatarPath}" alt="${req.session.username || 'User'}'s Profile" class="w-full h-full object-cover" onerror="this.onerror=null; this.src='/images/default-avatar.jpg';">`;
      }
    }
    return '<img src="/images/default-avatar.jpg" alt="Default Profile" class="w-full h-full object-cover">';
  },
  getPlatformIcon: function (platform) {
    switch (platform) {
      case 'YouTube': return 'youtube';
      case 'Facebook': return 'facebook';
      case 'Twitch': return 'twitch';
      case 'TikTok': return 'tiktok';
      case 'Instagram': return 'instagram';
      case 'Shopee Live': return 'shopping-bag';
      case 'Restream.io': return 'live-photo';
      default: return 'broadcast';
    }
  },
  getPlatformColor: function (platform) {
    switch (platform) {
      case 'YouTube': return 'red-500';
      case 'Facebook': return 'blue-500';
      case 'Twitch': return 'purple-500';
      case 'TikTok': return 'gray-100';
      case 'Instagram': return 'pink-500';
      case 'Shopee Live': return 'orange-500';
      case 'Restream.io': return 'teal-500';
      default: return 'gray-400';
    }
  },
  formatDateTime: function (isoString) {
    if (!isoString) return '--';

    const utcDate = new Date(isoString);

    return utcDate.toLocaleString('en-US', {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  },
  formatDuration: function (seconds) {
    if (!seconds) return '--';
    const hours = Math.floor(seconds / 3600).toString().padStart(2, '0');
    const minutes = Math.floor((seconds % 3600) / 60).toString().padStart(2, '0');
    const secs = Math.floor(seconds % 60).toString().padStart(2, '0');
    return `${hours}:${minutes}:${secs}`;
  }
};
app.use(session({
  store: new FileStore({
    path: path.join(__dirname, 'db', 'sessions'),
    ttl: 86400,
    retries: 0
  }),
  secret: process.env.SESSION_SECRET || 'streamflow-secret-key-2026',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    maxAge: 24 * 60 * 60 * 1000
  }
}));
app.use(async (req, res, next) => {
  if (req.session && req.session.userId) {
    try {
      const user = await User.findById(req.session.userId);
      if (user) {
        req.session.username = user.username;
        req.session.avatar_path = user.avatar_path;
        if (user.email) req.session.email = user.email;
        res.locals.user = {
          id: user.id,
          username: user.username,
          avatar_path: user.avatar_path,
          email: user.email
        };
      }
    } catch (error) {
      console.error('Error loading user:', error);
    }
  }
  res.locals.req = req;
  res.locals.appVersion = packageJson.version;
  try {
    res.locals.broadcastBanner = await getGlobalBroadcastBanner();
  } catch (e) {
    res.locals.broadcastBanner = { enabled: false, message: '', type: 'warning' };
  }
  try {
    const AppSettings = require('./models/AppSettings');
    const licenseKey = await AppSettings.get('pro_license_key');
    
    // Verifikasi Lisensi Kriptografi
    res.locals.isPro = false;
    if (licenseKey && licenseKey.includes('.')) {
      const crypto = require('crypto');
      const publicKey = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuLhoLFIhl1BcayKHoMiM
sJzJwjo/XUJojS3atJAVZe07JQBHJGGXhBt+0vHecaIRZR0Kb+MGMK0mZDfwRoh7
hjTZJQoBxwAyNxd8QeuvOvLSraNtU3hFQ6wz6124Qkt+jL5NrQAJye31IUyMOmbI
iW73ZNEBeuKI0N6a3WRFVYAFgZ4YV5WDS7vzqk991HmDH3ChemHMZffJwA9lbID/
es0TOaa71bXU3yzwHlXi+PWMLda66+xuIJGdbWtOq6ZKmPCQ/Lqu7VM2AZmdhxko
ELuVdBAaLdTymSqZdHk9BKWGY9+UwHT0HImM6+GIj9o7gvdNFg8eypiPlj2SzgIE
vwIDAQAB
-----END PUBLIC KEY-----`;
      
      const [payloadB64, signatureB64] = licenseKey.split('.');
      const payload = Buffer.from(payloadB64, 'base64').toString('utf8');
      
      const verify = crypto.createVerify('SHA256');
      verify.update(payload);
      verify.end();
      
      if (verify.verify(publicKey, signatureB64, 'base64')) {
        res.locals.isPro = true;
        res.locals.licenseOwner = payload; // Nama pembeli (opsional)
      }
    }
  } catch(e) {
    res.locals.isPro = false;
  }
  next();
});
app.use(function (req, res, next) {
  if (!req.session.csrfSecret) {
    req.session.csrfSecret = uuidv4();
  }
  res.locals.csrfToken = tokens.create(req.session.csrfSecret);
  next();
});
app.engine('ejs', engine);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1d',
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.svg') || filePath.endsWith('.ico') || filePath.endsWith('.png')) {
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    }
  }
}));

app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});

app.use('/uploads', function (req, res, next) {
  // Aktifkan caching yang agresif untuk menghemat bandwidth server!
  // Video, audio, dan gambar jarang berubah setelah diupload.
  res.header('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
  next();
});
app.use(express.urlencoded({ extended: true, limit: '50gb' }));
app.use(express.json({ limit: '50gb' }));

const csrfProtection = function (req, res, next) {
  if ((req.path === '/login' && req.method === 'POST') ||
    (req.path === '/setup-account' && req.method === 'POST')) {
    return next();
  }
  const token = req.body._csrf || req.query._csrf || req.headers['x-csrf-token'];
  if (!token || !tokens.verify(req.session.csrfSecret, token)) {
    return res.status(403).render('error', {
      title: 'Error',
      error: 'CSRF validation failed. Please try again.'
    });
  }
  next();
};
const isAuthenticated = async (req, res, next) => {
  if (!req.session.userId) {
    return res.redirect('/login');
  }
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      req.session.destroy();
      return res.redirect('/login');
    }
    if (user.status === 'trial') {
      const trialDuration = 24 * 60 * 60 * 1000; // 24 hours
      const createdAt = new Date(user.created_at || Date.now()).getTime();
      if (Date.now() - createdAt > trialDuration) {
        await User.updateStatus(user.id, 'expired');
        req.session.destroy();
        return res.redirect('/login?error=expired');
      }
    }
    if (user.status === 'expired' || user.status === 'inactive') {
      req.session.destroy();
      return res.redirect('/login?error=expired');
    }
  } catch (error) {
    console.error('Auth middleware error:', error);
  }
  next();
};

const isAdmin = async (req, res, next) => {
  try {
    if (!req.session.userId) {
      return res.redirect('/login');
    }

    const user = await User.findById(req.session.userId);
    if (!user || user.user_role !== 'admin') {
      return res.redirect('/dashboard');
    }

    req.user = user;
    next();
  } catch (error) {
    console.error('Admin middleware error:', error);
    res.redirect('/dashboard');
  }
};

const isProAdmin = async (req, res, next) => {
  await isAdmin(req, res, () => {
    if (!res.locals.isPro) {
      return res.redirect('/admin/activate');
    }
    next();
  });
};

app.get('/admin/activate', isAuthenticated, isAdmin, (req, res) => {
  res.render('activate', {
    title: 'Activate Pro',
    active: 'activate',
    error: null,
    success: null
  });
});

app.post('/admin/activate', isAuthenticated, isAdmin, async (req, res) => {
  try {
    const { license_key } = req.body;
    let isValid = false;
    
    if (license_key && license_key.includes('.')) {
      const crypto = require('crypto');
      const publicKey = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuLhoLFIhl1BcayKHoMiM
sJzJwjo/XUJojS3atJAVZe07JQBHJGGXhBt+0vHecaIRZR0Kb+MGMK0mZDfwRoh7
hjTZJQoBxwAyNxd8QeuvOvLSraNtU3hFQ6wz6124Qkt+jL5NrQAJye31IUyMOmbI
iW73ZNEBeuKI0N6a3WRFVYAFgZ4YV5WDS7vzqk991HmDH3ChemHMZffJwA9lbID/
es0TOaa71bXU3yzwHlXi+PWMLda66+xuIJGdbWtOq6ZKmPCQ/Lqu7VM2AZmdhxko
ELuVdBAaLdTymSqZdHk9BKWGY9+UwHT0HImM6+GIj9o7gvdNFg8eypiPlj2SzgIE
vwIDAQAB
-----END PUBLIC KEY-----`;
      
      try {
        const [payloadB64, signatureB64] = license_key.split('.');
        const payload = Buffer.from(payloadB64, 'base64').toString('utf8');
        const verify = crypto.createVerify('SHA256');
        verify.update(payload);
        verify.end();
        isValid = verify.verify(publicKey, signatureB64, 'base64');
      } catch (err) {
        isValid = false;
      }
    }

    if (isValid) {
      const AppSettings = require('./models/AppSettings');
      await AppSettings.set('pro_license_key', license_key);
      res.render('activate', {
        title: 'Activate Pro',
        active: 'activate',
        error: null,
        success: 'Lisensi valid! Fitur Pro berhasil diaktifkan.'
      });
    } else {
      res.render('activate', {
        title: 'Activate Pro',
        active: 'activate',
        error: 'Serial Number / License Key tidak valid!',
        success: null
      });
    }
  } catch (err) {
    res.render('activate', {
      title: 'Activate Pro',
      active: 'activate',
      error: 'Terjadi kesalahan sistem.',
      success: null
    });
  }
});
app.use('/uploads', function (req, res, next) {
  res.header('Cache-Control', 'no-cache');
  res.header('Pragma', 'no-cache');
  res.header('Expires', '0');
  next();
});
app.use('/uploads/avatars', (req, res, next) => {
  const filename = path.basename(req.path);
  if (!filename || filename === 'avatars') {
    return res.status(403).send('Access denied');
  }
  const file = path.join(__dirname, 'public', 'uploads', 'avatars', filename);
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    const ext = path.extname(file).toLowerCase();
    let contentType = 'application/octet-stream';
    if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
    else if (ext === '.png') contentType = 'image/png';
    else if (ext === '.gif') contentType = 'image/gif';
    res.header('Content-Type', contentType);
    res.header('Cache-Control', 'max-age=60, must-revalidate');
    fs.createReadStream(file).pipe(res);
  } else {
    next();
  }
});

function getPublicProtocol(req) {
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (forwardedProto) {
    const proto = forwardedProto.split(',')[0].trim();
    if (proto) return proto;
  }
  const host = (req.headers['x-forwarded-host'] || req.get('host') || '').toLowerCase();
  if (host && !host.includes('localhost') && !host.startsWith('127.') && !host.startsWith('192.168.') && !host.startsWith('10.')) {
    return 'https';
  }
  return req.protocol || 'http';
}

const loginDelayMiddleware = async (req, res, next) => {
  await new Promise(resolve => setTimeout(resolve, 1000));
  next();
};
app.get('/login', async (req, res) => {
  if (req.session.userId) {
    return res.redirect('/dashboard');
  }
  try {
    const usersExist = await checkIfUsersExist();
    if (!usersExist) {
      return res.redirect('/setup-account');
    }

    const AppSettings = require('./models/AppSettings');
    const recaptchaSettings = await AppSettings.getRecaptchaSettings();

    let errorMessage = null;
    if (req.query.error === 'expired') {
      errorMessage = 'Masa Trial Anda (1 Hari) telah habis. Silakan hubungi admin atau Purchase.';
    }
    let successMessage = null;
    if (req.query.registered === 'true') {
      successMessage = 'Akun berhasil dibuat! Silakan hubungi admin untuk mengaktifkan akun Anda, lalu login.';
    }
    res.render('login', {
      title: 'Login',
      error: errorMessage,
      success: successMessage,
      recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
    });
  } catch (error) {
    console.error('Error checking for users:', error);
    res.render('login', {
      title: 'Login',
      error: 'System error. Please try again.',
      recaptchaSiteKey: null
    });
  }
});
app.post('/login', loginDelayMiddleware, async (req, res) => {
  const { username, password } = req.body;
  const recaptchaResponse = req.body['g-recaptcha-response'];

  try {
    const AppSettings = require('./models/AppSettings');
    const recaptchaSettings = await AppSettings.getRecaptchaSettings();

    if (recaptchaSettings.hasKeys && recaptchaSettings.enabled) {
      if (!recaptchaResponse) {
        return res.render('login', {
          title: 'Login',
          error: 'Please complete the reCAPTCHA verification',
          recaptchaSiteKey: recaptchaSettings.siteKey
        });
      }

      const { decrypt } = require('./utils/encryption');
      const secretKey = decrypt(recaptchaSettings.secretKey);

      const axios = require('axios');
      const verifyResponse = await axios.post(
        'https://www.google.com/recaptcha/api/siteverify',
        `secret=${encodeURIComponent(secretKey)}&response=${encodeURIComponent(recaptchaResponse)}`,
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      );

      if (!verifyResponse.data.success) {
        return res.render('login', {
          title: 'Login',
          error: 'reCAPTCHA verification failed. Please try again.',
          recaptchaSiteKey: recaptchaSettings.siteKey
        });
      }
    }

    const user = await User.findByUsername(username);
    if (!user) {
      return res.render('login', {
        title: 'Login',
        error: 'Invalid username or password',
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }

    const passwordMatch = await User.verifyPassword(password, user.password);
    if (!passwordMatch) {
      return res.render('login', {
        title: 'Login',
        error: 'Invalid username or password',
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }

    if (user.status === 'trial') {
      const trialDuration = 24 * 60 * 60 * 1000;
      const createdAt = new Date(user.created_at || Date.now()).getTime();
      if (Date.now() - createdAt > trialDuration) {
        await User.updateStatus(user.id, 'expired');
        user.status = 'expired';
      }
    }

    if (user.status === 'expired') {
      return res.render('login', {
        title: 'Login',
        error: 'Masa Trial Anda (1 Hari) telah habis. Silakan hubungi admin atau Purchase.',
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }

    if (user.status !== 'active' && user.status !== 'trial') {
      return res.render('login', {
        title: 'Login',
        error: 'Your account is not active. Please contact administrator for activation.',
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }

    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.avatar_path = user.avatar_path;
    req.session.user_role = user.user_role;
    res.redirect('/dashboard');
  } catch (error) {
    console.error('Login error:', error);
    res.render('login', {
      title: 'Login',
      error: 'An error occurred during login. Please try again.',
      recaptchaSiteKey: null
    });
  }
});

app.get('/forgot-password', (req, res) => {
  res.render('forgot-password', {
    title: 'Forgot Password'
  });
});

app.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/login');
});

app.get('/signup', async (req, res) => {
  if (req.session.userId) {
    return res.redirect('/dashboard');
  }
  try {
    const usersExist = await checkIfUsersExist();
    if (!usersExist) {
      return res.redirect('/setup-account');
    }

    const AppSettings = require('./models/AppSettings');
    const recaptchaSettings = await AppSettings.getRecaptchaSettings();

    res.render('signup', {
      title: 'Sign Up',
      error: null,
      success: null,
      recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
    });
  } catch (error) {
    console.error('Error loading signup page:', error);
    res.render('signup', {
      title: 'Sign Up',
      error: 'System error. Please try again.',
      success: null,
      recaptchaSiteKey: null
    });
  }
});

app.post('/signup', upload.single('avatar'), async (req, res) => {
  const { username, password, confirmPassword, user_role, status, phone } = req.body;
  const recaptchaResponse = req.body['g-recaptcha-response'];

  try {
    const AppSettings = require('./models/AppSettings');
    const recaptchaSettings = await AppSettings.getRecaptchaSettings();

    if (recaptchaSettings.hasKeys && recaptchaSettings.enabled) {
      if (!recaptchaResponse) {
        return res.render('signup', {
          title: 'Sign Up',
          error: 'Please complete the reCAPTCHA verification',
          success: null,
          recaptchaSiteKey: recaptchaSettings.siteKey
        });
      }

      const { decrypt } = require('./utils/encryption');
      const secretKey = decrypt(recaptchaSettings.secretKey);

      const axios = require('axios');
      const verifyResponse = await axios.post(
        'https://www.google.com/recaptcha/api/siteverify',
        `secret=${encodeURIComponent(secretKey)}&response=${encodeURIComponent(recaptchaResponse)}`,
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      );

      if (!verifyResponse.data.success) {
        return res.render('signup', {
          title: 'Sign Up',
          error: 'reCAPTCHA verification failed. Please try again.',
          success: null,
          recaptchaSiteKey: recaptchaSettings.siteKey
        });
      }
    }

    if (!username || !password) {
      return res.render('signup', {
        title: 'Sign Up',
        error: 'Username and password are required',
        success: null,
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }

    if (!phone || phone.trim() === '') {
      return res.render('signup', {
        title: 'Sign Up',
        error: 'Nomor WhatsApp wajib diisi',
        success: null,
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }

    if (password !== confirmPassword) {
      return res.render('signup', {
        title: 'Sign Up',
        error: 'Passwords do not match',
        success: null,
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }

    if (password.length < 6) {
      return res.render('signup', {
        title: 'Sign Up',
        error: 'Password must be at least 6 characters long',
        success: null,
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }

    const existingUser = await User.findByUsername(username);
    if (existingUser) {
      return res.render('signup', {
        title: 'Sign Up',
        error: 'Username already exists',
        success: null,
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }

    let avatarPath = null;
    if (req.file) {
      avatarPath = `/uploads/avatars/${req.file.filename}`;
    }

    const newUser = await User.create({
      username,
      password,
      avatar_path: avatarPath,
      user_role: 'member',
      status: 'inactive',
      package_name: 'tester',
      stream_limit: 0,
      disk_limit: 0,
      phone: phone
    });

    if (newUser) {
      return res.redirect('/login?registered=true');
    } else {
      return res.render('signup', {
        title: 'Sign Up',
        error: 'Failed to create account. Please try again.',
        success: null,
        recaptchaSiteKey: recaptchaSettings.hasKeys && recaptchaSettings.enabled ? recaptchaSettings.siteKey : null
      });
    }
  } catch (error) {
    console.error('Signup error:', error);
    return res.render('signup', {
      title: 'Sign Up',
      error: 'An error occurred during registration. Please try again.',
      success: null,
      recaptchaSiteKey: null
    });
  }
});

app.get('/setup-account', async (req, res) => {
  try {
    const usersExist = await checkIfUsersExist();
    if (usersExist && !req.session.userId) {
      return res.redirect('/login');
    }
    if (req.session.userId) {
      const user = await User.findById(req.session.userId);
      if (user && user.username) {
        return res.redirect('/dashboard');
      }
    }
    res.render('setup-account', {
      title: 'Complete Your Account',
      user: req.session.userId ? await User.findById(req.session.userId) : {},
      error: null
    });
  } catch (error) {
    console.error('Setup account error:', error);
    res.redirect('/login');
  }
});
app.post('/setup-account', upload.single('avatar'), [
  body('username')
    .trim()
    .isLength({ min: 3, max: 20 })
    .withMessage('Username must be between 3 and 20 characters')
    .matches(/^[a-zA-Z0-9_]+$/)
    .withMessage('Username can only contain letters, numbers, and underscores'),
  body('password')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters long')
    .matches(/[a-z]/).withMessage('Password must contain at least one lowercase letter')
    .matches(/[A-Z]/).withMessage('Password must contain at least one uppercase letter')
    .matches(/[0-9]/).withMessage('Password must contain at least one number'),
  body('confirmPassword')
    .custom((value, { req }) => value === req.body.password)
    .withMessage('Passwords do not match')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      console.log('Validation errors:', errors.array());
      return res.render('setup-account', {
        title: 'Complete Your Account',
        user: { username: req.body.username || '' },
        error: errors.array()[0].msg
      });
    }
    const existingUsername = await User.findByUsername(req.body.username);
    if (existingUsername) {
      return res.render('setup-account', {
        title: 'Complete Your Account',
        user: { email: req.body.email || '' },
        error: 'Username is already taken'
      });
    }
    const avatarPath = req.file ? `/uploads/avatars/${req.file.filename}` : null;
    const usersExist = await checkIfUsersExist();
    if (!usersExist) {
      try {
        const user = await User.create({
          username: req.body.username,
          password: req.body.password,
          avatar_path: avatarPath,
          user_role: 'admin',
          status: 'active'
        });
        req.session.userId = user.id;
        req.session.username = req.body.username;
        req.session.user_role = user.user_role;
        if (avatarPath) {
          req.session.avatar_path = avatarPath;
        }
        console.log('Setup account - Using user ID from database:', user.id);
        console.log('Setup account - Session userId set to:', req.session.userId);
        return res.redirect('/welcome');
      } catch (error) {
        console.error('User creation error:', error);
        return res.render('setup-account', {
          title: 'Complete Your Account',
          user: {},
          error: 'Failed to create user. Please try again.'
        });
      }
    } else {
      await User.update(req.session.userId, {
        username: req.body.username,
        password: req.body.password,
        avatar_path: avatarPath,
      });
      req.session.username = req.body.username;
      if (avatarPath) {
        req.session.avatar_path = avatarPath;
      }
      res.redirect('/dashboard');
    }
  } catch (error) {
    console.error('Account setup error:', error);
    res.render('setup-account', {
      title: 'Complete Your Account',
      user: { email: req.body.email || '' },
      error: 'An error occurred. Please try again.'
    });
  }
});
app.get('/', async (req, res) => {
  if (req.session.userId) {
    return res.redirect('/dashboard');
  }
  const AppSettings = require('./models/AppSettings');
  const pricingSettings = await AppSettings.getPricingSettings();
  res.render('landing', { layout: false, title: 'PEJUANG MONET - 24/7 Cloud Live Streaming', pricingSettings });
});
// Public legal pages (required for Google OAuth verification - no login)
app.get('/privacy', async (req, res) => {
  res.render('privacy', { layout: false, title: 'Privacy Policy' });
});
app.get('/terms', async (req, res) => {
  res.render('terms', { layout: false, title: 'Terms of Service' });
});
app.get('/welcome', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (!user || user.welcome_shown === 1) {
      return res.redirect('/dashboard');
    }
    res.render('welcome', {
      title: 'Welcome'
    });
  } catch (error) {
    console.error('Welcome page error:', error);
    res.redirect('/dashboard');
  }
});

app.get('/welcome-bypass', (req, res) => {
  res.render('welcome', {
    title: 'Welcome'
  });
});
app.get('/welcome/continue', isAuthenticated, async (req, res) => {
  try {
    await new Promise((resolve, reject) => {
      db.run('UPDATE users SET welcome_shown = 1 WHERE id = ?', [req.session.userId], function (err) {
        if (err) reject(err);
        else resolve();
      });
    });
    res.redirect('/dashboard');
  } catch (error) {
    console.error('Welcome continue error:', error);
    res.redirect('/dashboard');
  }
});
app.get('/dashboard', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      req.session.destroy();
      return res.redirect('/login');
    }
    const YoutubeChannel = require('./models/YoutubeChannel');
    const youtubeChannels = await YoutubeChannel.findAll(req.session.userId);
    const hasYoutubeCredentials = !!(user.youtube_client_id && user.youtube_client_secret);
    const isYoutubeConnected = youtubeChannels.length > 0;
    const defaultChannel = youtubeChannels.find(c => c.is_default) || youtubeChannels[0];

    const initialStreamsData = await Stream.findAllPaginated(req.session.userId, {
      page: 1,
      limit: 10,
      search: '',
      onlyManual: true
    });

    const AppSettings = require('./models/AppSettings');
    const pricingSettings = await AppSettings.getPricingSettings();

    res.render('dashboard', {
      title: 'Dashboard',
      active: 'dashboard',
      user: user,
      youtubeConnected: isYoutubeConnected,
      youtubeChannels: youtubeChannels,
      youtubeChannelName: defaultChannel?.channel_name || '',
      youtubeChannelThumbnail: defaultChannel?.channel_thumbnail || '',
      youtubeSubscriberCount: defaultChannel?.subscriber_count || '0',
      hasYoutubeCredentials: hasYoutubeCredentials,
      initialStreams: initialStreamsData.streams,
      initialPagination: initialStreamsData.pagination,
      pricingSettings: pricingSettings
    });
  } catch (error) {
    console.error('Dashboard error:', error);
    res.redirect('/login');
  }
});
function normalizeFolderId(folderId) {
  if (folderId === undefined || folderId === null || folderId === '' || folderId === 'root' || folderId === 'null') {
    return null;
  }
  return folderId;
}

async function findLiveStreamConflictsForVideos(userId, videoIds) {
  const targetIds = Array.from(new Set((videoIds || []).filter(Boolean)));
  if (targetIds.length === 0) {
    return [];
  }

  const targetIdSet = new Set(targetIds);
  const liveStreams = await Stream.findAll(userId, 'live');
  const playlistCache = new Map();
  const conflicts = [];

  for (const stream of liveStreams) {
    if (!stream || !stream.video_id) {
      continue;
    }

    if (stream.video_type === 'video') {
      if (targetIdSet.has(stream.video_id)) {
        conflicts.push({
          videoId: stream.video_id,
          streamId: stream.id,
          streamTitle: stream.title || 'Untitled stream'
        });
      }
      continue;
    }

    if (stream.video_type === 'playlist') {
      let playlist = playlistCache.get(stream.video_id);
      if (playlist === undefined) {
        playlist = await Playlist.findByIdWithVideos(stream.video_id);
        playlistCache.set(stream.video_id, playlist || null);
      }

      if (!playlist) {
        continue;
      }

      const playlistItems = [...(playlist.videos || []), ...(playlist.audios || [])];
      for (const item of playlistItems) {
        if (targetIdSet.has(item.id)) {
          conflicts.push({
            videoId: item.id,
            streamId: stream.id,
            streamTitle: stream.title || playlist.name || 'Untitled stream'
          });
        }
      }
    }
  }

  return conflicts;
}

function buildDeleteBlockedMessage(conflicts, videoMap, targetType) {
  if (!conflicts || conflicts.length === 0) {
    return null;
  }

  const firstConflict = conflicts[0];
  const streamTitle = firstConflict.streamTitle || 'Untitled stream';
  const blockedItem = videoMap.get(firstConflict.videoId);
  const blockedItemTitle = blockedItem?.title || 'This file';

  if (targetType === 'folder') {
    return `Cannot delete folder because "${blockedItemTitle}" is currently used by live stream "${streamTitle}". Stop the stream first.`;
  }

  return `Cannot delete file because it is currently used by live stream "${streamTitle}". Stop the stream first.`;
}

app.get('/gallery', isAuthenticated, async (req, res) => {
  try {
    const currentFolderId = normalizeFolderId(req.query.folder);
    const folders = await MediaFolder.findAllByUser(req.session.userId);
    const currentFolder = currentFolderId ? await MediaFolder.findById(currentFolderId, req.session.userId) : null;
    if (currentFolderId && !currentFolder) {
      return res.redirect('/gallery');
    }
    const videos = await Video.findByUserAndFolder(req.session.userId, currentFolderId);
    res.render('gallery', {
      title: 'Video Gallery',
      active: 'gallery',
      user: await User.findById(req.session.userId),
      videos: videos,
      folders: folders,
      currentFolder: currentFolder,
      currentFolderId: currentFolderId || ''
    });
  } catch (error) {
    console.error('Gallery error:', error);
    res.redirect('/dashboard');
  }
});

app.get('/api/gallery/data', isAuthenticated, async (req, res) => {
  try {
    const currentFolderId = normalizeFolderId(req.query.folder);
    const folders = await MediaFolder.findAllByUser(req.session.userId);
    const currentFolder = currentFolderId ? await MediaFolder.findById(currentFolderId, req.session.userId) : null;

    if (currentFolderId && !currentFolder) {
      return res.status(404).json({ success: false, error: 'Folder not found' });
    }

    const videos = await Video.findByUserAndFolder(req.session.userId, currentFolderId);
    res.json({
      success: true,
      videos,
      folders,
      currentFolder,
      currentFolderId: currentFolderId || ''
    });
  } catch (error) {
    console.error('Gallery data error:', error);
    res.status(500).json({ success: false, error: 'Failed to load gallery data' });
  }
});

app.post('/api/media-folders', isAuthenticated, [
  body('name').trim().notEmpty().withMessage('Folder name is required').isLength({ max: 80 }).withMessage('Folder name is too long')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, error: errors.array()[0].msg });
    }

    const name = req.body.name.trim();
    const existingFolder = await MediaFolder.findByName(req.session.userId, name);
    if (existingFolder) {
      return res.status(400).json({ success: false, error: 'Folder name already exists' });
    }

    const folder = await MediaFolder.create({
      name,
      user_id: req.session.userId
    });

    res.json({ success: true, folder });
  } catch (error) {
    console.error('Error creating media folder:', error);
    res.status(500).json({ success: false, error: 'Failed to create folder' });
  }
});

app.put('/api/media-folders/:id', isAuthenticated, [
  body('name').trim().notEmpty().withMessage('Folder name is required').isLength({ max: 80 }).withMessage('Folder name is too long')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, error: errors.array()[0].msg });
    }

    const folder = await MediaFolder.findById(req.params.id, req.session.userId);
    if (!folder) {
      return res.status(404).json({ success: false, error: 'Folder not found' });
    }

    const name = req.body.name.trim();
    const existingFolder = await MediaFolder.findByName(req.session.userId, name);
    if (existingFolder && existingFolder.id !== folder.id) {
      return res.status(400).json({ success: false, error: 'Folder name already exists' });
    }

    await MediaFolder.update(folder.id, req.session.userId, { name });
    res.json({ success: true, message: 'Folder renamed successfully' });
  } catch (error) {
    console.error('Error renaming media folder:', error);
    res.status(500).json({ success: false, error: 'Failed to rename folder' });
  }
});

app.delete('/api/media-folders/:id', isAuthenticated, async (req, res) => {
  try {
    const folder = await MediaFolder.findById(req.params.id, req.session.userId);
    if (!folder) {
      return res.status(404).json({ success: false, error: 'Folder not found' });
    }

    const videosInFolder = await Video.findByUserAndFolder(req.session.userId, folder.id);
    const videoMap = new Map(videosInFolder.map(video => [video.id, video]));
    const conflicts = await findLiveStreamConflictsForVideos(req.session.userId, videosInFolder.map(video => video.id));
    if (conflicts.length > 0) {
      return res.status(409).json({
        success: false,
        error: buildDeleteBlockedMessage(conflicts, videoMap, 'folder')
      });
    }

    for (const video of videosInFolder) {
      await Video.delete(video.id);
    }

    await MediaFolder.delete(folder.id, req.session.userId);
    res.json({ success: true, message: 'Folder deleted successfully' });
  } catch (error) {
    console.error('Error deleting media folder:', error);
    res.status(500).json({ success: false, error: 'Failed to delete folder' });
  }
});

app.put('/api/videos/:id/folder', isAuthenticated, async (req, res) => {
  try {
    const video = await Video.findById(req.params.id);
    if (!video || video.user_id !== req.session.userId) {
      return res.status(404).json({ success: false, error: 'Video not found' });
    }

    const folderId = normalizeFolderId(req.body.folderId);
    if (folderId) {
      const folder = await MediaFolder.findById(folderId, req.session.userId);
      if (!folder) {
        return res.status(404).json({ success: false, error: 'Folder not found' });
      }
    }

    await Video.update(req.params.id, { folder_id: folderId });
    res.json({ success: true, folderId });
  } catch (error) {
    console.error('Error moving video to folder:', error);
    res.status(500).json({ success: false, error: 'Failed to move video' });
  }
});
app.get('/settings', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (!user) {
      req.session.destroy();
      return res.redirect('/login');
    }

    const { decrypt } = require('./utils/encryption');
    const YoutubeChannel = require('./models/YoutubeChannel');
    const AppSettings = require('./models/AppSettings');
    const hasYoutubeCredentials = !!(user.youtube_client_id && user.youtube_client_secret);
    const youtubeChannels = await YoutubeChannel.findAll(req.session.userId);
    const isYoutubeConnected = youtubeChannels.length > 0;
    const defaultChannel = youtubeChannels.find(c => c.is_default) || youtubeChannels[0];

    const recaptchaSettings = await AppSettings.getRecaptchaSettings();
    const geminiApiKeys = await AppSettings.get('gemini_api_keys') || '';
    const pricingSettings = await AppSettings.getPricingSettings();

    const protocol = getPublicProtocol(req);
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const redirectUri = `${protocol}://${host}/auth/youtube/callback`;
    const baseUrl = `${protocol}://${host}`;

    res.render('settings', {
      title: 'Settings',
      active: 'settings',
      user: user,
      appVersion: packageJson.version,
      baseUrl: baseUrl,
      redirectUri: redirectUri,
      youtubeClientId: user.youtube_client_id || '',
      youtubeClientSecret: user.youtube_client_secret ? '••••••••••••••••' : '',
      youtubeConnected: isYoutubeConnected,
      youtubeChannels: youtubeChannels,
      youtubeChannelName: defaultChannel?.channel_name || '',
      youtubeChannelThumbnail: defaultChannel?.channel_thumbnail || '',
      youtubeSubscriberCount: defaultChannel?.subscriber_count || '0',
      hasYoutubeCredentials: hasYoutubeCredentials,
      recaptchaSiteKey: recaptchaSettings.siteKey || '',
      recaptchaSecretKey: recaptchaSettings.secretKey ? '••••••••••••••••' : '',
      hasRecaptchaKeys: recaptchaSettings.hasKeys,
      recaptchaEnabled: recaptchaSettings.enabled,
      geminiApiKeys: geminiApiKeys,
      pricingSettings: pricingSettings,
      success: req.query.success || null,
      error: req.query.error || null,
      activeTab: req.query.activeTab || null
    });
  } catch (error) {
    console.error('Settings error:', error);
    res.redirect('/login');
  }
});
app.get('/history', isAuthenticated, async (req, res) => {
  try {
    const db = require('./db/database').db;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const sort = req.query.sort === 'oldest' ? 'ASC' : 'DESC';
    const platform = req.query.platform || 'all';
    const search = req.query.search || '';
    const offset = (page - 1) * limit;

    let whereClause = 'WHERE h.user_id = ?';
    const params = [req.session.userId];

    if (platform !== 'all') {
      whereClause += ' AND h.platform = ?';
      params.push(platform);
    }

    if (search) {
      whereClause += ' AND h.title LIKE ?';
      params.push(`%${search}%`);
    }

    const totalCount = await new Promise((resolve, reject) => {
      db.get(
        `SELECT COUNT(*) as count FROM stream_history h ${whereClause}`,
        params,
        (err, row) => {
          if (err) reject(err);
          else resolve(row.count);
        }
      );
    });

    const history = await new Promise((resolve, reject) => {
      db.all(
        `SELECT h.*, v.thumbnail_path 
         FROM stream_history h 
         LEFT JOIN videos v ON h.video_id = v.id 
         ${whereClause}
         ORDER BY h.start_time ${sort}
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
        (err, rows) => {
          if (err) reject(err);
          else resolve(rows);
        }
      );
    });

    const totalPages = Math.ceil(totalCount / limit);

    res.render('history', {
      active: 'history',
      title: 'Stream History',
      history: history,
      helpers: app.locals.helpers,
      pagination: {
        page,
        limit,
        totalCount,
        totalPages,
        sort: req.query.sort || 'newest',
        platform,
        search
      }
    });
  } catch (error) {
    console.error('Error fetching stream history:', error);
    res.status(500).render('error', {
      title: 'Error',
      message: 'Failed to load stream history',
      error: error
    });
  }
});
app.delete('/api/history/:id', isAuthenticated, async (req, res) => {
  try {
    const db = require('./db/database').db;
    const historyId = req.params.id;
    const history = await new Promise((resolve, reject) => {
      db.get(
        'SELECT * FROM stream_history WHERE id = ? AND user_id = ?',
        [historyId, req.session.userId],
        (err, row) => {
          if (err) reject(err);
          else resolve(row);
        }
      );
    });
    if (!history) {
      return res.status(404).json({
        success: false,
        error: 'History entry not found or not authorized'
      });
    }
    await new Promise((resolve, reject) => {
      db.run(
        'DELETE FROM stream_history WHERE id = ?',
        [historyId],
        function (err) {
          if (err) reject(err);
          else resolve(this);
        }
      );
    });
    res.json({ success: true, message: 'History entry deleted' });
  } catch (error) {
    console.error('Error deleting history entry:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete history entry'
    });
  }
});

app.get('/admin/users/export', isProAdmin, async (req, res) => {
  try {
    const users = await User.findAll();
    let csv = 'ID,Username,Email,Phone,Role,Status,Package,Stream Limit,Disk Limit,Expired At,Created At\n';
    
    users.forEach(user => {
      const escapedUsername = user.username ? `"${user.username.replace(/"/g, '""')}"` : '';
      const escapedEmail = user.email ? `"${user.email.replace(/"/g, '""')}"` : '';
      const escapedPhone = user.phone ? `"${String(user.phone).replace(/"/g, '""')}"` : '';
      csv += `${user.id},${escapedUsername},${escapedEmail},${escapedPhone},${user.user_role},${user.status},${user.package_name || 'custom'},${user.stream_limit || 0},${user.disk_limit || 0},${user.expired_at || ''},${user.created_at}\n`;
    });
    
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=streamflow_users_backup.csv');
    res.send(csv);
  } catch (error) {
    console.error('Export Error:', error);
    res.status(500).send('Failed to export users');
  }
});

// Import users from CSV (format produced by /admin/users/export).
// CSV has no passwords, so each imported user gets a random temporary
// password shown ONCE to the admin. Duplicates (username/email) are skipped.
function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else { inQuotes = false; }
      } else { cur += ch; }
    } else {
      if (ch === '"') { inQuotes = true; }
      else if (ch === ',') { fields.push(cur); cur = ''; }
      else { cur += ch; }
    }
  }
  fields.push(cur);
  return fields.map(f => f.trim());
}

app.post('/admin/users/import', isProAdmin, uploadCsv.single('csv'), async (req, res) => {
  const fs = require('fs');
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'File CSV tidak ditemukan. Pilih file .csv hasil Export.' });
    }
    let content = '';
    try {
      content = fs.readFileSync(req.file.path, 'utf8');
    } catch (e) {
      return res.status(400).json({ success: false, message: 'Gagal membaca file CSV.' });
    } finally {
      try { fs.unlinkSync(req.file.path); } catch (e) { /* ignore */ }
    }
    // Strip BOM if present (Excel-saved CSV)
    if (content.charCodeAt(0) === 0xFEFF) content = content.slice(1);
    const lines = content.split(/\r?\n/).filter(l => l.trim() !== '');
    if (lines.length < 2) {
      return res.status(400).json({ success: false, message: 'CSV kosong atau tanpa baris data.' });
    }
    if (lines.length > 2001) {
      return res.status(400).json({ success: false, message: 'Maksimal 2000 baris user per import.' });
    }
    const headers = parseCsvLine(lines[0]).map(h => h.toLowerCase());
    const idx = (name) => headers.indexOf(name);
    const iUser = idx('username'), iEmail = idx('email'), iPhone = idx('phone'), iRole = idx('role'),
      iStatus = idx('status'), iPkg = idx('package'), iStream = idx('stream limit'),
      iDisk = idx('disk limit'), iExp = idx('expired at');
    if (iUser === -1) {
      return res.status(400).json({ success: false, message: 'Header CSV tidak dikenali. Pakai file hasil tombol Backup / Export.' });
    }
    const crypto = require('crypto');
    const allowedRoles = ['admin', 'member', 'user'];
    const imported = [], skipped = [], failed = [];
    for (let r = 1; r < lines.length; r++) {
      const cols = parseCsvLine(lines[r]);
      const username = (cols[iUser] || '').trim();
      const email = iEmail !== -1 ? (cols[iEmail] || '').trim() : '';
      if (!username) { failed.push({ row: r + 1, reason: 'Username kosong' }); continue; }
      try {
        if (await User.findByUsername(username)) { skipped.push({ username, reason: 'Username sudah ada' }); continue; }
        if (email && await User.findByEmail(email)) { skipped.push({ username, reason: 'Email sudah dipakai' }); continue; }
        const tempPassword = crypto.randomBytes(12).toString('base64url').slice(0, 12);
        const role = (iRole !== -1 && allowedRoles.includes((cols[iRole] || '').trim().toLowerCase()))
          ? (cols[iRole] || '').trim().toLowerCase() : 'member';
        const created = await User.create({
          username,
          password: tempPassword,
          user_role: role,
          status: (iStatus !== -1 && (cols[iStatus] || '').trim()) || 'active',
          package_name: (iPkg !== -1 && (cols[iPkg] || '').trim()) || 'custom',
          stream_limit: (iStream !== -1 && parseInt(cols[iStream], 10)) || 0,
          disk_limit: (iDisk !== -1 && parseInt(cols[iDisk], 10)) || 0,
          expired_at: (iExp !== -1 && (cols[iExp] || '').trim()) || null,
          phone: (iPhone !== -1 && (cols[iPhone] || '').trim()) || null
        });
        if (email) {
          try { await User.update(created.id, { email }); } catch (e) { /* kolom email mungkin belum ada */ }
        }
        imported.push({ username, email, tempPassword });
      } catch (e) {
        failed.push({ username: username || ('baris ' + (r + 1)), reason: e.message || 'Gagal membuat user' });
      }
    }
    res.json({ success: true, imported, skipped, failed });
  } catch (error) {
    console.error('Import users error:', error);
    try { if (req.file) fs.unlinkSync(req.file.path); } catch (e) { /* ignore */ }
    res.status(500).json({ success: false, message: 'Gagal import CSV.' });
  }
});

app.get('/users', isProAdmin, async (req, res) => {
  try {
    const users = await User.findAll();

    const usersWithStats = await Promise.all(users.map(async (user) => {
      const videoStats = await new Promise((resolve, reject) => {
        db.get(
          `SELECT COUNT(*) as count, COALESCE(SUM(file_size), 0) as totalSize 
           FROM videos WHERE user_id = ?`,
          [user.id],
          (err, row) => {
            if (err) reject(err);
            else resolve(row);
          }
        );
      });

      const streamStats = await new Promise((resolve, reject) => {
        db.get(
          `SELECT COUNT(*) as count FROM streams WHERE user_id = ?`,
          [user.id],
          (err, row) => {
            if (err) reject(err);
            else resolve(row);
          }
        );
      });

      const activeStreamStats = await new Promise((resolve, reject) => {
        db.get(
          `SELECT COUNT(*) as count FROM streams WHERE user_id = ? AND status = 'live'`,
          [user.id],
          (err, row) => {
            if (err) reject(err);
            else resolve(row);
          }
        );
      });

      const formatFileSize = (bytes) => {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
      };

      return {
        ...user,
        videoCount: videoStats.count,
        totalVideoSize: videoStats.totalSize > 0 ? formatFileSize(videoStats.totalSize) : null,
        rawVideoSize: videoStats.totalSize || 0,
        streamCount: streamStats.count,
        activeStreamCount: activeStreamStats.count
      };
    }));

    const totalUsers = usersWithStats.length;
    const totalActiveStreams = usersWithStats.reduce((sum, u) => sum + (u.activeStreamCount || 0), 0);
    const totalStorageBytes = usersWithStats.reduce((sum, u) => sum + (u.rawVideoSize || 0), 0);

    const formatGlobalFileSize = (bytes) => {
      if (bytes === 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    };
    
    const AppSettings = require('./models/AppSettings');
    const pricingSettings = await AppSettings.getPricingSettings();
    const sysStats = await systemMonitor.getSystemStats();

    res.render('users', {
      title: 'User Management',
      active: 'users',
      users: usersWithStats,
      totalUsers,
      totalActiveStreams,
      totalStorageUsed: formatGlobalFileSize(totalStorageBytes),
      totalStorageFree: sysStats.disk ? sysStats.disk.free : '0 B',
      user: req.user,
      pricingSettings
    });
  } catch (error) {
    console.error('Users page error:', error);
    res.status(500).render('error', {
      title: 'Error',
      message: 'Failed to load users page',
      user: req.user
    });
  }
});

app.post('/api/users/status', isAdmin, async (req, res) => {
  try {
    const { userId, status } = req.body;

    if (!userId || !status || !['active', 'inactive'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid user ID or status'
      });
    }

    if (userId == req.session.userId) {
      return res.status(400).json({
        success: false,
        message: 'Cannot change your own status'
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    await User.updateStatus(userId, status);

    res.json({
      success: true,
      message: `User ${status === 'active' ? 'activated' : 'deactivated'} successfully`
    });
  } catch (error) {
    console.error('Error updating user status:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update user status'
    });
  }
});

app.post('/api/users/role', isAdmin, async (req, res) => {
  try {
    const { userId, role } = req.body;

    if (!userId || !role || !['admin', 'member'].includes(role)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid user ID or role'
      });
    }

    if (userId == req.session.userId) {
      return res.status(400).json({
        success: false,
        message: 'Cannot change your own role'
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    await User.updateRole(userId, role);

    res.json({
      success: true,
      message: `User role updated to ${role} successfully`
    });
  } catch (error) {
    console.error('Error updating user role:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update user role'
    });
  }
});

app.post('/api/users/delete', isAdmin, async (req, res) => {
  try {
    const { userId } = req.body;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid user ID'
      });
    }

    if (userId == req.session.userId) {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete your own account'
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    await User.delete(userId);

    res.json({
      success: true,
      message: 'User deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete user'
    });
  }
});

app.post('/api/users/update', isAdmin, upload.single('avatar'), async (req, res) => {
  try {
    const { userId, username, role, status, password, diskLimit, expiredAt, package_name, stream_limit, phone } = req.body;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid user ID'
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    let avatarPath = user.avatar_path;
    if (req.file) {
      avatarPath = `/uploads/avatars/${req.file.filename}`;
    }

    const updateData = {
      username: username || user.username,
      user_role: role || user.user_role,
      status: status || user.status,
      avatar_path: avatarPath,
      disk_limit: diskLimit !== undefined && diskLimit !== '' ? parseInt(diskLimit) : user.disk_limit,
      expired_at: expiredAt !== undefined ? (expiredAt === '' ? null : expiredAt) : user.expired_at,
      package_name: package_name !== undefined ? package_name : user.package_name,
      stream_limit: stream_limit !== undefined && stream_limit !== '' ? parseInt(stream_limit) : user.stream_limit,
      phone: phone !== undefined ? phone : user.phone
    };

    if (password && password.trim() !== '') {
      const bcrypt = require('bcrypt');
      updateData.password = await bcrypt.hash(password, 10);
    }

    await User.updateProfile(userId, updateData);

    res.json({
      success: true,
      message: 'User updated successfully'
    });
  } catch (error) {
    console.error('Error updating user:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update user'
    });
  }
});

app.post('/api/users/create', isAdmin, upload.single('avatar'), async (req, res) => {
  try {
    const { username, role, status, password, diskLimit, expiredAt, package_name, stream_limit, phone } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        success: false,
        message: 'Username and password are required'
      });
    }

    const existingUser = await User.findByUsername(username);
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'Username already exists'
      });
    }

    let avatarPath = '/images/default-avatar.jpg';
    if (req.file) {
      avatarPath = `/uploads/avatars/${req.file.filename}`;
    }

    const userData = {
      username: username,
      password: password,
      user_role: role || 'user',
      status: status || 'active',
      avatar_path: avatarPath,
      disk_limit: diskLimit ? parseInt(diskLimit) : 0,
      expired_at: expiredAt || null,
      package_name: package_name || 'custom',
      stream_limit: stream_limit ? parseInt(stream_limit) : 0,
      phone: phone || null
    };

    const result = await User.create(userData);

    res.json({
      success: true,
      message: 'User created successfully',
      userId: result.id
    });
  } catch (error) {
    console.error('Error creating user:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create user'
    });
  }
});

app.get('/api/users/:id/videos', isAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    const videos = await Video.findAll(userId);
    res.json({ success: true, videos });
  } catch (error) {
    console.error('Get user videos error:', error);
    res.status(500).json({ success: false, message: 'Failed to get user videos' });
  }
});

app.get('/api/users/:id/streams', isAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    const streams = await Stream.findAll(userId);
    res.json({ success: true, streams });
  } catch (error) {
    console.error('Get user streams error:', error);
    res.status(500).json({ success: false, message: 'Failed to get user streams' });
  }
});

app.get('/api/user/disk-usage', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    const userRole = user ? (user.user_role || 'member') : 'member';
    let diskUsage = await User.getDiskUsage(req.session.userId);
    let diskLimit = user ? (user.disk_limit || 0) : 0;
    const packageName = user ? (user.package_name || 'Custom') : 'Custom';
    let isServerDisk = false;

    // For admin, use actual server drive storage for control if user.disk_limit is not specifically capped
    if (userRole === 'admin' && diskLimit === 0) {
      try {
        const stats = await systemMonitor.getSystemStats();
        if (stats && stats.disk && stats.disk.totalBytes > 0) {
          diskLimit = stats.disk.totalBytes;
          diskUsage = stats.disk.usedBytes;
          isServerDisk = true;
        }
      } catch (err) {
        console.error('Error fetching system disk for admin:', err);
      }
    } else if (diskLimit === 0 && userRole !== 'admin') {
      // For members whose diskLimit in DB is 0, fetch default storage from package pricing
      try {
        const AppSettings = require('./models/AppSettings');
        const pricing = await AppSettings.getPricingSettings();
        const pkgKey = (packageName || '').toLowerCase();
        if (pricing && pricing.packages && pricing.packages[pkgKey] && pricing.packages[pkgKey].storage) {
          const gb = parseFloat(pricing.packages[pkgKey].storage);
          if (gb > 0) {
            diskLimit = Math.round(gb * 1024 * 1024 * 1024);
          }
        }
      } catch (err) {
        console.error('Error fetching package storage limit:', err);
      }
    }

    const remaining = diskLimit > 0 ? Math.max(0, diskLimit - diskUsage) : 0;
    const percent = diskLimit > 0 ? Math.min(100, Math.round((diskUsage / diskLimit) * 100)) : 0;

    res.json({
      success: true,
      diskUsage: diskUsage,
      diskLimit: diskLimit,
      remaining: remaining,
      percent: percent,
      packageName: packageName,
      userRole: userRole,
      isServerDisk: isServerDisk
    });
  } catch (error) {
    console.error('Get disk usage error:', error);
    res.status(500).json({ success: false, message: 'Failed to get disk usage' });
  }
});

app.get('/api/system-stats', isAuthenticated, async (req, res) => {
  try {
    const stats = await systemMonitor.getSystemStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
function validateVideoSpecs(metadata, pkg = 'tester') {
  if (!metadata || !metadata.streams) return { valid: true };
  const videoStream = (metadata.streams || []).find(s => s.codec_type === 'video');
  if (!videoStream) return { valid: true };

  // Admin bypass all restrictions
  if (pkg === 'admin' || pkg === 'custom') {
    return { valid: true };
  }

  let maxFps = 30;
  let maxBitrate = 5000;
  let maxHeight = 720;
  let maxWidth = 1280;
  let maxResStr = '720p';

  if (pkg === 'mahir') {
    maxHeight = 720;
    maxWidth = 1280;
    maxResStr = '720p';
    maxBitrate = 5000;
    maxFps = 30;
  } else if (pkg === 'expert') {
    maxHeight = 1080;
    maxWidth = 1920;
    maxResStr = '1080p';
    maxBitrate = 6500;
    maxFps = 60;
  } else if (pkg === 'master') {
    maxHeight = 1080;
    maxWidth = 1920;
    maxResStr = '1080p';
    maxBitrate = 8000;
    maxFps = 60;
  }

  const width = videoStream.width || 0;
  const height = videoStream.height || 0;
  
  const isLandscapeValid = width <= maxWidth && height <= maxHeight;
  const isPortraitValid = width <= maxHeight && height <= maxWidth;
  
  if (!isLandscapeValid && !isPortraitValid) {
    return { valid: false, error: `Resolusi video terlalu tinggi. Paket ${pkg} maksimal ${maxResStr} (diterima: ${width}x${height}).` };
  }

  let fps = null;
  if (videoStream.avg_frame_rate) {
    const fpsRatio = videoStream.avg_frame_rate.split('/');
    if (fpsRatio.length === 2 && parseInt(fpsRatio[1]) !== 0) {
      fps = parseInt(fpsRatio[0]) / parseInt(fpsRatio[1]);
    } else {
      fps = parseInt(fpsRatio[0]);
    }
  }
  if (fps && fps > maxFps + 2) {
    return { valid: false, error: `Framerate maksimal adalah ${maxFps} fps (diterima: ${Math.round(fps)} fps).` };
  }

  if (metadata.format && metadata.format.bit_rate) {
    const bitrateKbps = Math.round(parseInt(metadata.format.bit_rate) / 1000);
    const maxBitrateWithTolerance = Math.round(maxBitrate * 1.30); // 30% tolerance
    if (bitrateKbps > maxBitrateWithTolerance) {
      return { valid: false, error: `Bitrate maksimal adalah ${maxBitrate} kbps. Dengan toleransi 30%, batas akhir adalah ${maxBitrateWithTolerance} kbps (video Anda: ${bitrateKbps} kbps).` };
    }
  }

  return { valid: true };
}

// STREAMCOPY-ONLY POLICY: package limits for stream settings + video source.
// Re-encode is disabled (see streamingService). Anything above the package
// must be REJECTED, never re-encoded.
function getPackageStreamLimits(pkg = 'tester') {
  const limits = { maxWidth: 1280, maxHeight: 720, maxResStr: '720p', maxBitrate: 5000, maxFps: 30 };
  if (pkg === 'mahir') {
    limits.maxWidth = 1280; limits.maxHeight = 720; limits.maxResStr = '720p'; limits.maxBitrate = 5000;
  } else if (pkg === 'expert') {
    limits.maxWidth = 1920; limits.maxHeight = 1080; limits.maxResStr = '1080p'; limits.maxBitrate = 6000;
  } else if (pkg === 'master' || pkg === 'custom' || pkg === 'admin') {
    limits.maxWidth = 1920; limits.maxHeight = 1080; limits.maxResStr = '1080p'; limits.maxBitrate = 6500;
  }
  return limits;
}

function parseResolutionString(res) {
  if (!res || typeof res !== 'string') return null;
  const m = res.trim().match(/^(\d+)\s*x\s*(\d+)$/i);
  if (!m) return null;
  return { w: parseInt(m[1], 10), h: parseInt(m[2], 10) };
}

function checkStreamSettingsAgainstPackage({ resolution, bitrate, fps }, pkg = 'tester') {
  const limits = getPackageStreamLimits(pkg);
  if (resolution) {
    const parsed = parseResolutionString(resolution);
    if (parsed) {
      const okLandscape = parsed.w <= limits.maxWidth && parsed.h <= limits.maxHeight;
      const okPortrait = parsed.w <= limits.maxHeight && parsed.h <= limits.maxWidth;
      if (!okLandscape && !okPortrait) {
        return { valid: false, error: `Resolusi stream melebihi paket ${pkg} (maks ${limits.maxResStr}, diminta: ${resolution}). Upgrade paket atau gunakan video ${limits.maxResStr}.` };
      }
    }
  }
  if (bitrate !== undefined && bitrate !== null && bitrate !== '') {
    const b = parseInt(bitrate, 10);
    if (!isNaN(b) && b > Math.round(limits.maxBitrate * 1.30)) {
      return { valid: false, error: `Bitrate stream melebihi paket ${pkg} (maks ${limits.maxBitrate} kbps + toleransi 30%, diminta: ${b} kbps).` };
    }
  }
  if (fps !== undefined && fps !== null && fps !== '') {
    const f = parseFloat(fps);
    if (!isNaN(f) && f > limits.maxFps + 2) {
      return { valid: false, error: `FPS stream melebihi paket ${pkg} (maks ${limits.maxFps} fps, diminta: ${fps}).` };
    }
  }
  return { valid: true };
}

function checkVideoRowAgainstPackage(videoRow, pkg = 'tester') {
  if (!videoRow) return { valid: true };
  const limits = getPackageStreamLimits(pkg);
  if (videoRow.resolution) {
    const parsed = parseResolutionString(videoRow.resolution);
    if (parsed) {
      const okLandscape = parsed.w <= limits.maxWidth && parsed.h <= limits.maxHeight;
      const okPortrait = parsed.w <= limits.maxHeight && parsed.h <= limits.maxWidth;
      if (!okLandscape && !okPortrait) {
        return { valid: false, error: `Video "${videoRow.title || videoRow.id}" resolusinya ${videoRow.resolution}, melebihi paket ${pkg} (maks ${limits.maxResStr}). Upload ulang versi ${limits.maxResStr} atau upgrade paket. Re-encode otomatis dimatikan.` };
      }
    }
  }
  if (videoRow.bitrate !== undefined && videoRow.bitrate !== null && videoRow.bitrate !== '') {
    const b = parseInt(videoRow.bitrate, 10);
    if (!isNaN(b) && b > Math.round(limits.maxBitrate * 1.30)) {
      return { valid: false, error: `Video "${videoRow.title || videoRow.id}" bitratenya ${b} kbps, melebihi paket ${pkg} (maks ${limits.maxBitrate} kbps + toleransi 30%).` };
    }
  }
  if (videoRow.fps !== undefined && videoRow.fps !== null && videoRow.fps !== '') {
    const f = parseFloat(videoRow.fps);
    if (!isNaN(f) && f > limits.maxFps + 2) {
      return { valid: false, error: `Video "${videoRow.title || videoRow.id}" FPS-nya ${videoRow.fps}, melebihi paket ${pkg} (maks ${limits.maxFps} fps).` };
    }
  }
  return { valid: true };
}

async function checkVideoSourceAgainstPackage(videoId, pkg = 'tester') {
  if (!videoId) return { valid: true };
  try {
    const Video = require('./models/Video');
    const direct = await Video.findById(videoId);
    if (direct) return checkVideoRowAgainstPackage(direct, pkg);
    // Maybe a playlist id?
    try {
      const Playlist = require('./models/Playlist');
      if (typeof Playlist.findByIdWithVideos === 'function') {
        const pl = await Playlist.findByIdWithVideos(videoId);
        if (pl && Array.isArray(pl.videos)) {
          for (const v of pl.videos) {
            const r = checkVideoRowAgainstPackage(v, pkg);
            if (!r.valid) return r;
          }
        }
      }
    } catch (e) { /* not a playlist, ignore */ }
    return { valid: true };
  } catch (e) {
    // Fail open on DB errors to avoid blocking unrelated flows; upload-time check remains.
    console.error('checkVideoSourceAgainstPackage error:', e.message);
    return { valid: true };
  }
}

function getLocalIpAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  Object.keys(interfaces).forEach((ifname) => {
    interfaces[ifname].forEach((iface) => {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push(iface.address);
      }
    });
  });
  return addresses.length > 0 ? addresses : ['localhost'];
}
app.post('/settings/profile', isAuthenticated, (req, res, next) => {
  upload.single('avatar')(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      return res.redirect('/settings?error=' + encodeURIComponent(err.message) + '&activeTab=profile#profile');
    } else if (err) {
      return res.redirect('/settings?error=' + encodeURIComponent(err.message) + '&activeTab=profile#profile');
    }
    next();
  });
}, [
  body('username')
    .trim()
    .isLength({ min: 3, max: 20 })
    .withMessage('Username must be between 3 and 20 characters')
    .matches(/^[a-zA-Z0-9_]+$/)
    .withMessage('Username can only contain letters, numbers, and underscores'),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.render('settings', {
        title: 'Settings',
        active: 'settings',
        user: await User.findById(req.session.userId),
        error: errors.array()[0].msg,
        activeTab: 'profile'
      });
    }
    const currentUser = await User.findById(req.session.userId);
    if (req.body.username !== currentUser.username) {
      const existingUser = await User.findByUsername(req.body.username);
      if (existingUser) {
        return res.render('settings', {
          title: 'Settings',
          active: 'settings',
          user: currentUser,
          error: 'Username is already taken',
          activeTab: 'profile'
        });
      }
    }
    const updateData = {
      username: req.body.username
    };
    if (req.body.phone !== undefined) {
      updateData.phone = req.body.phone;
    }
    if (req.file) {
      updateData.avatar_path = `/uploads/avatars/${req.file.filename}`;
    }
    await User.update(req.session.userId, updateData);
    req.session.username = updateData.username;
    if (updateData.avatar_path) {
      req.session.avatar_path = updateData.avatar_path;
    }
    return res.render('settings', {
      title: 'Settings',
      active: 'settings',
      user: await User.findById(req.session.userId),
      success: 'Profile updated successfully!',
      activeTab: 'profile'
    });
  } catch (error) {
    console.error('Error updating profile:', error);
    res.render('settings', {
      title: 'Settings',
      active: 'settings',
      user: await User.findById(req.session.userId),
      error: 'An error occurred while updating your profile',
      activeTab: 'profile'
    });
  }
});
app.post('/settings/password', isAuthenticated, [
  body('currentPassword').notEmpty().withMessage('Current password is required'),
  body('newPassword')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters long')
    .matches(/[a-z]/).withMessage('Password must contain at least one lowercase letter')
    .matches(/[A-Z]/).withMessage('Password must contain at least one uppercase letter')
    .matches(/[0-9]/).withMessage('Password must contain at least one number'),
  body('confirmPassword')
    .custom((value, { req }) => value === req.body.newPassword)
    .withMessage('Passwords do not match'),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.render('settings', {
        title: 'Settings',
        active: 'settings',
        user: await User.findById(req.session.userId),
        error: errors.array()[0].msg,
        activeTab: 'security'
      });
    }
    const user = await User.findById(req.session.userId);
    const passwordMatch = await User.verifyPassword(req.body.currentPassword, user.password);
    if (!passwordMatch) {
      return res.render('settings', {
        title: 'Settings',
        active: 'settings',
        user: user,
        error: 'Current password is incorrect',
        activeTab: 'security'
      });
    }
    const hashedPassword = await bcrypt.hash(req.body.newPassword, 10);
    await User.update(req.session.userId, { password: hashedPassword });
    return res.render('settings', {
      title: 'Settings',
      active: 'settings',
      user: await User.findById(req.session.userId),
      success: 'Password changed successfully',
      activeTab: 'security'
    });
  } catch (error) {
    console.error('Error changing password:', error);
    res.render('settings', {
      title: 'Settings',
      active: 'settings',
      user: await User.findById(req.session.userId),
      error: 'An error occurred while changing your password',
      activeTab: 'security'
    });
  }
});

app.get('/api/settings/logs', isAuthenticated, async (req, res) => {
  try {
    const viewer = await User.findById(req.session.userId);
    if (!viewer || viewer.user_role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    const logPath = path.join(__dirname, 'logs', 'app.log');
    const lines = parseInt(req.query.lines) || 200;
    const filter = req.query.filter || '';

    if (!fs.existsSync(logPath)) {
      return res.json({ success: true, logs: [], message: 'Log file not found' });
    }

    const stats = fs.statSync(logPath);
    const fileSize = stats.size;

    const maxReadSize = 5 * 1024 * 1024;
    let content = '';

    if (fileSize > maxReadSize) {
      const fd = fs.openSync(logPath, 'r');
      const buffer = Buffer.alloc(maxReadSize);
      fs.readSync(fd, buffer, 0, maxReadSize, fileSize - maxReadSize);
      fs.closeSync(fd);
      content = buffer.toString('utf8');
      const firstNewline = content.indexOf('\n');
      if (firstNewline > 0) {
        content = content.substring(firstNewline + 1);
      }
    } else {
      content = fs.readFileSync(logPath, 'utf8');
    }

    let logLines = content.split('\n').filter(line => line.trim());

    if (filter) {
      const filterLower = filter.toLowerCase();
      logLines = logLines.filter(line => line.toLowerCase().includes(filterLower));
    }

    logLines = logLines.slice(-lines);

    res.json({ success: true, logs: logLines });
  } catch (error) {
    console.error('Error reading logs:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/settings/logs/clear', isAuthenticated, async (req, res) => {
  try {
    const viewer = await User.findById(req.session.userId);
    if (!viewer || viewer.user_role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    const logPath = path.join(__dirname, 'logs', 'app.log');
    fs.writeFileSync(logPath, '');
    res.json({ success: true, message: 'Logs cleared successfully' });
  } catch (error) {
    console.error('Error clearing logs:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/settings/integrations/gdrive', isAuthenticated, [
  body('apiKey').notEmpty().withMessage('API Key is required'),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.render('settings', {
        title: 'Settings',
        active: 'settings',
        user: await User.findById(req.session.userId),
        error: errors.array()[0].msg,
        activeTab: 'integrations'
      });
    }
    await User.update(req.session.userId, {
      gdrive_api_key: req.body.apiKey
    });
    return res.render('settings', {
      title: 'Settings',
      active: 'settings',
      user: await User.findById(req.session.userId),
      success: 'Google Drive API key saved successfully!',
      activeTab: 'integrations'
    });
  } catch (error) {
    console.error('Error saving Google Drive API key:', error);
    res.render('settings', {
      title: 'Settings',
      active: 'settings',
      user: await User.findById(req.session.userId),
      error: 'An error occurred while saving your Google Drive API key',
      activeTab: 'integrations'
    });
  }
});

// System API for local file browsing (Moved here for testing)
app.get('/api/system/drives', async (req, res) => {
  console.log('[DEBUG] Hit /api/system/drives');
  try {
    if (process.platform !== 'win32') {
      return res.json({ success: true, drives: [{ name: '/', path: '/' }] });
    }

    const { exec } = require('child_process');
    const fs = require('fs');

    const getDrives = () => {
      return new Promise((resolve) => {
        // 1. Try PowerShell
        exec('powershell "Get-PSDrive -PSProvider FileSystem | Select-Object Name"', (error, stdout) => {
          let drives = [];
          if (!error && stdout) {
            drives = stdout.split('\r\n')
              .map(line => line.trim())
              .filter(line => line && line !== 'Name' && line.length === 1)
              .map(drive => ({ name: drive + ':', path: drive + ':\\' }));
          }

          if (drives.length > 0) return resolve(drives);

          // 2. Try WMIC
          exec('wmic logicaldisk get name', (wmicError, wmicStdout) => {
            if (!wmicError && wmicStdout) {
              drives = wmicStdout.split('\r\r\n')
                .map(line => line.trim())
                .filter(line => line && line !== 'Name')
                .map(drive => ({ name: drive, path: drive + '\\' }));
            }

            if (drives.length > 0) return resolve(drives);

            // 3. Brute Force A-Z
            for (let i = 65; i <= 90; i++) {
              const drive = String.fromCharCode(i) + ':';
              try {
                if (fs.existsSync(drive + '\\')) {
                  drives.push({ name: drive, path: drive + '\\' });
                }
              } catch (e) { }
            }

            if (drives.length === 0) {
              drives = [{ name: 'C:', path: 'C:\\' }];
            }
            resolve(drives);
          });
        });
      });
    };

    const drives = await getDrives();
    console.log('[DEBUG] Final drives list:', drives);
    res.json({ success: true, drives });
  } catch (error) {
    console.error('[DEBUG] Drives error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/system/ls', async (req, res) => {
  let targetPath = req.query.path || (process.platform === 'win32' ? 'C:\\' : '/');

  // Normalize Windows drive paths (e.g. "D:" -> "D:\")
  if (process.platform === 'win32' && /^[a-zA-Z]:$/.test(targetPath)) {
    targetPath += '\\';
  }

  console.log('[DEBUG] Hit /api/system/ls path:', targetPath);
  try {
    if (!fs.existsSync(targetPath)) {
      return res.status(404).json({ success: false, error: `Path tidak ditemukan: ${targetPath}` });
    }

    const files = fs.readdirSync(targetPath, { withFileTypes: true });
    const result = files.map(file => {
      let isDirectory = false;
      try {
        isDirectory = file.isDirectory();
      } catch (e) { }

      let isVideo = false;
      if (!isDirectory) {
        const ext = path.extname(file.name).toLowerCase();
        isVideo = ['.mp4', '.avi', '.mov', '.mkv', '.flv', '.wmv'].includes(ext);
      }

      return {
        name: file.name,
        path: path.join(targetPath, file.name),
        isDirectory,
        isVideo
      };
    }).sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;
      return a.name.localeCompare(b.name);
    });

    res.json({
      success: true,
      currentPath: targetPath,
      parentPath: path.dirname(targetPath),
      files: result
    });
  } catch (error) {
    console.error('[DEBUG] LS Error:', error);
    res.status(500).json({ success: false, error: 'Gagal membaca folder. Folder mungkin diproteksi sistem.' });
  }
});

app.post('/upload/video', isAuthenticated, uploadVideo.single('video'), async (req, res) => {
  try {
    console.log('Upload request received:', req.file);
    console.log('Session userId for upload:', req.session.userId);

    if (!req.file) {
      return res.status(400).json({ error: 'No video file provided' });
    }
    const { filename, originalname, path: videoPath, mimetype, size } = req.file;
    const thumbnailName = path.basename(filename, path.extname(filename)) + '.jpg';
    const videoInfo = await getVideoInfo(videoPath);
    const thumbnailRelativePath = await generateThumbnail(videoPath, thumbnailName)
      .then(() => `/uploads/thumbnails/${thumbnailName}`)
      .catch(() => null);
    let format = 'unknown';
    if (mimetype === 'video/mp4') format = 'mp4';
    else if (mimetype === 'video/avi') format = 'avi';
    else if (mimetype === 'video/quicktime') format = 'mov';
    const videoData = {
      title: path.basename(originalname, path.extname(originalname)),
      original_filename: originalname,
      filepath: `/uploads/videos/${filename}`,
      thumbnail_path: thumbnailRelativePath,
      file_size: size,
      duration: videoInfo.duration,
      format: format,
      user_id: req.session.userId
    };
    const video = await Video.create(videoData);
    res.json({
      success: true,
      video: {
        id: video.id,
        title: video.title,
        filepath: video.filepath,
        thumbnail_path: video.thumbnail_path,
        duration: video.duration,
        file_size: video.file_size,
        format: video.format
      }
    });
  } catch (error) {
    console.error('Upload error details:', error);
    res.status(500).json({
      error: 'Failed to upload video',
      details: error.message
    });
  }
});
app.post('/api/videos/upload', isAuthenticated, (req, res, next) => {
  uploadVideo.single('video')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          error: 'File too large. Maximum size is 50GB.'
        });
      }
      if (err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({
          success: false,
          error: 'Unexpected file field.'
        });
      }
      return res.status(400).json({
        success: false,
        error: err.message
      });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'No video file provided'
      });
    }

    const folderId = normalizeFolderId(req.body.folderId);
    if (folderId) {
      const folder = await MediaFolder.findById(folderId, req.session.userId);
      if (!folder) {
        return res.status(404).json({ success: false, error: 'Folder not found' });
      }
    }

    const user = await User.findById(req.session.userId);
    if (user.disk_limit > 0) {
      const currentUsage = await User.getDiskUsage(req.session.userId);
      const newTotal = currentUsage + req.file.size;
      if (newTotal > user.disk_limit) {
        const fs = require('fs');
        const fullFilePath = path.join(__dirname, 'public', 'uploads', 'videos', req.file.filename);
        if (fs.existsSync(fullFilePath)) {
          fs.unlinkSync(fullFilePath);
        }
        return res.status(400).json({
          success: false,
          error: 'Disk limit exceeded. Please delete some files or contact admin.'
        });
      }
    }

    let title = path.parse(req.file.originalname).name;
    const filePath = `/uploads/videos/${req.file.filename}`;
    const fullFilePath = path.join(__dirname, 'public', filePath);
    const fileSize = req.file.size;
    const effectivePkg = (user.role === 'admin') ? 'admin' : (user.package_name || 'tester');

    const videoInfo = await getVideoInfo(fullFilePath);
    if (videoInfo.rawMetadata) {
      const specCheck = validateVideoSpecs(videoInfo.rawMetadata, effectivePkg);
      if (!specCheck.valid) {
        if (fs.existsSync(fullFilePath)) fs.unlinkSync(fullFilePath);
        try {
          const Notification = require('./models/Notification');
          await Notification.create({
            user_id: req.session.userId,
            type: 'warning',
            title: 'Upload Ditolak (Spesifikasi Melebihi Paket)',
            message: `Video "${title}" ditolak: ${specCheck.error}`
          });
        } catch (nErr) {}
        return res.status(400).json({ success: false, error: specCheck.error });
      }
    }

    const thumbnailFilename = `thumb-${path.parse(req.file.filename).name}.jpg`;
    let thumbnailRelativePath = null;
    try {
      const thumb = await generateThumbnail(fullFilePath, thumbnailFilename);
      if (thumb) {
        thumbnailRelativePath = `/uploads/thumbnails/${thumbnailFilename}`;
      }
    } catch (thumbError) {
      console.warn('Thumbnail generation skipped (non-fatal):', thumbError.message);
    }

    let format = path.extname(req.file.filename).toLowerCase().replace('.', '') || 'mp4';
    let resolution = (videoInfo.width && videoInfo.height) ? `${videoInfo.width}x${videoInfo.height}` : '';

    const videoData = {
      title,
      filepath: filePath,
      thumbnail_path: thumbnailRelativePath,
      file_size: fileSize,
      duration: videoInfo.duration || 0,
      format,
      resolution,
      bitrate: videoInfo.bitrate ? Math.round(videoInfo.bitrate / 1000) : null,
      fps: videoInfo.fps || null,
      user_id: req.session.userId,
      folder_id: folderId
    };

    const video = await Video.create(videoData);
    return res.json({
      success: true,
      message: 'Video uploaded successfully',
      video
    });
  } catch (error) {
    console.error('Upload error details:', error);
    res.status(500).json({
      error: 'Failed to upload video',
      details: error.message
    });
  }
});

// System API routes moved higher up
app.get('/api/videos', isAuthenticated, async (req, res) => {
  try {
    const allVideos = await Video.findAll(req.session.userId);
    const videos = allVideos.filter(video => {
      const filepath = (video.filepath || '').toLowerCase();
      if (filepath.includes('/audio/')) return false;
      if (filepath.endsWith('.m4a') || filepath.endsWith('.aac') || filepath.endsWith('.mp3')) return false;
      return true;
    });
    const playlists = await Playlist.findAll(req.session.userId);
    res.json({ success: true, videos, playlists });
  } catch (error) {
    console.error('Error fetching videos:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch videos' });
  }
});

app.post('/api/audio/upload', isAuthenticated, (req, res, next) => {
  uploadAudio.single('audio')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          error: 'File too large. Maximum size is 50GB.'
        });
      }
      return res.status(400).json({
        success: false,
        error: err.message
      });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'No audio file provided'
      });
    }

    const folderId = normalizeFolderId(req.body.folderId);
    if (folderId) {
      const folder = await MediaFolder.findById(folderId, req.session.userId);
      if (!folder) {
        return res.status(404).json({ success: false, error: 'Folder not found' });
      }
    }

    const user = await User.findById(req.session.userId);
    if (user.disk_limit > 0) {
      const currentUsage = await User.getDiskUsage(req.session.userId);
      const newTotal = currentUsage + req.file.size;
      if (newTotal > user.disk_limit) {
        const uploadedPath = path.join(__dirname, 'public', 'uploads', 'audio', req.file.filename);
        if (fs.existsSync(uploadedPath)) {
          fs.unlinkSync(uploadedPath);
        }
        return res.status(400).json({
          success: false,
          error: 'Disk limit exceeded. Please delete some files or contact admin.'
        });
      }
    }

    let title = path.parse(req.file.originalname).name;
    const uploadedPath = path.join(__dirname, 'public', 'uploads', 'audio', req.file.filename);
    const result = await audioConverter.processAudioFile(uploadedPath, req.file.originalname);
    const finalFilename = path.basename(result.filepath);
    const filePath = `/uploads/audio/${finalFilename}`;
    const fullFilePath = result.filepath;
    const audioInfo = await audioConverter.getAudioInfo(fullFilePath);
    const stats = fs.statSync(fullFilePath);
    const thumbnailPath = '/images/audio-thumbnail.png';
    const videoData = {
      title,
      filepath: filePath,
      thumbnail_path: thumbnailPath,
      file_size: stats.size,
      duration: audioInfo.duration,
      format: 'aac',
      resolution: null,
      bitrate: audioInfo.bitrate,
      fps: null,
      user_id: req.session.userId,
      folder_id: folderId
    };
    const video = await Video.create(videoData);
    res.json({
      success: true,
      message: result.converted ? 'Audio converted to AAC and uploaded successfully' : 'Audio uploaded successfully',
      video,
      converted: result.converted
    });
  } catch (error) {
    console.error('Audio upload error:', error);
    res.status(500).json({
      error: 'Failed to upload audio',
      details: error.message
    });
  }
});

app.post('/api/videos/chunk/init', isAuthenticated, async (req, res) => {
  try {
    const { filename, fileSize, totalChunks } = req.body;
    if (!filename || !fileSize || !totalChunks) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }
    const folderId = normalizeFolderId(req.body.folderId);
    if (folderId) {
      const folder = await MediaFolder.findById(folderId, req.session.userId);
      if (!folder) {
        return res.status(404).json({ success: false, error: 'Folder not found' });
      }
    }
    const allowedExts = ['.mp4', '.avi', '.mov'];
    const ext = path.extname(filename).toLowerCase();
    if (!allowedExts.includes(ext)) {
      return res.status(400).json({ success: false, error: 'Only .mp4, .avi, and .mov formats are allowed' });
    }

    const user = await User.findById(req.session.userId);
    if (user.disk_limit > 0) {
      const currentUsage = await User.getDiskUsage(req.session.userId);
      const newTotal = currentUsage + parseInt(fileSize);
      if (newTotal > user.disk_limit) {
        return res.status(400).json({
          success: false,
          error: 'Disk limit exceeded. Please delete some files or contact admin.'
        });
      }
    }

    const info = await chunkUploadService.initUpload(filename, fileSize, totalChunks, req.session.userId, { folderId });
    res.json({
      success: true,
      uploadId: info.uploadId,
      chunkSize: chunkUploadService.CHUNK_SIZE,
      uploadedChunks: info.uploadedChunks || [],
      resumed: (info.uploadedChunks || []).length > 0
    });
  } catch (error) {
    console.error('Chunk init error:', error);
    res.status(500).json({ success: false, error: 'Failed to initialize upload' });
  }
});

app.post('/api/videos/chunk/upload', isAuthenticated, express.raw({ type: 'application/octet-stream', limit: '60mb' }), async (req, res) => {
  try {
    const uploadId = req.headers['x-upload-id'];
    const chunkIndex = parseInt(req.headers['x-chunk-index'], 10);
    if (!uploadId || isNaN(chunkIndex)) {
      return res.status(400).json({ success: false, error: 'Missing upload ID or chunk index' });
    }
    const info = await chunkUploadService.getUploadInfo(uploadId);
    if (!info) {
      return res.status(404).json({ success: false, error: 'Upload session not found' });
    }
    if (info.userId !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }
    const result = await chunkUploadService.saveChunk(uploadId, chunkIndex, req.body);
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Chunk upload error:', error);
    res.status(500).json({ success: false, error: 'Failed to upload chunk' });
  }
});

app.get('/api/videos/chunk/status/:uploadId', isAuthenticated, async (req, res) => {
  try {
    const info = await chunkUploadService.getUploadInfo(req.params.uploadId);
    if (!info) {
      return res.status(404).json({ success: false, error: 'Upload session not found' });
    }
    if (info.userId !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }
    res.json({
      success: true,
      uploadedChunks: info.uploadedChunks,
      totalChunks: info.totalChunks,
      status: info.status
    });
  } catch (error) {
    console.error('Chunk status error:', error);
    res.status(500).json({ success: false, error: 'Failed to get upload status' });
  }
});

app.post('/api/videos/chunk/complete', isAuthenticated, async (req, res) => {
  try {
    const { uploadId } = req.body;
    if (!uploadId) {
      return res.status(400).json({ success: false, error: 'Missing upload ID' });
    }
    const info = await chunkUploadService.getUploadInfo(uploadId);
    if (!info) {
      return res.status(404).json({ success: false, error: 'Upload session not found' });
    }
    if (info.userId !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }
    const result = await chunkUploadService.mergeChunks(uploadId);
    
    const user = await User.findById(req.session.userId);
    if (user.disk_limit > 0) {
      const currentUsage = await User.getDiskUsage(req.session.userId);
      if (currentUsage + result.fileSize > user.disk_limit) {
        fs.unlinkSync(result.fullPath);
        return res.status(400).json({
          success: false,
          error: 'Disk limit exceeded. Please delete some files or contact admin.'
        });
      }
    }

    const title = path.parse(info.filename).name;
    const fullFilePath = result.fullPath;
    const effectivePkg = (user.role === 'admin') ? 'admin' : (user.package_name || 'tester');

    const videoInfo = await getVideoInfo(fullFilePath);
    if (videoInfo.rawMetadata) {
      const specCheck = validateVideoSpecs(videoInfo.rawMetadata, effectivePkg);
      if (!specCheck.valid) {
        if (fs.existsSync(fullFilePath)) fs.unlinkSync(fullFilePath);
        await chunkUploadService.cleanupUpload(uploadId).catch(() => null);
        try {
          const Notification = require('./models/Notification');
          await Notification.create({
            user_id: req.session.userId,
            type: 'warning',
            title: 'Upload Ditolak (Spesifikasi Melebihi Paket)',
            message: `Video "${title}" ditolak: ${specCheck.error}`
          });
        } catch (nErr) {}
        return res.status(400).json({ success: false, error: specCheck.error });
      }
    }

    const thumbnailFilename = `thumb-${path.parse(result.filename).name}.jpg`;
    let thumbnailRelativePath = null;
    try {
      const thumb = await generateThumbnail(fullFilePath, thumbnailFilename);
      if (thumb) {
        thumbnailRelativePath = `/uploads/thumbnails/${thumbnailFilename}`;
      }
    } catch (thumbError) {
      console.warn('Thumbnail generation skipped (non-fatal):', thumbError.message);
    }

    let format = path.extname(result.filename).toLowerCase().replace('.', '') || 'mp4';
    let resolution = (videoInfo.width && videoInfo.height) ? `${videoInfo.width}x${videoInfo.height}` : '';

    const videoData = {
      title,
      filepath: result.filepath,
      thumbnail_path: thumbnailRelativePath,
      file_size: result.fileSize,
      duration: videoInfo.duration || 0,
      format,
      resolution,
      bitrate: videoInfo.bitrate ? Math.round(videoInfo.bitrate / 1000) : null,
      fps: videoInfo.fps || null,
      user_id: req.session.userId,
      folder_id: info.folderId || null
    };

    const video = await Video.create(videoData);
    await chunkUploadService.cleanupUpload(uploadId);
    return res.json({ success: true, message: 'Video uploaded successfully', video });
  } catch (error) {
    console.error('Chunk complete error:', error);
    if (error.message && error.message.startsWith('VIDEO_SPEC_REJECTED:')) {
      if (req.body.uploadId) {
        // file is handled manually or cleanupUpload will handle it, let's delete it explicitly just in case if it's there
        const info = await chunkUploadService.getUploadInfo(req.body.uploadId).catch(()=>null);
        if (info) {
          const finalFilePath = path.join(__dirname, 'public', 'uploads', 'videos', info.filename);
          if (fs.existsSync(finalFilePath)) fs.unlinkSync(finalFilePath);
        }
      }
      return res.status(400).json({ success: false, error: error.message.replace('VIDEO_SPEC_REJECTED: ', '') });
    }
    res.status(500).json({ success: false, error: 'Failed to complete upload', details: error.message });
  }
});

app.post('/api/videos/import-local', isAuthenticated, async (req, res) => {
  try {
    const { localPath, title, folderId } = req.body;

    if (!localPath) {
      return res.status(400).json({ success: false, error: 'Path file lokal wajib diisi.' });
    }

    // Normalisasi path dan cek keberadaan file
    const normalizedPath = path.resolve(localPath);
    if (!fs.existsSync(normalizedPath)) {
      return res.status(400).json({ success: false, error: 'File tidak ditemukan di lokasi tersebut. Pastikan path benar dan aplikasi memiliki akses.' });
    }

    const stats = fs.statSync(normalizedPath);
    if (!stats.isFile()) {
      return res.status(400).json({ success: false, error: 'Path yang dimasukkan bukan sebuah file.' });
    }

    const user = await User.findById(req.session.userId);
    if (user.disk_limit > 0) {
      const currentUsage = await User.getDiskUsage(req.session.userId);
      if (currentUsage + stats.size > user.disk_limit) {
        return res.status(400).json({
          success: false,
          error: 'Disk limit exceeded. Please delete some files or contact admin.'
        });
      }
    }

    // Ambil info video menggunakan ffprobe dengan timeout
    const videoDataFromProbe = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('ffprobe timeout: File terlalu besar atau lambat diakses')), 20000);
      ffmpeg.ffprobe(normalizedPath, (err, metadata) => {
        clearTimeout(timeout);
        if (err) return reject(err);
        
        const specCheck = validateVideoSpecs(metadata, user.package_name || 'tester');
        if (!specCheck.valid) {
          return reject(new Error('VIDEO_SPEC_REJECTED: ' + specCheck.error));
        }

        const videoStream = metadata.streams.find(stream => stream.codec_type === 'video');
        
        let fps = null;
        if (videoStream && videoStream.avg_frame_rate) {
          const parts = videoStream.avg_frame_rate.split('/');
          if (parts.length === 2 && parts[1] !== '0') {
            fps = parseFloat(parts[0]) / parseFloat(parts[1]);
          } else {
            fps = parseFloat(parts[0]);
          }
        }

        resolve({
          duration: metadata.format.duration || 0,
          format: metadata.format.format_name || '',
          resolution: videoStream ? `${videoStream.width}x${videoStream.height}` : '',
          bitrate: metadata.format.bit_rate ? Math.round(parseInt(metadata.format.bit_rate) / 1000) : null,
          fps: isNaN(fps) ? null : fps
        });
      });
    });

    // Generate thumbnail
    const thumbnailFilename = `thumb-local-${uuidv4()}.jpg`;
    const thumbnailPath = `/uploads/thumbnails/${thumbnailFilename}`;
    const thumbnailDir = path.join(__dirname, 'public', 'uploads', 'thumbnails');
    
    if (!fs.existsSync(thumbnailDir)) {
      fs.mkdirSync(thumbnailDir, { recursive: true });
    }

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('ffmpeg screenshot timeout')), 45000);
      ffmpeg(normalizedPath)
        .on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        })
        .on('end', () => {
          clearTimeout(timeout);
          resolve();
        })
        .screenshots({
          count: 1,
          timestamps: [1], // Detik ke-1 lebih cepat daripada 10% (hindari seeking lama)
          filename: thumbnailFilename,
          folder: thumbnailDir,
          size: '854x480'
        });
    });

    const videoData = {
      title: title || path.parse(normalizedPath).name,
      filepath: normalizedPath, // Simpan path absolut
      thumbnail_path: thumbnailPath,
      file_size: stats.size,
      duration: videoDataFromProbe.duration,
      format: videoDataFromProbe.format,
      resolution: videoDataFromProbe.resolution,
      bitrate: videoDataFromProbe.bitrate,
      fps: videoDataFromProbe.fps,
      user_id: req.session.userId,
      folder_id: normalizeFolderId(folderId)
    };

    const video = await Video.create(videoData);
    res.json({ success: true, message: 'Video lokal berhasil di-import!', video });
  } catch (error) {
    console.error('Local import error:', error);
    if (error.message && error.message.startsWith('VIDEO_SPEC_REJECTED:')) {
      return res.status(400).json({ success: false, error: error.message.replace('VIDEO_SPEC_REJECTED: ', '') });
    }
    res.status(500).json({ success: false, error: 'Gagal meng-import video lokal', details: error.message });
  }
});

// System API routes moved higher up

// System API routes moved higher up

app.post('/api/videos/chunk/pause', isAuthenticated, async (req, res) => {
  try {
    const { uploadId } = req.body;
    if (!uploadId) {
      return res.status(400).json({ success: false, error: 'Missing upload ID' });
    }
    const info = await chunkUploadService.getUploadInfo(uploadId);
    if (!info) {
      return res.status(404).json({ success: false, error: 'Upload session not found' });
    }
    if (info.userId !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }
    await chunkUploadService.pauseUpload(uploadId);
    res.json({ success: true });
  } catch (error) {
    console.error('Chunk pause error:', error);
    res.status(500).json({ success: false, error: 'Failed to pause upload' });
  }
});

app.delete('/api/videos/chunk/:uploadId', isAuthenticated, async (req, res) => {
  try {
    const info = await chunkUploadService.getUploadInfo(req.params.uploadId);
    if (info && info.userId === req.session.userId) {
      await chunkUploadService.cleanupUpload(req.params.uploadId);
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Chunk cleanup error:', error);
    res.status(500).json({ success: false, error: 'Failed to cleanup upload' });
  }
});
app.delete('/api/videos/:id', isAuthenticated, async (req, res) => {
  try {
    const videoId = req.params.id;
    const video = await Video.findById(videoId);
    if (!video) {
      return res.status(404).json({ success: false, error: 'Video not found' });
    }
    if (video.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const videoMap = new Map([[video.id, video]]);
    const conflicts = await findLiveStreamConflictsForVideos(req.session.userId, [video.id]);
    if (conflicts.length > 0) {
      return res.status(409).json({
        success: false,
        error: buildDeleteBlockedMessage(conflicts, videoMap, 'file')
      });
    }

    await Video.delete(videoId);
    res.json({ success: true, message: 'Video deleted successfully' });
  } catch (error) {
    console.error('Error deleting video:', error);
    res.status(500).json({ success: false, error: 'Failed to delete video' });
  }
});
app.post('/api/videos/:id/rename', isAuthenticated, [
  body('title').trim().isLength({ min: 1 }).withMessage('Title cannot be empty')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: errors.array()[0].msg });
    }
    const video = await Video.findById(req.params.id);
    if (!video) {
      return res.status(404).json({ error: 'Video not found' });
    }
    if (video.user_id !== req.session.userId) {
      return res.status(403).json({ error: 'You don\'t have permission to rename this video' });
    }
    await Video.update(req.params.id, { title: req.body.title });
    res.json({ success: true, message: 'Video renamed successfully' });
  } catch (error) {
    console.error('Error renaming video:', error);
    res.status(500).json({ error: 'Failed to rename video' });
  }
});
app.get('/stream/:videoId', isAuthenticated, async (req, res) => {
  try {
    const videoId = req.params.videoId;
    const video = await Video.findById(videoId);
    if (!video) {
      return res.status(404).send('Video not found');
    }
    if (video.user_id !== req.session.userId) {
      return res.status(403).send('You do not have permission to access this video');
    }

    // Support absolute paths for streaming
    let videoPath;
    if (path.isAbsolute(video.filepath) || (process.platform === 'win32' && /^[a-zA-Z]:[\\\/]/.test(video.filepath))) {
      videoPath = video.filepath;
    } else {
      videoPath = path.join(__dirname, 'public', video.filepath);
    }

    if (!fs.existsSync(videoPath)) {
      return res.status(404).send('Video file not found on disk');
    }

    const stat = fs.statSync(videoPath);
    const fileSize = stat.size;
    const range = req.headers.range;
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      const chunkSize = (end - start) + 1;
      const file = fs.createReadStream(videoPath, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': 'video/mp4',
      });
      file.pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': 'video/mp4',
      });
      fs.createReadStream(videoPath).pipe(res);
    }
  } catch (error) {
    console.error('Streaming error:', error);
    res.status(500).send('Error streaming video');
  }
});
app.get('/api/settings/gdrive-status', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    res.json({
      hasApiKey: !!user.gdrive_api_key,
      message: user.gdrive_api_key ? 'Google Drive API key is configured' : 'No Google Drive API key found'
    });
  } catch (error) {
    console.error('Error checking Google Drive API status:', error);
    res.status(500).json({ error: 'Failed to check API key status' });
  }
});
app.post('/api/settings/gdrive-api-key', isAuthenticated, [
  body('apiKey').notEmpty().withMessage('API Key is required'),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: errors.array()[0].msg
      });
    }
    await User.update(req.session.userId, {
      gdrive_api_key: req.body.apiKey
    });
    return res.json({
      success: true,
      message: 'Google Drive API key saved successfully!'
    });
  } catch (error) {
    console.error('Error saving Google Drive API key:', error);
    res.status(500).json({
      success: false,
      error: 'An error occurred while saving your Google Drive API key'
    });
  }
});

const { encrypt, decrypt } = require('./utils/encryption');

app.post('/api/settings/youtube-credentials', isAuthenticated, [
  body('clientId').notEmpty().withMessage('Client ID is required'),
  body('clientSecret').notEmpty().withMessage('Client Secret is required'),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: errors.array()[0].msg
      });
    }

    const { clientId, clientSecret } = req.body;

    const encryptedSecret = encrypt(clientSecret);

    await User.update(req.session.userId, {
      youtube_client_id: clientId,
      youtube_client_secret: encryptedSecret
    });

    return res.json({
      success: true,
      message: 'YouTube API credentials saved successfully!'
    });
  } catch (error) {
    console.error('Error saving YouTube credentials:', error);
    res.status(500).json({
      success: false,
      error: 'An error occurred while saving your YouTube credentials'
    });
  }
});

app.get('/api/settings/youtube-status', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);

    const hasCredentials = !!(user.youtube_client_id && user.youtube_client_secret);
    const isConnected = !!(user.youtube_access_token && user.youtube_refresh_token);

    res.json({
      success: true,
      hasCredentials,
      isConnected,
      channelName: user.youtube_channel_name || null,
      channelId: user.youtube_channel_id || null
    });
  } catch (error) {
    console.error('Error checking YouTube status:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to check YouTube status'
    });
  }
});

app.post('/api/settings/youtube-disconnect', isAuthenticated, async (req, res) => {
  try {
    const YoutubeChannel = require('./models/YoutubeChannel');
    await YoutubeChannel.deleteAll(req.session.userId);

    return res.json({
      success: true,
      message: 'All YouTube channels disconnected successfully'
    });
  } catch (error) {
    console.error('Error disconnecting YouTube:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to disconnect YouTube accounts'
    });
  }
});

app.post('/api/settings/recaptcha', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (user.user_role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Only admin can manage reCAPTCHA settings'
      });
    }

    const { siteKey, secretKey, enabled } = req.body;

    if (!siteKey) {
      return res.status(400).json({
        success: false,
        error: 'Site Key is required'
      });
    }

    const AppSettings = require('./models/AppSettings');
    const existingSettings = await AppSettings.getRecaptchaSettings();

    if (secretKey) {
      const axios = require('axios');
      const verifyResponse = await axios.post(
        'https://www.google.com/recaptcha/api/siteverify',
        `secret=${encodeURIComponent(secretKey)}&response=test`,
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      );
      const verifyData = verifyResponse.data;

      if (verifyData['error-codes'] && verifyData['error-codes'].includes('invalid-input-secret')) {
        return res.status(400).json({
          success: false,
          error: 'Invalid reCAPTCHA Secret Key. Please check your credentials.'
        });
      }

      const encryptedSecretKey = encrypt(secretKey);
      await AppSettings.setRecaptchaSettings(siteKey, encryptedSecretKey, enabled);
    } else if (existingSettings.hasKeys) {
      await AppSettings.set('recaptcha_site_key', siteKey);
      await AppSettings.set('recaptcha_enabled', enabled ? '1' : '0');
    } else {
      return res.status(400).json({
        success: false,
        error: 'Secret Key is required'
      });
    }

    return res.json({
      success: true,
      message: 'reCAPTCHA settings saved successfully!'
    });
  } catch (error) {
    console.error('Error saving reCAPTCHA settings:', error);
    res.status(500).json({
      success: false,
      error: 'An error occurred while saving reCAPTCHA settings'
    });
  }
});
app.post('/settings/pricing', isAuthenticated, isAdmin, async (req, res) => {
  try {
    const AppSettings = require('./models/AppSettings');
    const packages = {
      tester: { name: 'Paket Tester', price: req.body.tester_price, live: req.body.tester_live, storage: req.body.tester_storage, label: req.body.tester_label, recommended: false },
      pemula: { name: 'Paket Pemula', price: req.body.pemula_price, live: req.body.pemula_live, storage: req.body.pemula_storage, label: req.body.pemula_label, recommended: false },
      mahir: { name: 'Paket Mahir', price: req.body.mahir_price, live: req.body.mahir_live, storage: req.body.mahir_storage, label: req.body.mahir_label, recommended: true },
      expert: { name: 'Paket Expert', price: req.body.expert_price, live: req.body.expert_live, storage: req.body.expert_storage, label: req.body.expert_label, recommended: false },
      master: { name: 'Paket Master', price: req.body.master_price, live: req.body.master_live, storage: req.body.master_storage, label: req.body.master_label, recommended: false }
    };
    
    await AppSettings.setPricingSettings({
      adminWa: req.body.adminWa || '6285262882706',
      packages: packages
    });
    
    res.redirect('/settings?success=Pricing+settings+updated+successfully&activeTab=pricing');
  } catch (error) {
    console.error('Error saving pricing settings:', error);
    res.redirect('/settings?error=Failed+to+save+pricing+settings&activeTab=pricing');
  }
});
app.post('/api/settings/gemini', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (user.user_role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Only admin can manage Gemini AI settings'
      });
    }

    const { geminiApiKeys } = req.body;
    const AppSettings = require('./models/AppSettings');
    await AppSettings.set('gemini_api_keys', geminiApiKeys || '');

    return res.json({
      success: true,
      message: 'Gemini API Keys saved successfully!'
    });
  } catch (error) {
    console.error('Error saving Gemini settings:', error);
    res.status(500).json({
      success: false,
      error: 'An error occurred while saving Gemini settings'
    });
  }
});

app.post('/api/ai/enhance', isAuthenticated, async (req, res) => {
  try {
    const { prompt, title, description, tags } = req.body;
    const AppSettings = require('./models/AppSettings');
    const keysString = await AppSettings.get('gemini_api_keys') || '';
    const keys = keysString.split(/[\n,]+/).map(k => k.trim()).filter(Boolean);

    if (keys.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No Gemini API keys found. Please configure them in Settings.'
      });
    }

    let lastError = null;
    let enhancedResult = null;

    const systemPrompt = `You are a YouTube SEO expert. Generate optimized metadata for a live broadcast.
Return the result strictly as a JSON object with three fields: "title" (max 100 chars, highly searchable, click-attractive), "description" (professionally structured, include keyword density, call-to-actions, timestamps placeholders, highly optimized), and "tags" (a comma-separated string of 10-15 high-volume YouTube keywords). Do not include any markdown wrapper or backticks like \\\`json or similar in your response, return ONLY the raw JSON string.`;

    const userPrompt = `Base prompt / Focus topic: ${prompt || 'Optimize this stream metadata for SEO.'}
Current Title: ${title || 'None'}
Current Description: ${description || 'None'}
Current Tags: ${tags || 'None'}

Please enhance the metadata. If prompt is empty or just generic, optimize the current metadata. If the fields are empty and a prompt/topic is provided, generate high-quality optimized metadata from scratch based on that topic.

CRITICAL LANGUAGE REQUIREMENT: You MUST automatically detect the language of the provided input (topic prompt, current title, or current description). The generated optimized title, description, and tags MUST be returned in that SAME language (e.g., if the inputs are in English, the output must be in English; if in Indonesian, the output must be in Indonesian). Do not translate English inputs to Indonesian, nor Indonesian to English.`;

    const axios = require('axios');
    const modelCandidates = [
      'gemini-3.0-flash-preview',
      'gemini-3.0-flash',
      'gemini-3-flash-preview',
      'gemini-2.5-flash',
      'gemini-2.0-flash',
      'gemini-1.5-flash'
    ];

    for (let i = 0; i < keys.length; i++) {
      const currentKey = keys[i];
      
      for (const modelName of modelCandidates) {
        try {
          console.log(`[GeminiAI] Attempting enhancement with key ${i + 1}/${keys.length} using model ${modelName}`);
          const apiResponse = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${currentKey}`,
            {
              contents: [
                {
                  role: 'user',
                  parts: [
                    { text: systemPrompt },
                    { text: userPrompt }
                  ]
                }
              ],
              generationConfig: {
                responseMimeType: 'application/json'
              }
            },
            {
              timeout: 15000,
              headers: { 'Content-Type': 'application/json' }
            }
          );

          if (apiResponse.data && apiResponse.data.candidates && apiResponse.data.candidates[0].content.parts[0].text) {
            const rawText = apiResponse.data.candidates[0].content.parts[0].text.trim();
            try {
              const cleanedText = rawText.replace(/^```json\s*/i, '').replace(/\s*```$/, '').trim();
              enhancedResult = JSON.parse(cleanedText);
              break; // Success! Exit model loop.
            } catch (jsonErr) {
              console.error('[GeminiAI] Failed to parse JSON response:', rawText);
              lastError = new Error('AI response was not valid JSON');
            }
          }
        } catch (err) {
          const errMsg = err.response?.data?.error?.message || err.message;
          console.warn(`[GeminiAI] Key ${i + 1} with model ${modelName} failed:`, errMsg);
          lastError = err;
        }
      }
      
      if (enhancedResult) {
        break; // Success! Exit keys loop.
      }
    }

    if (enhancedResult) {
      return res.json({
        success: true,
        data: enhancedResult
      });
    } else {
      return res.status(502).json({
        success: false,
        error: lastError ? `AI generation failed: ${lastError.response?.data?.error?.message || lastError.message}` : 'All configured Gemini API keys failed or exceeded quota.'
      });
    }
  } catch (error) {
    console.error('AI Enhance error:', error);
    res.status(500).json({
      success: false,
      error: 'An error occurred during metadata enhancement.'
    });
  }
});

app.post('/api/settings/recaptcha/toggle', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (user.user_role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Only admin can manage reCAPTCHA settings'
      });
    }

    const { enabled } = req.body;
    const AppSettings = require('./models/AppSettings');
    const recaptchaSettings = await AppSettings.getRecaptchaSettings();

    if (!recaptchaSettings.hasKeys) {
      return res.status(400).json({
        success: false,
        error: 'Please save reCAPTCHA keys first before enabling'
      });
    }

    await AppSettings.set('recaptcha_enabled', enabled ? '1' : '0');

    return res.json({
      success: true,
      message: enabled ? 'reCAPTCHA enabled' : 'reCAPTCHA disabled'
    });
  } catch (error) {
    console.error('Error toggling reCAPTCHA:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to update reCAPTCHA status'
    });
  }
});

app.delete('/api/settings/recaptcha', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (user.user_role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Only admin can manage reCAPTCHA settings'
      });
    }

    const AppSettings = require('./models/AppSettings');
    await AppSettings.deleteRecaptchaSettings();

    return res.json({
      success: true,
      message: 'reCAPTCHA keys removed successfully'
    });
  } catch (error) {
    console.error('Error removing reCAPTCHA keys:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to remove reCAPTCHA keys'
    });
  }
});

app.get('/api/settings/youtube-channels', isAuthenticated, async (req, res) => {
  try {
    const YoutubeChannel = require('./models/YoutubeChannel');
    const channels = await YoutubeChannel.findAll(req.session.userId);
    res.json({ success: true, channels });
  } catch (error) {
    console.error('Error fetching YouTube channels:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch channels' });
  }
});

app.get('/api/settings/youtube-tokens/export', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    const YoutubeChannel = require('./models/YoutubeChannel');
    const channels = await YoutubeChannel.findAll(req.session.userId);

    const exportData = {
      version: '1.0',
      timestamp: new Date().toISOString(),
      credentials: {
        youtube_client_id: user.youtube_client_id,
        youtube_client_secret: user.youtube_client_secret ? decrypt(user.youtube_client_secret) : null
      },
      channels: channels.map(c => ({
        id: c.id,
        channel_id: c.channel_id,
        channel_name: c.channel_name,
        channel_thumbnail: c.channel_thumbnail,
        subscriber_count: c.subscriber_count,
        access_token: c.access_token ? decrypt(c.access_token) : null,
        refresh_token: c.refresh_token ? decrypt(c.refresh_token) : null,
        is_default: c.is_default
      }))
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=youtube-tokens-${new Date().toISOString().split('T')[0]}.json`);
    res.send(JSON.stringify(exportData, null, 2));
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ success: false, error: 'Failed to export tokens' });
  }
});


const { paths } = require('./utils/storage');
const tokenUpload = multer({ dest: paths.temp });

app.post('/api/settings/youtube-tokens/import', isAuthenticated, tokenUpload.single('tokenFile'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    const fileContent = fs.readFileSync(req.file.path, 'utf8');
    fs.unlinkSync(req.file.path);

    const importData = JSON.parse(fileContent);

    if (!importData.channels || !Array.isArray(importData.channels)) {
      return res.status(400).json({ success: false, error: 'Invalid token file format' });
    }

    // 1. Update credentials if provided
    if (importData.credentials) {
      const { youtube_client_id, youtube_client_secret } = importData.credentials;
      if (youtube_client_id && youtube_client_secret) {
        const encryptedSecret = encrypt(youtube_client_secret);
        await User.update(req.session.userId, {
          youtube_client_id,
          youtube_client_secret: encryptedSecret
        });
      }
    }

    // 2. Import channels
    const YoutubeChannel = require('./models/YoutubeChannel');
    for (const channelData of importData.channels) {
      const encryptedAccessToken = channelData.access_token ? encrypt(channelData.access_token) : null;
      const encryptedRefreshToken = channelData.refresh_token ? encrypt(channelData.refresh_token) : null;

      const existing = await YoutubeChannel.findByChannelId(req.session.userId, channelData.channel_id);
      if (existing) {
        await YoutubeChannel.update(existing.id, {
          channel_name: channelData.channel_name,
          channel_thumbnail: channelData.channel_thumbnail,
          subscriber_count: channelData.subscriber_count,
          access_token: encryptedAccessToken,
          refresh_token: encryptedRefreshToken,
          is_default: channelData.is_default
        });
      } else {
        await YoutubeChannel.create({
          id: channelData.id,
          user_id: req.session.userId,
          channel_id: channelData.channel_id,
          channel_name: channelData.channel_name,
          channel_thumbnail: channelData.channel_thumbnail,
          subscriber_count: channelData.subscriber_count,
          access_token: encryptedAccessToken,
          refresh_token: encryptedRefreshToken
        });
      }
    }


    res.json({ success: true, message: 'YouTube tokens imported successfully' });
  } catch (error) {
    console.error('Import error:', error);
    res.status(500).json({ success: false, error: 'Failed to import tokens' });
  }
});


app.post('/api/settings/youtube-channel/:id/default', isAuthenticated, async (req, res) => {
  try {
    const YoutubeChannel = require('./models/YoutubeChannel');
    await YoutubeChannel.setDefault(req.session.userId, req.params.id);
    res.json({ success: true, message: 'Default channel updated' });
  } catch (error) {
    console.error('Error setting default channel:', error);
    res.status(500).json({ success: false, error: 'Failed to set default channel' });
  }
});

app.delete('/api/settings/youtube-channel/:id', isAuthenticated, async (req, res) => {
  try {
    const YoutubeChannel = require('./models/YoutubeChannel');
    const channel = await YoutubeChannel.findById(req.params.id);

    if (!channel || channel.user_id !== req.session.userId) {
      return res.status(404).json({ success: false, error: 'Channel not found' });
    }

    await YoutubeChannel.delete(req.params.id, req.session.userId);

    if (channel.is_default) {
      const channels = await YoutubeChannel.findAll(req.session.userId);
      if (channels.length > 0) {
        await YoutubeChannel.setDefault(req.session.userId, channels[0].id);
      }
    }

    res.json({ success: true, message: 'Channel disconnected successfully' });
  } catch (error) {
    console.error('Error disconnecting channel:', error);
    res.status(500).json({ success: false, error: 'Failed to disconnect channel' });
  }
});

const { google } = require('googleapis');

function getYouTubeOAuth2Client(clientId, clientSecret, redirectUri) {
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

app.get('/auth/youtube', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);

    const customClientId = req.query.customClientId ? req.query.customClientId.trim() : null;
    const customClientSecret = req.query.customClientSecret ? req.query.customClientSecret.trim() : null;

    let effectiveClientId = customClientId || user.youtube_client_id;
    let clientSecret = null;

    if (customClientSecret) {
      clientSecret = customClientSecret;
      req.session.oauthCustomClientId = customClientId;
      req.session.oauthCustomClientSecret = encrypt(customClientSecret);
    } else if (user.youtube_client_secret) {
      clientSecret = decrypt(user.youtube_client_secret);
      delete req.session.oauthCustomClientId;
      delete req.session.oauthCustomClientSecret;
    }

    if (!effectiveClientId || !clientSecret) {
      return res.redirect('/settings?error=Please save your YouTube API credentials first&activeTab=integration');
    }

    const protocol = getPublicProtocol(req);
    const host = req.headers['x-forwarded-host'] || req.get('host');
    // PERMANENT FIX: selalu pakai host yang sedang diakses (my.id), abaikan BASE_URL lama yang masih cloud
    const redirectUri = `${protocol}://${host}/auth/youtube/callback`;

    const oauth2Client = getYouTubeOAuth2Client(effectiveClientId, clientSecret, redirectUri);

    const scopes = [
      'https://www.googleapis.com/auth/youtube.readonly',
      'https://www.googleapis.com/auth/youtube.force-ssl',
      'https://www.googleapis.com/auth/youtube'
    ];

    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: scopes,
      prompt: 'consent',
      state: req.session.userId
    });

    res.redirect(authUrl);
  } catch (error) {
    console.error('YouTube OAuth error:', error);
    res.redirect('/settings?error=Failed to initiate YouTube authentication&activeTab=integration');
  }
});

app.get('/auth/youtube/callback', isAuthenticated, async (req, res) => {
  try {
    const { code, error, state } = req.query;

    if (error) {
      console.error('YouTube OAuth error:', error);
      return res.redirect(`/settings?error=${encodeURIComponent(error)}&activeTab=integration`);
    }

    if (!code) {
      return res.redirect('/settings?error=No authorization code received&activeTab=integration');
    }

    const user = await User.findById(req.session.userId);

    const customClientId = req.session.oauthCustomClientId || null;
    const encryptedCustomSecret = req.session.oauthCustomClientSecret || null;
    delete req.session.oauthCustomClientId;
    delete req.session.oauthCustomClientSecret;

    let effectiveClientId = customClientId || user.youtube_client_id;
    let clientSecret = null;
    let savedChannelSecret = null;

    if (encryptedCustomSecret) {
      clientSecret = decrypt(encryptedCustomSecret);
      savedChannelSecret = encryptedCustomSecret;
    } else if (user.youtube_client_secret) {
      clientSecret = decrypt(user.youtube_client_secret);
    }

    if (!effectiveClientId || !clientSecret) {
      return res.redirect('/settings?error=YouTube credentials not found&activeTab=integration');
    }

    const protocol = getPublicProtocol(req);
    const host = req.headers['x-forwarded-host'] || req.get('host');
    // PERMANENT FIX: sama seperti di /auth/youtube - pakai host request
    const redirectUri = `${protocol}://${host}/auth/youtube/callback`;

    const oauth2Client = getYouTubeOAuth2Client(effectiveClientId, clientSecret, redirectUri);

    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });
    const channelResponse = await youtube.channels.list({
      part: 'snippet,statistics',
      mine: true
    });

    if (!channelResponse.data.items || channelResponse.data.items.length === 0) {
      return res.redirect('/settings?error=No YouTube channel found for this account&activeTab=integration');
    }

    const channel = channelResponse.data.items[0];
    const channelId = channel.id;
    const channelName = channel.snippet.title;
    const channelThumbnail = channel.snippet.thumbnails?.high?.url || channel.snippet.thumbnails?.medium?.url || channel.snippet.thumbnails?.default?.url || '';
    const subscriberCount = channel.statistics?.subscriberCount || '0';

    const YoutubeChannel = require('./models/YoutubeChannel');
    const existingChannel = await YoutubeChannel.findByChannelId(req.session.userId, channelId);

    const channelPayload = {
      access_token: encrypt(tokens.access_token),
      refresh_token: tokens.refresh_token ? encrypt(tokens.refresh_token) : (existingChannel ? existingChannel.refresh_token : null),
      channel_name: channelName,
      channel_thumbnail: channelThumbnail,
      subscriber_count: subscriberCount
    };

    if (customClientId && savedChannelSecret) {
      channelPayload.youtube_client_id = customClientId;
      channelPayload.youtube_client_secret = savedChannelSecret;
    }

    if (existingChannel) {
      await YoutubeChannel.update(existingChannel.id, channelPayload);
    } else {
      await YoutubeChannel.create({
        user_id: req.session.userId,
        channel_id: channelId,
        ...channelPayload
      });
    }

    await User.update(req.session.userId, {
      youtube_redirect_uri: redirectUri
    });

    res.redirect('/settings?success=YouTube channel connected successfully&activeTab=integration');
  } catch (error) {
    console.error('YouTube OAuth callback error:', error);
    const errorMessage = error.message || 'Failed to connect YouTube account';
    res.redirect(`/settings?error=${encodeURIComponent(errorMessage)}&activeTab=integration`);
  }
});

app.post('/api/settings/youtube-channel/:id/credentials', isAuthenticated, async (req, res) => {
  try {
    const YoutubeChannel = require('./models/YoutubeChannel');
    const channel = await YoutubeChannel.findById(req.params.id);
    if (!channel || channel.user_id !== req.session.userId) {
      return res.status(404).json({ success: false, error: 'Channel not found' });
    }

    const { clientId, clientSecret } = req.body;
    const updateData = {};

    if (clientId && clientId.trim()) {
      updateData.youtube_client_id = clientId.trim();
    } else if (clientId === '') {
      updateData.youtube_client_id = null; // Revert to account default
    }

    if (clientSecret && clientSecret.trim() && clientSecret !== '••••••••••••••••') {
      updateData.youtube_client_secret = encrypt(clientSecret.trim());
    } else if (clientSecret === '') {
      updateData.youtube_client_secret = null; // Revert to account default
    }

    await YoutubeChannel.update(channel.id, updateData);
    res.json({ success: true, message: 'Channel credentials updated successfully' });
  } catch (error) {
    console.error('Error updating channel credentials:', error);
    res.status(500).json({ success: false, error: 'Failed to update channel credentials' });
  }
});

app.post('/api/videos/import-drive', isAuthenticated, [
  body('driveUrl').notEmpty().withMessage('Google Drive URL is required')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, error: errors.array()[0].msg });
    }
    const { driveUrl } = req.body;
    const folderId = normalizeFolderId(req.body.folderId);
    if (folderId) {
      const folder = await MediaFolder.findById(folderId, req.session.userId);
      if (!folder) {
        return res.status(404).json({ success: false, error: 'Folder not found' });
      }
    }
    const { extractFileId, downloadFile } = require('./utils/googleDriveService');
    try {
      const fileId = extractFileId(driveUrl);
      const jobId = uuidv4();
      processGoogleDriveImport(jobId, fileId, req.session.userId, folderId)
        .catch(err => console.error('Drive import failed:', err));
      return res.json({
        success: true,
        message: 'Video import started',
        jobId: jobId
      });
    } catch (error) {
      console.error('Google Drive URL parsing error:', error);
      return res.status(400).json({
        success: false,
        error: 'Invalid Google Drive URL format'
      });
    }
  } catch (error) {
    console.error('Error importing from Google Drive:', error);
    res.status(500).json({ success: false, error: 'Failed to import video' });
  }
});
app.get('/api/videos/import-status/:jobId', isAuthenticated, async (req, res) => {
  const jobId = req.params.jobId;
  if (!importJobs[jobId]) {
    return res.status(404).json({ success: false, error: 'Import job not found' });
  }
  return res.json({
    success: true,
    status: importJobs[jobId]
  });
});
const importJobs = {};
async function processGoogleDriveImport(jobId, fileId, userId, folderId = null) {
  const { downloadFile } = require('./utils/googleDriveService');
  const { getVideoInfo, generateThumbnail } = require('./utils/videoProcessor');
  const ffmpeg = require('fluent-ffmpeg');

  importJobs[jobId] = {
    status: 'downloading',
    progress: 0,
    message: 'Starting download...'
  };

  try {
    let result;
    try {
      result = await downloadFile(fileId, (progress) => {
        importJobs[jobId] = {
          status: 'downloading',
          progress: progress.progress,
          message: `Downloading ${progress.filename}: ${progress.progress}%`
        };
      });
    } catch (downloadError) {
      let friendlyMsg = downloadError.message || 'Failed to download file';
      if (friendlyMsg.includes('EAI_AGAIN') || friendlyMsg.includes('ENOTFOUND')) {
        friendlyMsg = 'Koneksi server ke Google Drive mengalami gangguan jaringan/DNS timeout. Silakan coba sesaat lagi atau upload file secara langsung.';
      }
      try {
        const Notification = require('./models/Notification');
        await Notification.create({
          user_id: userId,
          type: 'error',
          title: 'Import Google Drive Gagal',
          message: friendlyMsg
        });
      } catch (nErr) {}
      importJobs[jobId] = {
        status: 'failed',
        progress: 0,
        message: friendlyMsg
      };
      setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
      return;
    }

    if (!result || !result.localFilePath) {
      importJobs[jobId] = {
        status: 'failed',
        progress: 0,
        message: 'Download completed but file path is missing'
      };
      setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
      return;
    }

    const fs = require('fs');
    const stats = fs.statSync(result.localFilePath);
    const user = await require('./models/User').findById(userId);
    if (user && user.disk_limit > 0) {
      const currentUsage = await require('./models/User').getDiskUsage(userId);
      if (currentUsage + stats.size > user.disk_limit) {
        fs.unlinkSync(result.localFilePath);
        importJobs[jobId] = {
          status: 'failed',
          progress: 0,
          message: 'Disk limit exceeded. Please delete some files or contact admin.'
        };
        setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
        return;
      }
    }

    importJobs[jobId] = {
      status: 'processing',
      progress: 100,
      message: 'Processing video...'
    };

    const effectivePkg = (user && user.role === 'admin') ? 'admin' : ((user && user.package_name) || 'tester');
    const videoInfo = await getVideoInfo(result.localFilePath);

    if (videoInfo.rawMetadata) {
      const specCheck = validateVideoSpecs(videoInfo.rawMetadata, effectivePkg);
      if (!specCheck.valid) {
        if (fs.existsSync(result.localFilePath)) fs.unlinkSync(result.localFilePath);
        try {
          const Notification = require('./models/Notification');
          await Notification.create({
            user_id: userId,
            type: 'warning',
            title: 'Import Google Drive Ditolak (Spesifikasi Melebihi Paket)',
            message: `Video "${path.basename(result.filename)}" ditolak: ${specCheck.error}`
          });
        } catch (nErr) {}
        importJobs[jobId] = {
          status: 'failed',
          progress: 0,
          message: specCheck.error
        };
        setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
        return;
      }
    }

    const thumbnailBaseName = path.basename(result.filename, path.extname(result.filename));
    const thumbnailName = thumbnailBaseName + '.jpg';
    let thumbnailRelativePath = null;

    try {
      const thumb = await generateThumbnail(result.localFilePath, thumbnailName);
      if (thumb) {
        thumbnailRelativePath = `/uploads/thumbnails/${thumbnailName}`;
      }
    } catch (thumbError) {
      console.log('Thumbnail generation skipped (non-fatal):', thumbError.message);
    }

    let format = path.extname(result.filename).toLowerCase().replace('.', '') || 'mp4';
    let resolution = (videoInfo.width && videoInfo.height) ? `${videoInfo.width}x${videoInfo.height}` : '';

    const videoData = {
      title: path.basename(result.filename, path.extname(result.filename)),
      filepath: `/uploads/videos/${result.filename}`,
      thumbnail_path: thumbnailRelativePath,
      file_size: result.fileSize,
      duration: videoInfo.duration || 0,
      format: format,
      resolution: resolution,
      bitrate: videoInfo.bitrate ? Math.round(videoInfo.bitrate / 1000) : null,
      fps: videoInfo.fps || null,
      user_id: userId,
      folder_id: folderId
    };

    const video = await Video.create(videoData);

    importJobs[jobId] = {
      status: 'complete',
      progress: 100,
      message: 'Video imported successfully',
      videoId: video.id
    };
    setTimeout(() => {
      delete importJobs[jobId];
    }, 5 * 60 * 1000);
  } catch (error) {
    console.error('Error processing Google Drive import:', error.message);
    importJobs[jobId] = {
      status: 'failed',
      progress: 0,
      message: error.message || 'Failed to import video'
    };
    setTimeout(() => {
      delete importJobs[jobId];
    }, 5 * 60 * 1000);
  }
}

app.post('/api/videos/import-mediafire', isAuthenticated, [
  body('mediafireUrl').notEmpty().withMessage('Mediafire URL is required')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, error: errors.array()[0].msg });
    }
    const { mediafireUrl } = req.body;
    const folderId = normalizeFolderId(req.body.folderId);
    if (folderId) {
      const folder = await MediaFolder.findById(folderId, req.session.userId);
      if (!folder) {
        return res.status(404).json({ success: false, error: 'Folder not found' });
      }
    }
    const { extractFileKey } = require('./utils/mediafireService');
    try {
      const fileKey = extractFileKey(mediafireUrl);
      const jobId = uuidv4();
      processMediafireImport(jobId, fileKey, req.session.userId, folderId)
        .catch(err => console.error('Mediafire import failed:', err));
      return res.json({
        success: true,
        message: 'Video import started',
        jobId: jobId
      });
    } catch (error) {
      console.error('Mediafire URL parsing error:', error);
      return res.status(400).json({
        success: false,
        error: 'Invalid Mediafire URL format'
      });
    }
  } catch (error) {
    console.error('Error importing from Mediafire:', error);
    res.status(500).json({ success: false, error: 'Failed to import video' });
  }
});

async function processMediafireImport(jobId, fileKey, userId, folderId = null) {
  const { downloadFile } = require('./utils/mediafireService');
  const { getVideoInfo, generateThumbnail } = require('./utils/videoProcessor');
  const ffmpeg = require('fluent-ffmpeg');

  importJobs[jobId] = {
    status: 'downloading',
    progress: 0,
    message: 'Starting download...'
  };

  try {
    const result = await downloadFile(fileKey, (progress) => {
      importJobs[jobId] = {
        status: 'downloading',
        progress: progress.progress,
        message: `Downloading ${progress.filename}: ${progress.progress}%`
      };
    });

    const fs = require('fs');
    const stats = fs.statSync(result.localFilePath);
    const user = await require('./models/User').findById(userId);
    if (user && user.disk_limit > 0) {
      const currentUsage = await require('./models/User').getDiskUsage(userId);
      if (currentUsage + stats.size > user.disk_limit) {
        fs.unlinkSync(result.localFilePath);
        importJobs[jobId] = {
          status: 'failed',
          progress: 0,
          message: 'Disk limit exceeded. Please delete some files or contact admin.'
        };
        setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
        return;
      }
    }

    importJobs[jobId] = {
      status: 'processing',
      progress: 100,
      message: 'Processing video...'
    };

    const effectivePkg = (user && user.role === 'admin') ? 'admin' : ((user && user.package_name) || 'tester');
    const videoInfo = await getVideoInfo(result.localFilePath);

    if (videoInfo.rawMetadata) {
      const specCheck = validateVideoSpecs(videoInfo.rawMetadata, effectivePkg);
      if (!specCheck.valid) {
        if (fs.existsSync(result.localFilePath)) fs.unlinkSync(result.localFilePath);
        try {
          const Notification = require('./models/Notification');
          await Notification.create({
            user_id: userId,
            type: 'warning',
            title: 'Import Mediafire Ditolak (Spesifikasi Melebihi Paket)',
            message: `Video "${path.basename(result.filename)}" ditolak: ${specCheck.error}`
          });
        } catch (nErr) {}
        importJobs[jobId] = {
          status: 'failed',
          progress: 0,
          message: specCheck.error
        };
        setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
        return;
      }
    }

    const thumbnailBaseName = path.basename(result.filename, path.extname(result.filename));
    const thumbnailName = thumbnailBaseName + '.jpg';
    let thumbnailRelativePath = null;
    try {
      const thumb = await generateThumbnail(result.localFilePath, thumbnailName);
      if (thumb) {
        thumbnailRelativePath = `/uploads/thumbnails/${thumbnailName}`;
      }
    } catch (thumbError) {
      console.log('Thumbnail generation skipped (non-fatal):', thumbError.message);
    }

    let format = path.extname(result.filename).toLowerCase().replace('.', '') || 'mp4';
    let resolution = (videoInfo.width && videoInfo.height) ? `${videoInfo.width}x${videoInfo.height}` : '';

    const videoData = {
      title: path.basename(result.filename, path.extname(result.filename)),
      filepath: `/uploads/videos/${result.filename}`,
      thumbnail_path: thumbnailRelativePath,
      file_size: result.fileSize,
      duration: videoInfo.duration || 0,
      format: format,
      resolution: resolution,
      bitrate: videoInfo.bitrate ? Math.round(videoInfo.bitrate / 1000) : null,
      fps: videoInfo.fps || null,
      user_id: userId,
      folder_id: folderId
    };

    const video = await Video.create(videoData);

    importJobs[jobId] = {
      status: 'complete',
      progress: 100,
      message: 'Video imported successfully',
      videoId: video.id
    };
    setTimeout(() => {
      delete importJobs[jobId];
    }, 5 * 60 * 1000);
  } catch (error) {
    console.error('Error processing Mediafire import:', error);
    let errorMessage = error.message || 'Failed to import video';
    if (error.message && error.message.startsWith('VIDEO_SPEC_REJECTED:')) {
      errorMessage = error.message.replace('VIDEO_SPEC_REJECTED: ', '');
      const fs = require('fs');
      const tempPath = `/uploads/videos/${jobId}`; // we might not have result here if it failed in promise, wait actually we can just rely on manual cleanup or it will be unlinked by the job failure, wait we don't have access to result object in the outer catch if it's declared inside try. But wait! result is declared in try block. Let's just pass the message.
    }
    importJobs[jobId] = {
      status: 'failed',
      progress: 0,
      message: errorMessage
    };
    setTimeout(() => {
      delete importJobs[jobId];
    }, 5 * 60 * 1000);
  }
}

app.post('/api/videos/import-dropbox', isAuthenticated, [
  body('dropboxUrl').notEmpty().withMessage('Dropbox URL is required')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, error: errors.array()[0].msg });
    }
    const { dropboxUrl } = req.body;
    const folderId = normalizeFolderId(req.body.folderId);
    if (folderId) {
      const folder = await MediaFolder.findById(folderId, req.session.userId);
      if (!folder) {
        return res.status(404).json({ success: false, error: 'Folder not found' });
      }
    }
    if (!dropboxUrl.includes('dropbox.com')) {
      return res.status(400).json({
        success: false,
        error: 'Invalid Dropbox URL format'
      });
    }
    const jobId = uuidv4();
    processDropboxImport(jobId, dropboxUrl, req.session.userId, folderId)
      .catch(err => console.error('Dropbox import failed:', err));
    return res.json({
      success: true,
      message: 'Video import started',
      jobId: jobId
    });
  } catch (error) {
    console.error('Error importing from Dropbox:', error);
    res.status(500).json({ success: false, error: 'Failed to import video' });
  }
});

async function processDropboxImport(jobId, dropboxUrl, userId, folderId = null) {
  const { downloadFile } = require('./utils/dropboxService');
  const { getVideoInfo, generateThumbnail } = require('./utils/videoProcessor');
  const ffmpeg = require('fluent-ffmpeg');

  importJobs[jobId] = {
    status: 'downloading',
    progress: 0,
    message: 'Starting download...'
  };

  try {
    const result = await downloadFile(dropboxUrl, (progress) => {
      importJobs[jobId] = {
        status: 'downloading',
        progress: progress.progress,
        message: `Downloading ${progress.filename}: ${progress.progress}%`
      };
    });

    const fs = require('fs');
    const stats = fs.statSync(result.localFilePath);
    const user = await require('./models/User').findById(userId);
    if (user && user.disk_limit > 0) {
      const currentUsage = await require('./models/User').getDiskUsage(userId);
      if (currentUsage + stats.size > user.disk_limit) {
        fs.unlinkSync(result.localFilePath);
        importJobs[jobId] = {
          status: 'failed',
          progress: 0,
          message: 'Disk limit exceeded. Please delete some files or contact admin.'
        };
        setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
        return;
      }
    }

    importJobs[jobId] = {
      status: 'processing',
      progress: 100,
      message: 'Processing video...'
    };

    const effectivePkg = (user && user.role === 'admin') ? 'admin' : ((user && user.package_name) || 'tester');
    const videoInfo = await getVideoInfo(result.localFilePath);

    if (videoInfo.rawMetadata) {
      const specCheck = validateVideoSpecs(videoInfo.rawMetadata, effectivePkg);
      if (!specCheck.valid) {
        if (fs.existsSync(result.localFilePath)) fs.unlinkSync(result.localFilePath);
        try {
          const Notification = require('./models/Notification');
          await Notification.create({
            user_id: userId,
            type: 'warning',
            title: 'Import Dropbox Ditolak (Spesifikasi Melebihi Paket)',
            message: `Video "${path.basename(result.filename)}" ditolak: ${specCheck.error}`
          });
        } catch (nErr) {}
        importJobs[jobId] = {
          status: 'failed',
          progress: 0,
          message: specCheck.error
        };
        setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
        return;
      }
    }

    const thumbnailBaseName = path.basename(result.filename, path.extname(result.filename));
    const thumbnailName = thumbnailBaseName + '.jpg';
    let thumbnailRelativePath = null;
    try {
      const thumb = await generateThumbnail(result.localFilePath, thumbnailName);
      if (thumb) {
        thumbnailRelativePath = `/uploads/thumbnails/${thumbnailName}`;
      }
    } catch (thumbError) {
      console.log('Thumbnail generation skipped (non-fatal):', thumbError.message);
    }

    let format = path.extname(result.filename).toLowerCase().replace('.', '') || 'mp4';
    let resolution = (videoInfo.width && videoInfo.height) ? `${videoInfo.width}x${videoInfo.height}` : '';

    const videoData = {
      title: path.basename(result.filename, path.extname(result.filename)),
      filepath: `/uploads/videos/${result.filename}`,
      thumbnail_path: thumbnailRelativePath,
      file_size: result.fileSize,
      duration: videoInfo.duration || 0,
      format: format,
      resolution: resolution,
      bitrate: videoInfo.bitrate ? Math.round(videoInfo.bitrate / 1000) : null,
      fps: videoInfo.fps || null,
      user_id: userId,
      folder_id: folderId
    };

    const video = await Video.create(videoData);

    importJobs[jobId] = {
      status: 'complete',
      progress: 100,
      message: 'Video imported successfully',
      videoId: video.id
    };
    setTimeout(() => {
      delete importJobs[jobId];
    }, 5 * 60 * 1000);
  } catch (error) {
    console.error('Error processing Dropbox import:', error);
    let errorMessage = error.message || 'Failed to import video';
    if (error.message && error.message.startsWith('VIDEO_SPEC_REJECTED:')) {
      errorMessage = error.message.replace('VIDEO_SPEC_REJECTED: ', '');
      const fs = require('fs');
      const tempPath = `/uploads/videos/${jobId}`; 
    }
    importJobs[jobId] = {
      status: 'failed',
      progress: 0,
      message: errorMessage
    };
    setTimeout(() => {
      delete importJobs[jobId];
    }, 5 * 60 * 1000);
  }
}

app.post('/api/videos/import-mega', isAuthenticated, [
  body('megaUrl').notEmpty().withMessage('MEGA URL is required')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, error: errors.array()[0].msg });
    }
    const { megaUrl } = req.body;
    const folderId = normalizeFolderId(req.body.folderId);
    if (folderId) {
      const folder = await MediaFolder.findById(folderId, req.session.userId);
      if (!folder) {
        return res.status(404).json({ success: false, error: 'Folder not found' });
      }
    }
    if (!megaUrl.includes('mega.nz') && !megaUrl.includes('mega.co.nz')) {
      return res.status(400).json({
        success: false,
        error: 'Invalid MEGA URL format'
      });
    }
    const jobId = uuidv4();
    processMegaImport(jobId, megaUrl, req.session.userId, folderId)
      .catch(err => console.error('MEGA import failed:', err));
    return res.json({
      success: true,
      message: 'Video import started',
      jobId: jobId
    });
  } catch (error) {
    console.error('Error importing from MEGA:', error);
    res.status(500).json({ success: false, error: 'Failed to import video' });
  }
});

async function processMegaImport(jobId, megaUrl, userId, folderId = null) {
  const { downloadFile } = require('./utils/megaService');
  const { getVideoInfo, generateThumbnail } = require('./utils/videoProcessor');
  const ffmpeg = require('fluent-ffmpeg');

  importJobs[jobId] = {
    status: 'downloading',
    progress: 0,
    message: 'Starting download...'
  };

  try {
    const result = await downloadFile(megaUrl, (progress) => {
      importJobs[jobId] = {
        status: 'downloading',
        progress: progress.progress,
        message: `Downloading ${progress.filename}: ${progress.progress}%`
      };
    });

    const fs = require('fs');
    const stats = fs.statSync(result.localFilePath);
    const user = await require('./models/User').findById(userId);
    if (user && user.disk_limit > 0) {
      const currentUsage = await require('./models/User').getDiskUsage(userId);
      if (currentUsage + stats.size > user.disk_limit) {
        fs.unlinkSync(result.localFilePath);
        importJobs[jobId] = {
          status: 'failed',
          progress: 0,
          message: 'Disk limit exceeded. Please delete some files or contact admin.'
        };
        setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
        return;
      }
    }

    importJobs[jobId] = {
      status: 'processing',
      progress: 100,
      message: 'Processing video...'
    };

    const effectivePkg = (user && user.role === 'admin') ? 'admin' : ((user && user.package_name) || 'tester');
    const videoInfo = await getVideoInfo(result.localFilePath);

    if (videoInfo.rawMetadata) {
      const specCheck = validateVideoSpecs(videoInfo.rawMetadata, effectivePkg);
      if (!specCheck.valid) {
        if (fs.existsSync(result.localFilePath)) fs.unlinkSync(result.localFilePath);
        try {
          const Notification = require('./models/Notification');
          await Notification.create({
            user_id: userId,
            type: 'warning',
            title: 'Import MEGA Ditolak (Spesifikasi Melebihi Paket)',
            message: `Video "${path.basename(result.filename)}" ditolak: ${specCheck.error}`
          });
        } catch (nErr) {}
        importJobs[jobId] = {
          status: 'failed',
          progress: 0,
          message: specCheck.error
        };
        setTimeout(() => { delete importJobs[jobId]; }, 5 * 60 * 1000);
        return;
      }
    }

    const thumbnailBaseName = path.basename(result.filename, path.extname(result.filename));
    const thumbnailName = thumbnailBaseName + '.jpg';
    let thumbnailRelativePath = null;
    try {
      const thumb = await generateThumbnail(result.localFilePath, thumbnailName);
      if (thumb) {
        thumbnailRelativePath = `/uploads/thumbnails/${thumbnailName}`;
      }
    } catch (thumbError) {
      console.log('Thumbnail generation skipped (non-fatal):', thumbError.message);
    }

    let format = path.extname(result.filename).toLowerCase().replace('.', '') || 'mp4';
    let resolution = (videoInfo.width && videoInfo.height) ? `${videoInfo.width}x${videoInfo.height}` : '';

    const videoData = {
      title: path.basename(result.filename, path.extname(result.filename)),
      filepath: `/uploads/videos/${result.filename}`,
      thumbnail_path: thumbnailRelativePath,
      file_size: result.fileSize,
      duration: videoInfo.duration || 0,
      format: format,
      resolution: resolution,
      bitrate: videoInfo.bitrate ? Math.round(videoInfo.bitrate / 1000) : null,
      fps: videoInfo.fps || null,
      user_id: userId,
      folder_id: folderId
    };

    const video = await Video.create(videoData);

    importJobs[jobId] = {
      status: 'complete',
      progress: 100,
      message: 'Video imported successfully',
      videoId: video.id
    };
    setTimeout(() => {
      delete importJobs[jobId];
    }, 5 * 60 * 1000);
  } catch (error) {
    console.error('Error processing MEGA import:', error);
    let errorMessage = error.message || 'Failed to import video';
    if (error.message && error.message.startsWith('VIDEO_SPEC_REJECTED:')) {
      errorMessage = error.message.replace('VIDEO_SPEC_REJECTED: ', '');
      const fs = require('fs');
      const tempPath = `/uploads/videos/${jobId}`; 
    }
    importJobs[jobId] = {
      status: 'failed',
      progress: 0,
      message: errorMessage
    };
    setTimeout(() => {
      delete importJobs[jobId];
    }, 5 * 60 * 1000);
  }
}

app.get('/api/stream/videos', isAuthenticated, async (req, res) => {
  try {
    const allVideos = await Video.findAll(req.session.userId);
    const videos = allVideos.filter(video => {
      const filepath = (video.filepath || '').toLowerCase();
      if (filepath.includes('/audio/')) return false;
      if (filepath.endsWith('.m4a') || filepath.endsWith('.aac') || filepath.endsWith('.mp3')) return false;
      return true;
    });
    const formattedVideos = videos.map(video => {
      const duration = video.duration ? Math.floor(video.duration) : 0;
      const minutes = Math.floor(duration / 60);
      const seconds = Math.floor(duration % 60);
      const formattedDuration = `${minutes}:${seconds.toString().padStart(2, '0')}`;
      return {
        id: video.id,
        name: video.title,
        thumbnail: video.thumbnail_path,
        resolution: video.resolution || '1280x720',
        duration: formattedDuration,
        url: `/stream/${video.id}`,
        type: 'video'
      };
    });
    res.json(formattedVideos);
  } catch (error) {
    console.error('Error fetching videos for stream:', error);
    res.status(500).json({ error: 'Failed to load videos' });
  }
});

app.get('/api/stream/content', isAuthenticated, async (req, res) => {
  try {
    const allVideos = await Video.findAll(req.session.userId);
    const videos = allVideos.filter(video => {
      const filepath = (video.filepath || '').toLowerCase();
      if (filepath.includes('/audio/')) return false;
      if (filepath.endsWith('.m4a') || filepath.endsWith('.aac') || filepath.endsWith('.mp3')) return false;
      return true;
    });
    const formattedVideos = videos.map(video => {
      const duration = video.duration ? Math.floor(video.duration) : 0;
      const minutes = Math.floor(duration / 60);
      const seconds = Math.floor(duration % 60);
      const formattedDuration = `${minutes}:${seconds.toString().padStart(2, '0')}`;
      return {
        id: video.id,
        name: video.title,
        thumbnail: video.thumbnail_path,
        resolution: video.resolution || '1280x720',
        duration: formattedDuration,
        url: `/stream/${video.id}`,
        type: 'video'
      };
    });

    const playlists = await Playlist.findAll(req.session.userId);
    const formattedPlaylists = playlists.map(playlist => {
      return {
        id: playlist.id,
        name: playlist.name,
        thumbnail: '/images/playlist-thumbnail.svg',
        resolution: 'Playlist',
        duration: `${playlist.video_count || 0} videos`,
        videoCount: playlist.video_count || 0,
        audioCount: playlist.audio_count || 0,
        url: `/playlist/${playlist.id}`,
        type: 'playlist',
        description: playlist.description,
        is_shuffle: playlist.is_shuffle
      };
    });

    const allContent = [...formattedPlaylists, ...formattedVideos];

    res.json(allContent);
  } catch (error) {
    console.error('Error fetching content for stream:', error);
    res.status(500).json({ error: 'Failed to load content' });
  }
});

app.get('/api/streams/export-bulk', isAuthenticated, async (req, res) => {
  try {
    const ids = req.query.ids ? req.query.ids.split(',') : [];
    if (ids.length === 0) return res.status(400).json({ error: 'No IDs provided' });
    
    const results = [];
    for (const id of ids) {
      const stream = await Stream.findById(id);
      if (stream && stream.user_id === req.session.userId) {
        results.push(stream);
      }
    }
    
    const exportData = {
      version: '1.0',
      type: 'stream_bulk_export',
      data: results
    };
    
    res.setHeader('Content-disposition', 'attachment; filename=bulk-streams-export.json');
    res.setHeader('Content-type', 'application/json');
    res.send(JSON.stringify(exportData, null, 2));
  } catch (error) {
    res.status(500).json({ error: 'Bulk export failed' });
  }
});

app.get('/api/streams/:id/export', isAuthenticated, async (req, res) => {
  try {
    const stream = await Stream.findById(req.params.id);
    if (!stream || stream.user_id !== req.session.userId) {
      return res.status(404).json({ success: false, error: 'Stream not found' });
    }
    
    const exportData = {
      version: '1.0',
      type: 'stream_export',
      data: {
        title: stream.title,
        platform: stream.platform,
        rtmp_url: stream.rtmp_url,
        stream_key: stream.stream_key,
        video_id: stream.video_id,
        video_title: stream.video_title,
        bitrate: stream.bitrate,
        fps: stream.fps,
        resolution: stream.resolution,
        orientation: stream.orientation,
        use_advanced_settings: stream.use_advanced_settings,
        loop_video: stream.loop_video,
        schedule_time: stream.schedule_time,
        end_time: stream.end_time,
        stream_mode: stream.stream_mode,
        youtube_broadcast_id: stream.youtube_broadcast_id,
        youtube_privacy: stream.youtube_privacy,
        youtube_category: stream.youtube_category,
        youtube_tags: stream.youtube_tags,
        youtube_description: stream.youtube_description,
        youtube_monetization: stream.youtube_monetization,
        youtube_altered_content: stream.youtube_altered_content,
        youtube_made_for_kids: stream.youtube_made_for_kids
      }
    };
    
    const filename = `stream-${stream.title.replace(/[^a-z0-9]/gi, '_').toLowerCase()}.json`;
    res.setHeader('Content-disposition', `attachment; filename=${filename}`);
    res.setHeader('Content-type', 'application/json');
    res.send(JSON.stringify(exportData, null, 2));
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ success: false, error: 'Failed to export stream' });
  }
});

app.post('/api/streams/import', isAuthenticated, uploadBackup.single('backup'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No export file provided' });
    }
    
    const fs = require('fs-extra');
    const content = await fs.readFile(req.file.path, 'utf8');
    await fs.remove(req.file.path);
    
    const importData = JSON.parse(content);
    let streamsToImport = [];

    if (importData.type === 'stream_bulk_export') {
      streamsToImport = importData.data || [];
    } else if (importData.type === 'stream_export') {
      streamsToImport = [importData.data];
    } else if (importData.type === 'rotation_export' || importData.type === 'rotation_bulk_export') {
      // Convert rotation items to stream objects
      const rotations = importData.type === 'rotation_bulk_export' ? (importData.data || []) : [importData.data];
      const allVideos = await Video.findAll(req.session.userId);
      for (const rot of rotations) {
        if (rot && Array.isArray(rot.items)) {
          for (const item of rot.items) {
            const matchedVid = allVideos.find(v => v.title === item.video_title);
            streamsToImport.push({
              title: item.title,
              platform: 'youtube',
              rtmp_url: '',
              stream_key: '',
              video_id: matchedVid ? matchedVid.id : (allVideos[0]?.id || ''),
              bitrate: 2500,
              fps: 30,
              resolution: '1080p',
              orientation: 'horizontal',
              use_advanced_settings: 0,
              loop_video: 1,
              schedule_time: rot.start_time || null,
              end_time: rot.end_time || null,
              stream_mode: 'manual',
              youtube_privacy: item.privacy || 'unlisted',
              youtube_category: item.category || '22',
              youtube_tags: item.tags || '',
              youtube_description: item.description || '',
              youtube_monetization: item.youtube_monetization || 0,
              youtube_altered_content: item.youtube_altered_content || 0,
              youtube_made_for_kids: item.youtube_made_for_kids || 0
            });
          }
        }
      }
    } else {
      return res.status(400).json({ success: false, error: 'Invalid export file format' });
    }

    if (!streamsToImport || streamsToImport.length === 0) {
      return res.status(400).json({ success: false, error: 'No stream data found in file' });
    }
    
    for (const streamData of streamsToImport) {
      await Stream.create({
        user_id: req.session.userId,
        title: cleanTitle(streamData.title),
        platform: streamData.platform || 'youtube',
        rtmp_url: streamData.rtmp_url || '',
        stream_key: streamData.stream_key || '',
        video_id: streamData.video_id,
        bitrate: streamData.bitrate || 2500,
        fps: streamData.fps || 30,
        resolution: streamData.resolution || '1080p',
        orientation: streamData.orientation || 'horizontal',
        use_advanced_settings: streamData.use_advanced_settings || 0,
        loop_video: streamData.loop_video || 1,
        schedule_time: streamData.schedule_time,
        end_time: streamData.end_time,
        status: 'offline',
        stream_mode: streamData.stream_mode || 'manual',
        youtube_channel_id: null,
        youtube_privacy: streamData.youtube_privacy || 'unlisted',
        youtube_category: streamData.youtube_category || '22',
        youtube_tags: streamData.youtube_tags || '',
        youtube_description: streamData.youtube_description || '',
        youtube_monetization: streamData.youtube_monetization || 0,
        youtube_altered_content: streamData.youtube_altered_content || 0,
        youtube_made_for_kids: streamData.youtube_made_for_kids || 0
      });
    }
    
    res.json({ success: true, message: `${streamsToImport.length} stream(s) imported successfully` });
  } catch (error) {
    console.error('Stream Import Error:', error);
    res.status(500).json({ success: false, error: 'Failed to import stream: ' + error.message });
  }
});

app.get('/api/streams', isAuthenticated, async (req, res) => {
  try {
    const filter = req.query.filter;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const search = req.query.search || '';
    if (req.query.page || req.query.limit) {
      const result = await Stream.findAllPaginated(req.session.userId, {
        page,
        limit,
        filter,
        search,
        onlyManual: true
      });
      res.json({ success: true, ...result });
    } else {
      const streams = await Stream.findAll(req.session.userId, filter, true);
      res.json({ success: true, streams });
    }
  } catch (error) {
    console.error('Error fetching streams:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch streams' });
  }
});
app.post('/api/streams', isAuthenticated, [
  body('streamTitle').trim().isLength({ min: 1 }).withMessage('Title is required'),
  body('rtmpUrl').trim().isLength({ min: 1 }).withMessage('RTMP URL is required'),
  body('streamKey').trim().isLength({ min: 1 }).withMessage('Stream key is required')
], async (req, res) => {
  try {
    console.log('Session userId for stream creation:', req.session.userId);
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, error: errors.array()[0].msg });
    }
    let platform = 'Custom';
    let platform_icon = 'ti-broadcast';
    if (req.body.rtmpUrl.includes('youtube.com')) {
      platform = 'YouTube';
      platform_icon = 'ti-brand-youtube';
    } else if (req.body.rtmpUrl.includes('facebook.com')) {
      platform = 'Facebook';
      platform_icon = 'ti-brand-facebook';
    } else if (req.body.rtmpUrl.includes('twitch.tv')) {
      platform = 'Twitch';
      platform_icon = 'ti-brand-twitch';
    } else if (req.body.rtmpUrl.includes('tiktok.com')) {
      platform = 'TikTok';
      platform_icon = 'ti-brand-tiktok';
    } else if (req.body.rtmpUrl.includes('instagram.com')) {
      platform = 'Instagram';
      platform_icon = 'ti-brand-instagram';
    } else if (req.body.rtmpUrl.includes('shopee.io')) {
      platform = 'Shopee Live';
      platform_icon = 'ti-brand-shopee';
    } else if (req.body.rtmpUrl.includes('restream.io')) {
      platform = 'Restream.io';
      platform_icon = 'ti-live-photo';
    }
    const streamData = {
      title: req.body.streamTitle,
      video_id: req.body.videoId || null,
      rtmp_url: req.body.rtmpUrl,
      stream_key: req.body.streamKey,
      platform,
      platform_icon,
      bitrate: parseInt(req.body.bitrate) || 2500,
      resolution: req.body.resolution || '1280x720',
      fps: parseInt(req.body.fps) || 30,
      orientation: req.body.orientation || 'horizontal',
      loop_video: req.body.loopVideo === 'true' || req.body.loopVideo === true,
      auto_extend: req.body.autoExtend === 'true' || req.body.autoExtend === true,
      auto_extend_min_viewers: parseInt(req.body.autoExtendMinViewers) || 10,
      auto_extend_duration: parseInt(req.body.autoExtendDuration) || 60,
      auto_extend_max: parseInt(req.body.autoExtendMax) || 0,
      auto_redirect: req.body.autoRedirect === 'true' || req.body.autoRedirect === true,
      auto_redirect_min_viewers: parseInt(req.body.autoRedirectMinViewers) || 10,
      auto_redirect_target_stream_id: req.body.autoRedirectTargetStreamId || null,
      use_advanced_settings: false,
      user_id: req.session.userId
    };
    const clientTzOffset = req.body.timezoneOffset !== undefined ? Number(req.body.timezoneOffset) : null;

    if (req.body.scheduleStartTime) {
      const scheduleStartDate = parseUniversalScheduleDate(req.body.scheduleStartTime, clientTzOffset);
      if (scheduleStartDate) {
        streamData.schedule_time = scheduleStartDate.toISOString();
        streamData.status = 'scheduled';

        if (req.body.scheduleEndTime) {
          const scheduleEndDate = parseUniversalScheduleDate(req.body.scheduleEndTime, clientTzOffset);
          if (scheduleEndDate) {
            if (scheduleEndDate <= scheduleStartDate) {
              return res.status(400).json({
                success: false,
                error: 'End time must be after start time'
              });
            }

            streamData.end_time = scheduleEndDate.toISOString();
            const durationMs = scheduleEndDate - scheduleStartDate;
            const durationMinutes = Math.round(durationMs / (1000 * 60));
            streamData.duration = durationMinutes > 0 ? durationMinutes : null;
          }
        }
      }
    } else if (req.body.scheduleEndTime) {
      const scheduleEndDate = parseUniversalScheduleDate(req.body.scheduleEndTime, clientTzOffset);
      if (scheduleEndDate) {
        streamData.end_time = scheduleEndDate.toISOString();
      }
    }

    if (!streamData.status) {
      streamData.status = 'offline';
    }
    // STREAMCOPY-ONLY: reject anything above package instead of re-encoding.
    try {
      const pkgUser = await User.findById(req.session.userId);
      const pkg = (pkgUser && pkgUser.package_name) || 'tester';
      const settingsCheck = checkStreamSettingsAgainstPackage(
        { resolution: streamData.resolution, bitrate: streamData.bitrate, fps: streamData.fps }, pkg);
      if (!settingsCheck.valid) {
        return res.status(400).json({ success: false, error: settingsCheck.error });
      }
      if (streamData.video_id) {
        const sourceCheck = await checkVideoSourceAgainstPackage(streamData.video_id, pkg);
        if (!sourceCheck.valid) {
          return res.status(400).json({ success: false, error: sourceCheck.error });
        }
      }
    } catch (vErr) {
      console.error('Stream package validation error:', vErr.message);
    }
    const stream = await Stream.create(streamData);
    res.json({ success: true, stream });
  } catch (error) {
    console.error('Error creating stream:', error);
    res.status(500).json({ success: false, error: 'Failed to create stream' });
  }
});

app.post('/api/streams/youtube', isAuthenticated, uploadThumbnail.single('thumbnail'), async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (user.expired_at) {
      const expDate = new Date(user.expired_at);
      const now = new Date();
      if (expDate < now) {
        return res.status(403).json({ success: false, error: 'Masa aktif paket Anda telah habis. Silakan perpanjang untuk membuat stream baru.' });
      }
    }
    const YoutubeChannel = require('./models/YoutubeChannel');

    if (!user.youtube_client_id || !user.youtube_client_secret) {
      return res.status(400).json({
        success: false,
        error: 'YouTube API credentials not configured.'
      });
    }
    const { videoId, title, description, privacy, category, tags, loopVideo, scheduleStartTime, scheduleEndTime, repeat, ytChannelId, ytMonetization, ytAlteredContent, ytMadeForKids, autoExtend, autoExtendMinViewers, autoExtendDuration, autoExtendMax, autoRedirect, autoRedirectMinViewers, autoRedirectTargetStreamId } = req.body;

    let selectedChannel;
    if (ytChannelId) {
      selectedChannel = await YoutubeChannel.findById(ytChannelId);
      if (!selectedChannel || selectedChannel.user_id !== req.session.userId) {
        console.warn(`[YouTube Mapping] User ${req.session.userId} attempted to use invalid channel ${ytChannelId}`);
        return res.status(400).json({ success: false, error: 'Invalid channel selected' });
      }
    } else {
      console.warn(`[YouTube Mapping] No channel specified for new stream creation attempt by user ${req.session.userId}`);
      return res.status(400).json({ success: false, error: 'YouTube channel must be selected' });
    }

    if (!selectedChannel || !selectedChannel.access_token || !selectedChannel.refresh_token) {
      return res.status(400).json({
        success: false,
        error: 'YouTube account not connected. Please connect your YouTube account in Settings.'
      });
    }

    if (!videoId) {
      return res.status(400).json({ success: false, error: 'Video is required' });
    }

    if (!title) {
      return res.status(400).json({ success: false, error: 'Stream title is required' });
    }

    // STREAMCOPY-ONLY: reject above-package video source instead of re-encoding.
    try {
      const pkg = (user && user.package_name) || 'tester';
      const sourceCheck = await checkVideoSourceAgainstPackage(videoId, pkg);
      if (!sourceCheck.valid) {
        return res.status(400).json({ success: false, error: sourceCheck.error });
      }
    } catch (vErr) {
      console.error('YouTube stream package validation error:', vErr.message);
    }

    let localThumbnailPath = null;
    if (req.file) {
      try {
        const originalFilename = req.file.filename;
        const thumbFilename = `thumb-${path.parse(originalFilename).name}.jpg`;
        await generateImageThumbnail(req.file.path, thumbFilename);
        localThumbnailPath = `/uploads/thumbnails/${thumbFilename}`;
      } catch (thumbError) {
        console.log('Note: Could not process thumbnail:', thumbError.message);
      }
    }

    const streamData = {
      title: title,
      video_id: videoId,
      rtmp_url: '',
      stream_key: '',
      platform: 'YouTube',
      platform_icon: 'ti-brand-youtube',
      bitrate: 4000,
      resolution: '1920x1080',
      fps: 30,
      orientation: 'horizontal',
      loop_video: loopVideo === 'true' || loopVideo === true,
      use_advanced_settings: false,
      user_id: req.session.userId,
      youtube_broadcast_id: null,
      youtube_stream_id: null,
      youtube_description: description || '',
      youtube_privacy: privacy || 'unlisted',
      youtube_category: category || '22',
      youtube_tags: tags || '',
      youtube_thumbnail: localThumbnailPath,
      youtube_channel_id: selectedChannel.id,
      is_youtube_api: true,
      youtube_monetization: ytMonetization === 'true' || ytMonetization === true,
      youtube_altered_content: ytAlteredContent === 'true' || ytAlteredContent === true,
      youtube_made_for_kids: ytMadeForKids === 'true' || ytMadeForKids === true,
      auto_extend: autoExtend === 'true' || autoExtend === true,
      auto_extend_min_viewers: parseInt(autoExtendMinViewers) || 10,
      auto_extend_duration: parseInt(autoExtendDuration) || 60,
      auto_extend_max: parseInt(autoExtendMax) || 0,
      auto_redirect: autoRedirect === 'true' || autoRedirect === true,
      auto_redirect_min_viewers: parseInt(autoRedirectMinViewers) || 10,
      auto_redirect_target_stream_id: autoRedirectTargetStreamId || null
    };

    const clientTzOffset = req.body.timezoneOffset !== undefined ? Number(req.body.timezoneOffset) : null;
    if (scheduleStartTime) {
      const scheduleDate = parseUniversalScheduleDate(scheduleStartTime, clientTzOffset);
      if (scheduleDate) {
        streamData.schedule_time = scheduleDate.toISOString();
        streamData.status = 'scheduled';
        if (scheduleEndTime) {
          const endDate = parseUniversalScheduleDate(scheduleEndTime, clientTzOffset);
          if (endDate) {
            if (endDate <= scheduleDate) {
              return res.status(400).json({ success: false, error: 'End time must be after start time' });
            }
            streamData.end_time = endDate.toISOString();
            const durationMs = endDate - scheduleDate;
            const durationMinutes = Math.round(durationMs / (1000 * 60));
            streamData.duration = durationMinutes > 0 ? durationMinutes : null;
          }
        }
      } else {
        streamData.status = 'offline';
      }
    } else {
      streamData.status = 'offline';
      if (scheduleEndTime) {
        const endDate = parseUniversalScheduleDate(scheduleEndTime, clientTzOffset);
        if (endDate) {
          streamData.end_time = endDate.toISOString();
        }
      }
    }

    const stream = await Stream.create(streamData);

    res.json({
      success: true,
      stream,
      message: 'Stream created. YouTube broadcast will be created when stream starts.'
    });
  } catch (error) {
    console.error('Error creating YouTube stream:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to create YouTube stream'
    });
  }
});

app.get('/api/streams/:id', isAuthenticated, async (req, res) => {
  try {
    const stream = await Stream.getStreamWithVideo(req.params.id);
    if (!stream) {
      return res.status(404).json({ success: false, error: 'Stream not found' });
    }
    if (stream.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized to access this stream' });
    }

    if (stream.youtube_broadcast_id) {
      try {
        const user = await User.findById(req.session.userId);
        if (user.youtube_client_id && user.youtube_client_secret) {
          const YoutubeChannel = require('./models/YoutubeChannel');
          let selectedChannel = stream.youtube_channel_id ? await YoutubeChannel.findById(stream.youtube_channel_id) : null;
          let accessToken = selectedChannel && selectedChannel.access_token ? decrypt(selectedChannel.access_token) : (user.youtube_access_token ? decrypt(user.youtube_access_token) : null);
          let refreshToken = selectedChannel && selectedChannel.refresh_token ? decrypt(selectedChannel.refresh_token) : (user.youtube_refresh_token ? decrypt(user.youtube_refresh_token) : null);

          if (accessToken && refreshToken) {
            const clientSecret = decrypt(user.youtube_client_secret);
            const protocol = getPublicProtocol(req);
            const host = req.headers['x-forwarded-host'] || req.get('host');
            const redirectUri = `${protocol}://${host}/auth/youtube/callback`;

            const oauth2Client = getYouTubeOAuth2Client(user.youtube_client_id, clientSecret, redirectUri);
            oauth2Client.setCredentials({
              access_token: accessToken,
              refresh_token: refreshToken
            });

            const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

            const videoResponse = await youtube.videos.list({
              part: 'snippet',
              id: stream.youtube_broadcast_id
            });

            if (videoResponse.data.items && videoResponse.data.items.length > 0) {
              const thumbnails = videoResponse.data.items[0].snippet.thumbnails;
              stream.youtube_thumbnail = thumbnails.maxres?.url || thumbnails.high?.url || thumbnails.medium?.url || thumbnails.default?.url;
            }
          }
        }
      } catch (ytError) {
        console.log('Note: Could not fetch YouTube thumbnail:', ytError.message);
      }
    }

    res.json({ success: true, stream });
  } catch (error) {
    console.error('Error fetching stream:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch stream' });
  }
});

app.get('/api/streams/:id/viewers', isAuthenticated, async (req, res) => {
  try {
    const stream = await Stream.findById(req.params.id);
    if (!stream) {
      return res.status(404).json({ success: false, error: 'Stream not found' });
    }
    if (stream.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Unauthorized' });
    }

    const { getLiveViewerCount } = require('./services/youtubeService');
    const viewers = await getLiveViewerCount(stream);
    res.json({ success: true, viewers, status: stream.status });
  } catch (error) {
    console.error('Error fetching stream viewers:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.put('/api/streams/:id', isAuthenticated, uploadThumbnail.single('thumbnail'), async (req, res) => {
  try {
    const stream = await Stream.findById(req.params.id);
    if (!stream) {
      return res.status(404).json({ success: false, error: 'Stream not found' });
    }
    if (stream.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized to update this stream' });
    }
    const updateData = {};

    const clientTzOffset = req.body.timezoneOffset !== undefined ? Number(req.body.timezoneOffset) : null;

    if (req.body.streamMode === 'youtube') {
      if (req.body.title) updateData.title = cleanTitle(req.body.title);
      if (req.body.videoId) updateData.video_id = req.body.videoId;
      if (req.body.description !== undefined) updateData.youtube_description = req.body.description;
      if (req.body.privacy) updateData.youtube_privacy = req.body.privacy;
      if (req.body.category) updateData.youtube_category = req.body.category;
      if (req.body.tags !== undefined) updateData.youtube_tags = req.body.tags;
      if (req.body.loopVideo !== undefined) {
        updateData.loop_video = req.body.loopVideo === 'true' || req.body.loopVideo === true;
      }
      if ('autoExtend' in req.body) updateData.auto_extend = req.body.autoExtend === 'true' || req.body.autoExtend === true || req.body.autoExtend === 1;
      if ('autoExtendMinViewers' in req.body) updateData.auto_extend_min_viewers = parseInt(req.body.autoExtendMinViewers) || 10;
      if ('autoExtendDuration' in req.body) updateData.auto_extend_duration = parseInt(req.body.autoExtendDuration) || 60;
      if ('autoExtendMax' in req.body) updateData.auto_extend_max = parseInt(req.body.autoExtendMax) || 0;
      if ('autoRedirect' in req.body) updateData.auto_redirect = req.body.autoRedirect === 'true' || req.body.autoRedirect === true || req.body.autoRedirect === 1;
      if ('autoRedirectMinViewers' in req.body) updateData.auto_redirect_min_viewers = parseInt(req.body.autoRedirectMinViewers) || 10;
      if (req.body.ytMonetization !== undefined) {
        updateData.youtube_monetization = req.body.ytMonetization === 'true' || req.body.ytMonetization === true;
      }
      if (req.body.ytAlteredContent !== undefined) {
        updateData.youtube_altered_content = req.body.ytAlteredContent === 'true' || req.body.ytAlteredContent === true;
      }
      if (req.body.ytMadeForKids !== undefined) {
        updateData.youtube_made_for_kids = req.body.ytMadeForKids === 'true' || req.body.ytMadeForKids === true;
      }

      if (req.body.scheduleStartTime) {
        const scheduleStartDate = parseUniversalScheduleDate(req.body.scheduleStartTime, clientTzOffset);
        if (scheduleStartDate) {
          updateData.schedule_time = scheduleStartDate.toISOString();
          updateData.status = 'scheduled';

          if (req.body.scheduleEndTime) {
            const scheduleEndDate = parseUniversalScheduleDate(req.body.scheduleEndTime, clientTzOffset);
            if (scheduleEndDate) {
              if (scheduleEndDate <= scheduleStartDate) {
                return res.status(400).json({ success: false, error: 'End time must be after start time' });
              }
              updateData.end_time = scheduleEndDate.toISOString();
              const durationMs = scheduleEndDate - scheduleStartDate;
              const durationMinutes = Math.round(durationMs / (1000 * 60));
              updateData.duration = durationMinutes > 0 ? durationMinutes : null;
            }
          } else if ('scheduleEndTime' in req.body && !req.body.scheduleEndTime) {
            updateData.end_time = null;
            updateData.duration = null;
          }
        }
      } else if ('scheduleStartTime' in req.body && !req.body.scheduleStartTime) {
        updateData.schedule_time = null;
        updateData.status = 'offline';
        if ('scheduleEndTime' in req.body && !req.body.scheduleEndTime) {
          updateData.end_time = null;
          updateData.duration = null;
        } else if (req.body.scheduleEndTime) {
          const scheduleEndDate = parseUniversalScheduleDate(req.body.scheduleEndTime, clientTzOffset);
          updateData.end_time = scheduleEndDate ? scheduleEndDate.toISOString() : null;
        }
      }

      if (req.file) {
        try {
          const originalFilename = req.file.filename;
          const thumbFilename = `thumb-${path.parse(originalFilename).name}.jpg`;
          await generateImageThumbnail(req.file.path, thumbFilename);
          updateData.youtube_thumbnail = `/uploads/thumbnails/${thumbFilename}`;
        } catch (thumbError) {
          console.log('Note: Could not process thumbnail:', thumbError.message);
        }
      }

      if (stream.youtube_broadcast_id) {
        try {
          const user = await User.findById(req.session.userId);
          if (user.youtube_client_id && user.youtube_client_secret) {
            const YoutubeChannel = require('./models/YoutubeChannel');
            let selectedChannel = await YoutubeChannel.findById(stream.youtube_channel_id);
            if (!selectedChannel || selectedChannel.user_id !== req.session.userId) {
              console.error(`[YouTube Mapping Error] Channel mapping broken for stream ${stream.id}. Associated ID: ${stream.youtube_channel_id}. Expected User: ${req.session.userId}`);
              // Do NOT fall back to default, as it causes content leakage between channels.
              // Instead, we throw an error in the console and let the API fail gracefully or notify the user.
              selectedChannel = null;
            }

            if (selectedChannel && selectedChannel.access_token) {
              const clientSecret = decrypt(user.youtube_client_secret);
              const accessToken = decrypt(selectedChannel.access_token);
              const refreshToken = decrypt(selectedChannel.refresh_token);

              const protocol = getPublicProtocol(req);
              const host = req.headers['x-forwarded-host'] || req.get('host');
              const redirectUri = `${protocol}://${host}/auth/youtube/callback`;

              const oauth2Client = getYouTubeOAuth2Client(user.youtube_client_id, clientSecret, redirectUri);
              oauth2Client.setCredentials({
                access_token: accessToken,
                refresh_token: refreshToken
              });

              const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

              const broadcastUpdateData = {
                id: stream.youtube_broadcast_id,
                snippet: {
                  title: req.body.title || stream.title,
                  description: req.body.description !== undefined ? req.body.description : (stream.youtube_description || ''),
                  scheduledStartTime: req.body.scheduleStartTime
                    ? new Date(req.body.scheduleStartTime).toISOString()
                    : (stream.schedule_time || new Date().toISOString())
                }
              };

              const privacyUpdateData = {
                id: stream.youtube_broadcast_id,
                status: {
                  privacyStatus: req.body.privacy || stream.youtube_privacy || 'unlisted'
                }
              };

              try {
                await youtube.liveBroadcasts.update({
                  part: 'snippet',
                  requestBody: broadcastUpdateData
                });
              } catch (snippetError) {
                console.log('Note: Could not update broadcast snippet:', snippetError.message);
              }

              try {
                await youtube.liveBroadcasts.update({
                  part: 'status',
                  requestBody: privacyUpdateData
                });
              } catch (statusError) {
                console.log('Note: Could not update broadcast status:', statusError.message);
              }

              if (req.body.ytMonetization !== undefined) {
                try {
                  const { syncBroadcastMonetization } = require('./services/youtubeService');
                  const shouldEnableMonetization = req.body.ytMonetization === 'true' || req.body.ytMonetization === true;
                  await syncBroadcastMonetization(youtube, stream.youtube_broadcast_id, shouldEnableMonetization);
                } catch (monetizationError) {
                  console.log('Note: Could not update broadcast monetization:', monetizationError.message);
                  updateData.youtube_monetization = false;
                }
              }

              const tagsArray = req.body.tags ? req.body.tags.split(',').map(t => t.trim()).filter(t => t) : [];
              if (tagsArray.length > 0 || req.body.category) {
                try {
                  await youtube.videos.update({
                    part: 'snippet,status,contentDetails',
                    requestBody: {
                      id: stream.youtube_broadcast_id,
                      snippet: {
                        title: req.body.title || stream.title,
                        description: req.body.description !== undefined ? req.body.description : (stream.youtube_description || ''),
                        categoryId: req.body.category || stream.youtube_category || '22',
                        tags: tagsArray.length > 0 ? tagsArray : undefined
                      },
                      status: {
                        selfDeclaredMadeForKids: updateData.youtube_made_for_kids !== undefined ? updateData.youtube_made_for_kids : (stream.youtube_made_for_kids === 1 || stream.youtube_made_for_kids === true)
                      },
                      contentDetails: {
                        hasAlteredContent: updateData.youtube_altered_content !== undefined ? updateData.youtube_altered_content : (stream.youtube_altered_content === 1 || stream.youtube_altered_content === true)
                      }
                    }
                  });
                } catch (videoUpdateError) {
                  console.log('Note: Could not update video metadata:', videoUpdateError.message);
                }
              }

              if (req.file && updateData.youtube_thumbnail) {
                try {
                  const thumbnailPath = path.join(__dirname, 'public', updateData.youtube_thumbnail);
                  if (fs.existsSync(thumbnailPath)) {
                    const thumbnailStream = fs.createReadStream(thumbnailPath);
                    await youtube.thumbnails.set({
                      videoId: stream.youtube_broadcast_id,
                      media: {
                        mimeType: 'image/jpeg',
                        body: thumbnailStream
                      }
                    });
                  }
                } catch (thumbError) {
                  console.log('Note: Could not upload thumbnail to YouTube:', thumbError.message);
                }
              }
            }
          }
        } catch (youtubeError) {
          console.log('Note: Could not update YouTube metadata:', youtubeError.message);
        }
      }

      await Stream.update(req.params.id, updateData, req.session.userId);
      return res.json({ success: true, message: 'Stream updated successfully' });
    }

    if (req.body.streamTitle) updateData.title = cleanTitle(req.body.streamTitle);
    if (req.body.videoId) updateData.video_id = req.body.videoId;

    if (req.body.rtmpUrl) {
      updateData.rtmp_url = req.body.rtmpUrl;

      let platform = 'Custom';
      let platform_icon = 'ti-broadcast';
      if (req.body.rtmpUrl.includes('youtube.com')) {
        platform = 'YouTube';
        platform_icon = 'ti-brand-youtube';
      } else if (req.body.rtmpUrl.includes('facebook.com')) {
        platform = 'Facebook';
        platform_icon = 'ti-brand-facebook';
      } else if (req.body.rtmpUrl.includes('twitch.tv')) {
        platform = 'Twitch';
        platform_icon = 'ti-brand-twitch';
      } else if (req.body.rtmpUrl.includes('tiktok.com')) {
        platform = 'TikTok';
        platform_icon = 'ti-brand-tiktok';
      } else if (req.body.rtmpUrl.includes('instagram.com')) {
        platform = 'Instagram';
        platform_icon = 'ti-brand-instagram';
      } else if (req.body.rtmpUrl.includes('shopee.io')) {
        platform = 'Shopee Live';
        platform_icon = 'ti-brand-shopee';
      } else if (req.body.rtmpUrl.includes('restream.io')) {
        platform = 'Restream.io';
        platform_icon = 'ti-live-photo';
      }
      updateData.platform = platform;
      updateData.platform_icon = platform_icon;
    }

    if (req.body.streamKey) updateData.stream_key = req.body.streamKey;
    if (req.body.bitrate) updateData.bitrate = parseInt(req.body.bitrate);
    if (req.body.resolution) updateData.resolution = req.body.resolution;
    if (req.body.fps) updateData.fps = parseInt(req.body.fps);
    if (req.body.orientation) updateData.orientation = req.body.orientation;
    if (req.body.loopVideo !== undefined) {
      updateData.loop_video = req.body.loopVideo === 'true' || req.body.loopVideo === true;
    }
    if ('autoExtend' in req.body) updateData.auto_extend = req.body.autoExtend === 'true' || req.body.autoExtend === true || req.body.autoExtend === 1;
    if ('autoExtendMinViewers' in req.body) updateData.auto_extend_min_viewers = parseInt(req.body.autoExtendMinViewers) || 10;
    if ('autoExtendDuration' in req.body) updateData.auto_extend_duration = parseInt(req.body.autoExtendDuration) || 60;
    if ('autoExtendMax' in req.body) updateData.auto_extend_max = parseInt(req.body.autoExtendMax) || 0;
    if ('autoRedirect' in req.body) updateData.auto_redirect = req.body.autoRedirect === 'true' || req.body.autoRedirect === true || req.body.autoRedirect === 1;
    if ('autoRedirectMinViewers' in req.body) updateData.auto_redirect_min_viewers = parseInt(req.body.autoRedirectMinViewers) || 10;
    updateData.use_advanced_settings = false;
    // STREAMCOPY-ONLY: reject above-package settings/source instead of re-encoding.
    try {
      const pkgUser = await User.findById(req.session.userId);
      const pkg = (pkgUser && pkgUser.package_name) || 'tester';
      if (updateData.resolution !== undefined || updateData.bitrate !== undefined || updateData.fps !== undefined) {
        const merged = {
          resolution: updateData.resolution !== undefined ? updateData.resolution : stream.resolution,
          bitrate: updateData.bitrate !== undefined ? updateData.bitrate : stream.bitrate,
          fps: updateData.fps !== undefined ? updateData.fps : stream.fps
        };
        const settingsCheck = checkStreamSettingsAgainstPackage(merged, pkg);
        if (!settingsCheck.valid) {
          return res.status(400).json({ success: false, error: settingsCheck.error });
        }
      }
      const vidToCheck = updateData.video_id !== undefined ? updateData.video_id : stream.video_id;
      if (vidToCheck) {
        const sourceCheck = await checkVideoSourceAgainstPackage(vidToCheck, pkg);
        if (!sourceCheck.valid) {
          return res.status(400).json({ success: false, error: sourceCheck.error });
        }
      }
    } catch (vErr) {
      console.error('Stream update package validation error:', vErr.message);
    }
    if (req.body.scheduleStartTime) {
      const scheduleStartDate = parseUniversalScheduleDate(req.body.scheduleStartTime, clientTzOffset);
      if (!scheduleStartDate) {
        return res.status(400).json({ success: false, error: 'Invalid start time' });
      }
      updateData.schedule_time = scheduleStartDate.toISOString();
      updateData.status = 'scheduled';

      if (req.body.scheduleEndTime) {
        const scheduleEndDate = parseUniversalScheduleDate(req.body.scheduleEndTime, clientTzOffset);
        if (!scheduleEndDate) {
          return res.status(400).json({ success: false, error: 'Invalid end time' });
        }

        if (scheduleEndDate <= scheduleStartDate) {
          return res.status(400).json({
            success: false,
            error: 'End time must be after start time'
          });
        }

        updateData.end_time = scheduleEndDate.toISOString();
        const durationMs = scheduleEndDate - scheduleStartDate;
        const durationMinutes = Math.round(durationMs / (1000 * 60));
        updateData.duration = durationMinutes > 0 ? durationMinutes : null;
      } else if ('scheduleEndTime' in req.body && req.body.scheduleEndTime === '') {
        updateData.end_time = null;
        updateData.duration = null;
      }
    } else if ('scheduleStartTime' in req.body && !req.body.scheduleStartTime) {
      updateData.schedule_time = null;
      updateData.status = 'offline';

      if (req.body.scheduleEndTime) {
        const scheduleEndDate = parseUniversalScheduleDate(req.body.scheduleEndTime, clientTzOffset);
        if (scheduleEndDate) updateData.end_time = scheduleEndDate.toISOString();
      } else if ('scheduleEndTime' in req.body && req.body.scheduleEndTime === '') {
        updateData.end_time = null;
        updateData.duration = null;
      }
    } else if (req.body.scheduleEndTime) {
      const scheduleEndDate = parseUniversalScheduleDate(req.body.scheduleEndTime, clientTzOffset);
      if (scheduleEndDate) updateData.end_time = scheduleEndDate.toISOString();
    } else if ('scheduleEndTime' in req.body && req.body.scheduleEndTime === '') {
      updateData.end_time = null;
      updateData.duration = null;
    }

    const updatedStream = await Stream.update(req.params.id, updateData, req.session.userId);
    res.json({ success: true, stream: updatedStream });
  } catch (error) {
    console.error('Error updating stream:', error);
    res.status(500).json({ success: false, error: 'Failed to update stream' });
  }
});

const handleStreamBulkDelete = async (req, res) => {
  console.log('--- DELETE BULK HIT ---', req.body.ids ? req.body.ids.length : 0, 'items');
  try {
    const { ids } = req.body;
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'No stream IDs provided' });
    }

    let deletedCount = 0;
    const errors = [];

    for (const id of ids) {
      try {
        const stream = await Stream.findById(id);
        if (!stream) {
          errors.push(`Stream ${id} not found`);
          continue;
        }

        if (stream.user_id !== req.session.userId) {
          errors.push(`Not authorized for stream ${id}`);
          continue;
        }

        if (stream.status === 'live' || stream.status === 'starting' || stream.status === 'restarting') {
          errors.push(`Stream ${id} is currently active and cannot be deleted`);
          continue;
        }

        if (typeof streamingService !== 'undefined' && streamingService.activeProcesses && streamingService.activeProcesses.has(id)) {
          try {
            await streamingService.stopStream(id);
          } catch (stopErr) {
            console.error(`Failed to stop active process for stream ${id}:`, stopErr.message);
          }
        }

        try {
          const { deleteYouTubeBroadcastIfUpcoming } = require('./services/youtubeService');
          await deleteYouTubeBroadcastIfUpcoming(id);
        } catch (ytDeleteErr) {
          console.warn(`[BulkDelete] Warning cleaning YouTube broadcast for ${id}:`, ytDeleteErr.message);
        }

        await Stream.delete(id, req.session.userId);
        deletedCount++;
      } catch (err) {
        console.error(`Error deleting stream ${id}:`, err);
        errors.push(`Failed to delete stream ${id}`);
      }
    }

    res.json({
      success: true,
      message: `Successfully deleted ${deletedCount} of ${ids.length} streams`,
      deletedCount,
      errors: errors.length > 0 ? errors : undefined
    });
  } catch (error) {
    console.error('Error in bulk stream delete:', error);
    res.status(500).json({ success: false, error: 'Failed to delete streams' });
  }
};

app.delete('/api/streams/delete-bulk', isAuthenticated, handleStreamBulkDelete);
app.post('/api/streams/delete-bulk', isAuthenticated, handleStreamBulkDelete);

app.delete('/api/streams/:id', isAuthenticated, async (req, res) => {
  try {
    const stream = await Stream.findById(req.params.id);
    if (!stream) {
      return res.status(404).json({ success: false, error: 'Stream not found' });
    }
    if (stream.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized to delete this stream' });
    }
    try {
      if (stream.status === 'live' || stream.status === 'starting' || stream.status === 'restarting' || stream.status === 'scheduled') {
        try { await streamingService.stopStream(req.params.id); } catch (stopErr) { console.warn(`[DeleteStream] stop warning:`, stopErr.message); }
      }
    } catch (e) {}
    try {
      const { deleteYouTubeBroadcastIfUpcoming } = require('./services/youtubeService');
      await deleteYouTubeBroadcastIfUpcoming(req.params.id);
    } catch (ytDeleteErr) {
      console.warn(`[DeleteStream] Warning cleaning YouTube broadcast for ${req.params.id}:`, ytDeleteErr.message);
    }
    await Stream.delete(req.params.id, req.session.userId);
    res.json({ success: true, message: 'Stream deleted successfully' });
  } catch (error) {
    console.error('Error deleting stream:', error);
    res.status(500).json({ success: false, error: 'Failed to delete stream' });
  }
});
app.post('/api/streams/:id/status', isAuthenticated, [
  body('status').isIn(['live', 'offline', 'scheduled']).withMessage('Invalid status')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, error: errors.array()[0].msg });
    }
    const streamId = req.params.id;
    const stream = await Stream.findById(streamId);
    if (!stream) {
      return res.status(404).json({ success: false, error: 'Stream not found' });
    }
    if (stream.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }
    const newStatus = req.body.status;
    
    if (newStatus === 'live') {
      const user = await User.findById(req.session.userId);
      if (user.expired_at) {
        const expDate = new Date(user.expired_at);
        const now = new Date();
        if (expDate < now) {
          return res.status(403).json({ success: false, error: 'Masa aktif paket Anda telah habis. Silakan perpanjang untuk memulai live streaming.' });
        }
      }
      
      if (user.user_role !== 'admin') {
        const maxStreams = user.stream_limit || 0;
        if (maxStreams > 0) {
          const limitOK = await streamingService.withUserLock(req.session.userId, async () => {
            const liveStreams = await Stream.findAll(req.session.userId, 'live');
            return liveStreams.length < maxStreams;
          });
          if (!limitOK) {
            return res.status(403).json({ 
              success: false, 
              error: `Batas live streaming tercapai. Anda hanya dapat menjalankan ${maxStreams} stream bersamaan.` 
            });
          }
        }
      }
      
      if (stream.status === 'live') {
        return res.json({
          success: false,
          error: 'Stream is already live',
          stream
        });
      }
      if (streamingService.isStreamStarting(streamId)) {
        return res.status(409).json({
          success: false,
          error: 'Stream start is already in progress'
        });
      }
      if (!stream.video_id) {
        return res.json({
          success: false,
          error: 'No video attached to this stream',
          stream
        });
      }
      const protocol = getPublicProtocol(req);
      const host = req.headers['x-forwarded-host'] || req.get('host');
      const baseUrl = `${protocol}://${host}`;
      const result = await streamingService.startStream(streamId, false, baseUrl);
      if (result.success) {
        const updatedStream = await Stream.getStreamWithVideo(streamId);
        return res.json({
          success: true,
          stream: updatedStream,
          isAdvancedMode: result.isAdvancedMode
        });
      } else {
        return res.status(500).json({
          success: false,
          error: result.error || 'Failed to start stream'
        });
      }
    } else if (newStatus === 'offline') {
      if (stream.status === 'live') {
        const result = await streamingService.stopStream(streamId);
        if (!result.success) {
          console.warn('Failed to stop FFmpeg process:', result.error);
        }
      } else if (stream.status === 'scheduled') {
        await Stream.update(streamId, {
          schedule_time: null,
          end_time: null,
          status: 'offline'
        }, req.session.userId);
      }
      const result = await Stream.updateStatus(streamId, 'offline', req.session.userId);
      if (!result.updated) {
        return res.status(404).json({
          success: false,
          error: 'Stream not found or not updated'
        });
      }
      return res.json({ success: true, stream: result });
    } else {
      const result = await Stream.updateStatus(streamId, newStatus, req.session.userId);
      if (!result.updated) {
        return res.status(404).json({
          success: false,
          error: 'Stream not found or not updated'
        });
      }
      return res.json({ success: true, stream: result });
    }
  } catch (error) {
    console.error('Error updating stream status:', error);
    res.status(500).json({ success: false, error: 'Failed to update stream status' });
  }
});
app.get('/api/streams/check-key', isAuthenticated, async (req, res) => {
  try {
    const streamKey = req.query.key;
    const excludeId = req.query.excludeId || null;
    if (!streamKey) {
      return res.status(400).json({
        success: false,
        error: 'Stream key is required'
      });
    }
    const isInUse = await Stream.isStreamKeyInUse(streamKey, req.session.userId, excludeId);
    res.json({
      success: true,
      isInUse: isInUse,
      message: isInUse ? 'Stream key is already in use' : 'Stream key is available'
    });
  } catch (error) {
    console.error('Error checking stream key:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to check stream key'
    });
  }
});
app.get('/api/streams/:id/logs', isAuthenticated, async (req, res) => {
  try {
    const streamId = req.params.id;
    const stream = await Stream.findById(streamId);
    if (!stream) {
      return res.status(404).json({ success: false, error: 'Stream not found' });
    }
    if (stream.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }
    const logs = streamingService.getStreamLogs(streamId);
    const isActive = streamingService.isStreamActive(streamId);
    res.json({
      success: true,
      logs,
      isActive,
      stream
    });
  } catch (error) {
    console.error('Error fetching stream logs:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch stream logs' });
  }
});
app.get('/playlist', isAuthenticated, async (req, res) => {
  try {
    const playlists = await Playlist.findAll(req.session.userId);
    const allVideos = await Video.findAll(req.session.userId);
    const videos = allVideos.filter(video => {
      const filepath = (video.filepath || '').toLowerCase();
      if (filepath.includes('/audio/')) return false;
      if (filepath.endsWith('.m4a') || filepath.endsWith('.aac') || filepath.endsWith('.mp3')) return false;
      return true;
    });
    const audios = allVideos.filter(video => {
      const filepath = (video.filepath || '').toLowerCase();
      return filepath.includes('/audio/') || filepath.endsWith('.m4a') || filepath.endsWith('.aac') || filepath.endsWith('.mp3');
    });
    res.render('playlist', {
      title: 'Playlist',
      active: 'playlist',
      user: await User.findById(req.session.userId),
      playlists: playlists,
      videos: videos,
      audios: audios
    });
  } catch (error) {
    console.error('Playlist error:', error);
    res.redirect('/dashboard');
  }
});

app.get('/api/playlists', isAuthenticated, async (req, res) => {
  try {
    const playlists = await Playlist.findAll(req.session.userId);

    playlists.forEach(playlist => {
      playlist.shuffle = playlist.is_shuffle;
    });

    res.json({ success: true, playlists });
  } catch (error) {
    console.error('Error fetching playlists:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch playlists' });
  }
});

app.post('/api/playlists', isAuthenticated, [
  body('name').trim().isLength({ min: 1 }).withMessage('Playlist name is required')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const playlistData = {
      name: req.body.name,
      description: req.body.description || null,
      is_shuffle: req.body.shuffle === 'true' || req.body.shuffle === true,
      user_id: req.session.userId
    };

    const playlist = await Playlist.create(playlistData);

    if (req.body.videos && Array.isArray(req.body.videos) && req.body.videos.length > 0) {
      for (let i = 0; i < req.body.videos.length; i++) {
        await Playlist.addVideo(playlist.id, req.body.videos[i], i + 1);
      }
    }

    if (req.body.audios && Array.isArray(req.body.audios) && req.body.audios.length > 0) {
      for (let i = 0; i < req.body.audios.length; i++) {
        await Playlist.addAudio(playlist.id, req.body.audios[i], i + 1);
      }
    }

    res.json({ success: true, playlist });
  } catch (error) {
    console.error('Error creating playlist:', error);
    res.status(500).json({ success: false, error: 'Failed to create playlist' });
  }
});

app.get('/api/playlists/:id', isAuthenticated, async (req, res) => {
  try {
    const playlist = await Playlist.findByIdWithVideos(req.params.id);
    if (!playlist) {
      return res.status(404).json({ success: false, error: 'Playlist not found' });
    }
    if (playlist.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    playlist.shuffle = playlist.is_shuffle;

    res.json({ success: true, playlist });
  } catch (error) {
    console.error('Error fetching playlist:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch playlist' });
  }
});

app.put('/api/playlists/:id', isAuthenticated, [
  body('name').trim().isLength({ min: 1 }).withMessage('Playlist name is required')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const playlist = await Playlist.findById(req.params.id);
    if (!playlist) {
      return res.status(404).json({ success: false, error: 'Playlist not found' });
    }
    if (playlist.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const updateData = {
      name: req.body.name,
      description: req.body.description || null,
      is_shuffle: req.body.shuffle === 'true' || req.body.shuffle === true
    };

    const updatedPlaylist = await Playlist.update(req.params.id, updateData);

    if (req.body.videos && Array.isArray(req.body.videos)) {
      const existingVideos = await Playlist.findByIdWithVideos(req.params.id);
      if (existingVideos && existingVideos.videos) {
        for (const video of existingVideos.videos) {
          await Playlist.removeVideo(req.params.id, video.id);
        }
      }

      for (let i = 0; i < req.body.videos.length; i++) {
        await Playlist.addVideo(req.params.id, req.body.videos[i], i + 1);
      }
    }

    if (req.body.audios && Array.isArray(req.body.audios)) {
      await Playlist.clearAudios(req.params.id);
      for (let i = 0; i < req.body.audios.length; i++) {
        await Playlist.addAudio(req.params.id, req.body.audios[i], i + 1);
      }
    }

    res.json({ success: true, playlist: updatedPlaylist });
  } catch (error) {
    console.error('Error updating playlist:', error);
    res.status(500).json({ success: false, error: 'Failed to update playlist' });
  }
});

app.delete('/api/playlists/:id', isAuthenticated, async (req, res) => {
  try {
    const playlist = await Playlist.findById(req.params.id);
    if (!playlist) {
      return res.status(404).json({ success: false, error: 'Playlist not found' });
    }
    if (playlist.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    await Playlist.delete(req.params.id);
    res.json({ success: true, message: 'Playlist deleted successfully' });
  } catch (error) {
    console.error('Error deleting playlist:', error);
    res.status(500).json({ success: false, error: 'Failed to delete playlist' });
  }
});

app.post('/api/playlists/:id/videos', isAuthenticated, [
  body('videoId').notEmpty().withMessage('Video ID is required')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const playlist = await Playlist.findById(req.params.id);
    if (!playlist) {
      return res.status(404).json({ success: false, error: 'Playlist not found' });
    }
    if (playlist.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const video = await Video.findById(req.body.videoId);
    if (!video || video.user_id !== req.session.userId) {
      return res.status(404).json({ success: false, error: 'Video not found' });
    }

    const position = await Playlist.getNextPosition(req.params.id);
    await Playlist.addVideo(req.params.id, req.body.videoId, position);

    res.json({ success: true, message: 'Video added to playlist' });
  } catch (error) {
    console.error('Error adding video to playlist:', error);
    res.status(500).json({ success: false, error: 'Failed to add video to playlist' });
  }
});

app.delete('/api/playlists/:id/videos/:videoId', isAuthenticated, async (req, res) => {
  try {
    const playlist = await Playlist.findById(req.params.id);
    if (!playlist) {
      return res.status(404).json({ success: false, error: 'Playlist not found' });
    }
    if (playlist.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    await Playlist.removeVideo(req.params.id, req.params.videoId);
    res.json({ success: true, message: 'Video removed from playlist' });
  } catch (error) {
    console.error('Error removing video from playlist:', error);
    res.status(500).json({ success: false, error: 'Failed to remove video from playlist' });
  }
});

app.put('/api/playlists/:id/videos/reorder', isAuthenticated, [
  body('videoPositions').isArray().withMessage('Video positions must be an array')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const playlist = await Playlist.findById(req.params.id);
    if (!playlist) {
      return res.status(404).json({ success: false, error: 'Playlist not found' });
    }
    if (playlist.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    await Playlist.updateVideoPositions(req.params.id, req.body.videoPositions);
    res.json({ success: true, message: 'Video order updated' });
  } catch (error) {
    console.error('Error reordering videos:', error);
    res.status(500).json({ success: false, error: 'Failed to reorder videos' });
  }
});

app.get('/api/donators', async (req, res) => {
  try {
    const axios = require('axios');
    const response = await axios.get('https://donate.youtube101.id/api/donators', {
      params: { limit: 20 }
    });
    res.json(response.data);
  } catch (error) {
    console.error('Error fetching donators:', error.message);
    res.json([]);
  }
});

app.get('/api/server-time', (req, res) => {
  const now = new Date();
  const day = String(now.getDate()).padStart(2, '0');
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = monthNames[now.getMonth()];
  const year = now.getFullYear();
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  const formattedTime = `${day} ${month} ${year} ${hours}:${minutes}:${seconds}`;
  const serverTimezoneOffset = now.getTimezoneOffset();
  res.json({
    serverTime: now.toISOString(),
    formattedTime: formattedTime,
    timezoneOffset: serverTimezoneOffset
  });
});

// --- User Notification Endpoints ---
const Notification = require('./models/Notification');

app.get('/api/notifications', isAuthenticated, async (req, res) => {
  try {
    const notifications = await Notification.findByUserId(req.session.userId, 30);
    const unreadCount = await Notification.countUnread(req.session.userId);
    res.json({ success: true, notifications, unreadCount });
  } catch (error) {
    console.error('Error fetching notifications:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch notifications' });
  }
});

app.post('/api/notifications/read-all', isAuthenticated, async (req, res) => {
  try {
    await Notification.markAllAsRead(req.session.userId);
    res.json({ success: true });
  } catch (error) {
    console.error('Error marking notifications as read:', error);
    res.status(500).json({ success: false, error: 'Failed to mark notifications' });
  }
});

app.delete('/api/notifications/:id', isAuthenticated, async (req, res) => {
  try {
    await Notification.delete(req.params.id, req.session.userId);
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting notification:', error);
    res.status(500).json({ success: false, error: 'Failed to delete notification' });
  }
});

// --- Broadcast Banner & Announcement APIs ---
app.get('/api/broadcast-banner', async (req, res) => {
  try {
    const banner = await getGlobalBroadcastBanner();
    res.json({ success: true, banner });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to fetch banner' });
  }
});

app.post('/api/admin/broadcast-banner', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (!user || user.user_role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Hanya Admin yang dapat mengelola broadcast banner' });
    }

    const { enabled, message, type, sendNotification } = req.body;
    const AppSettings = require('./models/AppSettings');
    
    const bannerData = {
      enabled: enabled === true || enabled === 'true' || enabled === '1' || enabled === 1,
      message: (message || '').trim(),
      type: ['warning', 'danger', 'info'].includes(type) ? type : 'warning'
    };

    const saved = await AppSettings.setBroadcastBanner(bannerData);
    cachedBroadcastBanner = saved;
    lastBannerFetchTime = Date.now();

    // Jika dicentang, kirim juga notifikasi ke lonceng semua user
    if (saved.enabled && (sendNotification === true || sendNotification === 'true') && saved.message) {
      try {
        const users = await User.findAll();
        const Notification = require('./models/Notification');
        const notifType = saved.type === 'danger' ? 'error' : (saved.type === 'info' ? 'info' : 'warning');
        const notifTitle = saved.type === 'danger' ? 'Pemberitahuan Mendesak' : (saved.type === 'info' ? 'Informasi Sistem' : 'Pemberitahuan Maintenance');
        
        for (const u of (users || [])) {
          await Notification.create({
            user_id: u.id,
            type: notifType,
            title: notifTitle,
            message: saved.message
          }).catch(() => null);
        }
      } catch (notifErr) {
        console.warn('Failed to broadcast notifications to users:', notifErr.message);
      }
    }

    res.json({
      success: true,
      message: saved.enabled ? 'Broadcast banner berhasil diaktifkan!' : 'Broadcast banner telah dinonaktifkan.',
      banner: saved
    });
  } catch (error) {
    console.error('Error saving broadcast banner:', error);
    res.status(500).json({ success: false, error: 'Gagal menyimpan broadcast banner' });
  }
});

app.delete('/api/admin/broadcast-banner', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (!user || user.user_role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    const AppSettings = require('./models/AppSettings');
    const saved = await AppSettings.setBroadcastBanner({ enabled: false, message: '', type: 'warning' });
    cachedBroadcastBanner = saved;
    lastBannerFetchTime = Date.now();
    res.json({ success: true, message: 'Broadcast banner dinonaktifkan', banner: saved });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Gagal menonaktifkan banner' });
  }
});

// --- Channel OAuth Health Check Endpoint ---
app.post('/api/settings/youtube-channel/:id/check', isAuthenticated, async (req, res) => {
  try {
    const YoutubeChannel = require('./models/YoutubeChannel');
    const channel = await YoutubeChannel.findById(req.params.id);
    if (!channel || channel.user_id !== req.session.userId) {
      return res.status(404).json({ success: false, error: 'Channel not found' });
    }

    const user = await User.findById(req.session.userId);
    const effectiveClientId = channel.youtube_client_id || user.youtube_client_id;
    const rawClientSecret = channel.youtube_client_secret || user.youtube_client_secret;

    if (!effectiveClientId || !rawClientSecret) {
      return res.status(400).json({ success: false, error: 'API credentials not configured' });
    }

    const clientSecret = decrypt(rawClientSecret);
    const refreshToken = decrypt(channel.refresh_token);
    const protocol = getPublicProtocol(req);
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const redirectUri = `${protocol}://${host}/auth/youtube/callback`;

    const oauth2Client = getYouTubeOAuth2Client(effectiveClientId, clientSecret, redirectUri);
    if (refreshToken) {
      oauth2Client.setCredentials({ refresh_token: refreshToken });
    } else if (channel.access_token) {
      oauth2Client.setCredentials({ access_token: decrypt(channel.access_token) });
    }

    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });
    const response = await youtube.channels.list({
      part: 'snippet,statistics',
      mine: true
    });

    if (response.data.items && response.data.items.length > 0) {
      const liveData = response.data.items[0];
      await YoutubeChannel.update(channel.id, {
        channel_name: liveData.snippet.title,
        subscriber_count: liveData.statistics?.subscriberCount || '0',
        oauth_status: 'valid',
        last_error: null,
        last_checked_at: new Date().toISOString()
      });
      return res.json({ success: true, status: 'valid', message: 'Channel OAuth is active & valid!' });
    } else {
      await YoutubeChannel.update(channel.id, {
        oauth_status: 'expired',
        last_error: 'No channel found for authenticated token',
        last_checked_at: new Date().toISOString()
      });
      return res.json({ success: false, status: 'expired', error: 'No channel found for token' });
    }
  } catch (err) {
    console.error('Channel health check error:', err.message);
    const YoutubeChannel = require('./models/YoutubeChannel');
    let status = 'expired';
    if (err.message && err.message.includes('suspended')) {
      status = 'suspended';
    }
    await YoutubeChannel.update(req.params.id, {
      oauth_status: status,
      last_error: err.message,
      last_checked_at: new Date().toISOString()
    });
    return res.json({ success: false, status: status, error: err.message });
  }
});

app.get('/api/backup/export', isAuthenticated, async (req, res) => {
  try {
    const dbPath = path.join(__dirname, 'db', 'PEJUANG MONET.db');
    const filename = `PEJUANG MONET-backup-${new Date().toISOString().split('T')[0]}.db`;
    res.download(dbPath, filename);
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ success: false, error: 'Failed to export database' });
  }
});

app.post('/api/backup/restore', isAuthenticated, uploadBackup.single('backup'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No backup file provided' });
    }

    const backupPath = req.file.path;
    const dbPath = path.join(__dirname, 'db', 'PEJUANG MONET.db');

    // Close DB connection before replacing
    const { db } = require('./db/database');
    db.close(async (err) => {
      if (err) {
        console.error('Error closing database:', err);
      }
      
      try {
        const fs = require('fs-extra');
        await fs.copy(backupPath, dbPath);
        await fs.remove(backupPath);
        
        res.json({ success: true, message: 'Database restored. Restarting...' });
        
        // Force exit to let PM2 restart with new DB
        setTimeout(() => {
          process.exit(0);
        }, 1000);
      } catch (copyErr) {
        console.error('Restore copy error:', copyErr);
        res.status(500).json({ success: false, error: 'Failed to replace database file' });
      }
    });
  } catch (error) {
    console.error('Restore error:', error);
    res.status(500).json({ success: false, error: 'Failed to restore database' });
  }
});

const Rotation = require('./models/Rotation');
const rotationService = require('./services/rotationService');

app.get('/rotations', isAuthenticated, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    const allVideos = await Video.findAll(req.session.userId);
    const videos = allVideos.filter(video => {
      const filepath = (video.filepath || '').toLowerCase();
      if (filepath.includes('/audio/')) return false;
      if (filepath.endsWith('.m4a') || filepath.endsWith('.aac') || filepath.endsWith('.mp3')) return false;
      return true;
    });
    const playlists = await Playlist.findAll(req.session.userId);
    const rotations = await Rotation.findAll(req.session.userId);
    const YoutubeChannel = require('./models/YoutubeChannel');
    const youtubeChannels = await YoutubeChannel.findAll(req.session.userId);
    const isYoutubeConnected = youtubeChannels.length > 0;
    const defaultChannel = youtubeChannels.find(c => c.is_default) || youtubeChannels[0];

    res.render('rotations', {
      title: 'Stream Rotations',
      active: 'rotations',
      user: user,
      videos: videos,
      playlists: playlists,
      rotations: rotations,
      youtubeConnected: isYoutubeConnected,
      youtubeChannels: youtubeChannels,
      youtubeChannelName: defaultChannel?.channel_name || '',
      youtubeChannelThumbnail: defaultChannel?.channel_thumbnail || '',
      youtubeSubscriberCount: defaultChannel?.subscriber_count || '0'
    });
  } catch (error) {
    console.error('Rotations page error:', error);
    res.redirect('/dashboard');
  }
});

app.get('/api/rotations/export-bulk', isAuthenticated, async (req, res) => {
  try {
    const ids = req.query.ids ? req.query.ids.split(',') : [];
    if (ids.length === 0) return res.status(400).json({ error: 'No IDs provided' });
    
    const results = [];
    for (const id of ids) {
      const rotation = await Rotation.findByIdWithItems(id);
      if (rotation && rotation.user_id === req.session.userId) {
        results.push({
          name: rotation.name,
          repeat_mode: rotation.repeat_mode,
          start_time: rotation.start_time,
          end_time: rotation.end_time,
          is_loop: rotation.is_loop,
          items: rotation.items.map(item => ({
            order_index: item.order_index,
            title: item.title,
            description: item.description,
            tags: item.tags,
            privacy: item.privacy,
            category: item.category,
            youtube_monetization: item.youtube_monetization,
            youtube_altered_content: item.youtube_altered_content,
            youtube_made_for_kids: item.youtube_made_for_kids,
            video_title: item.video_title
          }))
        });
      }
    }
    
    const exportData = {
      version: '1.0',
      type: 'rotation_bulk_export',
      data: results
    };
    
    res.setHeader('Content-disposition', 'attachment; filename=bulk-rotations-export.json');
    res.setHeader('Content-type', 'application/json');
    res.send(JSON.stringify(exportData, null, 2));
  } catch (error) {
    res.status(500).json({ error: 'Bulk export failed' });
  }
});

const handleRotationBulkDelete = async (req, res) => {
  try {
    const ids = req.body.ids || [];
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'No IDs provided' });
    }
    
    let deletedCount = 0;
    for (const id of ids) {
      const rotation = await Rotation.findById(id);
      if (rotation && rotation.user_id === req.session.userId) {
        if (rotation.status === 'active' || rotation.status === 'live') {
          continue;
        }
        await Rotation.delete(id, req.session.userId);
        deletedCount++;
      }
    }
    
    res.json({ success: true, message: `Deleted ${deletedCount} rotations successfully` });
  } catch (error) {
    console.error('Bulk delete error:', error);
    res.status(500).json({ success: false, error: 'Bulk delete failed' });
  }
};

app.delete('/api/rotations/delete-bulk', isAuthenticated, handleRotationBulkDelete);
app.post('/api/rotations/delete-bulk', isAuthenticated, handleRotationBulkDelete);


app.get('/api/rotations/:id/export', isAuthenticated, async (req, res) => {
  try {
    const rotation = await Rotation.findByIdWithItems(req.params.id);
    if (!rotation || rotation.user_id !== req.session.userId) {
      return res.status(404).json({ success: false, error: 'Rotation not found' });
    }
    
    const exportData = {
      version: '1.0',
      type: 'rotation_export',
      data: {
        name: rotation.name,
        repeat_mode: rotation.repeat_mode,
        start_time: rotation.start_time,
        end_time: rotation.end_time,
        is_loop: rotation.is_loop,
        items: rotation.items.map(item => ({
          order_index: item.order_index,
          title: item.title,
          description: item.description,
          tags: item.tags,
          privacy: item.privacy,
          category: item.category,
          youtube_monetization: item.youtube_monetization,
          youtube_altered_content: item.youtube_altered_content,
          youtube_made_for_kids: item.youtube_made_for_kids,
          video_title: item.video_title // Used for matching on import
        }))
      }
    };
    
    const filename = `rotation-${rotation.name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}.json`;
    res.setHeader('Content-disposition', `attachment; filename=${filename}`);
    res.setHeader('Content-type', 'application/json');
    res.send(JSON.stringify(exportData, null, 2));
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ success: false, error: 'Failed to export rotation' });
  }
});

app.post('/api/rotations/import', isAuthenticated, uploadBackup.single('backup'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No export file provided' });
    }
    
    const fs = require('fs-extra');
    const content = await fs.readFile(req.file.path, 'utf8');
    await fs.remove(req.file.path);
    
    const importData = JSON.parse(content);
    let rotationsToImport = [];

    if (importData.type === 'rotation_bulk_export') {
      rotationsToImport = importData.data || [];
    } else if (importData.type === 'rotation_export') {
      rotationsToImport = [importData.data];
    } else if (importData.type === 'stream_export' || importData.type === 'stream_bulk_export') {
      // Convert stream exports into separate rotations per stream (preserving dates)
      const streams = importData.type === 'stream_bulk_export' ? (importData.data || []) : [importData.data];
      rotationsToImport = streams.map((s, idx) => ({
        name: s.title || `Rotasi Stream ${idx + 1}`,
        is_loop: 1,
        repeat_mode: 'daily',
        start_time: s.schedule_time || null,
        end_time: s.end_time || null,
        items: [{
          order_index: 0,
          video_title: s.video_title,
          video_id: s.video_id,
          title: s.title,
          description: s.youtube_description || s.description || '',
          tags: s.youtube_tags || s.tags || '',
          privacy: s.youtube_privacy || s.privacy || 'unlisted',
          category: s.youtube_category || s.category || '22',
          youtube_monetization: s.youtube_monetization || 0,
          youtube_altered_content: s.youtube_altered_content || 0,
          youtube_made_for_kids: s.youtube_made_for_kids || 0
        }]
      }));
    } else {
      return res.status(400).json({ success: false, error: 'Invalid export file format' });
    }

    if (!rotationsToImport || rotationsToImport.length === 0) {
      return res.status(400).json({ success: false, error: 'No rotation data found in file' });
    }
    
    // Try to find videos by title
    const allVideos = await Video.findAll(req.session.userId);
    
    for (const rotationData of rotationsToImport) {
      const newRotation = await Rotation.create({
        user_id: req.session.userId,
        name: cleanTitle(rotationData.name),
        is_loop: rotationData.is_loop || 1,
        start_time: rotationData.start_time,
        end_time: rotationData.end_time,
        repeat_mode: rotationData.repeat_mode || 'daily',
        youtube_channel_id: null
      });
      
      for (const item of (rotationData.items || [])) {
        const matchedVideo = item.video_id ? allVideos.find(v => v.id === item.video_id) : null;
        const matchedByTitle = item.video_title ? allVideos.find(v => v.title === item.video_title) : null;
        const finalVideoId = (matchedVideo || matchedByTitle)?.id || item.video_id || (allVideos[0]?.id || '');

        await Rotation.addItem({
          rotation_id: newRotation.id,
          order_index: item.order_index,
          video_id: finalVideoId,
          title: cleanTitle(item.title),
          description: item.description,
          tags: item.tags,
          privacy: item.privacy,
          category: item.category,
          youtube_monetization: item.youtube_monetization,
          youtube_altered_content: item.youtube_altered_content,
          youtube_made_for_kids: item.youtube_made_for_kids
        });
      }
    }
    
    res.json({ success: true, message: `${rotationsToImport.length} rotation(s) imported successfully` });
  } catch (error) {
    console.error('Rotation Import Error:', error);
    res.status(500).json({ success: false, error: 'Failed to import rotation: ' + error.message });
  }
});

app.get('/api/rotations', isAuthenticated, async (req, res) => {
  try {
    const rotations = await Rotation.findAll(req.session.userId);
    res.json({ success: true, rotations });
  } catch (error) {
    console.error('Error fetching rotations:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch rotations' });
  }
});

app.get('/api/rotations/:id', isAuthenticated, async (req, res) => {
  try {
    const rotation = await Rotation.findByIdWithItems(req.params.id);
    if (!rotation) {
      return res.status(404).json({ success: false, error: 'Rotation not found' });
    }
    if (rotation.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }
    res.json({ success: true, rotation });
  } catch (error) {
    console.error('Error fetching rotation:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch rotation' });
  }
});

async function checkRotationScheduleConflict(userId, youtubeChannelId, startTimeStr, excludeRotationId = null) {
  if (!youtubeChannelId || !startTimeStr) return null;

  let timePart = '';
  if (startTimeStr.includes('T')) {
    timePart = startTimeStr.split('T')[1].slice(0, 5);
  } else if (startTimeStr.includes(' ')) {
    timePart = startTimeStr.split(' ')[1].slice(0, 5);
  } else if (startTimeStr.length >= 5) {
    timePart = startTimeStr.slice(0, 5);
  }
  if (!timePart || !timePart.includes(':')) return null;

  const [currH, currM] = timePart.split(':').map(Number);
  if (isNaN(currH) || isNaN(currM)) return null;
  const currTotalMinutes = currH * 60 + currM;

  const existingRotations = await Rotation.findAll(userId);
  if (!existingRotations || existingRotations.length === 0) return null;

  for (const rot of existingRotations) {
    if (excludeRotationId && String(rot.id) === String(excludeRotationId)) continue;
    if (rot.status === 'paused' || rot.status === 'completed') continue;
    if (!rot.start_time) continue;

    // Check if on the same YouTube channel
    if (String(rot.youtube_channel_id || '') !== String(youtubeChannelId)) continue;

    let rotTimePart = '';
    if (rot.start_time.includes('T')) {
      rotTimePart = rot.start_time.split('T')[1].slice(0, 5);
    } else if (rot.start_time.includes(' ')) {
      rotTimePart = rot.start_time.split(' ')[1].slice(0, 5);
    } else if (rot.start_time.length >= 5) {
      rotTimePart = rot.start_time.slice(0, 5);
    }
    if (!rotTimePart || !rotTimePart.includes(':')) continue;

    const [rotH, rotM] = rotTimePart.split(':').map(Number);
    if (isNaN(rotH) || isNaN(rotM)) continue;
    const rotTotalMinutes = rotH * 60 + rotM;

    let diff = Math.abs(currTotalMinutes - rotTotalMinutes);
    if (diff > 720) diff = 1440 - diff; // perhitungkan lintas tengah malam

    if (diff < 15) {
      return {
        conflict: true,
        rotationName: rot.name,
        startTime: rotTimePart,
        diffMinutes: diff
      };
    }
  }

  return null;
}

app.post('/api/rotations', isAuthenticated, uploadThumbnail.any(), async (req, res) => {
  try {
    const {
      name, repeat_mode, start_time, end_time, items, youtube_channel_id,
      global_youtube_altered_content, global_youtube_made_for_kids, rtmp_url, stream_key,
      auto_extend, auto_extend_min_viewers, auto_extend_duration, auto_extend_max,
      auto_redirect, auto_redirect_min_viewers, auto_redirect_target_stream_id
    } = req.body;

    const parsedItems = typeof items === 'string' ? JSON.parse(items) : items;

    if (!name || !parsedItems || parsedItems.length === 0) {
      return res.status(400).json({ success: false, error: 'Name and at least one item are required' });
    }

    if (!start_time || !end_time) {
      return res.status(400).json({ success: false, error: 'Start time and end time are required' });
    }

    const YoutubeChannel = require('./models/YoutubeChannel');
    if (youtube_channel_id) {
      const channel = await YoutubeChannel.findById(youtube_channel_id);
      if (!channel || channel.user_id !== req.session.userId) {
        return res.status(403).json({ success: false, error: 'Unauthorized or invalid YouTube channel selected' });
      }

      const conflict = await checkRotationScheduleConflict(req.session.userId, youtube_channel_id, start_time, null);
      if (conflict) {
        return res.status(400).json({
          success: false,
          error: `Jadwal bentrok: Channel ini sudah memiliki jadwal rotasi "${conflict.rotationName}" pada jam ${conflict.startTime} (selisih hanya ${conflict.diffMinutes} menit). Beri jeda minimal 15 menit.`
        });
      }
    }

    const rotation = await Rotation.create({
      user_id: req.session.userId,
      name,
      is_loop: true,
      start_time,
      end_time,
      repeat_mode: repeat_mode || 'daily',
      youtube_channel_id: youtube_channel_id || null,
      global_youtube_altered_content: global_youtube_altered_content === 'true' || global_youtube_altered_content === true,
      global_youtube_made_for_kids: global_youtube_made_for_kids === 'true' || global_youtube_made_for_kids === true,
      rtmp_url: rtmp_url || null,
      stream_key: stream_key || null,
      auto_extend: auto_extend === 'true' || auto_extend === true || auto_extend === '1' || auto_extend === 1,
      auto_extend_min_viewers: parseInt(auto_extend_min_viewers, 10) || 10,
      auto_extend_duration: parseInt(auto_extend_duration, 10) || 30,
      auto_extend_count: 0,
      auto_extend_max: parseInt(auto_extend_max, 10) || 0,
      auto_redirect: auto_redirect === 'true' || auto_redirect === true || auto_redirect === '1' || auto_redirect === 1,
      auto_redirect_min_viewers: parseInt(auto_redirect_min_viewers, 10) || 10,
      auto_redirect_target_stream_id: auto_redirect_target_stream_id || null
    });

    const uploadedFiles = req.files || [];
    const uploadedFileMap = new Map(
      uploadedFiles.map(file => [file.fieldname, file])
    );

    for (let i = 0; i < parsedItems.length; i++) {
      const item = parsedItems[i];
      const thumbnailFile = uploadedFileMap.get(`thumbnail_${item.thumbnail_upload_index}`);

      let thumbnailPath = item.thumbnail_path && item.thumbnail_path !== 'rotations' ? item.thumbnail_path : null;
      let originalThumbnailPath = item.original_thumbnail_path || null;
      if (thumbnailFile && thumbnailFile.size > 0) {
        const originalFilename = thumbnailFile.filename;
        const thumbFilename = `thumb-${path.parse(originalFilename).name}.jpg`;

        originalThumbnailPath = originalFilename;

        try {
          await generateImageThumbnail(thumbnailFile.path, thumbFilename);
          thumbnailPath = thumbFilename;
        } catch (thumbErr) {
          console.error('Error generating rotation thumbnail:', thumbErr);
          thumbnailPath = originalFilename;
        }
      }

      await Rotation.addItem({
        rotation_id: rotation.id,
        order_index: item.order_index,
        video_id: item.video_id,
        title: item.title,
        description: item.description || '',
        tags: item.tags || '',
        thumbnail_path: thumbnailPath,
        original_thumbnail_path: originalThumbnailPath,
        privacy: item.privacy || 'unlisted',
        category: item.category || '22',
        youtube_monetization: item.youtube_monetization === true || item.youtube_monetization === 'true',
        youtube_altered_content: item.youtube_altered_content === true || item.youtube_altered_content === 'true',
        youtube_made_for_kids: item.youtube_made_for_kids === true || item.youtube_made_for_kids === 'true'
      });
    }

    res.json({ success: true, rotation });
  } catch (error) {
    console.error('Error creating rotation:', error);
    res.status(500).json({ success: false, error: 'Failed to create rotation' });
  }
});

app.put('/api/rotations/:id', isAuthenticated, uploadThumbnail.any(), async (req, res) => {
  try {
    const rotation = await Rotation.findById(req.params.id);
    if (!rotation) {
      return res.status(404).json({ success: false, error: 'Rotation not found' });
    }
    if (rotation.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const {
      name, repeat_mode, start_time, end_time, items, youtube_channel_id,
      global_youtube_altered_content, global_youtube_made_for_kids, rtmp_url, stream_key,
      auto_extend, auto_extend_min_viewers, auto_extend_duration, auto_extend_max,
      auto_redirect, auto_redirect_min_viewers, auto_redirect_target_stream_id
    } = req.body;

    const parsedItems = typeof items === 'string' ? JSON.parse(items) : items;

    const YoutubeChannel = require('./models/YoutubeChannel');
    if (youtube_channel_id) {
      const channel = await YoutubeChannel.findById(youtube_channel_id);
      if (!channel || channel.user_id !== req.session.userId) {
        return res.status(403).json({ success: false, error: 'Unauthorized or invalid YouTube channel selected' });
      }

      const conflict = await checkRotationScheduleConflict(req.session.userId, youtube_channel_id, start_time, req.params.id);
      if (conflict) {
        return res.status(400).json({
          success: false,
          error: `Jadwal bentrok: Channel ini sudah memiliki jadwal rotasi "${conflict.rotationName}" pada jam ${conflict.startTime} (selisih hanya ${conflict.diffMinutes} menit). Beri jeda minimal 15 menit.`
        });
      }
    }

    await Rotation.update(req.params.id, {
      name: cleanTitle(name),
      is_loop: true,
      start_time,
      end_time,
      repeat_mode: repeat_mode || 'daily',
      youtube_channel_id: youtube_channel_id || null,
      global_youtube_altered_content: global_youtube_altered_content === 'true' || global_youtube_altered_content === true,
      global_youtube_made_for_kids: global_youtube_made_for_kids === 'true' || global_youtube_made_for_kids === true,
      rtmp_url: rtmp_url || null,
      stream_key: stream_key || null,
      auto_extend: auto_extend === 'true' || auto_extend === true || auto_extend === '1' || auto_extend === 1,
      auto_extend_min_viewers: parseInt(auto_extend_min_viewers, 10) || 10,
      auto_extend_duration: parseInt(auto_extend_duration, 10) || 30,
      auto_extend_max: parseInt(auto_extend_max, 10) || 0,
      auto_redirect: auto_redirect === 'true' || auto_redirect === true || auto_redirect === '1' || auto_redirect === 1,
      auto_redirect_min_viewers: parseInt(auto_redirect_min_viewers, 10) || 10,
      auto_redirect_target_stream_id: auto_redirect_target_stream_id || null
    }, req.session.userId);

    const existingItems = await Rotation.getItemsByRotationId(req.params.id);
    for (const item of existingItems) {
      await Rotation.deleteItem(item.id);
    }

    const uploadedFiles = req.files || [];
    const uploadedFileMap = new Map(
      uploadedFiles.map(file => [file.fieldname, file])
    );

    for (let i = 0; i < parsedItems.length; i++) {
      const item = parsedItems[i];
      const thumbnailFile = uploadedFileMap.get(`thumbnail_${item.thumbnail_upload_index}`);

      let thumbnailPath = item.thumbnail_path && item.thumbnail_path !== 'rotations' ? item.thumbnail_path : null;
      let originalThumbnailPath = item.original_thumbnail_path || null;
      if (thumbnailFile && thumbnailFile.size > 0) {
        const originalFilename = thumbnailFile.filename;
        const thumbFilename = `thumb-${path.parse(originalFilename).name}.jpg`;

        originalThumbnailPath = originalFilename;

        try {
          await generateImageThumbnail(thumbnailFile.path, thumbFilename);
          thumbnailPath = thumbFilename;
        } catch (thumbErr) {
          console.error('Error generating rotation thumbnail:', thumbErr);
          thumbnailPath = originalFilename;
        }
      }

      await Rotation.addItem({
        rotation_id: req.params.id,
        order_index: item.order_index,
        video_id: item.video_id,
        title: cleanTitle(item.title),
        description: item.description || '',
        tags: item.tags || '',
        thumbnail_path: thumbnailPath,
        original_thumbnail_path: originalThumbnailPath,
        privacy: item.privacy || 'unlisted',
        category: item.category || '22',
        youtube_monetization: item.youtube_monetization === true || item.youtube_monetization === 'true',
        youtube_altered_content: item.youtube_altered_content === true || item.youtube_altered_content === 'true',
        youtube_made_for_kids: item.youtube_made_for_kids === true || item.youtube_made_for_kids === 'true'
      });
    }

    res.json({ success: true, message: 'Rotation updated' });
  } catch (error) {
    console.error('Error updating rotation:', error);
    res.status(500).json({ success: false, error: 'Failed to update rotation' });
  }
});

app.delete('/api/rotations/:id', isAuthenticated, async (req, res) => {
  try {
    const rotation = await Rotation.findById(req.params.id);
    if (!rotation) {
      return res.status(404).json({ success: false, error: 'Rotation not found' });
    }
    if (rotation.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    if (rotation.status === 'active') {
      await rotationService.stopRotation(req.params.id);
    }

    await Rotation.delete(req.params.id, req.session.userId);
    res.json({ success: true, message: 'Rotation deleted' });
  } catch (error) {
    console.error('Error deleting rotation:', error);
    res.status(500).json({ success: false, error: 'Failed to delete rotation' });
  }
});

app.post('/api/rotations/:id/activate', isAuthenticated, async (req, res) => {
  try {
    const rotation = await Rotation.findById(req.params.id);
    if (!rotation) {
      return res.status(404).json({ success: false, error: 'Rotation not found' });
    }
    if (rotation.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const result = await rotationService.activateRotation(req.params.id);
    res.json(result);
  } catch (error) {
    console.error('Error activating rotation:', error);
    res.status(500).json({ success: false, error: 'Failed to activate rotation' });
  }
});

app.post('/api/rotations/:id/pause', isAuthenticated, async (req, res) => {
  try {
    const rotation = await Rotation.findById(req.params.id);
    if (!rotation) {
      return res.status(404).json({ success: false, error: 'Rotation not found' });
    }
    if (rotation.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const result = await rotationService.pauseRotation(req.params.id);
    res.json(result);
  } catch (error) {
    console.error('Error pausing rotation:', error);
    res.status(500).json({ success: false, error: 'Failed to pause rotation' });
  }
});

app.post('/api/rotations/:id/stop', isAuthenticated, async (req, res) => {
  try {
    const rotation = await Rotation.findById(req.params.id);
    if (!rotation) {
      return res.status(404).json({ success: false, error: 'Rotation not found' });
    }
    if (rotation.user_id !== req.session.userId) {
      return res.status(403).json({ success: false, error: 'Not authorized' });
    }

    const result = await rotationService.stopRotation(req.params.id);
    res.json(result);
  } catch (error) {
    console.error('Error stopping rotation:', error);
    res.status(500).json({ success: false, error: 'Failed to stop rotation' });
  }
});

app.get('/order', async (req, res) => {
  const pkg = req.query.pkg || 'pemula';
  const AppSettings = require('./models/AppSettings');
  const pricingSettings = await AppSettings.getPricingSettings();
  const packages = pricingSettings.packages;
  
  const selectedPackage = packages[pkg] || packages['pemula'];
  
  res.render('order', {
    title: 'Order Layanan PEJUANG MONET',
    package: selectedPackage,
    pkgId: pkg,
    adminWa: pricingSettings.adminWa
  });
});

app.get('/admin/reporting', isProAdmin, async (req, res) => {
  try {
    const users = await User.findAll();
    
    let totalActive = 0;
    let totalInactive = 0;
    let totalTrial = 0;
    let totalExpired = 0;
    let totalRevenue = 0;
    
    const AppSettings = require('./models/AppSettings');
    const pricingSettings = await AppSettings.getPricingSettings();
    
    const prices = {};
    Object.keys(pricingSettings.packages).forEach(key => {
      prices[key] = parseInt(pricingSettings.packages[key].price);
    });
    
    for (const user of users) {
      if (user.status === 'active') totalActive++;
      else if (user.status === 'inactive') totalInactive++;
      else if (user.status === 'trial') totalTrial++;
      else if (user.status === 'expired') totalExpired++;
      
      // Calculate revenue based on active users with known packages
      if ((user.status === 'active' || user.status === 'trial') && user.package_name && prices[user.package_name]) {
        totalRevenue += prices[user.package_name];
      }
      
      // Add disk usage info to user object for the table
      user.usedDisk = await User.getDiskUsage(user.id);
    }

    res.render('reporting', {
      title: 'Reporting & Revenue',
      active: 'reporting',
      user: req.user,
      stats: {
        totalActive,
        totalInactive,
        totalTrial,
        totalExpired,
        totalRevenue,
        totalUsers: users.length
      },
      users: users,
      pricingSettings
    });
  } catch (error) {
    console.error('Error loading reporting page:', error);
    res.redirect('/dashboard');
  }
});

const recoveryService = require('./services/recoveryService');

const server = app.listen(port, '0.0.0.0', async () => {
  try {
    await initializeDatabase();
    // Manual migration check for global youtube settings in rotations
    const db = require('./db/database').db;
    db.serialize(() => {
      db.run(`ALTER TABLE stream_rotations ADD COLUMN global_youtube_altered_content INTEGER DEFAULT 0`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Migration error (global_youtube_altered_content):', err.message);
        }
      });
      db.run(`ALTER TABLE stream_rotations ADD COLUMN global_youtube_made_for_kids INTEGER DEFAULT 0`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Migration error (global_youtube_made_for_kids):', err.message);
        }
      });
    });
  } catch (error) {
    console.error('Failed to initialize database:', error);
    process.exit(1);
  }

  const ipAddresses = getLocalIpAddresses();
  console.log(`PEJUANG MONET running at:`);
  if (ipAddresses && ipAddresses.length > 0) {
    ipAddresses.forEach(ip => {
      console.log(`  http://${ip}:${port}`);
    });
  } else {
    console.log(`  http://localhost:${port}`);
  }

  // Smart Startup Recovery: restart streams masih dalam jadwal,
  // kill orphan FFmpeg, set offline stream yang sudah lewat jadwal.
  // Menggantikan logika lama yang reset semua ke offline secara buta.
  schedulerService.init(streamingService);
  rotationService.init();

  try {
    await recoveryService.runStartupRecovery(streamingService);
  } catch (error) {
    console.error('[RecoveryService] Startup recovery error:', error);
  }

  try {
    await streamingService.syncStreamStatuses();
  } catch (error) {
    console.error('Failed to sync stream statuses:', error);
  }
});

server.timeout = 30 * 60 * 1000;
server.keepAliveTimeout = 30 * 60 * 1000;
server.headersTimeout = 30 * 60 * 1000;

process.on('SIGTERM', async () => {
  console.log('SIGTERM received, shutting down gracefully...');
  schedulerService.shutdown();
  await streamingService.gracefulShutdown();
  rotationService.shutdown();
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('SIGINT', async () => {
  console.log('SIGINT received, shutting down gracefully...');
  schedulerService.shutdown();
  await streamingService.gracefulShutdown();
  rotationService.shutdown();
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('uncaughtException', async (error) => {
  console.error('Uncaught Exception:', error);
  schedulerService.shutdown();
  await streamingService.gracefulShutdown();
  rotationService.shutdown();
  process.exit(1);
});

process.on('unhandledRejection', async (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  schedulerService.shutdown();
  await streamingService.gracefulShutdown();
  rotationService.shutdown();
  process.exit(1);
});
