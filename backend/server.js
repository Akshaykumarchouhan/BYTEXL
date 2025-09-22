// server.js (updated)
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
require('dotenv').config();

// Import models and middleware
const User = require('./models/User');
const authenticateToken = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../frontend')));

// MongoDB Connection
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/resume-checker', {
  useNewUrlParser: true,
  useUnifiedTopology: true,
});

// Configure multer for file uploads
const storage = multer.memoryStorage();
const upload = multer({ 
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (req, file, cb) => {
    const allowedExt = ['.pdf', '.docx', '.txt'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedExt.includes(ext)) cb(null, true);
    else cb(new Error('Only PDF, DOCX, and TXT files are allowed'));
  }
});

// Serve frontend
app.get('/', (req, res) => res.sendFile(path.join(__dirname, '../frontend/index.html')));
app.get('/AI.html', authenticateToken, (req, res) => res.sendFile(path.join(__dirname, '../frontend/AI.html')));

// Register endpoint (unchanged)
app.post('/api/register', async (req, res) => {
  try {
    const { email, password } = req.body;
    const existingUser = await User.findOne({ email });
    if (existingUser) return res.status(400).json({ message: 'User already exists' });
    const user = new User({ email, password });
    await user.save();
    res.status(201).json({ message: 'User created successfully' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error during registration' });
  }
});

// Login endpoint (unchanged)
app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ message: 'Invalid email or password' });
    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) return res.status(400).json({ message: 'Invalid email or password' });

    const token = jwt.sign({ userId: user._id, email: user.email }, process.env.JWT_SECRET, { expiresIn: '24h' });
    res.json({ message: 'Login successful', token, user: { id: user._id, email: user.email } });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error during login' });
  }
});

// Logout endpoint
app.post('/api/logout', (req, res) => res.json({ message: 'Logged out successfully' }));

// Utility: parse CGPA-like patterns from text and normalize to /10
function extractCgpaInfo(text) {
  if (!text || typeof text !== 'string') return null;
  const t = text.replace(/\u00A0/g, ' ').trim();

  // 1) labelled CGPA/GPA/CPI/SPI possibly with scale
  const labelRegex = /(?:CGPA|GPA|CPI|SPI)\s*[:\-]?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:\/\s*([0-9]+(?:\.[0-9]+)?))?/i;
  let m = t.match(labelRegex);
  if (m) {
    const raw = parseFloat(m[1]);
    const scale = m[2] ? parseFloat(m[2]) : null;
    if (!isNaN(raw)) {
      if (scale && scale > 0) {
        return { raw, scale, normalized: (raw / scale) * 10 };
      } else {
        // assume /10 if no scale
        return { raw, scale: 10, normalized: raw };
      }
    }
  }

  // 2) generic fraction like 5.8/10
  const fracRegex = /([0-9]+(?:\.[0-9]+)?)\s*\/\s*([0-9]+(?:\.[0-9]+)?)/;
  m = t.match(fracRegex);
  if (m) {
    const raw = parseFloat(m[1]);
    const scale = parseFloat(m[2]);
    if (!isNaN(raw) && !isNaN(scale) && scale > 0) {
      return { raw, scale, normalized: (raw / scale) * 10 };
    }
  }

  // 3) percentage (e.g., 65%)
  const percentRegex = /([0-9]+(?:\.[0-9]+)?)\s*%/;
  m = t.match(percentRegex);
  if (m) {
    const perc = parseFloat(m[1]);
    if (!isNaN(perc)) {
      return { raw: perc, scale: 100, normalized: (perc / 100) * 10 };
    }
  }

  return null;
}

// Process resume endpoint (improved)
app.post('/api/process-resume', authenticateToken, upload.single('resume'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

    const fileBuffer = req.file.buffer;
    const fileName = req.file.originalname;
    const ext = path.extname(fileName).toLowerCase();

    let extractedText = '';

    // Extract text based on extension
    if (ext === '.pdf') {
      // Use pdf-parse
      try {
        const data = await pdfParse(fileBuffer);
        extractedText = (data && data.text) ? data.text : '';
      } catch (err) {
        console.error('pdf parse error', err);
        extractedText = '';
      }
    } else if (ext === '.docx') {
      // Use mammoth
      try {
        const result = await mammoth.extractRawText({ buffer: fileBuffer });
        extractedText = (result && result.value) ? result.value : '';
      } catch (err) {
        console.error('mammoth error', err);
        extractedText = '';
      }
    } else if (ext === '.txt') {
      try {
        extractedText = fileBuffer.toString('utf8');
      } catch (err) {
        console.error('txt parse error', err);
        extractedText = '';
      }
    } else {
      // fallback attempt to decode
      try { extractedText = fileBuffer.toString('utf8'); } catch(e) { extractedText = ''; }
    }

    // Short summary (first few non-empty lines)
    const lines = extractedText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const summary = lines.slice(0, 5).join(' ');

    // Extract CGPA/GPA info
    const cgpaInfo = extractCgpaInfo(extractedText);

    // Build eligibility results
    const eligibilityResults = [];
    if (cgpaInfo && typeof cgpaInfo.normalized === 'number' && !isNaN(cgpaInfo.normalized)) {
      const norm = Number(cgpaInfo.normalized.toFixed(2));
      const rawStr = `${cgpaInfo.raw}/${cgpaInfo.scale}`;
      if (norm < 6.0) {
        eligibilityResults.push(`CGPA detected: ${rawStr} → ❌ Not Eligible (normalized: ${norm.toFixed(2)})`);
        eligibilityResults.push(`Companies often require ≥6.0 CGPA: TCS, Infosys, Wipro, Accenture, Cognizant`);
      } else {
        eligibilityResults.push(`CGPA detected: ${rawStr} → ✅ Eligible (normalized: ${norm.toFixed(2)})`);
        eligibilityResults.push(`You may apply to: TCS, Infosys, Wipro, Accenture, Cognizant, Capgemini, Google (role-dependent)`);
      }
    } else {
      eligibilityResults.push('CGPA not found in resume.');
      eligibilityResults.push('Tip: add a line like "CGPA: 7.2/10" or "GPA: 3.4/4"');
    }

    // Return structured response including cgpa object for debugging
    res.json({
      success: true,
      fileName,
      fileSize: req.file.size,
      summary,
      extractedText,
      cgpa: cgpaInfo ? {
        raw: cgpaInfo.raw,
        scale: cgpaInfo.scale,
        normalized: Number(cgpaInfo.normalized.toFixed(4))
      } : null,
      eligibilityResults
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Error processing file' });
  }
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
