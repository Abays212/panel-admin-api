const express = require('express');
const http = require('http'); 
const { Server } = require('socket.io');
const cors = require('cors');
const fs = require('fs/promises'); 
const fsSync = require('fs'); 
const path = require('path');
const multer = require('multer'); 

const app = express();
const server = http.createServer(app); 
const PORT = process.env.PORT || 5000;

// Konfigurasi Umum
const USER_DATA_DIR = path.join(__dirname, 'user_data');
const USER_STORAGE_LIMIT_GB = 5; 
const USER_STORAGE_LIMIT_BYTES = USER_STORAGE_LIMIT_GB * 1024 * 1024 * 1024;

// Status Koneksi Real-time
const userOnlineMap = new Map();

// ----------------------------------------------------------------
// FIX 1: KONFIGURASI CORS DAN EXPRESS MIDDLEWARE
// ----------------------------------------------------------------

// Middleware Express
app.use(express.json()); 

// FIX: Konfigurasi CORS Express untuk mengizinkan header custom 'X-File-Owner'
app.use(cors({
    origin: "http://localhost:3000",
    methods: ["GET", "POST", "DELETE"],
    credentials: true,
    // Header X-File-Owner harus diizinkan secara eksplisit
    allowedHeaders: ['Content-Type', 'X-File-Owner', 'Authorization'] 
}));

// ----------------------------------------------------------------
// FIX UTAMA UNTUK MENAMPILKAN FOTO (FILE STATIS) 📸
// ----------------------------------------------------------------
// FIX BARU: Membuat folder 'user_data' dapat diakses secara publik melalui rute /uploads
app.use('/uploads', express.static(USER_DATA_DIR)); 
// Sekarang, file dari user_data/username/file.png dapat diakses via 
// http://localhost:5000/uploads/username/file.png
// ----------------------------------------------------------------


// Konfigurasi Socket.IO
const io = new Server(server, {
    cors: {
        origin: "http://localhost:3000", 
        methods: ["GET", "POST", "DELETE"] 
    },
    pingTimeout: 60000, 
    pingInterval: 25000 
});


// ----------------------------------------------------------------
// UTILITY FUNCTIONS 
// ----------------------------------------------------------------

/** Mengubah ukuran bytes ke format yang mudah dibaca */
const formatBytes = (bytes, decimals = 2) => {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
};

/** Rekursif: Menghitung total ukuran folder pengguna (mengabaikan profile.json) */
const getFolderSize = (folderPath) => {
    let totalSize = 0;
    
    if (!fsSync.existsSync(folderPath)) {
        return 0;
    }

    const items = fsSync.readdirSync(folderPath, { withFileTypes: true });

    for (const item of items) {
        const itemPath = path.join(folderPath, item.name);
        try {
            if (item.name === 'profile.json') {
                continue;
            }
            
            if (item.isDirectory()) {
                totalSize += getFolderSize(itemPath); 
            } else if (item.isFile()) {
                totalSize += fsSync.statSync(itemPath).size;
            }
        } catch (err) {
            // Abaikan error stat
        }
    }
    return totalSize;
};

/** Mengirim status jumlah user online ke semua klien admin */
const emitOnlineStatus = () => {
    io.emit('online_users_update', { count: userOnlineMap.size });
};

/** Mengirimkan data pengguna terbaru (termasuk storage) ke semua klien */
const emitUserListUpdate = async () => {
    const updatedUsers = await getAllUsersData();
    io.emit('users_data_update', updatedUsers);
};

/** Mengambil semua data pengguna dan menghitung penggunaan storage */
const getAllUsersData = async () => {
    if (!fsSync.existsSync(USER_DATA_DIR)) {
        return [];
    }

    const usernames = fsSync.readdirSync(USER_DATA_DIR, { withFileTypes: true })
        .filter(dirent => dirent.isDirectory())
        .map(dirent => dirent.name);

    let users = [];

    for (const username of usernames) {
        const userFolder = path.join(USER_DATA_DIR, username);
        const profilePath = path.join(userFolder, 'profile.json');
        
        if (fsSync.existsSync(profilePath)) {
            const userData = JSON.parse(fsSync.readFileSync(profilePath, 'utf8'));
            
            const folderItems = fsSync.readdirSync(userFolder);
            const fileCount = folderItems.filter(item => item !== 'profile.json' && fsSync.statSync(path.join(userFolder, item)).isFile()).length;

            const storageUsed = getFolderSize(userFolder);
            const storagePercent = (storageUsed / USER_STORAGE_LIMIT_BYTES) * 100;

            users.push({
                username: userData.username, 
                role: userData.role,
                fileCount: fileCount > 0 ? fileCount : 0, 
                storageUsed: storageUsed,
                storageUsedFormatted: formatBytes(storageUsed), 
                storageLimit: USER_STORAGE_LIMIT_BYTES,
                storageLimitFormatted: `${USER_STORAGE_LIMIT_GB} GB`, 
                storagePercent: storagePercent
            });
        }
    }
    return users;
};

/** Mengambil daftar file spesifik user */
const getUserFiles = async (username) => {
    const safeUsername = username.toLowerCase();
    const userFolderPath = path.join(USER_DATA_DIR, safeUsername);

    if (!fsSync.existsSync(userFolderPath)) {
        const error = new Error(`Folder untuk user ${safeUsername} tidak ditemukan.`);
        error.status = 404;
        throw error; 
    }

    try {
        const items = await fs.readdir(userFolderPath);

        const fileDetails = await Promise.all(items.map(async (fileName) => {
            if (fileName === 'profile.json') return null; 

            const filePath = path.join(userFolderPath, fileName);
            
            try {
                const stats = await fs.stat(filePath);
                
                if (!stats.isFile()) return null; 

                // FIX: Tambahkan URL untuk akses file dari frontend
                const fileUrl = `/uploads/${safeUsername}/${fileName}`; 
                
                return {
                    name: fileName,
                    size: formatBytes(stats.size), 
                    uploaded: stats.mtime.toISOString().split('T')[0],
                    owner: username,
                    url: fileUrl // URL file untuk ditampilkan (misalnya untuk <img>)
                };
            } catch (statError) {
                console.warn(`Gagal mendapatkan stat untuk ${filePath}.`, statError.message);
                return null; 
            }
        }));
        
        return fileDetails.filter(detail => detail !== null);

    } catch (error) {
        console.error(`Gagal membaca file untuk user ${safeUsername}:`, error);
        throw new Error('Gagal mengakses folder pengguna karena I/O error.');
    }
};

// ----------------------------------------------------------------
// KONFIGURASI MULTER (Menggunakan req.headers untuk owner)
// ----------------------------------------------------------------

const storage = multer.diskStorage({
    destination: async (req, file, cb) => {
        // FIX: Ambil owner DARI HEADER, karena req.body belum tentu terisi.
        // Express mengubah header ke lowercase, jadi gunakan 'x-file-owner'
        const username = req.headers['x-file-owner'];
        
        if (!username) {
            const err = new Error("Owner (username) tidak ditemukan di header X-File-Owner.");
            err.name = 'MulterMissingOwnerError'; 
            return cb(err, null);
        }
        
        // Simpan username yang sudah di-lowercase untuk digunakan di langkah selanjutnya
        req.fileOwner = username.toLowerCase();
        const userDir = path.join(USER_DATA_DIR, req.fileOwner);
        
        try {
            await fs.mkdir(userDir, { recursive: true });
            cb(null, userDir);
        } catch (err) {
            console.error("Gagal membuat direktori:", err);
            cb(err);
        }
    },
    filename: (req, file, cb) => {
        cb(null, file.originalname);
    }
});

const upload = multer({ 
    storage: storage,
    limits: { 
        fields: 10, 
        fieldSize: 10 * 1024, 
    }
});


// ----------------------------------------------------------------
// SOCKET.IO EVENTS (Logika Paling Stabil)
// ----------------------------------------------------------------
io.on('connection', (socket) => {
    
    socket.on('user_logged_in', ({ username }) => {
        const safeUsername = username?.trim().toLowerCase();
        
        if (!safeUsername || safeUsername === 'guest') {
            console.warn(`[SOCKET] Koneksi ID ${socket.id} mengirim username tidak valid.`);
            return; 
        }

        let isReconnection = false;
        // Hapus semua koneksi lama untuk username ini
        for (const [socketId, user] of userOnlineMap.entries()) {
            if (user === safeUsername) {
                userOnlineMap.delete(socketId);
                isReconnection = true;
            }
        }
        
        // Simpan koneksi baru
        userOnlineMap.set(socket.id, safeUsername);
        emitOnlineStatus();

        if (isReconnection) {
             console.log(`[RE-CONNECT] ${safeUsername} menyambungkan kembali. Total online: ${userOnlineMap.size}`);
        } else {
            console.log(`[ONLINE] ${safeUsername} terhubung. Total online: ${userOnlineMap.size}`);
        }
    });

    socket.on('disconnect', () => {
        const username = userOnlineMap.get(socket.id);
        if (username) {
            userOnlineMap.delete(socket.id);
            emitOnlineStatus();
            console.log(`[OFFLINE] ${username} terputus. Total online: ${userOnlineMap.size}`);
        }
    });
    
    // Emit status saat koneksi dibuat (pertama kali)
    emitOnlineStatus();
});


// ------------------------------------------------------------------
// RUTE API
// ------------------------------------------------------------------

// Rute Utama
app.get('/', (req, res) => {
    res.status(200).json({ 
        message: 'Server backend berjalan dan siap menerima permintaan.',
        onlineUsers: userOnlineMap.size
    });
});

// Rute Pendaftaran
app.post('/register', async (req, res) => {
    const { username, password } = req.body;
    const safeUsername = username.toLowerCase(); 
    const userFolderPath = path.join(USER_DATA_DIR, safeUsername);

    if (!username || !password) {
        return res.status(400).json({ message: 'Username dan password tidak boleh kosong.' });
    }
    if (fsSync.existsSync(userFolderPath)) {
        return res.status(409).json({ message: 'Username sudah digunakan.' });
    }
    
    try {
        await fs.mkdir(userFolderPath, { recursive: true }); 
        const finalRole = safeUsername === 'admin' ? 'admin' : 'user';
        const userData = { username, password, role: finalRole }; 
        await fs.writeFile(path.join(userFolderPath, 'profile.json'), JSON.stringify(userData, null, 2)); 

        console.log(`Pendaftaran berhasil: ${username} (${finalRole})`);
        
        await emitUserListUpdate();
        
        res.status(201).json({ message: 'Pendaftaran berhasil.', user: { username, role: finalRole } });
    } catch (error) {
        console.error('Pendaftaran gagal:', error);
        res.status(500).json({ message: 'Pendaftaran gagal karena masalah server.' });
    }
});

// Rute Login
app.post('/login', (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ message: 'Username dan password tidak boleh kosong.' });
    }
    
    const safeUsername = username.toLowerCase(); 
    const userProfilePath = path.join(USER_DATA_DIR, safeUsername, 'profile.json');

    if (!fsSync.existsSync(userProfilePath)) {
        return res.status(401).json({ message: 'Username atau password salah.' });
    }

    try {
        const userData = JSON.parse(fsSync.readFileSync(userProfilePath, 'utf8'));

        if (userData.password === password) {
            return res.status(200).json({
                message: 'Login berhasil.',
                user: { username: userData.username, role: userData.role } 
            });
        } else {
            return res.status(401).json({ message: 'Username atau password salah.' });
        }
    } catch (error) {
        console.error('Login gagal:', error);
        res.status(500).json({ message: 'Login gagal karena masalah server.' });
    }
});

// Rute Ambil Daftar Semua User (Admin)
app.get('/api/users', async (req, res) => {
    try {
        const users = await getAllUsersData();
        res.status(200).json(users);
        
    } catch (error) {
        console.error('Gagal membaca data pengguna:', error);
        res.status(500).json({ message: 'Gagal mengambil data pengguna dari server.' });
    }
});

// Rute Ambil Daftar File User Tertentu (My Uploads)
app.get('/api/my-files/:username', async (req, res) => {
    const targetUsername = req.params.username; 
    
    try {
        const files = await getUserFiles(targetUsername);
        res.status(200).json(files);
    } catch (error) {
        console.error(`Gagal mendapatkan file untuk ${targetUsername}:`, error.message);
        
        if (error.status === 404) {
            res.status(404).json({ message: 'Folder pengguna tidak ditemukan atau belum terdaftar.' });
        } else {
            res.status(500).json({ message: 'Gagal memuat daftar file pengguna karena masalah server.' });
        }
    }
});

// Rute Download File
app.get('/api/download/:username/:filename', async (req, res) => {
    const { username, filename } = req.params;
    const safeUsername = username.toLowerCase();
    const filePath = path.join(USER_DATA_DIR, safeUsername, filename);

    if (!fsSync.existsSync(filePath)) {
        return res.status(404).json({ message: 'File tidak ditemukan.' });
    }

    try {
        res.download(filePath, filename, (err) => {
            if (err) {
                console.error(`Gagal mengirim file ${filename} untuk download:`, err);
                if (!res.headersSent) {
                    res.status(500).json({ message: 'Gagal memproses download file.' });
                }
            }
        });
    } catch (error) {
        console.error('Download error:', error);
        if (!res.headersSent) {
            res.status(500).json({ message: 'Masalah server saat mengunduh.' });
        }
    }
});

// Rute Delete File
app.delete('/api/delete/:username/:filename', async (req, res) => {
    const { username, filename } = req.params;
    const safeUsername = username.toLowerCase();
    const filePath = path.join(USER_DATA_DIR, safeUsername, filename);

    if (!fsSync.existsSync(filePath)) {
        return res.status(404).json({ message: 'File tidak ditemukan.' });
    }

    try {
        await fs.unlink(filePath); 
        
        await emitUserListUpdate();
        io.emit('fileDeleted', { owner: safeUsername, name: filename }); 

        res.status(200).json({ message: `File ${filename} berhasil dihapus.` });
    } catch (error) {
        console.error(`Gagal menghapus file ${filename}:`, error);
        res.status(500).json({ message: 'Gagal menghapus file karena masalah server.' });
    }
});

// RUTE POST: UNGGAH FILE BARU (FIX UTAMA DI SINI)
app.post('/api/upload', (req, res) => {
    
    // Middleware Multer dipanggil langsung. Logika otorisasi ada di Multer's destination
    upload.single('file')(req, res, async (err) => {
        
        // Dapatkan username dari properti kustom yang kita set di multer.diskStorage.destination
        const safeUsername = req.fileOwner; 
        
        try {
            // 1. Tangani Error Multer
            if (err) {
                if (err instanceof multer.MulterError) {
                    return res.status(400).json({ message: `Upload gagal: MulterError - ${err.message}` });
                }
                if (err.name === 'MulterMissingOwnerError') {
                    // FIX: Response 401 jika header X-File-Owner tidak ada
                    return res.status(401).json({ 
                        message: "Upload Gagal (401): Owner (username) tidak ditemukan di header X-File-Owner. Pastikan sesi login masih aktif." 
                    });
                }
                if (err.code === 'LIMIT_FILE_SIZE') {
                    return res.status(413).json({ message: 'Ukuran file terlalu besar.' });
                }
                
                return res.status(500).json({ message: `Upload gagal: ${err.message || 'Kesalahan Multer umum.'}` });
            }

            // 2. Cek apakah ada file yang diunggah
            if (!req.file) {
                return res.status(400).json({ message: 'Tidak ada file yang diunggah.' });
            }
            
            // Verifikasi final
            if (!safeUsername) {
                 return res.status(401).json({ message: "Upload Gagal: Username tidak terdefinisi setelah Multer. Silakan login ulang." });
            }
            
            // 3. Cek Batas Storage (setelah file tersimpan)
            const currentStorageUsed = getFolderSize(path.join(USER_DATA_DIR, safeUsername));
            
            if (currentStorageUsed > USER_STORAGE_LIMIT_BYTES) {
                // Hapus file yang baru diunggah karena melebihi batas
                await fs.unlink(req.file.path); 
                const storageAfterCleanup = getFolderSize(path.join(USER_DATA_DIR, safeUsername));
                
                return res.status(413).json({ 
                    message: `Gagal mengunggah. Batas penyimpanan (${USER_STORAGE_LIMIT_GB} GB) telah terlampaui. Digunakan: ${formatBytes(storageAfterCleanup)}.`
                });
            }

            // 4. Proses Sukses
            const newFile = {
                name: req.file.originalname,
                owner: safeUsername, 
                size: formatBytes(req.file.size), 
                uploaded: new Date().toISOString().split('T')[0],
                // FIX: Tambahkan URL untuk file yang baru diunggah
                url: `/uploads/${safeUsername}/${req.file.originalname}`
            };

            // 5. Emit event
            io.emit('fileUploaded', newFile);
            await emitUserListUpdate(); 

            res.status(200).json({ message: 'File berhasil diunggah', file: newFile });

        } catch (error) {
            console.error('Gagal mengunggah file di blok utama:', error);
            if (req.file && fsSync.existsSync(req.file.path)) {
                // Pastikan file sisa dihapus jika terjadi error I/O setelah Multer
                await fs.unlink(req.file.path).catch(e => console.error("Gagal menghapus file sisa:", e));
            }
            res.status(500).json({ message: 'Gagal mengunggah file ke server karena masalah I/O atau server internal.' });
        }
    });
});


// ------------------------------------------------------------------
// PENANGANAN ERROR GLOBAL
// ------------------------------------------------------------------

// 404 Handler
app.use((req, res, next) => {
    if (!res.headersSent) {
        res.status(404).json({ 
            message: `Rute Tidak Ditemukan: ${req.method} ${req.originalUrl}. Server berjalan.` 
        });
    }
});

// 500 Handler
app.use((err, req, res, next) => {
    if (!res.headersSent) {
        console.error('Error Server Global (500):', err);
        const statusCode = err.status || 500;
        res.status(statusCode).json({
            message: err.message || 'Kesalahan Server Internal (500) yang tidak terduga.',
            error: err.name,
        });
    }
});


// Jalankan server
server.listen(PORT, () => {
    console.log(`Server berjalan di http://localhost:${PORT}`);
    console.log(`Socket.IO siap menerima koneksi.`);
    // Log diperbarui untuk mencerminkan rute file statis
    console.log(`Folder file statis siap diakses di /uploads`); 
});